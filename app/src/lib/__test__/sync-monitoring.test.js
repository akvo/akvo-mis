import * as FileSystem from 'expo-file-system';
import { countMedia, downloadDatapointMedia } from '../sync-monitoring';
import { crudDataPoints } from '../../database/crud';

jest.mock('../api', () => ({ get: jest.fn() }));
jest.mock('@sentry/react-native', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
jest.mock('expo-file-system', () => ({
  documentDirectory: 'file:///doc/',
  getInfoAsync: jest.fn(),
  makeDirectoryAsync: jest.fn(() => Promise.resolve()),
  downloadAsync: jest.fn(),
  deleteAsync: jest.fn(() => Promise.resolve()),
}));
jest.mock('../../database/crud', () => ({
  crudForms: { selectLatestMonitoringForms: jest.fn() },
  crudDataPoints: {
    selectDownloadedRemoteMedia: jest.fn(),
    updateJson: jest.fn(() => Promise.resolve()),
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
    expect(await countMedia(db, 1)).toEqual({ pending: 2, missing: 1 });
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
    expect(crudDataPoints.updateJson).toHaveBeenCalledWith(db, 7, {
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
    // answer rewritten to the missing marker (URL preserved), so it drops out of
    // pending and resolveLocalMedia no longer treats it as remote.
    expect(crudDataPoints.updateJson).toHaveBeenCalledWith(db, 8, {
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
    expect(crudDataPoints.updateJson).not.toHaveBeenCalled();
  });
});
