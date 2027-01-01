import * as FileSystem from 'expo-file-system';

/**
 * Deterministic local paths for downloaded datapoint media (APP-649).
 *
 * The photo/attachment downloader and the display both compute a media file's
 * local path from its remote URL with the SAME rules, so "is this photo
 * available offline" is a single fact — the file on disk — independent of
 * whether the stored answer was ever rewritten to a file:// path.
 */

const MEDIA_PATHS = ['/images/', '/attachments/'];

// Marker written over a media answer whose file the server returned 404/410 for
// (APP-649). It wraps the original URL (`missing://<url>`) so the reference is
// kept — a later full re-pull can re-check it — while `isRemoteMedia` returns
// false for it, so it is never re-downloaded and never counted as "pending".
export const MISSING_PREFIX = 'missing://';

// A remote media answer: an http(s) URL under /images/ or /attachments/.
export const isRemoteMedia = (value) =>
  typeof value === 'string' &&
  /^https?:\/\//.test(value) &&
  MEDIA_PATHS.some((p) => value.includes(p));

// A media answer marked missing-on-server (not downloadable, not retryable).
export const isMissingMedia = (value) =>
  typeof value === 'string' && value.startsWith(MISSING_PREFIX);

export const localSubDir = (url) => (url.includes('/attachments/') ? 'attachments' : 'images');

// Short, stable hash of a string (djb2-ish, base36). Not security-sensitive —
// just enough to disambiguate two server files that share a basename. No bitwise
// ops (airbnb no-bitwise); % keeps it inside a safe integer.
const shortHash = (s) =>
  s
    .split('')
    .reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 0x7fffffff, 7)
    .toString(36);

// documentDirectory/{images|attachments}/<hash>-<basename-of-url>, query dropped.
// The hash is over the full URL (minus query) so two server files that share a
// basename in different folders (e.g. /images/a/photo.jpg vs /images/b/photo.jpg)
// don't collide on one local file and serve the wrong image (#14). Identical URLs
// still map to one file, so registration/monitoring sharing a photo still dedupes.
export const localUriFor = (url) => {
  const clean = url.split('?')[0];
  const base = clean.split('/').pop();
  return `${FileSystem.documentDirectory}${localSubDir(url)}/${shortHash(clean)}-${base}`;
};

/**
 * If `uri` is a remote media URL whose file is already downloaded, return the
 * local file:// path; otherwise return `uri` unchanged. This is what lets a
 * downloaded photo render offline even if its answer still holds the http URL.
 */
export const resolveLocalMedia = async (uri) => {
  if (!isRemoteMedia(uri)) {
    return uri;
  }
  const localUri = localUriFor(uri);
  const { exists } = await FileSystem.getInfoAsync(localUri);
  return exists ? localUri : uri;
};
