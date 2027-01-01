import React from 'react';
import { render, act, fireEvent, waitFor } from '@testing-library/react-native';
import OfflineData from '../OfflineData';
import { UIState, UserState, BuildParamsState } from '../../../store';
import { crudConfig, crudUsers } from '../../../database/crud';
import { countMedia, downloadDatapointMedia, runExclusive } from '../../../lib/sync-monitoring';
import { isWifiAllowed } from '../../../lib/media-gate';
import { i18n } from '../../../lib';

// Self-contained nav mock: the hooks BaseLayout/PageTitle read, plus a
// useFocusEffect that actually runs the callback once (like a screen focus).
jest.mock('@react-navigation/native', () => {
  const ReactActual = jest.requireActual('react');
  return {
    useNavigation: () => ({
      navigate: jest.fn(),
      goBack: jest.fn(),
      canGoBack: jest.fn().mockReturnValue(false),
      setParams: jest.fn(),
      addListener: jest.fn(),
      dispatch: jest.fn(),
    }),
    useRoute: () => ({ params: {} }),
    useIsFocused: () => true,
    useFocusEffect: (cb) => ReactActual.useEffect(cb, [cb]),
    NavigationContainer: ({ children }) => children,
  };
});
jest.mock('expo-sqlite', () => ({
  ...jest.requireActual('expo-sqlite'),
  useSQLiteContext: jest.fn().mockReturnValue({}),
}));
jest.mock('../../../database/crud', () => ({
  crudConfig: { updateConfig: jest.fn() },
  crudUsers: { getActiveUser: jest.fn() },
}));
jest.mock('../../../lib/sync-monitoring', () => ({
  countMedia: jest.fn(),
  downloadDatapointMedia: jest.fn(),
  runExclusive: jest.fn((fn) => fn()),
}));
jest.mock('../../../lib/media-gate', () => ({
  isWifiAllowed: jest.fn(),
}));

