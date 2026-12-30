import BackgroundService from 'react-native-background-actions';
import { runMonitoringDownload } from '../foreground-download';
import { syncMonitoringDatapoints, downloadDatapointMedia } from '../sync-monitoring';
import { crudConfig } from '../../database/crud';

jest.mock('react-native-background-actions', () => ({
  __esModule: true,
  default: {
    start: jest.fn(async (task) => {
      await task();
    }),
    stop: jest.fn(),
    updateNotification: jest.fn(async () => {}),
    isRunning: jest.fn(() => false),
  },
}));
jest.mock('../sync-monitoring', () => ({
  syncMonitoringDatapoints: jest.fn(async (db, user, hooks) => {
    hooks?.onFormProgress?.(99, 1, 10);
  }),
  downloadDatapointMedia: jest.fn(async (db, user, onProgress) => {
    onProgress?.(2, 4);
  }),
}));
jest.mock('../../database/crud', () => ({ crudConfig: { getConfig: jest.fn() } }));
jest.mock('../../store', () => ({
  DatapointSyncState: { update: jest.fn() },
  UIState: { getRawState: () => ({ lang: 'en' }) },
}));
jest.mock('../i18n', () => ({
  text: () => ({ offlineDataTitle: 'Offline data', offlineDownloadingText: 'Downloading' }),
}));
jest.mock('@sentry/react-native', () => ({ captureException: jest.fn() }));

const db = { mockDb: true };

describe('runMonitoringDownload', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    BackgroundService.isRunning.mockReturnValue(false);
    BackgroundService.start.mockImplementation(async (task) => {
      await task();
    });
    crudConfig.getConfig.mockResolvedValue({ downloadMediaOnSync: 1 });
  });

  it('runs Stage A then Stage B inside the foreground service and reports progress', async () => {
    await runMonitoringDownload(db, 7);
    expect(BackgroundService.start).toHaveBeenCalledTimes(1);
    expect(syncMonitoringDatapoints).toHaveBeenCalledWith(db, 7, expect.any(Object));
    expect(downloadDatapointMedia).toHaveBeenCalledWith(db, 7, expect.any(Function));
    expect(BackgroundService.updateNotification).toHaveBeenCalled();
  });

  it('skips Stage B media when the Offline data setting is off', async () => {
    crudConfig.getConfig.mockResolvedValue({ downloadMediaOnSync: 0 });
    await runMonitoringDownload(db, 7);
    expect(syncMonitoringDatapoints).toHaveBeenCalled();
    expect(downloadDatapointMedia).not.toHaveBeenCalled();
  });

  it('falls back to running inline when the service cannot start', async () => {
    BackgroundService.start.mockRejectedValueOnce(new Error('no foreground service'));
    await runMonitoringDownload(db, 7);
    // The same work still runs, just without the service wrapper.
    expect(syncMonitoringDatapoints).toHaveBeenCalledWith(db, 7, expect.any(Object));
  });

  it('is a no-op while a download is already running (no concurrent pass)', async () => {
    BackgroundService.isRunning.mockReturnValue(true);
    await runMonitoringDownload(db, 7);
    expect(BackgroundService.start).not.toHaveBeenCalled();
    expect(syncMonitoringDatapoints).not.toHaveBeenCalled();
  });
});
