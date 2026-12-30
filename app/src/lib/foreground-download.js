import BackgroundService from 'react-native-background-actions';
import * as Sentry from '@sentry/react-native';
import { downloadDatapointMedia, syncMonitoringDatapoints } from './sync-monitoring';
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

const notificationOptions = (trans) => ({
  taskName: 'AkvoMonitoringDownload',
  taskTitle: trans.offlineDataTitle,
  taskDesc: trans.offlineDownloadingText,
  taskIcon: { name: 'ic_launcher', type: 'mipmap' },
  color: '#1651b6',
  linkingURI: '',
});

const buildTask = (db, userId, trans) => async () => {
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

  // Stage B: photos/attachments — this is an AUTOMATIC download, so it honors
  // both the Offline data toggle and the Wi-Fi-only preference. (The manual
  // "Download now" in Settings calls downloadDatapointMedia directly and is not
  // gated, because the user asked for it explicitly.)
  if (await autoMediaDownloadAllowed(db)) {
    await downloadDatapointMedia(db, userId, (processed, total) =>
      setDesc(trans.offlineDownloadingPhotosText, processed, total),
    );
  }
};

/**
 * Starts the foreground-service download and resolves only when the whole pull
 * finishes (so a caller can keep its `syncing` flag true for the duration).
 * Guarded against concurrent runs. If the service cannot start (older Android,
 * blocked), the same work runs inline so the download still happens in the
 * foreground — just without surviving a backgrounding.
 */
export const runMonitoringDownload = async (db, userId) => {
  if (BackgroundService.isRunning()) {
    return;
  }
  const trans = i18n.text(UIState.getRawState().lang);
  const task = buildTask(db, userId, trans);

  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  // The library auto-calls stop() once this resolves; the finally both unblocks
  // `done` and clears the in-app progress regardless of how the task ended.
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
      resolveDone();
    }
  };

  try {
    await BackgroundService.start(wrapped, notificationOptions(trans));
    await done;
  } catch (startError) {
    Sentry.captureException(startError);
    await wrapped();
  }
};

export default runMonitoringDownload;
