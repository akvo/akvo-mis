// Dynamic Expo config layered on top of app.json.
// ponytail: cleartext HTTP is only ever needed for a local dev server (http://).
// Production builds point SERVER_URL at https://, so the plugin is not applied
// there and Android keeps its secure default (usesCleartextTraffic = false).
// @expo/env loads .env into process.env before this file is evaluated, so
// SERVER_URL here is the same value react-native-dotenv inlines into the app.
module.exports = ({ config }) => {
  const allowCleartext = (process.env.SERVER_URL || '').startsWith('http://');
  if (allowCleartext) {
    config.plugins = [
      ...(config.plugins || []),
      ['expo-build-properties', { android: { usesCleartextTraffic: true } }],
    ];
  }
  return config;
};
