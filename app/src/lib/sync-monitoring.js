import * as Sentry from '@sentry/react-native';
import * as FileSystem from 'expo-file-system';
import { crudDataPoints, crudForms, parseAnswers } from '../database/crud';
import sql from '../database/sql';
import api from './api';
import { MISSING_PREFIX, isMissingMedia, isRemoteMedia, localUriFor } from './media-path';
import { MEDIA_CONCURRENCY, chunk, downloadMediaFile } from './media-download';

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

// One in-process guard for the WHOLE monitoring pipeline (Stage A + Stage B).
// Three entry points can fire it — the foreground service (SyncService), the
// OS background task, and the manual "Download now" — and nothing stopped two
// from draining the same rows at once: they collided on the shared temp file
// (below) and double-counted work. While a drain is in flight, later callers
// join it (coalesce) instead of starting a second one; the skipped trigger's
// work is picked up by the next cycle (the pipeline is resumable + idempotent).
let inFlight = null;
// Cooperative cancel for the whole pipeline. Logout truncates the datapoints
// table, wipes the media dirs and closes the DB; react-native-background-actions'
// stop() removes the foreground service but does NOT cancel or await the JS task,
// so Stage A/B could keep writing through a closed handle and recreate media
// files for the next user. requestCancel() raises this flag (checked at each form
// and each media row so the drain stops promptly), and whenIdle() lets logout
// await the in-flight run to drain before it tears the database down.
let cancelled = false;
export const requestCancel = () => {
  cancelled = true;
};
export const whenIdle = () => inFlight || Promise.resolve();
export const runExclusive = (fn) => {
  if (!inFlight) {
    // A fresh run clears any cancel left by a previous (aborted) one.
    cancelled = false;
    // fn() is invoked synchronously (every caller passes an async fn that
    // returns a promise, so it never throws here) and the finally frees the lock
    // whether the run settled or rejected.
    inFlight = fn().finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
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
    // Validate the envelope before trusting `next == null` as a clean final page.
    // A malformed 200 (`{}`, `data: null`, or a non-numeric `total`) otherwise
    // slips through as an empty last page: syncOneMonitoringForm then reaches the
    // mark-and-sweep with an empty seen-set and deletes every downloaded round for
    // this form. Fail closed — throw so the per-form catch leaves local rows intact.
    if (!apiData || !Array.isArray(apiData.data) || typeof apiData.total !== 'number') {
      throw new Error(
        `monitoring pager got a malformed page for form ${backendFormId} at last_id=${lastId}`,
      );
    }
    const { data, next, total } = apiData;
    const rows = data;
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
      // Match on the query-stripped path — the same identity localUriFor maps to
      // a file. A surviving row may hold the same media path with a refreshed/
      // signed query string; counting the full URL would miss it and delete a
      // file still referenced. The clean path is a substring of any query variant,
      // so `json LIKE %clean%` matches them all (APP-649 media normalisation).
      const refs = await crudDataPoints.countJsonReferences(db, url.split('?')[0], -1);
      if (refs === 0) {
        await FileSystem.deleteAsync(localUriFor(url), { idempotent: true }).catch(() => null);
      }
    }, Promise.resolve());
  }, Promise.resolve());
};

// Upsert one page of monitoring rows in a single transaction: not per row —
// each upsert is a lookup plus an insert/update, and on SQLite every unwrapped
// write commits on its own (the dominant cost of the Stage-A loop on a large
// form). One fsync per page instead. Calls onRow(dataId) per upserted row.
const upsertMonitoringPage = async (db, user, form, pageData, onRow) => {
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
      if (onRow) {
        onRow(item.id);
      }
    }, Promise.resolve());
  });
};

// Full pull + mark-and-sweep for ONE monitoring form. The sweep runs only after
// a full pull of THIS form; a partial pull throws (total not reached) so it is
// never swept against an incomplete seen-set — which would delete rows the
// server still has (design D-15).
const syncOneMonitoringForm = async (db, user, form, onFormProgress) => {
  const seenDataIds = [];
  let processed = 0;
  let total = 0;

  await fetchMonitoringDatapointsPageByPage(form.formId, async (pageData, pageTotal) => {
    total = pageTotal;
    await upsertMonitoringPage(db, user, form, pageData, (dataId) => {
      seenDataIds.push(dataId);
      processed += 1;
      if (onFormProgress) {
        onFormProgress(form.formId, processed, total, form.name);
      }
    });
  });

  // A completed pull must have seen every row the server reported (`total` is the
  // last page's count); if the set grew mid-pull (seen < total), skip the sweep
  // and retry next sync rather than risk deleting live rows (design D-15).
  if (total && seenDataIds.length < total) {
    throw new Error(`partial pull for form ${form.formId}: ${seenDataIds.length}/${total}`);
  }

  // Full set in hand: drop downloaded rows the server no longer has and free
  // their local media (design D-15).
  const sweptJson = await crudDataPoints.sweepMonitoringByForm(db, {
    user,
    form: form.id,
    keepDataIds: seenDataIds,
  });
  await cleanupSweptMedia(db, sweptJson);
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
  const forms = await crudForms.selectLatestMonitoringForms(db, { user });
  if (!forms.length) {
    return;
  }
  await forms.reduce(async (prevForm, form) => {
    await prevForm;
    // Stop promptly if logout (or another teardown) cancelled the run, so no
    // write lands on a form after the database is torn down.
    if (cancelled) {
      return;
    }
    if (onFormStart) {
      onFormStart(form.formId);
    }
    // Isolated per form: a failure on one form (a bad page, a dropped
    // connection) must not abort the whole loop and leave the rest un-synced.
    try {
      await syncOneMonitoringForm(db, user, form, onFormProgress);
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
    // Logout/teardown cancel, or the caller's own predicate (e.g. the device left
    // Wi-Fi): stop the drain so no download or DB write lands after teardown.
    if (cancelled || (shouldContinue && !(await shouldContinue()))) {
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
