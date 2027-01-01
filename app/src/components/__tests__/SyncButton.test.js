import React from 'react';
import { render } from '@testing-library/react-native';
import SyncButton from '../SyncButton';

describe('SyncButton', () => {
  it('shows a spinner (and hides the pending badge) while syncing (v5 instant feedback)', () => {
    const { queryByTestId, queryByText } = render(<SyncButton pending={3} online syncing />);
    expect(queryByTestId('home-sync-spinner')).toBeTruthy();
    expect(queryByText('3')).toBeNull();
  });

  it('shows the pending badge and no spinner when idle and online', () => {
    const { queryByTestId, getByText } = render(<SyncButton pending={3} online syncing={false} />);
    expect(queryByTestId('home-sync-spinner')).toBeNull();
    expect(getByText('3')).toBeTruthy();
  });

  it('shows a Wi-Fi-blocked state: disabled, no pending badge, connect-to-Wi-Fi label', () => {
    // Online but on cellular with "Sync Wi-Fi only" on: the button must not invite a
    // tap or imply the pending rows are about to send (APP-649 honest feedback).
    const onPress = jest.fn();
    const { queryByText, getByTestId } = render(
      <SyncButton pending={5} online syncing={false} wifiBlocked onPress={onPress} />,
    );
    expect(queryByText('5')).toBeNull();
    const btn = getByTestId('home-sync-button');
    expect(btn.props.accessibilityState.disabled).toBe(true);
    expect(btn.props.accessibilityLabel).toMatch(/Wi-Fi/i);
  });
});
