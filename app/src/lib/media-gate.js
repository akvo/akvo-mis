import * as Network from 'expo-network';
import { crudConfig } from '../database/crud';

/**
 * Whether the current connection satisfies the Wi-Fi-only preference. Off → any
 * connection passes; on → only Wi-Fi. The single home for the rule, shared by the
 * automatic gate below and the manual "Download now" (OfflineData), and usable as
 * a mid-drain `shouldContinue` check so a download that slips onto cellular stops.
 */
export const isWifiAllowed = async (syncWifiOnly) => {
  if (!syncWifiOnly) {
    return true;
  }
  const { type } = await Network.getNetworkStateAsync();
  return type === Network.NetworkStateType.WIFI;
};

/**
 * Whether ANY sync stage (upload, datapoint download, monitoring pull, media) is
 * allowed to run right now under the user's "Sync Wi-Fi only" setting. Off → any
 * connection; on → Wi-Fi only. The single gate for the WHOLE pipeline (APP-649
 * whole-sync gate): every sync entry point checks this, so "Sync Wi-Fi only" means
 * what its label says — on cellular nothing syncs, not just uploads and media.
 */
export const syncAllowedNow = async (db) => {
  const cfg = await crudConfig.getConfig(db);
  return isWifiAllowed(cfg?.syncWifiOnly);
};

/**
 * Whether an AUTOMATIC offline-media download (the foreground service after a
 * sync, and the background task's periodic drain) is allowed to run right now.
 *
 * It honors two user preferences:
 *  - `downloadMediaOnSync`: the Offline data toggle. 0 means the user deferred
 *    media, so automatic downloads must not run (a missing/undefined column is
 *    treated as on, for pre-migration devices).
 *  - `syncWifiOnly`: the Wi-Fi-only preference. When on, media (the heavy part
 *    of a sync — potentially the whole photo collection) must not download over
 *    cellular, matching how the upload phase already respects this setting.
 *
 * The manual "Download now" button bypasses this and calls
 * downloadDatapointMedia directly: an explicit user action overrides both
 * preferences.
 */
export const autoMediaDownloadAllowed = async (db) => {
  const cfg = await crudConfig.getConfig(db);
  if (cfg?.downloadMediaOnSync === 0) {
    return false;
  }
  return isWifiAllowed(cfg?.syncWifiOnly);
};

export default autoMediaDownloadAllowed;
