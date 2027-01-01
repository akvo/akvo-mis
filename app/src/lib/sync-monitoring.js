import * as Sentry from '@sentry/react-native';
import * as FileSystem from 'expo-file-system';
import { crudDataPoints, crudForms, parseAnswers } from '../database/crud';
import sql from '../database/sql';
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
 *    /monitoring-datapoint-list/<form_id> (keyset-paged, no sync cursor), upsert each row by the
 *    server id (dataId), then mark-and-sweep rows the server no longer has so
 *    deletions propagate (design D-11/D-15).
 *  - Photos/attachments: a resumable queue that downloads each remote media
 *    answer to local storage (design D-12). The answer is NOT rewritten — the
 *    file on disk is the single source of truth (resolveLocalMedia maps the http
 *    answer to it at render time), because a later Stage-A re-pull overwrites the
 *    row with the server's http answers anyway. The "queue" is implicit — a
 *    remote media answer whose local file is missing — so it needs no table,
 *    resumes for free, and empties as files land on disk.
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

// One in-process guard for the WHOLE monitoring pipeline (Stage A + Stage B).
// Three entry points can fire it — the foreground service (SyncService), the
// OS background task, and the manual "Download now" — and nothing stopped two
// from draining the same rows at once: they collided on the shared temp file
// (below) and double-counted work. While a drain is in flight, later callers
// join it (coalesce) instead of starting a second one; the skipped trigger's
// work is picked up by the next cycle (the pipeline is resumable + idempotent).
let inFlight = null;
export const runExclusive = (fn) => {
  if (!inFlight) {
    // fn() is invoked synchronously (every caller passes an async fn that
    // returns a promise, so it never throws here) and the finally frees the lock
    // whether the run settled or rejected.
    inFlight = fn().finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
};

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
  // Unique per attempt: if two drains ever reach the same url at once (despite
  // runExclusive), a shared `${localUri}.part` meant one run's cleanup deleted
  // the other's half-written file, or moveAsync failed because the source was
  // gone — surfacing as a spurious "N failed".
  const tmpUri = `${localUri}.${Date.now()}-${Math.random().toString(36).slice(2)}.part`;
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
    // Normal completion: the server reports no further page.
    if (next == null) {
      return;
    }
    // Abnormal stop: the server still points to a next page, but this one came
    // back empty, or the keyset cursor failed to strictly decrease (ids must
    // drop). Either is a broken/partial pull. THROW rather than return quietly:
    // returning would let syncMonitoringDatapoints reach the sweep with an
    // incomplete seen-set and delete rows the server still has (design D-15).
    // The per-form catch logs it and leaves the rows for the next sync.
    if (!rows.length || (lastId != null && next >= lastId)) {
      throw new Error(`monitoring pager stalled for form ${backendFormId} at last_id=${lastId}`);
    }
    await fetchPage(next);
  };
  await fetchPage(null);
};

