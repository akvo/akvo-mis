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
  // Pass-through lock: run the fn immediately (the real coalescing is covered in
  // sync-monitoring.test.js).
  runExclusive: (fn) => fn(),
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

const flush = () =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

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

  // Safety net: a test that throws mid-way must not leave fake timers enabled for
  // the next one.
  afterEach(() => {
    jest.useRealTimers();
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

  it('resolves after Stage A while Stage B photos keep downloading in the service (#6)', async () => {
    // Fire the task without awaiting it, like the real service (work continues
    // after start() returns).
    BackgroundService.start.mockImplementation((task) => {
      task();
      return Promise.resolve();
    });
    // Stage B stays pending until we release it, so we can observe the caller
    // returning while photos are still downloading.
    let releaseStageB;
    const stageB = new Promise((resolve) => {
      releaseStageB = resolve;
    });
    downloadDatapointMedia.mockImplementation(async () => {
      await stageB;
    });

    let resolvedEarly = false;
    const pending = runMonitoringDownload(db, 7).then(() => {
      resolvedEarly = true;
    });
    await flush();

    // The caller has returned (Stage A done) even though Stage B is still in flight.
    expect(resolvedEarly).toBe(true);
    expect(downloadDatapointMedia).toHaveBeenCalled();

    // Release Stage B so the task finishes and the watchdog interval is torn down.
    releaseStageB();
    await pending;
    await flush();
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

  it('unblocks via the watchdog if the service dies without finishing the task', async () => {
    jest.useFakeTimers();
    // Service starts but is then killed (OS/low memory/notification swipe/stop),
    // so the task never runs and `wrapped`'s finally never resolves `done`.
    BackgroundService.start.mockImplementation(async () => {});
    BackgroundService.isRunning.mockReturnValue(false);

    const pending = runMonitoringDownload(db, 7);
    // Before the watchdog fires the caller is still blocked; ticking it resolves.
    await jest.advanceTimersByTimeAsync(5000);
    await expect(pending).resolves.toBeUndefined();

    jest.useRealTimers();
  });
});
