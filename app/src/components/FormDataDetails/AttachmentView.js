import React, { useEffect, useState } from 'react';
import { View, Text, Alert, ActivityIndicator, Platform, ToastAndroid } from 'react-native';
import { Button } from '@rneui/themed';
import * as Linking from 'expo-linking';
import * as FileSystem from 'expo-file-system';
import * as IntentLauncher from 'expo-intent-launcher';
import * as Sentry from '@sentry/react-native';
import MIME_TYPES from '../../lib/mime_types';
import { isMissingMedia, resolveLocalMedia } from '../../lib/media-path';
import useTheme from '../../lib/theme';
import getStyles from './styles';

const AttachmentView = ({
  label,
  uri,
  index,
  onReattach = null,
  missingText = '',
  reattachLabel = '',
  openLabel = '',
  openFailedText = '',
  serverMissingText = '',
  isReattaching = false,
  processingLabel = '',
}) => {
  // Non-image files render no Image, so there is no onError signal — an
  // explicit existence check is the only way (one call per attachment).
  const theme = useTheme();
  const styles = getStyles(theme);
  const [fileMissing, setFileMissing] = useState(false);
  // Resolve a downloaded remote attachment to its local file so it opens OFFLINE;
  // a non-downloaded remote uri stays open-in-browser (APP-649).
  const [resolvedUri, setResolvedUri] = useState(uri);

  useEffect(() => {
    let active = true;
    resolveLocalMedia(uri)
      .then((resolved) => {
        if (!active) {
          return null;
        }
        setResolvedUri(resolved);
        if (!resolved?.startsWith('file://')) {
          setFileMissing(false);
          return null;
        }
        return FileSystem.getInfoAsync(resolved).then(({ exists }) => {
          if (active) {
            setFileMissing(!exists);
          }
        });
      })
      .catch(() => {
        if (active) {
          setFileMissing(true);
        }
      });
    return () => {
      active = false;
    };
  }, [uri]);

  const openFileManager = async () => {
    try {
      // Server-hosted file not downloaded: the browser downloads or displays it.
      if (!resolvedUri.startsWith('file://') || Platform.OS !== 'android') {
        await Linking.openURL(resolvedUri);
        return;
      }
      // A raw file:// uri cannot cross an app boundary on Android (API 24+) — it
      // raises FileUriExposedException. getContentUriAsync wraps it in a
      // FileProvider content:// uri, and the read-permission flag lets the
      // receiving app actually open it.
      const contentUri = await FileSystem.getContentUriAsync(resolvedUri);
      const extension = resolvedUri.split('/').pop().split('.').pop().toLowerCase();
      await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
        data: contentUri,
        flags: 1, // FLAG_GRANT_READ_URI_PERMISSION
        // Without an explicit type Android often resolves no activity at all,
        // even when a capable app is installed.
        type: MIME_TYPES[extension] || 'application/octet-stream',
      });
    } catch (error) {
      // Thrown when no installed app can handle the type — a dead end for the user
      // either way, so say so instead of failing silently.
      Sentry.captureMessage(`[AttachmentView] no handler for attachment: ${resolvedUri}`);
      Sentry.captureException(error);
      if (Platform.OS === 'android') {
        ToastAndroid.show(openFailedText, ToastAndroid.LONG);
      } else {
        Alert.alert(openFailedText);
      }
    }
  };

  // 404/410 from the server (APP-649): the file is gone — show a plain note.
  const isServerMissing = isMissingMedia(uri);

  let content = isServerMissing ? (
    <Text style={styles.missingText} testID={`attachment-server-missing-${index}`}>
      {serverMissingText}
    </Text>
  ) : (
    <View style={{ width: '100%' }}>
      <Text
        testID={`text-answer-${index}`}
        style={{ color: theme.buttonGhost.color, textDecorationLine: 'underline' }}
      >
        {resolvedUri.split('/').pop()}
      </Text>
      <Button
        title={openLabel}
        onPress={openFileManager}
        testID={`open-file-button-${index}`}
        buttonStyle={{ width: '100%', backgroundColor: theme.buttonPrimary.bg, marginTop: 8 }}
      />
    </View>
  );
  if (!isServerMissing && fileMissing) {
    content = (
      <View>
        <Text style={styles.missingText} testID={`attachment-missing-${index}`}>
          {missingText}
        </Text>
        {!!onReattach && !!uri?.startsWith('file://') && (
          <Button
            title={reattachLabel}
            onPress={onReattach}
            testID={`attachment-reattach-${index}`}
          />
        )}
      </View>
    );
  }
  if (isReattaching) {
    content = (
      <View style={styles.processingContainer} testID={`attachment-processing-${index}`}>
        <ActivityIndicator size="small" color="dodgerblue" />
        <Text style={styles.processingText}>{processingLabel}</Text>
      </View>
    );
  }

  return (
    <View style={styles.listItem}>
      <View style={styles.listItemContent}>
        <Text style={styles.listItemTitle} testID={`text-question-${index}`}>
          {label}
        </Text>
        {content}
      </View>
    </View>
  );
};

export default AttachmentView;
