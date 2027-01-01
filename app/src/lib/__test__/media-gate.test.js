import * as Network from 'expo-network';
import { autoMediaDownloadAllowed, isWifiAllowed, syncAllowedNow } from '../media-gate';
import { crudConfig } from '../../database/crud';

jest.mock('expo-network', () => ({
  getNetworkStateAsync: jest.fn(async () => ({ type: 'WIFI' })),
  NetworkStateType: { WIFI: 'WIFI', CELLULAR: 'CELLULAR' },
}));
jest.mock('../../database/crud', () => ({ crudConfig: { getConfig: jest.fn() } }));

const db = {};

beforeEach(() => {
  jest.clearAllMocks();
  Network.getNetworkStateAsync.mockResolvedValue({ type: 'WIFI' });
});

describe('autoMediaDownloadAllowed', () => {
  it('allows the download when media is on and Wi-Fi-only is off', async () => {
    crudConfig.getConfig.mockResolvedValue({ downloadMediaOnSync: 1 });
    expect(await autoMediaDownloadAllowed(db)).toBe(true);
    // No preference to honor, so the network is not even queried.
    expect(Network.getNetworkStateAsync).not.toHaveBeenCalled();
  });

  it('treats a missing column as on (pre-migration devices)', async () => {
    crudConfig.getConfig.mockResolvedValue({});
    expect(await autoMediaDownloadAllowed(db)).toBe(true);
  });

  it('blocks the download when the user deferred media', async () => {
    crudConfig.getConfig.mockResolvedValue({ downloadMediaOnSync: 0 });
    expect(await autoMediaDownloadAllowed(db)).toBe(false);
  });

  it('blocks the download over cellular when Wi-Fi-only is on', async () => {
    crudConfig.getConfig.mockResolvedValue({ downloadMediaOnSync: 1, syncWifiOnly: 1 });
    Network.getNetworkStateAsync.mockResolvedValue({ type: 'CELLULAR' });
    expect(await autoMediaDownloadAllowed(db)).toBe(false);
  });

  it('allows the download on Wi-Fi when Wi-Fi-only is on', async () => {
    crudConfig.getConfig.mockResolvedValue({ downloadMediaOnSync: 1, syncWifiOnly: 1 });
    Network.getNetworkStateAsync.mockResolvedValue({ type: 'WIFI' });
    expect(await autoMediaDownloadAllowed(db)).toBe(true);
  });
});

describe('syncAllowedNow (whole-sync Wi-Fi gate)', () => {
  it('allows any connection when Wi-Fi-only is off (no network query)', async () => {
    crudConfig.getConfig.mockResolvedValue({ syncWifiOnly: 0 });
    expect(await syncAllowedNow(db)).toBe(true);
    expect(Network.getNetworkStateAsync).not.toHaveBeenCalled();
  });

  it('treats a missing column as off (pre-migration devices)', async () => {
    crudConfig.getConfig.mockResolvedValue({});
    expect(await syncAllowedNow(db)).toBe(true);
  });

  it('blocks over cellular when Wi-Fi-only is on', async () => {
    crudConfig.getConfig.mockResolvedValue({ syncWifiOnly: 1 });
    Network.getNetworkStateAsync.mockResolvedValue({ type: 'CELLULAR' });
    expect(await syncAllowedNow(db)).toBe(false);
  });

  it('allows on Wi-Fi when Wi-Fi-only is on', async () => {
    crudConfig.getConfig.mockResolvedValue({ syncWifiOnly: 1 });
    Network.getNetworkStateAsync.mockResolvedValue({ type: 'WIFI' });
    expect(await syncAllowedNow(db)).toBe(true);
  });
});

describe('isWifiAllowed', () => {
  it('allows any connection when the preference is off (no network query)', async () => {
    expect(await isWifiAllowed(0)).toBe(true);
    expect(await isWifiAllowed(false)).toBe(true);
    expect(Network.getNetworkStateAsync).not.toHaveBeenCalled();
  });

  it('allows only Wi-Fi when the preference is on', async () => {
    Network.getNetworkStateAsync.mockResolvedValue({ type: 'WIFI' });
    expect(await isWifiAllowed(1)).toBe(true);
    Network.getNetworkStateAsync.mockResolvedValue({ type: 'CELLULAR' });
    expect(await isWifiAllowed(1)).toBe(false);
  });
});
