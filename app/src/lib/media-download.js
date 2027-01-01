import * as FileSystem from 'expo-file-system';
import { localSubDir, localUriFor } from './media-path';

/**
 * Low-level media file transfer for Stage B of the monitoring sync (APP-631
 * D-12). Split out of sync-monitoring.js so that module stays within the file
 * size budget; the orchestration (which rows, progress, markers) lives there.
 */

// Mirror the upload path's UPLOAD_CONCURRENCY: a few parallel downloads, not a flood.
export const MEDIA_CONCURRENCY = 3;
// FileSystem.downloadAsync has no timeout; on a dead/flapping link a transfer
// hangs forever, freezing Stage B (and so the foreground-service notification).
// ponytail: 60s per file; tune only if real photos legitimately take longer.
const MEDIA_DOWNLOAD_TIMEOUT = 60000;
// The file is not on the server (gone/never stored). Permanent — stop retrying,
// mark the answer missing. Everything else (5xx, timeout, offline) is transient.
export const PERMANENT_MEDIA_STATUSES = new Set([404, 410]);

export const chunk = (items, size) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, (i + 1) * size),
  );

const ensureDir = async (sub) => {
  const dir = `${FileSystem.documentDirectory}${sub}`;
  const { exists } = await FileSystem.getInfoAsync(dir);
  if (!exists) {
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  }
};

// Run a cancellable file download in a race with a timer, so a stalled transfer
// (common when the network flaps mid-sync) becomes a transient error the loop
// can move past instead of hanging forever. Cancels the transfer on timeout so
// it stops holding the socket. Resolves with the same shape as downloadAsync.
const downloadToFile = async (url, tmpUri) => {
  const resumable = FileSystem.createDownloadResumable(url, tmpUri);
  let timer;
  try {
    return await Promise.race([
      resumable.downloadAsync(),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          resumable.cancelAsync().catch(() => null);
          reject(new Error(`media download timed out for ${url}`));
        }, MEDIA_DOWNLOAD_TIMEOUT);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

// Download one media file, skipping it if the local copy already exists
// (idempotent + resumable). Returns the local file:// uri.
export const downloadMediaFile = async (url) => {
  const sub = localSubDir(url);
  await ensureDir(sub);
  const localUri = localUriFor(url);
  const { exists } = await FileSystem.getInfoAsync(localUri);
  if (exists) {
    return localUri;
  }
  // Download to a temp path and move it into place only on success, so a
  // partial file never lands at localUri. Two ways it could: downloadAsync does
  // NOT reject on an HTTP error (a 404 writes its error body to the file), and a
  // transfer interrupted mid-stream throws. Either way the exists-check above
  // would later accept the broken file and never retry it. Reject on non-2xx and
  // always clean the temp file, keeping the remote URL so the next sync retries.
  // Unique per attempt: if two drains ever reach the same url at once (despite
  // runExclusive), a shared `${localUri}.part` meant one run's cleanup deleted
  // the other's half-written file, or moveAsync failed because the source was
  // gone — surfacing as a spurious "N failed".
  const tmpUri = `${localUri}.${Date.now()}-${Math.random().toString(36).slice(2)}.part`;
  try {
    const { status } = await downloadToFile(url, tmpUri);
    if (status < 200 || status >= 300) {
      const error = new Error(`media download failed (${status}) for ${url}`);
      error.status = status;
      error.permanent = PERMANENT_MEDIA_STATUSES.has(status);
      throw error;
    }
    await FileSystem.moveAsync({ from: tmpUri, to: localUri });
    return localUri;
  } catch (error) {
    await FileSystem.deleteAsync(tmpUri, { idempotent: true }).catch(() => null);
    throw error;
  }
};