// Delete local media files that belonged only to swept rows. The swept answers
// hold the server's REMOTE http URLs (Stage B never rewrites them to file://),
// so map each to its on-disk localUriFor path and guard the delete with
// countJsonReferences on the ORIGINAL URL — a surviving row stores the same http
// string, so the reference check has to run against that, not the file:// path.
const cleanupSweptMedia = async (db, jsonStrings) => {
  await (jsonStrings || []).reduce(async (prev, raw) => {
    await prev;
    const answers = parseAnswers(raw);
    if (!answers) {
      return;
    }
    const mediaUrls = Object.values(answers).filter(
      (v) => isRemoteMedia(v) || (typeof v === 'string' && v.startsWith('file://')),
    );
    await mediaUrls.reduce(async (p, url) => {
      await p;
      const refs = await crudDataPoints.countJsonReferences(db, url, -1);
      if (refs === 0) {
        await FileSystem.deleteAsync(localUriFor(url), { idempotent: true }).catch(() => null);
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
        // One transaction per page, not per row: each upsert is a lookup plus an
        // insert/update, and on SQLite every unwrapped write commits on its own —
        // the dominant cost of the Stage-A loop on a large form. Committing a
        // whole page at once cuts that to one fsync per page.
        await sql.withTransaction(db, async (txDb) => {
          await pageData.reduce(async (prevItem, item) => {
            await prevItem;
            await crudDataPoints.upsertMonitoringByDataId(txDb, {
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
      });

      // A completed pull must have seen every row the server reported, or the
      // sweep below would delete the ones it missed. `total` is the last page's
      // reported count; if the set grew mid-pull (seen < total), skip the sweep
      // and retry next sync rather than risk deleting live rows (design D-15).
      if (total && seenDataIds.length < total) {
        throw new Error(`partial pull for form ${form.formId}: ${seenDataIds.length}/${total}`);
      }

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

// Process one row's media answers: download any whose local file is missing.
// Downloaded files are NOT written back to the answer (the file on disk is the
// source of truth); only a permanent 404 is recorded, as a missing:// marker, so
// it drops out of "pending" and is never retried. Returns a per-row tally.
const downloadRowMedia = async (db, row) => {
  const answers = parseAnswers(row.json);
  const remoteEntries = answers ? Object.entries(answers).filter(([, v]) => isRemoteMedia(v)) : [];
  const tally = { downloaded: 0, missing: 0, failed: 0 };
  if (!remoteEntries.length) {
    return tally;
  }
  const missingMarkers = {};
  await chunk(remoteEntries, MEDIA_CONCURRENCY).reduce(async (prevChunk, group) => {
    await prevChunk;
    await Promise.all(
      group.map(async ([key, url]) => {
        // Skip what is already offline: the file on disk is the source of truth,
        // so a remote answer whose local file exists needs neither a re-download
        // nor an answer rewrite (which a later Stage-A re-pull would clobber back
        // to http, re-queuing every photo on every sync).
        const { exists } = await FileSystem.getInfoAsync(localUriFor(url));
        if (exists) {
          return;
        }
        try {
          await downloadMediaFile(url);
          tally.downloaded += 1;
        } catch (error) {
          if (error?.permanent) {
            // Gone from the server (404/410). Keep the original URL inside the
            // marker so a later full re-pull can re-check it.
            missingMarkers[key] = `${MISSING_PREFIX}${url}`;
            tally.missing += 1;
          } else {
            // Transient (offline / 5xx / timeout): leave the http answer and retry.
            tally.failed += 1;
            Sentry.captureMessage(`[sync-monitoring] media download failed: ${url}`);
            Sentry.captureException(error);
          }
        }
      }),
    );
  }, Promise.resolve());
  if (Object.keys(missingMarkers).length) {
    // Only the 404 markers are persisted. Re-reads the row first so a concurrent
    // Stage-A update to the row's OTHER answers is preserved.
    await crudDataPoints.mergeAnswers(db, row.id, missingMarkers);
  }
  return tally;
};

/**
 * Stage B — download photos/attachments for downloaded datapoints (registration
 * AND monitoring). Resumable and idempotent: it only downloads remote media
 * whose local file is missing and never rewrites the answer, so an interrupted
 * run simply continues and a re-pull never undoes its work. Safe to call from
 * the foreground sync, the background task and the manual "Download now" against
 * the same rows. Walks the candidate rows in keyset batches so memory stays flat
 * on a device with thousands of downloaded rows.
 *
 * @param {Function} [onProgress] - (processed, total, stats) for the UI bar.
 * @param {Function} [shouldContinue] - async () => boolean, checked once per row;
 *   a false result stops the drain (e.g. the network dropped to cellular while a
 *   Wi-Fi-only user's download was running). Omitted callers never pay for it.
 */
export const downloadDatapointMedia = async (db, user, onProgress, shouldContinue) => {
  let downloaded = 0;
  let missing = 0;
  let failed = 0;
  let processed = 0;
  let stopped = false;
  // Precount only when a caller wants progress: a COUNT(*) is cheap next to the
  // downloads, but the sync/background callers pass no onProgress and skip it.
  const total = onProgress ? await crudDataPoints.countRemoteMediaRows(db, user) : 0;
  await crudDataPoints.eachRemoteMediaRow(db, user, async (row) => {
    // Once stopped, fall through the rest of the keyset walk cheaply (no
    // downloads). eachRemoteMediaRow has no early-exit, but skipping the work is
    // enough — the remaining rows just get counted out.
    if (stopped) {
      return;
    }
    if (shouldContinue && !(await shouldContinue())) {
      stopped = true;
      return;
    }
    const tally = await downloadRowMedia(db, row);
    downloaded += tally.downloaded;
    missing += tally.missing;
    failed += tally.failed;
    processed += 1;
    // Optional: drives the Offline data screen's progress bar. Sync/background
    // callers omit it, so their behaviour is unchanged.
    if (onProgress) {
      onProgress(processed, total, { downloaded, missing, failed });
    }
  });
  return { rows: processed, downloaded, missing, failed, stopped };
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
 * `missing://…` markers still match the media-folder row scan (the URL is
 * embedded) but the JS filters below separate them. Walks the rows in keyset
 * batches (eachRemoteMediaRow) so the tally never loads every json at once.
 */
export const countMedia = async (db, user) => {
  let pending = 0;
  let missing = 0;
  await crudDataPoints.eachRemoteMediaRow(db, user, async (row) => {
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
  });
  return { pending, missing };
};
