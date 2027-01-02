import React from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import Icon from 'react-native-vector-icons/Ionicons';
import { UIState } from '../store';
import i18n from '../lib/i18n';
import useTheme from '../lib/theme';

const syncLabel = (trans, { online, syncing, pending, wifiBlocked }) => {
  if (!online) {
    return trans.offlineText;
  }
  if (syncing) {
    return trans.syncingText;
  }
  if (wifiBlocked) {
    return trans.wifiBlockedSyncText;
  }
  return pending > 0 ? `${trans.syncDataPointBtn} (${pending})` : trans.syncDataPointBtn;
};

/**
 * Floating sync button on Home (APP-585). Replaces the bottom Sync tab: a tab press
 * implies navigating away, but sync stays on Home. Behaviour is unchanged — the guards
 * (offline, in-progress) live here and Home's onPress reuses the existing sync path.
 * Purely presentational; Home passes all state in.
 */
const SyncButton = ({
  pending = 0,
  online = true,
  syncing = false,
  wifiBlocked = false,
  onPress = null,
  testID = 'home-sync-button',
}) => {
  const theme = useTheme();
  const activeLang = UIState.useState((s) => s.lang);
  const trans = i18n.text(activeLang);
  // wifiBlocked = online but on cellular with "Sync Wi-Fi only" on. Disabled, with a
  // distinct Wi-Fi icon and a message, so the user knows why sync is held (APP-649).
  const disabled = !online || syncing || wifiBlocked;
  const label = syncLabel(trans, { online, syncing, pending, wifiBlocked });

  const iconName = (() => {
    if (!online) {
      return 'cloud-offline-outline';
    }
    return wifiBlocked ? 'wifi-outline' : 'sync';
  })();

  return (
    <TouchableOpacity
      style={[
        styles.button,
        { backgroundColor: disabled ? theme.text.tertiary : theme.text.highlight },
      ]}
      onPress={disabled ? null : onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      accessibilityLabel={label}
      testID={testID}
    >
      {syncing ? (
        <ActivityIndicator color="#FFFFFF" testID="home-sync-spinner" />
      ) : (
        <Icon name={iconName} size={26} color="#FFFFFF" />
      )}
      {online && !syncing && !wifiBlocked && pending > 0 && (
        <View
          style={[styles.badge, { backgroundColor: '#FFFFFF', borderColor: theme.text.highlight }]}
        >
          <Text style={[styles.badgeText, { color: theme.text.highlight }]} numberOfLines={1}>
            {pending > 99 ? '99+' : pending}
          </Text>
        </View>
      )}
    </TouchableOpacity>
  );
};

const styles = StyleSheet.create({
  button: {
    position: 'absolute',
    right: 16,
    bottom: 16,
    width: 60,
    height: 60,
    borderRadius: 30,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 4,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.25,
    shadowRadius: 6,
  },
  badge: {
    position: 'absolute',
    top: -2,
    right: -2,
    minWidth: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 2,
    paddingHorizontal: 5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: {
    fontSize: 12,
    fontWeight: '700',
  },
});

export default SyncButton;
