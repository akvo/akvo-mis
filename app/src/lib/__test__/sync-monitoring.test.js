import * as FileSystem from 'expo-file-system';
import api from '../api';
import {
  countMedia,
  downloadDatapointMedia,
  fetchMonitoringDatapointsPageByPage,
} from '../sync-monitoring';
import { crudDataPoints } from '../../database/crud';

jest.mock('../api', () => ({ get: jest.fn() }));
jest.mock('@sentry/react-native', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
jest.mock('expo-file-system', () => {
  const downloadAsync = jest.fn();
  return {
    documentDirectory: 'file:///doc/',
    getInfoAsync: jest.fn(),
    makeDirectoryAsync: jest.fn(() => Promise.resolve()),
    downloadAsync,
    // The resumable's downloadAsync delegates to the same mock, so existing
    // `downloadAsync.mockResolvedValue(...)` set-ups still drive it.
    createDownloadResumable: jest.fn((url, tmp) => ({
      downloadAsync: () => downloadAsync(url, tmp),
      cancelAsync: jest.fn(() => Promise.resolve()),
    })),
    moveAsync: jest.fn(() => Promise.resolve()),
    deleteAsync: jest.fn(() => Promise.resolve()),
  };
});
jest.mock('../../database/crud', () => ({
  crudForms: { selectLatestMonitoringForms: jest.fn() },
  crudDataPoints: {
    selectDownloadedRemoteMedia: jest.fn(),
    mergeAnswers: jest.fn(() => Promise.resolve()),
    countJsonReferences: jest.fn(),
  },
  // Mirror the real standalone export: tolerate a string or an object.
  parseAnswers: (json) => {
    if (!json) {
      return null;
    }
    if (typeof json === 'object') {
      return json;
    }
    try {
      return JSON.parse(json);
    } catch (e) {
      return null;
    }
  },
}));

const db = {};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('countMedia', () => {
  it('counts pending remote files and missing markers separately', async () => {
    crudDataPoints.selectDownloadedRemoteMedia.mockResolvedValue([
      {
        id: 1,
        json: JSON.stringify({
          1: 'https://s/images/a.jpg', // pending
          2: 'just text', // ignored
          3: 'https://s/attachments/b.pdf', // pending
          4: 'missing://https://s/images/gone.jpg', // missing
        }),
      },
      { id: 2, json: JSON.stringify({ 1: 'file:///doc/images/done.jpg' }) }, // downloaded
    ]);
    FileSystem.getInfoAsync.mockResolvedValue({ exists: false }); // none on disk
    expect(await countMedia(db, 1)).toEqual({ pending: 2, missing: 1 });
  });

  it('does not count a remote answer whose file is already on disk', async () => {
    // Regression: a registration re-pull rewrites the answer back to the server
    // http URL even though the photo is downloaded. Keying off the file on disk
    // (not the URL) keeps those out of "pending" so the screen stops showing
    // "N to download" with everything already present.
    crudDataPoints.selectDownloadedRemoteMedia.mockResolvedValue([
      {
        id: 3,
        json: JSON.stringify({
          1: 'https://s/images/on-disk.jpg', // file exists -> NOT pending
          2: 'https://s/images/absent.jpg', // file missing -> pending
        }),
      },
    ]);
    FileSystem.getInfoAsync.mockImplementation((uri) =>
      Promise.resolve({ exists: uri === 'file:///doc/images/on-disk.jpg' }),
    );
    expect(await countMedia(db, 1)).toEqual({ pending: 1, missing: 0 });
  });

  it('returns zeroes when nothing is downloaded', async () => {
    crudDataPoints.selectDownloadedRemoteMedia.mockResolvedValue([]);
    expect(await countMedia(db, 1)).toEqual({ pending: 0, missing: 0 });
  });
});

describe('downloadDatapointMedia', () => {
  it('downloads each remote file, rewrites the answer, and reports progress', async () => {
    crudDataPoints.selectDownloadedRemoteMedia.mockResolvedValue([
      { id: 7, json: JSON.stringify({ 10: 'https://s/images/a.jpg' }) },
    ]);
    FileSystem.getInfoAsync.mockResolvedValue({ exists: false }); // dir + file: nothing on disk
    FileSystem.downloadAsync.mockResolvedValue({ status: 200 });
    const onProgress = jest.fn();

    const result = await downloadDatapointMedia(db, 1, onProgress);

    expect(result).toEqual({ rows: 1, downloaded: 1, missing: 0, failed: 0 });
    expect(onProgress).toHaveBeenCalledWith(1, 1, { downloaded: 1, missing: 0, failed: 0 });
    // Downloaded to a temp path, then moved into place only on success.
    expect(FileSystem.moveAsync).toHaveBeenCalledWith({
      from: 'file:///doc/images/a.jpg.part',
      to: 'file:///doc/images/a.jpg',
    });
    // Only the media key is merged back (not a whole stale snapshot).
    expect(crudDataPoints.mergeAnswers).toHaveBeenCalledWith(db, 7, {
      10: 'file:///doc/images/a.jpg',
    });
  });

  it('marks a 404 file missing (not failed) so it is never retried', async () => {
    crudDataPoints.selectDownloadedRemoteMedia.mockResolvedValue([
      { id: 8, json: JSON.stringify({ 10: 'https://s/images/gone.jpg' }) },
    ]);
    FileSystem.getInfoAsync.mockResolvedValue({ exists: false });
    FileSystem.downloadAsync.mockResolvedValue({ status: 404 });

    const result = await downloadDatapointMedia(db, 1);

    expect(result).toEqual({ rows: 1, downloaded: 0, missing: 1, failed: 0 });
    // The partial/error file is cleaned up (never left at the final path).
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith('file:///doc/images/gone.jpg.part', {
      idempotent: true,
    });
    // answer rewritten to the missing marker (URL preserved), so it drops out of
    // pending and resolveLocalMedia no longer treats it as remote.
    expect(crudDataPoints.mergeAnswers).toHaveBeenCalledWith(db, 8, {
      10: 'missing://https://s/images/gone.jpg',
    });
  });

  it('counts a transient failure (5xx) as failed and keeps the remote URL', async () => {
    crudDataPoints.selectDownloadedRemoteMedia.mockResolvedValue([
      { id: 9, json: JSON.stringify({ 10: 'https://s/images/x.jpg' }) },
    ]);
    FileSystem.getInfoAsync.mockResolvedValue({ exists: false });
    FileSystem.downloadAsync.mockResolvedValue({ status: 503 });

    const result = await downloadDatapointMedia(db, 1);

    expect(result).toEqual({ rows: 1, downloaded: 0, missing: 0, failed: 1 });
    expect(crudDataPoints.mergeAnswers).not.toHaveBeenCalled();
  });

  it('times out a stalled download and counts it as failed (never hangs forever)', async () => {
    jest.useFakeTimers();
    crudDataPoints.selectDownloadedRemoteMedia.mockResolvedValue([
      { id: 11, json: JSON.stringify({ 10: 'https://s/images/stall.jpg' }) },
    ]);
    FileSystem.getInfoAsync.mockResolvedValue({ exists: false });
    FileSystem.downloadAsync.mockReturnValue(new Promise(() => {})); // never settles

    const resultPromise = downloadDatapointMedia(db, 1);
    await jest.advanceTimersByTimeAsync(60000); // trip MEDIA_DOWNLOAD_TIMEOUT
    const result = await resultPromise;

    expect(result).toEqual({ rows: 1, downloaded: 0, missing: 0, failed: 1 });
    expect(crudDataPoints.mergeAnswers).not.toHaveBeenCalled();
    jest.useRealTimers();
  });
});

describe('fetchMonitoringDatapointsPageByPage (keyset pagination)', () => {
  it('walks pages by the server `next` cursor and stops when next is null', async () => {
    api.get
      .mockResolvedValueOnce({ data: { total: 3, next: 20, data: [{ id: 30 }, { id: 20 }] } })
      .mockResolvedValueOnce({ data: { total: 3, next: null, data: [{ id: 10 }] } });
    const seen = [];

    await fetchMonitoringDatapointsPageByPage(1749, async (rows, total) => {
      seen.push({ count: rows.length, total });
    });

    expect(api.get).toHaveBeenCalledTimes(2);
    // First page carries no cursor; the second uses the first page's `next`.
    expect(api.get.mock.calls[0][0]).toBe('/monitoring-datapoint-list/1749?page_size=100');
    expect(api.get.mock.calls[1][0]).toBe(
      '/monitoring-datapoint-list/1749?page_size=100&last_id=20',
    );
    expect(seen).toEqual([
      { count: 2, total: 3 },
      { count: 1, total: 3 },
    ]);
  });

  it('does not loop when the first page already reports next=null', async () => {
    api.get.mockResolvedValueOnce({ data: { total: 1, next: null, data: [{ id: 5 }] } });
    await fetchMonitoringDatapointsPageByPage(1, async () => {});
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it('bails instead of looping if the cursor fails to decrease (broken contract)', async () => {
    // A `next` that never drops below the last id would spin forever on the old
    // code (and `?page=NaN` did exactly that). The guard stops after one retry.
    api.get.mockResolvedValue({ data: { total: 9, next: 50, data: [{ id: 50 }] } });
    await fetchMonitoringDatapointsPageByPage(1, async () => {});
    expect(api.get).toHaveBeenCalledTimes(2);
  });
});
