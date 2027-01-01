import React, { useCallback, useState } from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import * as Sentry from '@sentry/react-native';
import { useSQLiteContext } from 'expo-sqlite';
import { BaseLayout, MessageNote, SettingRow, SettingSection } from '../../components';
import { UIState, UserState, BuildParamsState } from '../../store';
import { i18n } from '../../lib';
import useTheme from '../../lib/theme';
import { isWifiAllowed } from '../../lib/media-gate';
import { crudConfig, crudUsers } from '../../database/crud';
import { countMedia, downloadDatapointMedia, runExclusive } from '../../lib/sync-monitoring';

// APP-649 — Offline data. Hosts the "download media while syncing" toggle and an
// on-demand "Download now" so a collector can pull answer data in the field and
// fetch the heavy photos/attachments later (e.g. back on Wi-Fi).

// Logic lives in module functions so its branches do not count toward the
// screen component's size/complexity budget.

const loadOfflineCounts = async (db, userId) => {
  const [media, activeUser] = await Promise.all([
    countMedia(db, userId),
    crudUsers.getActiveUser(db),
  ]);
  // hasSynced: lastSyncedAt is set on the first successful sync (Home.js), so a
  // fresh login reads null here — used to pick the "nothing synced yet" state.
  return { counts: media, hasSynced: Boolean(activeUser?.lastSyncedAt) };
};

const saveMediaToggle = async (db, value) => {
  const tinyIntVal = value ? 1 : 0;
  const prev = BuildParamsState.getRawState().downloadMediaOnSync;
  // Optimistic UI for a snappy switch...
  BuildParamsState.update((s) => {
    s.downloadMediaOnSync = tinyIntVal;
  });
  try {
    await crudConfig.updateConfig(db, { downloadMediaOnSync: tinyIntVal });
  } catch (err) {
    // ...but the sync gate reads this value from the DB, not state. If the write
    // fails the two diverge — the toggle shows OFF while a sync still auto-downloads
    // (stale DB ON). Revert so the UI never promises a deferral the gate won't honor.
    BuildParamsState.update((s) => {
      s.downloadMediaOnSync = prev;
    });
    Sentry.captureException(err);
  }
};

const runManualDownload = async (ctx) => {
  const { db, userId, syncWifiOnly, counts, downloading, isOnline } = ctx;
  const { setWifiBlocked, setDownloading, setRan, setProgress, refreshCounts } = ctx;
  if (downloading || !counts.pending || !isOnline) {
    return;
  }
  // D-3: an explicit download still honours Sync Wi-Fi — block on cellular.
  try {
    if (!(await isWifiAllowed(syncWifiOnly))) {
      setWifiBlocked(true);
      return;
    }
  } catch (err) {
    Sentry.captureException(err);
  }
  setWifiBlocked(false);
  setDownloading(true);
  setRan(true);
  // total seeded at 0, not counts.pending: downloadDatapointMedia reports progress
  // over ROWS (countRemoteMediaRows) while counts.pending counts media ANSWERS —
  // seeding the answer count made the bar jump on the first callback.
  setProgress({ processed: 0, total: 0, downloaded: 0, missing: 0, failed: 0 });
  try {
    // Through the shared lock so this manual drain never overlaps an automatic
    // sync on the same rows/temp files. shouldContinue re-checks Wi-Fi per row: a
    // long drain that slips onto cellular stops instead of burning mobile data (#11).
    await runExclusive(() =>
      downloadDatapointMedia(
        db,
        userId,
        (processed, total, stats) => {
          setProgress({ processed, total, ...stats });
        },
        () => isWifiAllowed(syncWifiOnly),
      ),
    );
  } catch (err) {
    Sentry.captureException(err);
  } finally {
    setDownloading(false);
    await refreshCounts();
  }
};

// Three states, not two: "N to download", "all downloaded", and — before the
// first sync — "nothing synced yet". Null hasSynced = still loading (blank).
const statusTextFor = (trans, counts, hasSynced) => {
  if (counts.pending > 0) {
    return `${counts.pending} ${trans.offlineMediaPendingText}`;
  }
  if (hasSynced) {
    return trans.offlineMediaAllDownloaded;
  }
  if (hasSynced === false) {
    return trans.offlineMediaNoSync;
  }
  return '';
};

// Disable and explain "Download now" before the press — not only after runManualDownload's
// gate — so it never looks tappable while Sync Wi-Fi holds it on a non-Wi-Fi link.
const networkBlocks = (syncWifiOnly, isOnline, networkType) =>
  !!syncWifiOnly && isOnline && !!networkType && networkType !== 'WIFI';

