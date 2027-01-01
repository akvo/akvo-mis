import * as BackgroundTask from 'expo-background-task';
import * as TaskManager from 'expo-task-manager';
import * as Network from 'expo-network';
import * as FileSystem from 'expo-file-system';
import * as Sentry from '@sentry/react-native';
import axios from 'axios';
import api from './api';
import { openDatabase } from '../database';
import { crudForms, crudDataPoints, crudUsers, crudConfig, crudSyncQueue } from '../database/crud';
import {
  completeDatapointSync,
  downloadDatapointsJson,
  fetchFormDatapointsPageByPage,
  geometryIndexNeedsFullPull,
  recordGeometryTotal,
} from './sync-datapoints';
import {
  formsOwingFullPull,
  markFormGeometryComplete,
  markFormGeometryReady,
} from './geometry-index-writer';
import { downloadDatapointMedia, runExclusive, syncMonitoringDatapoints } from './sync-monitoring';
import { autoMediaDownloadAllowed, syncAllowedNow } from './media-gate';
import notification from './notification';
import cascades from './cascades';
import crudJobs from '../database/crud/crud-jobs';
import { UIState, DatapointSyncState } from '../store';
import {
  ACCOUNT_DEACTIVATED_NOTIFICATION,
  jobStatus,
  QUESTION_TYPES,
  SYNC_DATAPOINT_BACKGROUND_TASK_NAME,
  SYNC_DATAPOINT_JOB_NAME,
  SYNC_FORM_SUBMISSION_TASK_NAME,
  SYNC_FORM_VERSION_TASK_NAME,
  SYNC_STATUS,
} from './constants';
import MIME_TYPES from './mime_types';

const BATCH_SIZE = 20;
const UPLOAD_CONCURRENCY = 3;

// A 403 reaches this app from one place only: IsMobileAssignment,
// which refuses every device call once the person behind the device is
// deactivated or soft-deleted. Every sync path below used to catch
// that, report it to Sentry and reschedule, so the device polled
// indefinitely and the fieldworker was told nothing -- their app
// simply stopped working, with no way to find out why.
let accountDeactivated = false;

export const handleAccountDeactivated = async () => {
  if (accountDeactivated) {
    return;
  }
  accountDeactivated = true;
  await notification.sendPushNotification(ACCOUNT_DEACTIVATED_NOTIFICATION);
  // Told once, then stop asking. Re-notifying on every background
  // interval would nag about something only an administrator can undo,
  // and polling an endpoint that will keep refusing costs the person
  // battery and us load. App.js registers both tasks on launch, so
  // reactivating the account and reopening the app resumes syncing.
  await [SYNC_FORM_VERSION_TASK_NAME, SYNC_FORM_SUBMISSION_TASK_NAME].reduce(async (prev, task) => {
    await prev;
    await BackgroundTask.unregisterTaskAsync(task).catch(() => null);
  }, Promise.resolve());
};

// Registered here rather than in each sync function: all three route
// through the same axios client, and a guard per caller is a guard the
// fourth caller forgets. This module is imported by App.js at startup,
// so the interceptor is installed before any sync runs.
axios.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error?.response?.status === 403) {
      handleAccountDeactivated();
    }
    return Promise.reject(error);
  },
);

const syncFormVersion = async (
  db,
  { showNotificationOnly = true, sendPushNotification = () => {} },
) => {
  const { isConnected } = await Network.getNetworkStateAsync();
  if (!isConnected) {
    return;
  }
  try {
    // find last session
    const session = await crudUsers.getActiveUser(db);
    if (!session) {
      return;
    }
    const res = await api.post('/auth?keep_last_synced_at=true', { code: session.password });
    const { data } = res;
    let hasNewForms = false;

    await data.formsUrl.reduce(async (prev, form) => {
      await prev;
      const formExist = await crudForms.selectFormByIdAndVersion(db, { ...form });
      if (formExist) {
        return;
      }
      if (showNotificationOnly) {
        hasNewForms = true;
        return;
      }
      const formRes = await api.get(form.url);
      await crudForms.upsertForm(db, {
        ...form,
        userId: session?.id,
        formJSON: formRes?.data,
      });
    }, Promise.resolve());

    if (hasNewForms && showNotificationOnly) {
      sendPushNotification();
    }
  } catch (err) {
    Sentry.captureMessage('[background-task] syncFormVersion failed');
    Sentry.captureException(err);
  }
};

