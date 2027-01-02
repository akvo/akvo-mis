import React from 'react';
import { StyleSheet } from 'react-native';
import { render, act } from '@testing-library/react-native';
import FormCard from '../FormCard';
import { UIState } from '../../store';
import { dark, light } from '../../lib/theme';

const colorOf = (el) => StyleSheet.flatten(el.props.style).color;

describe.each([
  ['dark', dark],
  ['light', light],
])('FormCard in %s mode', (mode, palette) => {
  beforeEach(() => {
    act(() => {
      UIState.update((s) => {
        s.darkModePreference = mode;
        s.lang = 'en';
      });
    });
  });

  it.each(['home', 'monitoring'])('%s variant renders title, version and counts', (variant) => {
    const { getByText } = render(
      <FormCard
        variant={variant}
        title="Form A"
        version="1.0.0"
        total={7}
        submitted={5}
        draft={3}
        synced={1}
      />,
    );
    expect(getByText('Form A')).toBeTruthy();
    expect(getByText('Draft')).toBeTruthy();
    expect(getByText('Synced')).toBeTruthy();
    if (variant === 'home') {
      // Home: filled tiles, "Pending sync" label, the device total ABOVE the version (v5), and
      // the version on its own line.
      expect(getByText('Total datapoints on device: 7')).toBeTruthy();
      expect(getByText('Version: 1.0.0')).toBeTruthy();
      expect(getByText('Pending sync')).toBeTruthy();
    } else {
      // Monitoring: plain coloured counts with the "Submitted" label.
      expect(getByText('Version: 1.0.0')).toBeTruthy();
      expect(getByText('Submitted')).toBeTruthy();
      expect(colorOf(getByText('5'))).toBe(palette.text.primary);
      expect(colorOf(getByText('3'))).toBe(palette.status.warning);
      expect(colorOf(getByText('1'))).toBe(palette.status.success);
    }
  });

  it('shows the sync progress bar only while syncing', () => {
    const { queryByTestId, rerender } = render(<FormCard title="Form A" version="1" />);
    expect(queryByTestId('sync-progress-bar')).toBeNull();
    rerender(<FormCard title="Form A" version="1" syncing syncProgress={40} />);
    expect(queryByTestId('sync-progress-bar')).toBeTruthy();
  });
});

describe('FormCard sub-form aggregate badge', () => {
  beforeEach(() => {
    act(() => {
      UIState.update((s) => {
        s.lang = 'en';
      });
    });
  });

  const withSubForms = (expanded) => (
    <FormCard
      variant="home"
      title="Parent"
      version="1"
      subFormCount={2}
      subSynced={1036}
      expanded={expanded}
    />
  );

  it('shows the aggregate badge on the collapsed header', () => {
    const { getByTestId } = render(withSubForms(false));
    expect(getByTestId('subsum-synced')).toBeTruthy();
  });

  it('hides the aggregate badge once the card is expanded', () => {
    const { queryByTestId } = render(withSubForms(true));
    expect(queryByTestId('subsum-synced')).toBeNull();
    // Expander itself still renders (the sub-form label / chevron remain).
    expect(queryByTestId('subform-toggle')).toBeTruthy();
  });
});
