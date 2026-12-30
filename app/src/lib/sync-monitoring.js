import * as Sentry from '@sentry/react-native';
import * as FileSystem from 'expo-file-system';
import { crudDataPoints, crudForms, parseAnswers } from '../database/crud';
import api from './api';
import {
  MISSING_PREFIX,
  isMissingMedia,
  isRemoteMedia,
  localSubDir,
  localUriFor,
} from './media-path';

/**
 * APP-631 — full ("naked") monitoring sync (mobile Task 2).
 *
 * Two decoupled stages:
 *  - Answer data: loop every assigned monitoring form, pull its FULL set from
 *    /monitoring-datapoint-list/<form_id> (no cursor), upsert each row by the
 *    server id (dataId), then mark-and-sweep rows the server no longer has so
 *    deletions propagate (design D-11/D-15).
 *  - Photos/attachments: a resumable queue that downloads each remote media
 *    answer to local storage and rewrites it to a file:// path, so images show
 *    offline (design D-12). The "queue" is implicit — rows whose json still
 *    holds an http media value — so it needs no table and resumes for free.
 */

const MONITORING_PAGE_SIZE = 100;
// Mirror the upload path's UPLOAD_CONCURRENCY: a few parallel downloads, not a flood.
const MEDIA_CONCURRENCY = 3;
// FileSystem.downloadAsync has no timeout; on a dead/flapping link a transfer
// hangs forever, freezing Stage B (and so the foreground-service notification).
// ponytail: 60s per file; tune only if real photos legitimately take longer.
const MEDIA_DOWNLOAD_TIMEOUT = 60000;
// The file is not on the server (gone/never stored). Permanent — stop retrying,
// mark the answer missing. Everything else (5xx, timeout, offline) is transient.
const PERMANENT_MEDIA_STATUSES = new Set([404, 410]);

const chunk = (items, size) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, (i + 1) * size),
  );

const ensureDir = async (sub) => {
  const dir = `${FileSystem.documentDirectory}${sub}`;
  const { exists } = await FileSystem.getInfoAsync(dir);
  if (!exists) {
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  }
};