const registerBackgroundTask = async (TASK_NAME, settingsValue = null) => {
  const db = await openDatabase();
  try {
    const config = await crudConfig.getConfig(db);
    const syncIntervalSec = settingsValue || parseInt(config?.syncInterval, 10) || 3600;
    const intervalMinutes = Math.max(Math.round(syncIntervalSec / 60), 15);
    return await BackgroundTask.registerTaskAsync(TASK_NAME, {
      minimumInterval: intervalMinutes,
    });
  } catch (err) {
    return Promise.reject(err);
  } finally {
    await db.closeAsync();
  }
};

const unregisterBackgroundTask = async (TASK_NAME) => {
  try {
    const res = await BackgroundTask.unregisterTaskAsync(TASK_NAME);
    return res;
  } catch (err) {
    return Promise.reject(err);
  }
};

const backgroundTaskStatus = async (TASK_NAME) => {
  await BackgroundTask.getStatusAsync();
  await TaskManager.isTaskRegisteredAsync(TASK_NAME);
};

const handleOnUploadFiles = async (
  data,
  apiURL = '/images',
  questionTypes = [QUESTION_TYPES.image],
) => {
  // Extract files from submissions
  const allFiles = data.reduce((files, d) => {
    try {
      // Same unescaping as processBatch — a raw parse here can throw on SQL-escaped
      // quotes and silently skip file extraction while processBatch still syncs
      const answers = JSON.parse(d.json.replace(/''/g, "'"));
      // json_form is stored SQL-escaped like d.json — a raw parse throws on
      // forms containing apostrophes and silently skips file extraction
      const questions =
        JSON.parse(d.json_form.replace(/''/g, "'"))?.question_group?.flatMap((qg) => qg.question) ||
        [];
      const questionFiles = questions.filter((q) => questionTypes.includes(q.type));
      if (!questionFiles.length) return files;

      Object.entries(answers).forEach(([key, value]) => {
        const [questionId] = key.split('-');
        const question = questionFiles.find((q) => `${q.id}` === questionId);
        if (question && value?.startsWith('file://')) {
          files.push({ id: key, value, dataID: d.id });
        }
      });
      return files;
    } catch {
      return files;
    }
  }, []);

  if (!allFiles.length) {
    return { uploadedFiles: [], failedDataIDs: new Set(), missingFileDataIDs: new Set() };
  }

  // A file that is verifiably gone can never upload, so attempting it just burns
  // a request on every sync run, forever. Ask the filesystem once and drop those
  // datapoints from this batch instead of counting them as failures.
  const fileExists = await Promise.all(
    allFiles.map((f) =>
      FileSystem.getInfoAsync(f.value)
        .then(({ exists }) => exists)
        .catch(() => false),
    ),
  );
  const missingFileDataIDs = new Set(
    allFiles.filter((_, i) => !fileExists[i]).map((f) => f.dataID),
  );
  const presentFiles = allFiles.filter((_, i) => fileExists[i]);

  if (!presentFiles.length) {
    return { uploadedFiles: [], failedDataIDs: new Set(), missingFileDataIDs };
  }

  // Prepare lazy upload functions (not executed yet)
  const uploadFns = presentFiles.map((f) => () => {
    const extension = f.value.split('.').pop()?.toLowerCase();
    const fileType = MIME_TYPES[extension] || 'application/octet-stream';
    const formData = new FormData();
    formData.append('file', {
      uri: f.value,
      name: `file_${f.id}_${f.dataID}.${extension}`,
      type: fileType,
    });
    return api.post(apiURL, formData, {
      // A photo/attachment can be several MB; on a slow link the 30s default
      // (see api.js config) would abort a legitimately-in-progress upload.
      // ponytail: 2 min per file; raise only if real-world uploads need longer.
      timeout: 120000,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'multipart/form-data',
      },
    });
  });

  // Build chunks for concurrency-limited upload
  const chunks = Array.from({ length: Math.ceil(uploadFns.length / UPLOAD_CONCURRENCY) }, (_, i) =>
    uploadFns.slice(i * UPLOAD_CONCURRENCY, (i + 1) * UPLOAD_CONCURRENCY),
  );

  // Execute chunks sequentially, each chunk runs concurrently
  const results = await chunks.reduce(async (prevResults, chunk) => {
    const prev = await prevResults;
    const chunkResults = await Promise.allSettled(chunk.map((fn) => fn()));
    return prev.concat(chunkResults);
  }, Promise.resolve([]));

  const uploadedFiles = [];
  const failedDataIDs = new Set();
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      uploadedFiles.push({ ...presentFiles[i], ...result.value.data });
    } else {
      failedDataIDs.add(presentFiles[i].dataID);
    }
  });
  return { uploadedFiles, failedDataIDs, missingFileDataIDs };
};

