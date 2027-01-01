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

const notificationOptions = (trans) => ({
  taskName: 'AkvoMonitoringDownload',
  taskTitle: trans.offlineDataTitle,
  taskDesc: trans.offlineDownloadingText,
  taskIcon: { name: 'ic_launcher', type: 'mipmap' },
  color: '#1651b6',
  linkingURI: '',
});

const buildTask = (db, userId, trans, onStageADone) => async () => {
  // One notification, two very differently-scaled stages (datapoints of the
  // current form vs photos). Showing a percentage keeps the figure meaningful
  // and comparable across both, instead of a raw count whose denominator keeps
  // changing — a Stage-A "946/21" used to read as an inverted fraction.
  // Only push the notification when the visible text actually changes. Stage A
  // fires a progress callback per datapoint (hundreds per form); without this
  // the service re-notifies many times a second for the same "… 42%" string,
  // burning CPU for no visible change.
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
  // "Download now" is already draining, join it instead of starting a second
  // pass over the same rows (design review #3).
  await runExclusive(async () => {
    // Stage A: monitoring datapoint JSON.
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

    // Stage A done (the data the sync sequence waits for). Clear its in-app
    // progress and release the caller so the Sync button frees up — Stage B
    // (photos, potentially hundreds of MB) keeps running in THIS service without
    // blocking new uploads (#6). Notification still shows the photo progress.
    DatapointSyncState.update((s) => {
      s.syncingFormId = null;
      s.formProgress = {};
    });
    if (onStageADone) {
      onStageADone();
    }

    // Stage B: photos/attachments — this is an AUTOMATIC download, so it honors
    // both the Offline data toggle and the Wi-Fi-only preference. (The manual
    // "Download now" in Settings calls downloadDatapointMedia directly and is not
    // gated, because the user asked for it explicitly.)
    if (await autoMediaDownloadAllowed(db)) {
      await downloadDatapointMedia(db, userId, (processed, total) =>
        setDesc(trans.offlineDownloadingPhotosText, processed, total),
      );
    }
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
export const runMonitoringDownload = async (db, userId) => {
  if (BackgroundService.isRunning()) {
    return;
  }
  const trans = i18n.text(UIState.getRawState().lang);

  // Two signals: `stageADone` unblocks the caller (after Stage A); `done` marks
  // the WHOLE task finished (after Stage B) and tears the watchdog down.
  let resolveStageA;
  const stageADone = new Promise((resolve) => {
    resolveStageA = resolve;
  });
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const task = buildTask(db, userId, trans, resolveStageA);

  // The library auto-calls stop() once this resolves; the finally clears the
  // in-app progress and frees both waiters regardless of how the task ended
  // (resolveStageA is a backstop in case the task threw before signalling).
  const wrapped = async () => {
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

  try {
    await BackgroundService.start(wrapped, notificationOptions(trans));
    // Watchdog: the resolves above never run if Android kills the service, the
    // user swipes the notification away, or BackgroundService.stop() is called
    // elsewhere (e.g. logout). Without this, `await stageADone` could hang forever
    // and keep the caller's `syncing` flag set until the app restarts. Resolve
    // both as soon as the service is gone; the resolves are idempotent. It guards
    // Stage B too, so tear it down on `done` (whole task), not on Stage A.
    const watchdog = setInterval(() => {
      if (!BackgroundService.isRunning()) {
        resolveStageA();
        resolveDone();
      }
    }, WATCHDOG_INTERVAL_MS);
    done.finally(() => clearInterval(watchdog));
    // Return after Stage A: Stage B photos keep draining in the background service.
    await stageADone;
  } catch (startError) {
    Sentry.captureException(startError);
    // No service to survive backgrounding — run both stages inline and await them.
    await wrapped();
  }
};

export default runMonitoringDownload;
