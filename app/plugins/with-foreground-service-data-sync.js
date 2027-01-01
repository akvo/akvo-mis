const { withAndroidManifest, AndroidConfig } = require('@expo/config-plugins');

// react-native-background-actions declares its foreground service WITHOUT a
// foregroundServiceType. On targetSdk 34+ (this app targets 35) that crashes the
// moment the service starts. This plugin adds the dataSync type to the library's
// service and the matching permissions, so BackgroundService.start() works on
// Android 14/15. (The native library uses the 2-arg startForeground, which
// inherits the manifest-declared type.) Keep this in sync with the hand patch in
// android/app/src/main/AndroidManifest.xml used by local gradle builds that skip
// prebuild.
const SERVICE_NAME = 'com.asterinet.react.bgactions.RNBackgroundActionsTask';

const withForegroundServiceDataSync = (config) => {
  const withPermissions = AndroidConfig.Permissions.withPermissions(config, [
    'android.permission.FOREGROUND_SERVICE',
    'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
  ]);

  return withAndroidManifest(withPermissions, (cfg) => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(cfg.modResults);
    application.service = application.service || [];
    let service = application.service.find((s) => s.$?.['android:name'] === SERVICE_NAME);
    if (!service) {
      service = { $: { 'android:name': SERVICE_NAME } };
      application.service.push(service);
    }
    service.$['android:foregroundServiceType'] = 'dataSync';
    service.$['tools:node'] = 'merge';
    return cfg;
  });
};

module.exports = withForegroundServiceDataSync;