// The backend's /draft-list serializes cascade answers as display names
// (Answers.to_key returns name, not id). Those names get written back into
// the local datapoint json, and the backend rejects them on the next sync
// (administration expects a pk). Resolve them back to ids via the cascade
// sqlite so stuck drafts can sync again.
export const repairCascadeAnswers = async (answerValues, jsonForm) => {
  const questions =
    JSON.parse(jsonForm.replace(/''/g, "'"))?.question_group?.flatMap((qg) => qg.question) || [];
  const cascadeQuestions = questions.filter(
    (q) => q.type === QUESTION_TYPES.cascade && q?.source?.file,
  );
  await cascadeQuestions.reduce(async (prev, q) => {
    await prev;
    const keys = Object.keys(answerValues).filter((k) => `${k}`.split('-')[0] === `${q.id}`);
    const brokenKeys = keys.filter((k) => {
      const v = answerValues[k];
      return typeof v === 'string' || (Array.isArray(v) && v.some((x) => typeof x === 'string'));
    });
    if (!brokenKeys.length) {
      return;
    }
    const rows = await cascades.loadDataSource(q.source);
    brokenKeys.forEach((k) => {
      const val = answerValues[k];
      const names = Array.isArray(val) ? val : [val];
      const resolved = names.map((n) => {
        if (typeof n !== 'string') {
          return n;
        }
        // ponytail: name match can be ambiguous across levels; prefer
        // full_path_name, fall back to name, keep original if unresolved
        const row = rows.find((r) => r?.full_path_name === n) || rows.find((r) => r?.name === n);
        return row?.id ?? n;
      });
      answerValues[k] = Array.isArray(val) ? resolved : resolved[0];
    });
  }, Promise.resolve());
  return answerValues;
};