// Run a cancellable file download in a race with a timer, so a stalled transfer
// (common when the network flaps mid-sync) becomes a transient error the loop
// can move past instead of hanging forever. Cancels the transfer on timeout so
// it stops holding the socket. Resolves with the same shape as downloadAsync.
const downloadToFile = async (url, tmpUri) => {
  const resumable = FileSystem.createDownloadResumable(url, tmpUri);
  let timer;
  try {
    return await Promise.race([
      resumable.downloadAsync(),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          resumable.cancelAsync().catch(() => null);
          reject(new Error(`media download timed out for ${url}`));
        }, MEDIA_DOWNLOAD_TIMEOUT);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

// Download one media file, skipping it if the local copy already exists
// (idempotent + resumable). Returns the local file:// uri.
const downloadMediaFile = async (url) => {
  const sub = localSubDir(url);
  await ensureDir(sub);
  const localUri = localUriFor(url);
  const { exists } = await FileSystem.getInfoAsync(localUri);
  if (exists) {
    return localUri;
  }
  // Download to a temp path and move it into place only on success, so a
  // partial file never lands at localUri. Two ways it could: downloadAsync does
  // NOT reject on an HTTP error (a 404 writes its error body to the file), and a
  // transfer interrupted mid-stream throws. Either way the exists-check above
  // would later accept the broken file and never retry it. Reject on non-2xx and
  // always clean the temp file, keeping the remote URL so the next sync retries.
  const tmpUri = `${localUri}.part`;
  try {
    const { status } = await downloadToFile(url, tmpUri);
    if (status < 200 || status >= 300) {
      const error = new Error(`media download failed (${status}) for ${url}`);
      error.status = status;
      error.permanent = PERMANENT_MEDIA_STATUSES.has(status);
      throw error;
    }
    await FileSystem.moveAsync({ from: tmpUri, to: localUri });
    return localUri;
  } catch (error) {
    await FileSystem.deleteAsync(tmpUri, { idempotent: true }).catch(() => null);
    throw error;
  }
};

/**
 * Fetch one monitoring form's datapoints page by page. Full set, no sync
 * cursor (design D-15). Async recursion keeps depth at 1 regardless of pages.
 *
 * The endpoint uses KEYSET pagination (deletion-safe for the mark-and-sweep):
 * it walks `-id` with `?last_id=` and responds `{ total, next, data }`, where
 * `next` is the id to pass as the following `last_id` (null on the last page).
 * We advance only by that server cursor and stop when it is null — never by a
 * page number. (The old `?page=` paging read a `current` field this envelope
 * does not have, computed `undefined + 1 = NaN`, and looped on `?page=NaN`
 * forever — pinning the device CPU and re-fetching page one endlessly.)
 *
 * @param {number} backendFormId - the backend Forms.id (device `forms.formId`)
 * @param {Function} onPageReceived - async (pageData, total)
 */
export const fetchMonitoringDatapointsPageByPage = async (backendFormId, onPageReceived) => {
  const fetchPage = async (lastId) => {
    const cursor = lastId != null ? `&last_id=${lastId}` : '';
    const url = `/monitoring-datapoint-list/${backendFormId}?page_size=${MONITORING_PAGE_SIZE}${cursor}`;
    const { data: apiData } = await api.get(url);
    const { data, next, total } = apiData;
    const rows = data || [];
    await onPageReceived(rows, total);
    // Stop when the server reports no further page. `next < lastId` is a
    // belt-and-braces guard: keyset ids strictly decrease, so a cursor that
    // fails to move signals a broken contract — bail rather than loop.
    if (next != null && rows.length && (lastId == null || next < lastId)) {
      await fetchPage(next);
    }
  };
  await fetchPage(null);
};

// Delete local media files that belonged only to swept rows. Guarded by
// countJsonReferences so a file still referenced by a surviving row stays.
const cleanupSweptMedia = async (db, jsonStrings) => {
  await (jsonStrings || []).reduce(async (prev, raw) => {
    await prev;
    const answers = parseAnswers(raw);
    if (!answers) {
      return;
    }
    const localFiles = Object.values(answers).filter(
      (v) => typeof v === 'string' && v.startsWith('file://'),
    );
    await localFiles.reduce(async (p, uri) => {
      await p;
      const refs = await crudDataPoints.countJsonReferences(db, uri, -1);
      if (refs === 0) {
        await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => null);
      }
    }, Promise.resolve());
  }, Promise.resolve());
};

/**
 * Stage A — download the full answer set for every assigned monitoring form and
 * reconcile deletions. Does NOT touch geometry (registration-only, design D-17).
 *
 * @param {Object} db
 * @param {number} user - signed-in user id
 * @param {Object} [hooks] - { onFormStart(formId),
 *   onFormProgress(formId, processed, total, formName) }
 */
export const syncMonitoringDatapoints = async (db, user, hooks = {}) => {
  const { onFormStart, onFormProgress } = hooks;
  const forms = await crudForms.selectLatestMonitoringForms(db);
  if (!forms.length) {
    return;
  }

  await forms.reduce(async (prevForm, form) => {
    await prevForm;
    if (onFormStart) {
      onFormStart(form.formId);
    }
    // Isolated per form: a failure on one form (a bad page, a dropped
    // connection) must not abort the whole loop and leave the remaining forms
    // un-synced. The sweep runs only after a full pull of THIS form, so a
    // partial pull is skipped here rather than sweeping against an incomplete
    // seen-set (which would delete rows that still exist on the server).
    try {
      const seenDataIds = [];
      let processed = 0;
      let total = 0;

      await fetchMonitoringDatapointsPageByPage(form.formId, async (pageData, pageTotal) => {
        total = pageTotal;
        await pageData.reduce(async (prevItem, item) => {
          await prevItem;
          await crudDataPoints.upsertMonitoringByDataId(db, {
            dataId: item.id,
            uuid: item.uuid,
            user,
            form: form.id,
            administrationId: item.administration_id,
            name: item.name,
            json: item.answers,
            syncedAt: item.last_updated,
          });
          seenDataIds.push(item.id);
          processed += 1;
          if (onFormProgress) {
            onFormProgress(form.formId, processed, total, form.name);
          }
        }, Promise.resolve());
      });

      // Full set is in hand: drop downloaded rows the server no longer has, and
      // free their local media (design D-15).
      const sweptJson = await crudDataPoints.sweepMonitoringByForm(db, {
        form: form.id,
        keepDataIds: seenDataIds,
      });
      await cleanupSweptMedia(db, sweptJson);
    } catch (error) {
      Sentry.captureMessage(`[sync-monitoring] form ${form.formId} sync failed`);
      Sentry.captureException(error);
    }
  }, Promise.resolve());
};

/**
 * Stage B — download photos/attachments for downloaded datapoints (registration
 * AND monitoring) and rewrite each answer to its local path. Resumable and
 * idempotent: it only looks at rows that still hold a remote media value and
 * skips files already on disk, so an interrupted run simply continues. Safe to
 * call from both the foreground sync and the background task against the same
 * rows.
 */
export const downloadDatapointMedia = async (db, user, onProgress) => {
  const rows = await crudDataPoints.selectDownloadedRemoteMedia(db, user);
  if (!rows?.length) {
    return { rows: 0, downloaded: 0, missing: 0, failed: 0 };
  }
  let downloaded = 0;
  let missing = 0;
  let failed = 0;
  let processed = 0;
  await rows.reduce(async (prevRow, row) => {
    await prevRow;
    const answers = parseAnswers(row.json);
    const remoteEntries = answers
      ? Object.entries(answers).filter(([, v]) => isRemoteMedia(v))
      : [];
    if (remoteEntries.length) {
      const mediaUpdates = {};
      await chunk(remoteEntries, MEDIA_CONCURRENCY).reduce(async (prevChunk, group) => {
        await prevChunk;
        await Promise.all(
          group.map(async ([key, url]) => {
            try {
              mediaUpdates[key] = await downloadMediaFile(url);
              downloaded += 1;
            } catch (error) {
              if (error?.permanent) {
                // The file is gone from the server (404/410). Mark the answer
                // missing so it drops out of "pending" and is never retried — by
                // this drain, the next sync, or the background task. The original
                // URL is kept inside the marker so a later re-pull can re-check it.
                mediaUpdates[key] = `${MISSING_PREFIX}${url}`;
                missing += 1;
              } else {
                // Transient (offline / 5xx / timeout): keep the URL and retry later.
                failed += 1;
                Sentry.captureMessage(`[sync-monitoring] media download failed: ${url}`);
                Sentry.captureException(error);
              }
            }
          }),
        );
      }, Promise.resolve());
      if (Object.keys(mediaUpdates).length) {
        // Merge only the media keys we rewrote, re-reading the row's current
        // json first. Writing the whole pre-download snapshot would clobber a
        // concurrent Stage-A update to this row's other answers (a manual
        // "Download now" overlapping an automatic full sync) — the newer
        // server-side answers would silently revert to stale values.
        await crudDataPoints.mergeAnswers(db, row.id, mediaUpdates);
      }
    }
    processed += 1;
    // Optional: drives the Offline data screen's progress bar. Sync/background
    // callers omit it, so their behaviour is unchanged.
    if (onProgress) {
      onProgress(processed, rows.length, { downloaded, missing, failed });
    }
  }, Promise.resolve());
  return { rows: rows.length, downloaded, missing, failed };
};

/**
 * Tally this user's downloaded-media answers: `pending` still need downloading,
 * `missing` are server-404 markers (not downloadable). The Offline data screen
 * shows both; `pending === 0` is what disables the "Download now" button, so
 * permanently-missing files no longer block it.
 *
 * `pending` is keyed off the FILE ON DISK, not the answer string: a remote http
 * URL whose local file already exists is NOT pending. The answer alone is not
 * reliable — a registration re-pull rewrites it straight from the server
 * (sync-datapoints.js), clobbering the local path back to the http URL even
 * though the photo is already downloaded. Counting the URL left the screen
 * stuck on "N photos & files to download" with everything in fact on disk.
 * This mirrors resolveLocalMedia / downloadMediaFile, whose single source of
 * truth is also the file (media-path.js).
 *
 * `missing://…` markers still match the `LIKE '%http%'` row scan (the URL is
 * embedded) but the JS filters below separate them. // ponytail: harmless
 * re-scan of missing rows; tighten the SQL only if it ever shows up.
 */
export const countMedia = async (db, user) => {
  const rows = await crudDataPoints.selectDownloadedRemoteMedia(db, user);
  let pending = 0;
  let missing = 0;
  await (rows || []).reduce(async (prev, row) => {
    await prev;
    const answers = parseAnswers(row.json);
    if (!answers) {
      return;
    }
    await Promise.all(
      Object.values(answers).map(async (value) => {
        if (isMissingMedia(value)) {
          missing += 1;
          return;
        }
        if (!isRemoteMedia(value)) {
          return;
        }
        const { exists } = await FileSystem.getInfoAsync(localUriFor(value));
        if (!exists) {
          pending += 1;
        }
      }),
    );
  }, Promise.resolve());
  return { pending, missing };
};
