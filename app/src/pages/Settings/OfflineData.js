import React, { useCallback, useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import * as Sentry from '@sentry/react-native';
import * as Network from 'expo-network';
import { useSQLiteContext } from 'expo-sqlite';
import { BaseLayout, MessageNote, SettingRow, SettingSection } from '../../components';
import { UIState, UserState, BuildParamsState } from '../../store';
import { i18n } from '../../lib';
import useTheme from '../../lib/theme';
import { crudConfig } from '../../database/crud';
import { countMedia, downloadDatapointMedia } from '../../lib/sync-monitoring';

// APP-649 — Offline data. Hosts the "download media while syncing" toggle and an
// on-demand "Download now" so a collector can pull answer data in the field and
// fetch the heavy photos/attachments later (e.g. back on Wi-Fi).
const OfflineData = () => {
  const activeLang = UIState.useState((s) => s.lang);
  const isOnline = UIState.useState((s) => s.online);
  const trans = i18n.text(activeLang);
  const theme = useTheme();
  const db = useSQLiteContext();
  const userId = UserState.useState((s) => s.id);
  const syncWifiOnly = UserState.useState((s) => s.syncWifiOnly);
  const downloadMediaOnSync = BuildParamsState.useState((s) => s.downloadMediaOnSync);

  const [counts, setCounts] = useState({ pending: 0, missing: 0 });
  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState({
    processed: 0,
    total: 0,
    downloaded: 0,
    missing: 0,
    failed: 0,
  });
  const [ran, setRan] = useState(false);
  const [wifiBlocked, setWifiBlocked] = useState(false);

  const refreshCounts = useCallback(async () => {
    try {
      setCounts(await countMedia(db, userId));
    } catch (err) {
      Sentry.captureException(err);
    }
  }, [db, userId]);

  useEffect(() => {
    refreshCounts();
  }, [refreshCounts]);

  const handleToggle = async (value) => {
    const tinyIntVal = value ? 1 : 0;
    BuildParamsState.update((s) => {
      s.downloadMediaOnSync = tinyIntVal;
    });
    try {
      await crudConfig.updateConfig(db, { downloadMediaOnSync: tinyIntVal });
    } catch (err) {
      Sentry.captureException(err);
    }
  };

  const handleDownloadNow = async () => {
    if (downloading || !counts.pending || !isOnline) {
      return;
    }
    // D-3: an explicit download still honours Sync Wi-Fi — block on cellular.
    if (syncWifiOnly) {
      try {
        const { type } = await Network.getNetworkStateAsync();
        if (type !== Network.NetworkStateType.WIFI) {
          setWifiBlocked(true);
          return;
        }
      } catch (err) {
        Sentry.captureException(err);
      }
    }
    setWifiBlocked(false);
    setDownloading(true);
    setRan(true);
    setProgress({ processed: 0, total: counts.pending, downloaded: 0, missing: 0, failed: 0 });
    try {
      await downloadDatapointMedia(db, userId, (processed, total, stats) => {
        setProgress({ processed, total, ...stats });
      });
    } catch (err) {
      Sentry.captureException(err);
    } finally {
      setDownloading(false);
      await refreshCounts();
    }
  };

  const hasPending = counts.pending > 0;
  const barPct = progress.total ? Math.round((progress.processed / progress.total) * 100) : 0;
  const showResult = !downloading && ran;
  // Offline: nothing can be fetched, so the button is dead — disable it and say why.
  const buttonDisabled = downloading || !hasPending || !isOnline;
  // "12 downloaded · 24 not on server · 3 failed" — drop the zero parts.
  const resultLine = [
    `${progress.downloaded} ${trans.offlineDownloadedLabel}`,
    progress.missing ? `${progress.missing} ${trans.offlineMissingLabel}` : null,
    progress.failed ? `${progress.failed} ${trans.offlineFailedLabel}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <BaseLayout title={trans.offlineDataTitle} rightComponent={false}>
      <BaseLayout.Content>
        <ScrollView contentContainerStyle={styles.content}>
          <SettingSection title={trans.offlineDataTitle} testID="offline-data-section">
            <SettingRow
              label={trans.offlineMediaSyncLabel}
              description={trans.offlineMediaSyncDesc}
              control="toggle"
              value={downloadMediaOnSync === 1}
              onValueChange={handleToggle}
              testID="offline-media-sync-toggle"
              switchTestID="offline-media-sync-switch"
            />
          </SettingSection>

          <View style={styles.card}>
            <Text style={[styles.pending, { color: theme.text.primary }]} testID="offline-pending">
              {hasPending
                ? `${counts.pending} ${trans.offlineMediaPendingText}`
                : trans.offlineMediaAllDownloaded}
            </Text>

            {counts.missing > 0 && (
              <Text
                style={[styles.progressText, { color: theme.icon.secondary }]}
                testID="offline-missing"
              >
                {`${counts.missing} ${trans.offlineMediaMissingText}`}
              </Text>
            )}

            {downloading && (
              <View style={styles.progressWrap}>
                <View style={[styles.track, { backgroundColor: theme.border.divider }]}>
                  <View
                    style={[
                      styles.fill,
                      { width: `${barPct}%`, backgroundColor: theme.buttonPrimary.bg },
                    ]}
                  />
                </View>
                <Text style={[styles.progressText, { color: theme.icon.secondary }]}>
                  {`${progress.downloaded} ${trans.offlineDownloadedLabel}`}
                </Text>
              </View>
            )}

            {showResult && (
              <Text
                style={[styles.progressText, { color: theme.icon.secondary }]}
                testID="offline-result"
              >
                {resultLine}
              </Text>
            )}

            {!isOnline && hasPending && (
              <Text
                style={[styles.progressText, { color: theme.icon.secondary }]}
                testID="offline-offline-hint"
              >
                {trans.offlineText}
              </Text>
            )}

            {wifiBlocked && (
              <Text style={[styles.wifi, { color: theme.text.danger || theme.text.primary }]}>
                {trans.offlineWifiBlockedText}
              </Text>
            )}

            <TouchableOpacity
              style={[
                styles.button,
                { backgroundColor: theme.buttonPrimary.bg, opacity: buttonDisabled ? 0.4 : 1 },
              ]}
              onPress={handleDownloadNow}
              disabled={buttonDisabled}
              testID="offline-download-now"
              accessibilityRole="button"
            >
              <Text style={[styles.buttonText, { color: theme.buttonPrimary.text }]}>
                {downloading ? trans.offlineDownloadingText : trans.offlineDownloadNow}
              </Text>
            </TouchableOpacity>
          </View>

          <View style={styles.note}>
            <MessageNote lines={[trans.offlineDataNote]} testID="offline-data-note" />
          </View>
        </ScrollView>
      </BaseLayout.Content>
    </BaseLayout>
  );
};

const styles = StyleSheet.create({
  content: {
    paddingTop: 8,
    paddingBottom: 16,
  },
  card: {
    paddingHorizontal: 16,
    paddingVertical: 16,
    gap: 12,
  },
  pending: {
    fontSize: 16,
    fontWeight: '500',
  },
  progressWrap: {
    gap: 6,
  },
  track: {
    height: 8,
    borderRadius: 4,
    overflow: 'hidden',
  },
  fill: {
    height: 8,
    borderRadius: 4,
  },
  progressText: {
    fontSize: 13,
  },
  wifi: {
    fontSize: 13,
  },
  button: {
    minHeight: 48,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  buttonText: {
    fontSize: 16,
    fontWeight: '600',
  },
  note: {
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
});

export default OfflineData;