// Recursive batch processor: fetches BATCH_SIZE items, processes them,
// then recurses if more remain. Stops on empty result or failures.
const processBatch = async (
  db,
  activeJob,
  session,
  counts = { success: 0, failed: 0, skipped: 0, rejected: 0 },
) => {
  const data = await crudDataPoints.selectSubmissionToSync(db, BATCH_SIZE);
  if (!data?.length) {
    return counts;
  }
  // Baseline for the recursion guard below
  const successBefore = counts.success;

  // Upload files for THIS BATCH only
  // Defensive defaults: under OOM conditions, Hermes can produce incomplete return objects
  // from handleOnUploadFiles. The `|| {}` + default values prevent TypeError on spread.
  const {
    uploadedFiles: photos = [],
    failedDataIDs: failedPhotos = new Set(),
    missingFileDataIDs: missingPhotos = new Set(),
  } = (await handleOnUploadFiles(data, '/images', [QUESTION_TYPES.image])) || {};
  const {
    uploadedFiles: attachments = [],
    failedDataIDs: failedAttachments = new Set(),
    missingFileDataIDs: missingAttachments = new Set(),
  } = (await handleOnUploadFiles(data, '/attachments', [QUESTION_TYPES.attachment])) || {};

  const failedUploadIDs = new Set([...failedPhotos, ...failedAttachments]);
  const missingFileIDs = new Set([...missingPhotos, ...missingAttachments]);

  // Process each datapoint sequentially
  await data.reduce(async (previousPromise, d) => {
    await previousPromise;
    if (d?.syncedAt) {
      return;
    }

    // A missing local file is permanent, not transient: retrying can never make
    // the upload succeed. Skip without counting a failure so transient errors
    // keep their retry behaviour, and leave the row pending — Submission.js
    // already badges it as "File missing" and the detail screen can repair it.
    if (missingFileIDs.has(d.id)) {
      counts.skipped += 1;
      return;
    }

    // Skip datapoints with failed file uploads — saveAsPending keeps them
    // in the queue so the existing retry paths (timer / manual / background) pick them up
    if (failedUploadIDs.has(d.id)) {
      counts.failed += 1;
      await crudDataPoints.saveAsPending(db, d.id);
      return;
    }

    try {
      const geoVal = d.geo ? { geo: d.geo.split('|')?.map((x) => parseFloat(x)) } : {};
      const answerValues = await repairCascadeAnswers(
        JSON.parse(d.json.replace(/''/g, "'")),
        d.json_form,
      );

      // Add photos and attachments to answers
      [...photos, ...attachments]
        .filter((file) => file?.dataID === d.id)
        .forEach((file) => {
          answerValues[file?.id] = file?.file;
        });

      // Never send local file URIs to the server — if any survived the upload
      // step (parse mismatch, form-version mismatch, missed question type),
      // keep the datapoint pending so retry paths re-attempt the upload
      const localFileUri = Object.values(answerValues).find(
        (v) => typeof v === 'string' && v.startsWith('file://'),
      );
      if (localFileUri) {
        counts.failed += 1;
        Sentry.captureMessage(`[background-task] local file URI left in answers, dataID: ${d.id}`);
        await crudDataPoints.saveAsPending(db, d.id);
        return;
      }

      // submission_key is minted once per submission and resent unchanged on
      // every retry, so the backend recognises a replay and stores one row.
      const submissionKeyVal = d.submissionKey ? { submission_key: d.submissionKey } : {};

      const syncData = {
        formId: d.formId,
        name: d.name,
        duration: Math.round(d.duration),
        submittedAt: d.submittedAt,
        submitter: session.name,
        answers: answerValues,
        uuid: d.uuid,
        ...submissionKeyVal,
        ...geoVal,
      };

      // sync data point
      const syncURL = '/sync';
      const res = await api.post(syncURL, syncData);
      if (res.status === 200) {
        // Persist the server file paths locally so previews keep working
        // after the uploaded local copies are removed below
        await crudDataPoints.updateJson(db, d.id, answerValues);
        // Capture the server FormData.id so a device's own monitoring round is
        // reconciled with the copy it later downloads, not duplicated (APP-631).
        await crudDataPoints.markSynced(db, d.id, res.data?.id);
        // Uploaded local copies are no longer needed — free the storage
        const uploadedForThis = [...photos, ...attachments].filter((f) => f?.dataID === d.id);
        await Promise.all(
          uploadedForThis.map((f) =>
            FileSystem.deleteAsync(f.value, { idempotent: true }).catch(() => null),
          ),
        );
      }
      counts.success += 1;
    } catch (error) {
      const httpStatus = error?.response?.status;
      /**
       * A 4xx is the server refusing the content, so every retry sends the same bytes
       * and gets the same refusal — the row would sync forever (and nothing bounds it:
       * exhausting MAX_ATTEMPT deletes the job, and the next tick creates a fresh one
       * at attempt 0). Hand it back as a draft instead: the loop stops, the answers are
       * kept, and the enumerator can open it, fix what the server objected to and submit
       * again. Anything else — no response at all, 5xx, a timeout — is transient and
       * keeps the existing retry behaviour.
       */
      if (httpStatus >= 400 && httpStatus < 500) {
        counts.rejected += 1;
        const reason = error?.response?.data?.message || `HTTP ${httpStatus}`;
        Sentry.captureMessage(
          `[background-task] submission refused (${httpStatus}) dataID ${d.id}: ${reason}`,
        );
        await crudDataPoints.saveAsDraft(db, d.id);
        return;
      }
      counts.failed += 1;
      Sentry.captureException(error);
      await crudDataPoints.saveAsPending(db, d.id);
    }
  }, Promise.resolve());

  // If batch was full and no failures, fetch next batch
  // Recurse only if this batch actually cleared rows. selectSubmissionToSync
  // always re-reads the oldest unsynced rows, so a batch made entirely of
  // skipped (missing-file) datapoints would otherwise fetch the same 20 forever.
  if (data.length >= BATCH_SIZE && counts.failed === 0 && counts.success > successBefore) {
    return processBatch(db, activeJob, session, counts);
  }
  return counts;
};

