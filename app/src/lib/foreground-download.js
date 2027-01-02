import BackgroundService from 'react-native-background-actions';
import * as Sentry from '@sentry/react-native';
import { downloadDatapointMedia, runExclusive, syncMonitoringDatapoints } from './sync-monitoring';
import { autoMediaDownloadAllowed } from './media-gate';
import { DatapointSyncState, UIState } from '../store';
import i18n from './i18n';

/**
 * Runs the monitoring pull (Stage A) + offline media (Stage B) inside an Android
 * foreground service, so the download KEEPS RUNNING after the user backgrounds the
 * app (presses Home). This is the one mechanism that survives backgrounding:
 * expo-background-task only fires on the OS's deferred ~15-min schedule and cannot
 * continue an in-flight download, while a foreground service (persistent
 * notification) holds the process alive until the work finishes.
 *
 * The notification type is declared as `dataSync` in the manifest (see
 * plugins/with-foreground-service-data-sync.js); the native library calls the
 * 2-arg startForeground, which inherits that type on Android 14+.
 *
 * Progress is mirrored to both the notification and DatapointSyncState (the in-app
 * card progress), so the two stay in step whether the app is foreground or not.
 */

// How often the watchdog checks whether the service is still alive. The service
// survives backgrounding, so this only needs to be responsive enough that a
// killed/stopped service unblocks the caller within a few seconds.
const WATCHDOG_INTERVAL_MS = 5000;

// A resolvable promise pair: { promise, resolve }. The resolves are idempotent.
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const notificationOptions = (trans) => ({
  taskName: 'AkvoMonitoringDownload',
  taskTitle: trans.offlineDataTitle,
  taskDesc: trans.offlineDownloadingText,
  taskIcon: { name: 'ic_launcher', type: 'mipmap' },
  color: '#1651b6',
  linkingURI: '',
});

// Stage A: pull monitoring answer data, mirroring per-form progress to both the
// notification and the in-app card. Clears the in-app progress when done (that is
// the data the sync sequence waits for; Stage B photos keep running after).
const runStageA = async (db, userId, trans, setDesc) => {
  DatapointSyncState.update((s) => {
    s.syncingFormId = null;
    s.formProgress = {};
  });
  await syncMonitoringDatapoints(db, userId, {
    onFormStart: (formId) => {
      DatapointSyncState.update((s) => {
        s.syncingFormId = formId;
        if (!s.formProgress[formId]) {
          s.formProgress[formId] = { total: 0, processed: 0 };
        }
      });
    },
    onFormProgress: (formId, processed, total, formName) => {
      DatapointSyncState.update((s) => {
        s.formProgress[formId] = { total, processed };
      });
      const label = `${trans.offlineSyncingDataText} ${formName || ''}`.trim();
      setDesc(label, processed, total);
    },
  });
  DatapointSyncState.update((s) => {
    s.syncingFormId = null;
    s.formProgress = {};
  });
};

// Stage B: photos/attachments. AUTOMATIC here, so it honors both the Offline data
// toggle and the Wi-Fi-only preference (the manual "Download now" in Settings
// calls downloadDatapointMedia directly and is not gated).
const runStageB = async (db, userId, trans, setDesc) => {
  if (await autoMediaDownloadAllowed(db)) {
    await downloadDatapointMedia(db, userId, (processed, total) =>
      setDesc(trans.offlineDownloadingPhotosText, processed, total),
    );
  }
};

const buildTask = (db, userId, trans, onStageADone) => async () => {
  // One notification, two very differently-scaled stages (datapoints vs photos),
  // so show a percentage. Only push when the visible text changes: Stage A fires
  // a callback per datapoint (hundreds/form) and without this the service would
  // re-notify many times a second for the same "… 42%" string.
  let lastDesc = null;
  const setDesc = (label, processed, total) => {
    const pct = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 0;
    const desc = `${label} ${pct}%`;
    if (desc === lastDesc) {
      return;
    }
    lastDesc = desc;
    BackgroundService.updateNotification({ taskDesc: desc }).catch(() => {});
  };

  // Whole pipeline under the shared lock: if the OS background task or a manual
  // "Download now" is already draining, join it instead of starting a second pass
  // over the same rows (design review #3). Release the caller after Stage A so the
  // Sync button frees up while Stage B (photos) keeps running in this service (#6).
  await runExclusive(async () => {
    await runStageA(db, userId, trans, setDesc);
    if (onStageADone) {
      onStageADone();
    }
    await runStageB(db, userId, trans, setDesc);
  });
};

/**
 * Starts the foreground-service download and resolves as soon as STAGE A (the
 * monitoring answer data) finishes — not the whole pull. Stage B (photos) keeps
 * running inside the same service afterwards, so the caller's `syncing` flag
 * drops and the Sync button frees up for new uploads while photos download (#6).
 * Guarded against concurrent runs. If the service cannot start (older Android,
 * blocked), the same work runs inline so the download still happens in the
 * foreground — just without surviving a backgrounding.
 */
// Wrap the task so the library's auto-stop always frees both waiters and clears
// in-app progress, however the task ended (resolveStageA is a backstop in case
// the task threw before signalling Stage A).
const runGuarded = (task, resolveStageA, resolveDone) => async () => {
  try {
    await task();
  } catch (error) {
    Sentry.captureException(error);
  } finally {
    DatapointSyncState.update((s) => {
      s.syncingFormId = null;
      s.formProgress = {};
    });
    resolveStageA();
    resolveDone();
  }
};

export const runMonitoringDownload = async (db, userId) => {
  if (BackgroundService.isRunning()) {
    return;
  }
  const trans = i18n.text(UIState.getRawState().lang);
  // `stageA` unblocks the caller (after Stage A); `whole` marks the whole task
  // finished (after Stage B) and tears the watchdog down.
  const stageA = deferred();
  const whole = deferred();
  const task = buildTask(db, userId, trans, stageA.resolve);
  const wrapped = runGuarded(task, stageA.resolve, whole.resolve);

  try {
    await BackgroundService.start(wrapped, notificationOptions(trans));
    // Watchdog: the resolves never run if Android kills the service, the user
    // swipes the notification away, or stop() is called elsewhere (e.g. logout).
    // Without this, `await stageA.promise` could hang forever and keep the
    // caller's `syncing` flag set. Resolve both once the service is gone; guards
    // Stage B too, so tear down on `whole` (the whole task), not Stage A.
    const watchdog = setInterval(() => {
      if (!BackgroundService.isRunning()) {
        stageA.resolve();
        whole.resolve();
      }
    }, WATCHDOG_INTERVAL_MS);
    whole.promise.finally(() => clearInterval(watchdog));
    // Return after Stage A: Stage B photos keep draining in the background service.
    await stageA.promise;
  } catch (startError) {
    Sentry.captureException(startError);
    // No service to survive backgrounding — run both stages inline and await them.
    await wrapped();
  }
};

export default runMonitoringDownload;
