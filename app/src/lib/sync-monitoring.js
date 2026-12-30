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
  // downloadAsync does NOT reject on an HTTP error — a missing file served as a
  // 404 (or an unreachable host) still writes its error body to localUri. Left
  // unchecked that broken file is stored as the answer AND satisfies the
  // exists-check above, so it is never retried. Reject on non-2xx, delete the
  // partial file, and keep the remote URL so the next sync tries again.
  const { status } = await FileSystem.downloadAsync(url, localUri);
  if (status < 200 || status >= 300) {
    await FileSystem.deleteAsync(localUri, { idempotent: true }).catch(() => null);
    const error = new Error(`media download failed (${status}) for ${url}`);
    error.status = status;
    error.permanent = PERMANENT_MEDIA_STATUSES.has(status);
    throw error;
  }
  return localUri;
};

/**
 * Fetch one monitoring form's datapoints page by page. Full set, no sync
 * cursor (design D-15). Async recursion keeps depth at 1 regardless of pages.
 *
 * @param {number} backendFormId - the backend Forms.id (device `forms.formId`)
 * @param {Function} onPageReceived - async (pageData, page, totalPage, total)
 */
export const fetchMonitoringDatapointsPageByPage = async (backendFormId, onPageReceived) => {
  const fetchPage = async (currentPage, totalPages) => {
    if (currentPage > totalPages) {
      return;
    }
    const { data: apiData } = await api.get(
      `/monitoring-datapoint-list/${backendFormId}` +
        `?page=${currentPage}&page_size=${MONITORING_PAGE_SIZE}`,
    );
    const { data, total_page: totalPage, current: page, total } = apiData;
    await onPageReceived(data, page, totalPage, total);
    await fetchPage(page + 1, totalPage);
  };
  await fetchPage(1, 1);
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
 * @param {Object} [hooks] - { onFormStart(formId), onFormProgress(formId, processed, total) }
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

      await fetchMonitoringDatapointsPageByPage(
        form.formId,
        async (pageData, page, totalPage, pageTotal) => {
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
              onFormProgress(form.formId, processed, total);
            }
          }, Promise.resolve());
        },
      );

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
      let changed = false;
      await chunk(remoteEntries, MEDIA_CONCURRENCY).reduce(async (prevChunk, group) => {
        await prevChunk;
        await Promise.all(
          group.map(async ([key, url]) => {
            try {
              answers[key] = await downloadMediaFile(url);
              changed = true;
              downloaded += 1;
            } catch (error) {
              if (error?.permanent) {
                // The file is gone from the server (404/410). Mark the answer
                // missing so it drops out of "pending" and is never retried — by
                // this drain, the next sync, or the background task. The original
                // URL is kept inside the marker so a later re-pull can re-check it.
                answers[key] = `${MISSING_PREFIX}${url}`;
                changed = true;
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
      if (changed) {
        await crudDataPoints.updateJson(db, row.id, answers);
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
 * Tally this user's downloaded-media answers: `pending` still need downloading
 * (retryable http URLs), `missing` are server-404 markers (not downloadable).
 * The Offline data screen shows both; `pending === 0` is what disables the
 * "Download now" button, so permanently-missing files no longer block it.
 * `missing://…` markers still match the `LIKE '%http%'` row scan (the URL is
 * embedded) but the JS filters below separate them. // ponytail: harmless
 * re-scan of missing rows; tighten the SQL only if it ever shows up.
 */
export const countMedia = async (db, user) => {
  const rows = await crudDataPoints.selectDownloadedRemoteMedia(db, user);
  return (rows || []).reduce(
    (acc, row) => {
      const answers = parseAnswers(row.json);
      if (!answers) {
        return acc;
      }
      const values = Object.values(answers);
      acc.pending += values.filter(isRemoteMedia).length;
      acc.missing += values.filter(isMissingMedia).length;
      return acc;
    },
    { pending: 0, missing: 0 },
  );
};
