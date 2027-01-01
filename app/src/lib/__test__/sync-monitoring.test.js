import * as FileSystem from 'expo-file-system';
import api from '../api';
import {
  countMedia,
  downloadDatapointMedia,
  fetchMonitoringDatapointsPageByPage,
  runExclusive,
} from '../sync-monitoring';
import { crudDataPoints } from '../../database/crud';
import { localUriFor } from '../media-path';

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
    eachRemoteMediaRow: jest.fn(),
    countRemoteMediaRows: jest.fn(),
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

// Drive the keyset iterator mock off a plain row array: eachRemoteMediaRow
// awaits the callback per row; countRemoteMediaRows returns the row count.
const mockMediaRows = (rows) => {
  crudDataPoints.eachRemoteMediaRow.mockImplementation(async (_db, _user, cb) => {
    await rows.reduce(async (prev, row) => {
      await prev;
      await cb(row);
    }, Promise.resolve());
  });
  crudDataPoints.countRemoteMediaRows.mockResolvedValue(rows.length);
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('countMedia', () => {
  it('counts pending remote files and missing markers separately', async () => {
    mockMediaRows([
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
    mockMediaRows([
      {
        id: 3,
        json: JSON.stringify({
          1: 'https://s/images/on-disk.jpg', // file exists -> NOT pending
          2: 'https://s/images/absent.jpg', // file missing -> pending
        }),
      },
    ]);
    FileSystem.getInfoAsync.mockImplementation((uri) =>
      Promise.resolve({ exists: uri === localUriFor('https://s/images/on-disk.jpg') }),
    );
    expect(await countMedia(db, 1)).toEqual({ pending: 1, missing: 0 });
  });

  it('returns zeroes when nothing is downloaded', async () => {
    mockMediaRows([]);
    expect(await countMedia(db, 1)).toEqual({ pending: 0, missing: 0 });
  });
});

describe('runExclusive', () => {
  it('coalesces overlapping callers onto one in-flight run, then frees the lock', async () => {
    let resolveFirst;
    const first = jest.fn(
      () =>
        new Promise((r) => {
          resolveFirst = r;
        }),
    );
    const second = jest.fn(() => Promise.resolve('second'));

    const pA = runExclusive(first);
    const pB = runExclusive(second); // arrives while first is in flight
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled(); // joined the in-flight run, not started
    expect(pB).toBe(pA);

    resolveFirst('first');
    await expect(pA).resolves.toBe('first');

    // Lock released: a later call runs fresh.
    await expect(runExclusive(second)).resolves.toBe('second');
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('releases the lock even when the run rejects', async () => {
    await expect(runExclusive(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    // Not stuck: the next call still executes.
    await expect(runExclusive(() => Promise.resolve('ok'))).resolves.toBe('ok');
  });
});

describe('downloadDatapointMedia', () => {
  it('downloads each remote file (no answer rewrite) and reports progress', async () => {
    mockMediaRows([{ id: 7, json: JSON.stringify({ 10: 'https://s/images/a.jpg' }) }]);
    FileSystem.getInfoAsync.mockResolvedValue({ exists: false }); // dir + file: nothing on disk
    FileSystem.downloadAsync.mockResolvedValue({ status: 200 });
    const onProgress = jest.fn();

    const result = await downloadDatapointMedia(db, 1, onProgress);

    expect(result).toEqual({ rows: 1, downloaded: 1, missing: 0, failed: 0, stopped: false });
    // total comes from countRemoteMediaRows (precount), not the running row index.
    expect(onProgress).toHaveBeenCalledWith(1, 1, { downloaded: 1, missing: 0, failed: 0 });
    // Downloaded to a UNIQUE temp path, then moved into place only on success.
    // The local name carries a <hash>- prefix (basename-collision guard, #14).
    expect(FileSystem.moveAsync).toHaveBeenCalledWith({
      from: expect.stringMatching(
        /^file:\/\/\/doc\/images\/[a-z0-9]+-a\.jpg\.\d+-[a-z0-9]+\.part$/,
      ),
      to: localUriFor('https://s/images/a.jpg'),
    });
    // The answer is NOT rewritten to file:// on success — the file on disk is the
    // source of truth, and a later Stage-A re-pull would clobber the rewrite back
    // to http anyway, re-queuing every photo. Only 404 markers are persisted.
    expect(crudDataPoints.mergeAnswers).not.toHaveBeenCalled();
  });

  it('marks a 404 file missing (not failed) so it is never retried', async () => {
    mockMediaRows([{ id: 8, json: JSON.stringify({ 10: 'https://s/images/gone.jpg' }) }]);
    FileSystem.getInfoAsync.mockResolvedValue({ exists: false });
    FileSystem.downloadAsync.mockResolvedValue({ status: 404 });

    const result = await downloadDatapointMedia(db, 1);

    expect(result).toEqual({ rows: 1, downloaded: 0, missing: 1, failed: 0, stopped: false });
    // The partial/error file is cleaned up (never left at the final path).
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(
      expect.stringMatching(/^file:\/\/\/doc\/images\/[a-z0-9]+-gone\.jpg\.\d+-[a-z0-9]+\.part$/),
      { idempotent: true },
    );
    // answer rewritten to the missing marker (URL preserved), so it drops out of
    // pending and resolveLocalMedia no longer treats it as remote.
    expect(crudDataPoints.mergeAnswers).toHaveBeenCalledWith(db, 8, {
      10: 'missing://https://s/images/gone.jpg',
    });
  });

  it('counts a transient failure (5xx) as failed and keeps the remote URL', async () => {
    mockMediaRows([{ id: 9, json: JSON.stringify({ 10: 'https://s/images/x.jpg' }) }]);
    FileSystem.getInfoAsync.mockResolvedValue({ exists: false });
    FileSystem.downloadAsync.mockResolvedValue({ status: 503 });

    const result = await downloadDatapointMedia(db, 1);

    expect(result).toEqual({ rows: 1, downloaded: 0, missing: 0, failed: 1, stopped: false });
    expect(crudDataPoints.mergeAnswers).not.toHaveBeenCalled();
  });

  it('times out a stalled download and counts it as failed (never hangs forever)', async () => {
    jest.useFakeTimers();
    mockMediaRows([{ id: 11, json: JSON.stringify({ 10: 'https://s/images/stall.jpg' }) }]);
    FileSystem.getInfoAsync.mockResolvedValue({ exists: false });
    FileSystem.downloadAsync.mockReturnValue(new Promise(() => {})); // never settles

    const resultPromise = downloadDatapointMedia(db, 1);
    await jest.advanceTimersByTimeAsync(60000); // trip MEDIA_DOWNLOAD_TIMEOUT
    const result = await resultPromise;

    expect(result).toEqual({ rows: 1, downloaded: 0, missing: 0, failed: 1, stopped: false });
    expect(crudDataPoints.mergeAnswers).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  it('stops the drain when shouldContinue turns false (e.g. dropped to cellular)', async () => {
    mockMediaRows([
      { id: 20, json: JSON.stringify({ 10: 'https://s/images/a.jpg' }) },
      { id: 21, json: JSON.stringify({ 10: 'https://s/images/b.jpg' }) },
    ]);
    FileSystem.getInfoAsync.mockResolvedValue({ exists: false });
    FileSystem.downloadAsync.mockResolvedValue({ status: 200 });
    // Allow the first row, refuse before the second.
    const shouldContinue = jest.fn().mockResolvedValueOnce(true).mockResolvedValue(false);

    const result = await downloadDatapointMedia(db, 1, undefined, shouldContinue);

    // Only the first row downloaded; the drain stopped before the second.
    expect(result).toEqual({ rows: 1, downloaded: 1, missing: 0, failed: 0, stopped: true });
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

  it('throws (not silently bails) if the cursor fails to decrease (broken contract)', async () => {
    // A `next` that never drops below the last id would spin forever on the old
    // code. The guard stops after one retry AND throws, so the caller skips the
    // mark-and-sweep instead of deleting live rows against a partial pull.
    api.get.mockResolvedValue({ data: { total: 9, next: 50, data: [{ id: 50 }] } });
    await expect(fetchMonitoringDatapointsPageByPage(1, async () => {})).rejects.toThrow(/stalled/);
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it('throws if a page is empty while the server still points to a next page', async () => {
    // A partial pull: returning quietly here would let the sweep delete the rows
    // that were never fetched. Must surface as an error so the sweep is skipped.
    api.get
      .mockResolvedValueOnce({ data: { total: 5, next: 20, data: [{ id: 30 }] } })
      .mockResolvedValueOnce({ data: { total: 5, next: 10, data: [] } });
    await expect(fetchMonitoringDatapointsPageByPage(1, async () => {})).rejects.toThrow(/stalled/);
  });

  it('throws (fail closed) on a malformed envelope so the sweep never runs', async () => {
    // A 200 with no `data`/`total` has `next === undefined == null`, which would
    // otherwise read as a clean empty final page: the caller then sweeps against
    // an empty seen-set and deletes every downloaded round. Must throw instead.
    const onPage = jest.fn();
    await [{}, { data: null, total: 3 }, { data: [], total: 'oops' }].reduce(
      async (prev, payload) => {
        await prev;
        api.get.mockReset();
        onPage.mockClear();
        api.get.mockResolvedValueOnce({ data: payload });
        await expect(fetchMonitoringDatapointsPageByPage(1, onPage)).rejects.toThrow(/malformed/);
        expect(onPage).not.toHaveBeenCalled();
      },
      Promise.resolve(),
    );
  });
});