describe('OfflineData', () => {
  beforeEach(() => {
    act(() => {
      UIState.update((s) => {
        s.lang = 'en';
        s.online = true;
      });
      UserState.update((s) => {
        s.id = 1;
        s.syncWifiOnly = false;
      });
      BuildParamsState.update((s) => {
        s.downloadMediaOnSync = 0;
      });
    });
    // Defaults; individual tests override before render (clearMocks wipes calls only).
    countMedia.mockResolvedValue({ pending: 0, missing: 0 });
    crudUsers.getActiveUser.mockResolvedValue({ lastSyncedAt: '2027-01-01' });
    crudConfig.updateConfig.mockResolvedValue(true);
    downloadDatapointMedia.mockResolvedValue(undefined);
    isWifiAllowed.mockResolvedValue(true);
    runExclusive.mockImplementation((fn) => fn());
  });

  it('shows "all downloaded" and disables the button when nothing is pending', async () => {
    const { getByTestId } = render(<OfflineData />);
    await waitFor(() => expect(crudUsers.getActiveUser).toHaveBeenCalled());
    expect(getByTestId('offline-download-now').props.accessibilityState.disabled).toBe(true);
    expect(getByTestId('offline-pending').props.children).toBeTruthy();
  });

  it('shows the "nothing synced yet" state before the first sync', async () => {
    crudUsers.getActiveUser.mockResolvedValue({ lastSyncedAt: null });
    const { getByTestId } = render(<OfflineData />);
    await waitFor(() => expect(crudUsers.getActiveUser).toHaveBeenCalled());
    expect(getByTestId('offline-pending').props.children).toBeTruthy();
  });

  it('downloads pending media and reports the result on press', async () => {
    countMedia.mockResolvedValue({ pending: 3, missing: 1 });
    downloadDatapointMedia.mockImplementation(async (db, user, onProgress, shouldContinue) => {
      await shouldContinue();
      onProgress(2, 4, { downloaded: 2, missing: 1, failed: 0 });
    });
    const { getByTestId } = render(<OfflineData />);
    await waitFor(() => expect(getByTestId('offline-missing')).toBeTruthy());

    fireEvent.press(getByTestId('offline-download-now'));

    await waitFor(() => expect(downloadDatapointMedia).toHaveBeenCalled());
    expect(runExclusive).toHaveBeenCalled();
    await waitFor(() => expect(getByTestId('offline-result')).toBeTruthy());
    // refreshCounts runs on mount and again in the finally block.
    expect(countMedia.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('blocks the download and shows a hint when Wi-Fi-only on cellular', async () => {
    countMedia.mockResolvedValue({ pending: 3, missing: 0 });
    isWifiAllowed.mockResolvedValue(false);
    const { getByTestId, getByText } = render(<OfflineData />);
    await waitFor(() => expect(getByTestId('offline-download-now')).toBeTruthy());

    fireEvent.press(getByTestId('offline-download-now'));

    await waitFor(() => expect(isWifiAllowed).toHaveBeenCalledWith(false));
    expect(downloadDatapointMedia).not.toHaveBeenCalled();
    const trans = i18n.text('en');
    expect(getByText(trans.offlineWifiBlockedText)).toBeTruthy();
  });

  it('disables the button and shows the hint up front on cellular with Wi-Fi-only', async () => {
    act(() => {
      UIState.update((s) => {
        s.networkType = 'CELLULAR';
      });
      UserState.update((s) => {
        s.syncWifiOnly = true;
      });
    });
    countMedia.mockResolvedValue({ pending: 3, missing: 0 });
    const { getByTestId, getByText } = render(<OfflineData />);
    await waitFor(() => expect(getByTestId('offline-download-now')).toBeTruthy());

    expect(getByTestId('offline-download-now').props.accessibilityState.disabled).toBe(true);
    const trans = i18n.text('en');
    expect(getByText(trans.offlineWifiBlockedText)).toBeTruthy();

    fireEvent.press(getByTestId('offline-download-now'));
    expect(downloadDatapointMedia).not.toHaveBeenCalled();

    act(() => {
      UIState.update((s) => {
        s.networkType = 'WIFI';
      });
      UserState.update((s) => {
        s.syncWifiOnly = false;
      });
    });
  });

  it('does not download while offline, and shows the offline hint', async () => {
    act(() => {
      UIState.update((s) => {
        s.online = false;
      });
    });
    countMedia.mockResolvedValue({ pending: 2, missing: 0 });
    const { getByTestId } = render(<OfflineData />);
    await waitFor(() => expect(getByTestId('offline-offline-hint')).toBeTruthy());

    fireEvent.press(getByTestId('offline-download-now'));
    expect(downloadDatapointMedia).not.toHaveBeenCalled();
    expect(getByTestId('offline-download-now').props.accessibilityState.disabled).toBe(true);
  });

  it('persists the media toggle to config and state', async () => {
    const { getByTestId } = render(<OfflineData />);
    await waitFor(() => expect(getByTestId('offline-media-sync-switch')).toBeTruthy());

    fireEvent.press(getByTestId('offline-media-sync-switch'));

    await waitFor(() =>
      expect(crudConfig.updateConfig).toHaveBeenCalledWith({}, { downloadMediaOnSync: 1 }),
    );
    expect(BuildParamsState.getRawState().downloadMediaOnSync).toBe(1);
  });

  it('reverts the optimistic toggle when the config write fails', async () => {
    crudConfig.updateConfig.mockRejectedValueOnce(new Error('db down'));
    const { getByTestId } = render(<OfflineData />);
    await waitFor(() => expect(getByTestId('offline-media-sync-switch')).toBeTruthy());

    fireEvent.press(getByTestId('offline-media-sync-switch'));

    await waitFor(() => expect(crudConfig.updateConfig).toHaveBeenCalled());
    await waitFor(() => expect(BuildParamsState.getRawState().downloadMediaOnSync).toBe(0));
  });

  it('handles a download failure without crashing and still refreshes', async () => {
    countMedia.mockResolvedValue({ pending: 3, missing: 0 });
    downloadDatapointMedia.mockRejectedValueOnce(new Error('network'));
    const { getByTestId } = render(<OfflineData />);
    await waitFor(() => expect(getByTestId('offline-download-now')).toBeTruthy());

    fireEvent.press(getByTestId('offline-download-now'));

    await waitFor(() => expect(downloadDatapointMedia).toHaveBeenCalled());
    await waitFor(() => expect(countMedia.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('downloads anyway when the Wi-Fi check itself errors', async () => {
    countMedia.mockResolvedValue({ pending: 3, missing: 0 });
    isWifiAllowed.mockRejectedValue(new Error('netinfo'));
    const { getByTestId } = render(<OfflineData />);
    await waitFor(() => expect(getByTestId('offline-download-now')).toBeTruthy());

    fireEvent.press(getByTestId('offline-download-now'));

    // The check throws, is swallowed, and the drain proceeds rather than blocking.
    await waitFor(() => expect(downloadDatapointMedia).toHaveBeenCalled());
  });

  it('swallows a count-refresh error without crashing', async () => {
    crudUsers.getActiveUser.mockRejectedValue(new Error('db read'));
    const { getByTestId } = render(<OfflineData />);
    await waitFor(() => expect(crudUsers.getActiveUser).toHaveBeenCalled());
    // Still renders the card with the default (loading) state.
    expect(getByTestId('offline-pending')).toBeTruthy();
  });
});