const syncFormSubmission = async (db, activeJob = {}) => {
  const { isConnected } = await Network.getNetworkStateAsync();
  if (!isConnected) {
    return BackgroundTask.BackgroundTaskResult.Success;
  }
  // Whole-sync Wi-Fi gate (APP-649): don't upload over cellular when the user asked
  // to sync on Wi-Fi only. The OS tick is a safety net, not an excuse to spend data.
  if (!(await syncAllowedNow(db))) {
    return BackgroundTask.BackgroundTaskResult.Success;
  }
  try {
    const session = await crudUsers.getActiveUser(db);
    api.setToken(session.token);

    const {
      success: totalSuccess,
      failed: totalFailed,
      rejected: totalRejected,
    } = await processBatch(db, activeJob, session);

    // Status updates ONCE after all batches
    if (activeJob?.id && totalFailed === 0) {
      await crudJobs.deleteJob(db, activeJob.id);
    }

    if (totalSuccess > 0 && totalFailed === 0) {
      const { inProgress: datapointSyncActive } = DatapointSyncState.getRawState();
      UIState.update((s) => {
        s.isManualSynced = false;
        s.refreshPage = true;
        // Only show success if datapoint sync is not still running
        if (!datapointSyncActive) {
          s.statusBar = {
            type: SYNC_STATUS.success,
            bgColor: '#16a34a',
            icon: 'checkmark-done',
          };
        }
      });
      notification.sendPushNotification(SYNC_FORM_SUBMISSION_TASK_NAME);
    }

    if (totalFailed > 0) {
      UIState.update((s) => {
        s.isManualSynced = false;
        s.statusBar = {
          type: SYNC_STATUS.failed,
          bgColor: '#ec003f',
          icon: 'alert-sharp',
          failedCount: totalFailed,
        };
      });
    }

    /**
     * Rejected rows are no longer syncing and no longer failing — they are waiting on the
     * enumerator. Said last so it wins over the generic failure banner: "try again" is
     * wrong advice for a submission that will be refused identically every time.
     */
    if (totalRejected > 0) {
      UIState.update((s) => {
        s.isManualSynced = false;
        s.refreshPage = true;
        s.statusBar = {
          type: SYNC_STATUS.rejected,
          bgColor: '#d97706',
          icon: 'alert-sharp',
        };
      });
    }

    return BackgroundTask.BackgroundTaskResult.Success;
  } catch (error) {
    Sentry.captureMessage(`[background-task] syncFormSubmission failed`);
    Sentry.captureException(error);

    if (activeJob?.id) {
      await crudJobs.deleteJob(db, activeJob.id);
    }

    return Promise.reject(
      new Error(
        `syncFormSubmission failed (${error?.response?.status || 'unknown'}): ${error?.message}`,
      ),
    );
  }
};

const backgroundTaskHandler = () => ({
  syncFormVersion,
  registerBackgroundTask,
  unregisterBackgroundTask,
  backgroundTaskStatus,
  syncFormSubmission,
});

const backgroundTask = backgroundTaskHandler();

export const defineSyncFormVersionTask = () =>
  TaskManager.defineTask(SYNC_FORM_VERSION_TASK_NAME, async () => {
    const db = await openDatabase();
    try {
      await syncFormVersion(db, {
        sendPushNotification: notification.sendPushNotification,
        showNotificationOnly: true,
      });
      return BackgroundTask.BackgroundTaskResult.Success;
    } catch (err) {
      Sentry.captureMessage(`[${SYNC_FORM_VERSION_TASK_NAME}] defineSyncFormVersionTask failed`);
      Sentry.captureException(err);
      return BackgroundTask.BackgroundTaskResult.Failed;
    } finally {
      await db.closeAsync();
    }
  });

/**
 * Background datapoint sync: processes ONE form at a time, saves progress.
 * Each background trigger continues from where the last one left off.
 */
