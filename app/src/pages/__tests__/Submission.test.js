import React from 'react';
import { render, fireEvent, within } from '@testing-library/react-native';
import Submission from '../Submission';
import { crudDataPoints } from '../../database/crud';
import { FormState, UIState, UserState } from '../../store';

// background-task imports expo-task-manager, whose native module jest-expo can't load.
jest.mock('../../lib/background-task', () => ({}));
jest.mock('../../database/crud', () => ({
  crudDataPoints: {
    countFamilyByStatus: jest.fn(),
    getFamilyByStatus: jest.fn(),
    getMonitoringStats: jest.fn(),
    selectDataPointsByFormAndSubmitted: jest.fn(),
  },
  crudForms: {},
}));

const navigation = { push: jest.fn(), navigate: jest.fn(), addListener: jest.fn(() => jest.fn()) };

const row = (id, extra) => ({
  id,
  uuid: `u-${id}`,
  name: `DP ${id}`,
  submitted: 1,
  createdAt: '2026-09-01T08:00:00.000Z',
  syncedAt: '2026-09-02T08:00:00.000Z',
  json: null,
  locallyCreated: 0,
  ...extra,
});

describe('Submission list (APP-586)', () => {
  beforeEach(() => {
    UIState.update((s) => {
      s.lang = 'en';
    });
    UserState.update((s) => {
      s.id = 1;
    });
    FormState.update((s) => {
      s.form = { id: 1, formId: 100, name: 'Registration', parentId: null };
      s.previousForm = null;
    });
    crudDataPoints.countFamilyByStatus.mockResolvedValue({ draft: 3, pending: 0, synced: 2 });
    // DP 1: downloaded, but monitored in the app later than DP 3 was registered.
    crudDataPoints.getMonitoringStats.mockResolvedValue([
      { uuid: 'u-1', submissionCount: 1, draftCount: 0, lastSubmissionAt: '2026-09-20T08:00:00Z' },
    ]);
    crudDataPoints.selectDataPointsByFormAndSubmitted.mockResolvedValue([
      row(1),
      row(2),
      row(3, { locallyCreated: 1, submittedAt: '2026-09-10T08:00:00.000Z' }),
    ]);
  });

  it('lists rows latest first by activity: monitoring and app submissions count', async () => {
    const { findByTestId, getAllByTestId } = render(
      <Submission navigation={navigation} route={{ params: { name: 'Registration' } }} />,
    );
    await findByTestId('submission-item-1');
    expect(getAllByTestId(/^submission-item-/).map((el) => el.props.testID)).toEqual([
      'submission-item-1',
      'submission-item-3',
      'submission-item-2',
    ]);
  });

  it('shows family-wide counts on the status chips of a registration list', async () => {
    const { findByTestId, getByTestId } = render(
      <Submission navigation={navigation} route={{ params: { name: 'Registration' } }} />,
    );
    await findByTestId('submission-item-1');
    expect(within(getByTestId('chip-all')).getByText('All 3')).toBeTruthy();
    expect(within(getByTestId('chip-draft')).getByText('Draft 3')).toBeTruthy();
    expect(within(getByTestId('chip-synced')).getByText('Synced 2')).toBeTruthy();
  });

  it('groups the family drafts by form under a labelled header', async () => {
    crudDataPoints.getFamilyByStatus.mockResolvedValue([
      row(7, { submitted: 0, groupFormId: 100, groupName: 'Registration' }),
      row(8, { submitted: 0, groupFormId: 100, groupName: 'Registration' }),
      row(9, { submitted: 0, groupFormId: 200, groupName: 'Monitoring', groupParentId: 100 }),
    ]);
    const { findByTestId, getByTestId, queryByTestId } = render(
      <Submission navigation={navigation} route={{ params: { name: 'Registration' } }} />,
    );
    fireEvent.press(await findByTestId('chip-draft'));
    expect(await findByTestId('group-fam-Registration')).toBeTruthy();
    expect(getByTestId('group-fam-Monitoring')).toBeTruthy();
    expect(getByTestId('submission-item-7')).toBeTruthy();
    expect(getByTestId('submission-item-9')).toBeTruthy();
    expect(queryByTestId('submission-item-1')).toBeNull();
  });
});
