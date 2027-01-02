import React, { useState, useEffect } from 'react';
import { View, Text, ActivityIndicator } from 'react-native';
import { Image, Button } from '@rneui/themed';
import { api } from '../../lib';
import { isMissingMedia, isRemoteMedia, resolveLocalMedia } from '../../lib/media-path';
import useTheme from '../../lib/theme';
import getStyles from './styles';

/** Local, data: and absolute uris load as they are; a server path gets the API host. */
export const toImageURL = (uri) => {
  if (!uri || uri.includes('file://') || uri.startsWith('http') || uri.startsWith('data:image')) {
    return uri;
  }
  // get base path from http://example.com/api/v2/any/ to http://example.com
  const baseURL = api.getConfig().baseURL?.replace(/\/api\/v\d+\/.*$/, '');
  return `${baseURL}${uri}`;
};

const ImageView = ({
  label,
  uri,
  textTestID,
  imageTestID,
  onRetake = null,
  onPickGallery = null,
  missingText = '',
  retakeLabel = '',
  galleryLabel = '',
  loadFailedText = '',
  tryAgainLabel = '',
  serverMissingText = '',
  isRetaking = false,
  processingLabel = '',
}) => {
  // No upfront file check: the Image load itself reports a dead file:// path
  // via onError, so missing files cost no extra I/O.
  //
  // Remember *which* uri failed rather than a boolean. Picking a replacement
  // photo changes `uri`, so the comparison below goes false on its own — the
  // preview appears without this component having to be remounted and without
  // an effect to reset the flag.
  const theme = useTheme();
  const styles = getStyles(theme);
  const [failedUri, setFailedUri] = useState(null);
  // Bumping this remounts the Image, which is what makes "Try again" re-request it
  const [reloadKey, setReloadKey] = useState(0);
  // A downloaded photo lives at a deterministic local path. Resolve the answer to
  // that file when it exists so it renders OFFLINE even if the stored answer
  // still holds the remote http URL (APP-649). A remote uri starts unresolved so
  // we never flash a doomed network request while offline; a local uri renders at
  // once, keeping behaviour (and the existing tests) unchanged.
  const [resolvedUri, setResolvedUri] = useState(() => (isRemoteMedia(uri) ? null : uri));
  const [resolving, setResolving] = useState(() => isRemoteMedia(uri));

  useEffect(() => {
    let active = true;
    if (!isRemoteMedia(uri)) {
      setResolvedUri(uri);
      setResolving(false);
      return () => {
        active = false;
      };
    }
    setResolving(true);
    resolveLocalMedia(uri)
      .then((resolved) => {
        if (active) {
          setResolvedUri(resolved);
          setResolving(false);
        }
      })
      .catch(() => {
        if (active) {
          setResolvedUri(uri);
          setResolving(false);
        }
      });
    return () => {
      active = false;
    };
  }, [uri]);

  const imageURL = toImageURL(resolvedUri);
  // Repair only makes sense for an answer that is itself a local file pending
  // upload — judged on the original answer, not a resolved download cache.
  const isLocalFile = !!uri?.startsWith('file://');
  const showRetake = !!onRetake && isLocalFile;
  const showGallery = !!onPickGallery && isLocalFile;
  const loadFailed = !!resolvedUri && failedUri === resolvedUri;

  const handleRetry = () => {
    setFailedUri(null);
    setReloadKey((k) => k + 1);
  };

  // The server returned 404/410 for this file (APP-649): it is gone, not a
  // connectivity blip, so show a plain "not on server" note and no Try again.
  const isServerMissing = isMissingMedia(uri);

  let content = isServerMissing ? (
    <Text style={styles.missingText} testID={`${imageTestID}-server-missing`}>
      {serverMissingText}
    </Text>
  ) : (
    // Keyed on the uri too, so a replacement photo is fetched fresh rather than
    // served from the cached decode of the previous one
    <Image
      key={`${resolvedUri}-${reloadKey}`}
      source={{ uri: imageURL }}
      testID={imageTestID}
      style={styles.image}
      onError={() => setFailedUri(resolvedUri)}
    />
  );
  if (resolving) {
    // Checking the disk for the local copy — brief, and only for remote uris.
    content = (
      <View style={styles.processingContainer} testID={`${imageTestID}-resolving`}>
        <ActivityIndicator size="small" color="dodgerblue" />
      </View>
    );
  }
  if (loadFailed) {
    content = isLocalFile ? (
      <View>
        <Text style={styles.missingText} testID={`${imageTestID}-missing`}>
          {missingText}
        </Text>
        <View style={styles.buttonRow}>
          {showRetake && (
            <Button
              title={retakeLabel}
              onPress={onRetake}
              testID={`${imageTestID}-retake`}
              containerStyle={styles.repairButton}
            />
          )}
          {showGallery && (
            <Button
              title={galleryLabel}
              onPress={onPickGallery}
              testID={`${imageTestID}-gallery`}
              containerStyle={styles.repairButton}
            />
          )}
        </View>
      </View>
    ) : (
      // Remote path — the file lives on the server, so this is a connectivity
      // problem. Never offer retake/gallery here: there is nothing local to repair.
      <View>
        <Text style={styles.missingText} testID={`${imageTestID}-load-failed`}>
          {loadFailedText}
        </Text>
        <Button title={tryAgainLabel} onPress={handleRetry} testID={`${imageTestID}-reload`} />
      </View>
    );
  }
  if (isRetaking) {
    content = (
      <View style={styles.processingContainer} testID={`${imageTestID}-processing`}>
        <ActivityIndicator size="small" color="dodgerblue" />
        <Text style={styles.processingText}>{processingLabel}</Text>
      </View>
    );
  }

  return (
    <View style={styles.containerImage}>
      <Text style={styles.title} testID={textTestID}>
        {label}
      </Text>
      {content}
    </View>
  );
};

export default ImageView;
