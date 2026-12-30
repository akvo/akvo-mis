import BackgroundService from 'react-native-background-actions';
import * as Network from 'expo-network';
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
    hooks?.onFormProgress?.(99, 1, 10, 'Household survey');
  }),
  downloadDatapointMedia: jest.fn(async (db, user, onProgress) => {
    onProgress?.(2, 4);
  }),
}));
jest.mock('../../database/crud', () => ({ crudConfig: { getConfig: jest.fn() } }));
jest.mock('expo-network', () => ({
  getNetworkStateAsync: jest.fn(async () => ({ type: 'WIFI' })),
  NetworkStateType: { WIFI: 'WIFI', CELLULAR: 'CELLULAR' },
}));
jest.mock('../../store', () => ({
  DatapointSyncState: { update: jest.fn() },
  UIState: { getRawState: () => ({ lang: 'en' }) },
}));
jest.mock('../i18n', () => ({
  text: () => ({
    offlineDataTitle: 'Offline data',
    offlineDownloadingText: 'Downloading',
    offlineSyncingDataText: 'Syncing',
    offlineDownloadingPhotosText: 'Downloading photos',
  }),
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
    Network.getNetworkStateAsync.mockResolvedValue({ type: 'WIFI' });
  });

  it('runs Stage A then Stage B inside the foreground service and reports progress', async () => {
    await runMonitoringDownload(db, 7);
    expect(BackgroundService.start).toHaveBeenCalledTimes(1);
    expect(syncMonitoringDatapoints).toHaveBeenCalledWith(db, 7, expect.any(Object));
    expect(downloadDatapointMedia).toHaveBeenCalledWith(db, 7, expect.any(Function));
    // Stage A labels the percentage with the form name; Stage B labels it
    // "photos", so the two differently-scaled stages are both shown as a plain
    // percentage and never mistaken for each other.
    const descs = BackgroundService.updateNotification.mock.calls.map(([opts]) => opts.taskDesc);
    expect(descs).toContain('Syncing Household survey 10%'); // 1/10
    expect(descs).toContain('Downloading photos 50%'); // 2/4
  });

  it('skips Stage B media when the Offline data setting is off', async () => {
    crudConfig.getConfig.mockResolvedValue({ downloadMediaOnSync: 0 });
    await runMonitoringDownload(db, 7);
    expect(syncMonitoringDatapoints).toHaveBeenCalled();
    expect(downloadDatapointMedia).not.toHaveBeenCalled();
  });

  it('skips Stage B media over cellular when Wi-Fi-only is on (Stage A still runs)', async () => {
    crudConfig.getConfig.mockResolvedValue({ downloadMediaOnSync: 1, syncWifiOnly: 1 });
    Network.getNetworkStateAsync.mockResolvedValue({ type: 'CELLULAR' });
    await runMonitoringDownload(db, 7);
    expect(syncMonitoringDatapoints).toHaveBeenCalled();
    expect(downloadDatapointMedia).not.toHaveBeenCalled();
  });

  it('runs Stage B media on Wi-Fi when Wi-Fi-only is on', async () => {
    crudConfig.getConfig.mockResolvedValue({ downloadMediaOnSync: 1, syncWifiOnly: 1 });
    Network.getNetworkStateAsync.mockResolvedValue({ type: 'WIFI' });
    await runMonitoringDownload(db, 7);
    expect(downloadDatapointMedia).toHaveBeenCalled();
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