// "12 downloaded · 24 not on server · 3 failed" — drop the zero parts.
const resultLineFor = (trans, progress) =>
  [
    `${progress.downloaded} ${trans.offlineDownloadedLabel}`,
    progress.missing ? `${progress.missing} ${trans.offlineMissingLabel}` : null,
    progress.failed ? `${progress.failed} ${trans.offlineFailedLabel}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

const ToggleSection = ({ trans, enabled, onToggle }) => (
  <SettingSection title={trans.offlineDataTitle} testID="offline-data-section">
    <SettingRow
      label={trans.offlineMediaSyncLabel}
      description={trans.offlineMediaSyncDesc}
      control="toggle"
      value={enabled}
      onValueChange={onToggle}
      testID="offline-media-sync-toggle"
      switchTestID="offline-media-sync-switch"
    />
  </SettingSection>
);

const ProgressSection = ({ theme, progress, trans }) => {
  const barPct = progress.total ? Math.round((progress.processed / progress.total) * 100) : 0;
  return (
    <View style={styles.progressWrap}>
      <View style={[styles.track, { backgroundColor: theme.border.divider }]}>
        <View
          style={[styles.fill, { width: `${barPct}%`, backgroundColor: theme.buttonPrimary.bg }]}
        />
      </View>
      <Text style={[styles.progressText, { color: theme.icon.secondary }]}>
        {`${progress.downloaded} ${trans.offlineDownloadedLabel}`}
      </Text>
    </View>
  );
};

const DownloadButton = ({ theme, trans, downloading, disabled, onPress }) => (
  <TouchableOpacity
    style={[
      styles.button,
      { backgroundColor: theme.buttonPrimary.bg, opacity: disabled ? 0.4 : 1 },
    ]}
    onPress={onPress}
    disabled={disabled}
    testID="offline-download-now"
    accessibilityRole="button"
  >
    <Text style={[styles.buttonText, { color: theme.buttonPrimary.text }]}>
      {downloading ? trans.offlineDownloadingText : trans.offlineDownloadNow}
    </Text>
  </TouchableOpacity>
);

const StatusMessages = (props) => {
  const { theme, trans, counts, showResult, resultLine, isOnline, hasPending, wifiBlocked } = props;
  return (
    <>
      {counts.missing > 0 && (
        <Text
          style={[styles.progressText, { color: theme.icon.secondary }]}
          testID="offline-missing"
        >
          {`${counts.missing} ${trans.offlineMediaMissingText}`}
        </Text>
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
    </>
  );
};

const StatusCard = (props) => {
  const { theme, trans, statusText, counts, downloading, progress } = props;
  const { showResult, resultLine, isOnline, hasPending, wifiBlocked, buttonDisabled, onDownload } =
    props;
  return (
    <View style={styles.card}>
      <Text style={[styles.pending, { color: theme.text.primary }]} testID="offline-pending">
        {statusText}
      </Text>
      {downloading && <ProgressSection theme={theme} progress={progress} trans={trans} />}
      <StatusMessages
        theme={theme}
        trans={trans}
        counts={counts}
        showResult={showResult}
        resultLine={resultLine}
        isOnline={isOnline}
        hasPending={hasPending}
        wifiBlocked={wifiBlocked}
      />
      <DownloadButton
        theme={theme}
        trans={trans}
        downloading={downloading}
        disabled={buttonDisabled}
        onPress={onDownload}
      />
    </View>
  );
};

// State + data logic for the screen. Extracted so the component stays a thin
// view and neither function exceeds the size/complexity budget.
const useOfflineData = (db, userId, syncWifiOnly, isOnline) => {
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
  const [hasSynced, setHasSynced] = useState(null);

  const refreshCounts = useCallback(async () => {
    try {
      const { counts: media, hasSynced: synced } = await loadOfflineCounts(db, userId);
      setCounts(media);
      setHasSynced(synced);
    } catch (err) {
      Sentry.captureException(err);
    }
  }, [db, userId]);

  // Re-tally on every focus, not just first mount: a background/foreground sync
  // downloads media while this screen is away, so returning must reflect disk.
  useFocusEffect(
    useCallback(() => {
      refreshCounts();
    }, [refreshCounts]),
  );

  const handleDownloadNow = () =>
    runManualDownload({
      db,
      userId,
      syncWifiOnly,
      counts,
      downloading,
      isOnline,
      setWifiBlocked,
      setDownloading,
      setRan,
      setProgress,
      refreshCounts,
    });

  return { counts, downloading, progress, ran, wifiBlocked, hasSynced, handleDownloadNow };
};

const OfflineData = () => {
  const activeLang = UIState.useState((s) => s.lang);
  const isOnline = UIState.useState((s) => s.online);
  const networkType = UIState.useState((s) => s.networkType);
  const trans = i18n.text(activeLang);
  const theme = useTheme();
  const db = useSQLiteContext();
  const userId = UserState.useState((s) => s.id);
  const syncWifiOnly = UserState.useState((s) => s.syncWifiOnly);
  const downloadMediaOnSync = BuildParamsState.useState((s) => s.downloadMediaOnSync);
  const { counts, downloading, progress, ran, wifiBlocked, hasSynced, handleDownloadNow } =
    useOfflineData(db, userId, syncWifiOnly, isOnline);
  const hasPending = counts.pending > 0;
  const networkBlocked = networkBlocks(syncWifiOnly, isOnline, networkType);
  return (
    <BaseLayout title={trans.offlineDataTitle} rightComponent={false}>
      <BaseLayout.Content>
        <ScrollView contentContainerStyle={styles.content}>
          <ToggleSection
            trans={trans}
            enabled={downloadMediaOnSync === 1}
            onToggle={(value) => saveMediaToggle(db, value)}
          />
          <StatusCard
            theme={theme}
            trans={trans}
            statusText={statusTextFor(trans, counts, hasSynced)}
            counts={counts}
            downloading={downloading}
            progress={progress}
            showResult={!downloading && ran}
            resultLine={resultLineFor(trans, progress)}
            isOnline={isOnline}
            hasPending={hasPending}
            wifiBlocked={wifiBlocked || networkBlocked}
            buttonDisabled={downloading || !hasPending || !isOnline || networkBlocked}
            onDownload={handleDownloadNow}
          />
          <View style={styles.note}>
            <MessageNote
              lines={[downloadMediaOnSync === 1 ? trans.offlineDataNoteOn : trans.offlineDataNote]}
              testID="offline-data-note"
            />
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
