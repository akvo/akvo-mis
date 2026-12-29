import * as Sentry from '@sentry/react-native';
import * as FileSystem from 'expo-file-system';
import { crudDataPoints, crudForms } from '../database/crud';
import sql from '../database/sql';
import api from './api';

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
const MEDIA_PATHS = ['/images/', '/attachments/'];

const isRemoteMedia = (value) =>
  typeof value === 'string' &&
  /^https?:\/\//.test(value) &&
  MEDIA_PATHS.some((p) => value.includes(p));

const localSubDir = (url) => (url.includes('/attachments/') ? 'attachments' : 'images');

const localUriFor = (url) => {
  const base = url.split('/').pop().split('?')[0];
  return `${FileSystem.documentDirectory}${localSubDir(url)}/${base}`;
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

// Download one media file, skipping it if the local copy already exists
// (idempotent + resumable). Returns the local file:// uri.
const downloadMediaFile = async (url) => {
  const sub = localSubDir(url);
  await ensureDir(sub);
  const localUri = localUriFor(url);
  const { exists } = await FileSystem.getInfoAsync(localUri);
  if (!exists) {
    await FileSystem.downloadAsync(url, localUri);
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
    const answers = crudDataPoints.parseAnswers(raw);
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

      if (__DEV__) {
        // Dev-only reconciliation trace: confirms a re-sync converges (pulled ==
        // server set, swept == stale generations dropped, total == on-device rows).
        const counted = await sql.safeExecuteQuery(
          db,
          `SELECT COUNT(*) AS total FROM datapoints WHERE form = ?`,
          [form.id],
          'syncMonitoringDatapoints.count',
        );
        const onDeviceTotal = counted?.[0]?.total ?? '?';
        console.warn(
          `[sync-monitoring] ${form.name || form.formId}: ` +
            `pulled ${processed} / swept ${sweptJson.length} / total ${onDeviceTotal}`,
        );
      }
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
export const downloadDatapointMedia = async (db, user) => {
  const rows = await crudDataPoints.selectDownloadedRemoteMedia(db, user);
  if (!rows?.length) {
    return;
  }
  await rows.reduce(async (prevRow, row) => {
    await prevRow;
    const answers = crudDataPoints.parseAnswers(row.json);
    if (!answers) {
      return;
    }
    const remoteEntries = Object.entries(answers).filter(([, v]) => isRemoteMedia(v));
    if (!remoteEntries.length) {
      return;
    }
    let changed = false;
    await chunk(remoteEntries, MEDIA_CONCURRENCY).reduce(async (prevChunk, group) => {
      await prevChunk;
      await Promise.all(
        group.map(async ([key, url]) => {
          try {
            answers[key] = await downloadMediaFile(url);
            changed = true;
          } catch (error) {
            Sentry.captureMessage(`[sync-monitoring] media download failed: ${url}`);
            Sentry.captureException(error);
          }
        }),
      );
    }, Promise.resolve());
    if (changed) {
      await crudDataPoints.updateJson(db, row.id, answers);
    }
  }, Promise.resolve());
};