const syncDatapointsBackground = async () => {
  const db = await openDatabase();
  let session;
  // Whole-sync Wi-Fi gate (APP-649): when "Sync Wi-Fi only" is on and the device is
  // on cellular, neither the registration download (try) nor the monitoring pull
  // (finally) runs. Computed once; the finally checks it too since it runs regardless.
  let allowed = false;
  try {
    allowed = await syncAllowedNow(db);
    session = await crudUsers.getActiveUser(db);
    if (!session?.token) {
      return;
    }
    if (!allowed) {
      return;
    }
    api.setToken(session.token);

    const activeJob = await crudJobs.getActiveJob(db, SYNC_DATAPOINT_JOB_NAME);
    if (!activeJob) {
      return;
    }

    // Same question the foreground asks: readiness may only flip after a cursor-free pull.
    const needsFullGeometry = await geometryIndexNeedsFullPull(db);
    const incompleteForms = await crudSyncQueue.getIncompleteForms(db);
    /**
     * An empty queue is ambiguous, and reading it as "finished" was a way to trust an index
     * that had never been filled. `requestDatapointSync` (the Retry button) only enqueues a
     * job — the queue rows appear when the foreground sync's first page lands. A background
     * run that arrived in between saw no incomplete forms, posted sync-complete and set
     * readiness, having downloaded nothing. After a Reset that means an EMPTY index marked
     * trustworthy, which is precisely the state GEO-006 D-4's gate exists to catch.
     *
     * This task can only ever continue a form the queue already knows about — it has no path
     * that populates the queue — so with no entries the right move is to leave the job for the
     * foreground sync, which owns that setup.
     */
    const hasQueueEntries = await crudSyncQueue.hasEntries(db);
    if (!hasQueueEntries) {
      return;
    }
    if (!incompleteForms.length) {
      /**
       * A complete queue proves a full pull only if the queue was filled BY one, and it cannot
       * say whether it was. A migrated device keeps the completed rows of an earlier, cursor-
       * based sync while `geometryIndexReady` is still 0; finishing here marked that empty or
       * stale index ready without downloading a single form.
       *
       * Reprocessing from here is not an option either: after resetting the queue and pulling
       * everything, the next run sees this exact state again — complete queue, readiness 0 — and
       * has no record that it already did the work, so it would reset forever. The foreground
       * sync resolves this by reprocessing every assigned form in one run (SyncService's
       * quick-check falls through when a full pull is owed), so the job is left to it, as with
       * an empty queue above.
       *
       * The same holds per form: a registration form assigned after readiness flipped owes a full
       * pull this task has no path to start, and completing here would retire the job over it.
       */
      const assignedForms = await crudForms.selectLatestFormVersion(db, { user: activeJob.user });
      const owing = await formsOwingFullPull(
        db,
        (assignedForms || []).map((form) => form.formId),
      );
      if (needsFullGeometry || owing.size) {
        return;
      }
      /**
       * The job used to be deleted before the finish step ran, so a failed backend post left
       * `geometryIndexReady` at 0 with the job already gone and no run that would try again —
       * overlap validation stayed unavailable until a Reset. Retire the job only once the
       * finish step succeeds, and count the attempt otherwise so `MAX_ATTEMPT` still applies.
       */
      try {
        await completeDatapointSync(db, activeJob, { full: needsFullGeometry });
      } catch (err) {
        await crudJobs.updateJob(db, activeJob.id, {
          status: jobStatus.PENDING,
          attempt: activeJob.attempt + 1,
          info: 'Sync finished but the readiness update failed',
        });
        Sentry.captureException(err);
      }
      return;
    }

    // Process first incomplete form only (time-limited by OS)
    const queueRow = incompleteForms[0];
    const { formId } = queueRow;
    const startPage = queueRow.lastPage + 1;
    const formCache = new Map();
    let formComplete = false;
    let formHasErrors = false;
    // Resuming, so the form keeps the mode its pull started in (see `formsOwingFullPull`).
    const formFull = (await formsOwingFullPull(db, [formId], new Set([formId]))).has(formId);

    await fetchFormDatapointsPageByPage(
      formId,
      async (pageData, page, totalPage, total, complete, geometryTotal) => {
        formComplete = complete === true;
        await recordGeometryTotal(db, formId, geometryTotal);
        if (page === startPage) {
          await crudSyncQueue.upsertQueue(db, [
            {
              formId,
              totalPage,
              totalData: total,
            },
          ]);
        }
        let pageHasErrors = false;
        await pageData.reduce(async (prev, item) => {
          await prev;
          try {
            await downloadDatapointsJson(
              db,
              {
                url: item.url,
                formId: item.form_id,
                administrationId: item.administration_id,
                lastUpdated: item.last_updated,
                geometry: item.geometry,
                name: item.name,
                isComplete: complete === true,
              },
              session.id,
              formCache,
            );
          } catch (err) {
            pageHasErrors = true;
            formHasErrors = true;
            Sentry.captureException(err);
          }
        }, Promise.resolve());
        // Only advance page if all items succeeded
        if (!pageHasErrors) {
          await crudSyncQueue.updateLastPage(db, formId, page);
        }
      },
      startPage,
      100,
      formFull,
    );

    /**
     * One completion sweep per form, after its last page — not one per datapoint.
     * `isComplete` is true for every item on the final page, so running the sweep inside
     * the per-datapoint writer issued a full `UPDATE ... WHERE formId = ?` a hundred times
     * over, each in its own transaction (GEO-006, fixed 2026-09-23).
     */
    if (formComplete) {
      await markFormGeometryComplete(db, formId);
    }
    if (formFull && formComplete && !formHasErrors) {
      await markFormGeometryReady(db, formId);
    }

    formCache.clear();
  } catch (err) {
    Sentry.captureException(err);
  } finally {
    // APP-649: make the OS background tick the safety net for the WHOLE monitoring
    // pipeline, independent of the registration-sync job above (which returns early
    // in the steady state). The foreground path (SyncService) is the only other
    // place these run, so without this both stages stop the moment the app is
    // backgrounded or goes offline mid-batch. Each ~15-min tick advances whatever
    // is left; the pipeline is resumable + idempotent, so progress survives app
    // restarts and offline gaps. Each stage is isolated so one failing never fails
    // the task or blocks the other.
    // ponytail: Stage A re-pulls a form from scratch if a tick is killed mid-form
    //   (monitoring has no page cursor) — fine at a 15-min cadence; add a per-form
    //   resume cursor only if large forms prove too slow to finish in one tick.
    if (session?.token && allowed) {
      api.setToken(session.token);
      // Whole pipeline under the shared lock so a background tick never drains
      // the same rows as a foreground sync or a "Download now" running at the
      // same time (they would collide on temp files and double-count work).
      await runExclusive(async () => {
        // Stage A: monitoring datapoint JSON. Reached only when `allowed` (the
        // whole-sync Wi-Fi gate) holds; not additionally gated by the media setting.
        try {
          await syncMonitoringDatapoints(db, session.id);
        } catch (err) {
          Sentry.captureException(err);
        }
        // Stage B: photos/attachments. Automatic, so it honors both the Offline
        // data toggle and the Wi-Fi-only preference — media is the heavy part of a
        // sync, and the background net must not pull it behind the user's back or
        // over cellular. The manual "Download now" bypasses this gate.
        try {
          if (await autoMediaDownloadAllowed(db)) {
            await downloadDatapointMedia(db, session.id);
          }
        } catch (err) {
          Sentry.captureException(err);
        }
      });
    }
    await db.closeAsync();
  }
};

export const defineSyncDatapointBackgroundTask = () =>
  TaskManager.defineTask(SYNC_DATAPOINT_BACKGROUND_TASK_NAME, async () => {
    try {
      await syncDatapointsBackground();
      return BackgroundTask.BackgroundTaskResult.Success;
    } catch (err) {
      Sentry.captureException(err);
      return BackgroundTask.BackgroundTaskResult.Failed;
    }
  });

export const defineSyncFormSubmissionTask = () => {
  TaskManager.defineTask(SYNC_FORM_SUBMISSION_TASK_NAME, async () => {
    const db = await openDatabase();
    try {
      await syncFormSubmission(db);
      return BackgroundTask.BackgroundTaskResult.Success;
    } catch (err) {
      Sentry.captureMessage(
        `[${SYNC_FORM_SUBMISSION_TASK_NAME}] defineSyncFormSubmissionTask failed`,
      );
      Sentry.captureException(err);
      return BackgroundTask.BackgroundTaskResult.Failed;
    } finally {
      await db.closeAsync();
    }
  });
};

export default backgroundTask;
