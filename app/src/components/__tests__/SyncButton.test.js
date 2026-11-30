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
});
