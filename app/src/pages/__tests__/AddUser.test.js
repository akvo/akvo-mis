import React from 'react';
import { render, renderHook, fireEvent, act, waitFor } from '@testing-library/react-native';
import { useNavigation } from '@react-navigation/native';

import AddUser from '../AddUser';
import { UserState } from '../../store';
import api from '../../lib/api';
import { crudForms, crudUsers } from '../../database/crud';

jest.mock('expo-sqlite');

jest.mock('expo-crypto');

jest.mock('../../lib/api');
jest.mock('../../database/crud');

// Mock the hook instead of calling it directly
jest.mock('expo-sqlite', () => ({
  ...jest.requireActual('expo-sqlite'),
  useSQLiteContext: jest.fn().mockReturnValue({
    transaction: jest.fn(),
    closeAsync: jest.fn(),
  }),
}));

const mockDb = {
  transaction: jest.fn(),
  closeAsync: jest.fn(),
};

describe('AddUserPage', () => {
  beforeEach(() => {
    // The page counts existing users on mount; the crud layer returns an array of rows
    crudUsers.getAllUsers.mockResolvedValue([]);
  });

  test('renders correctly', () => {
    // react-test-renderer's create() renders nothing outside act() under React 19
    const tree = render(<AddUser />).toJSON();
    expect(tree).toMatchSnapshot();
  });
  test('only passcode is required', async () => {
    const { result: navigationRef } = renderHook(() => useNavigation());
    const navigation = navigationRef.current;
    const { getByText, getByTestId } = render(<AddUser navigation={navigation} />);
    const saveButton = getByTestId('button-save');
    expect(saveButton).toBeDefined();
    fireEvent.press(saveButton);

    await waitFor(() => {
      const errorText = getByText('Passcode is required');
      expect(errorText).toBeDefined();
    });
  });

  test('submit passcode correctly', async () => {
    /**
     * Mock existing users count: 1
     */
    const existingUserData = [
      {
        id: 1,
        name: 'User1',
        active: 1,
        token: 'tokenUser1',
      },
    ];
    /**
     * mock No passcode available: the crud layer returns the matching row, or null
     */
    crudUsers.checkPasscode.mockResolvedValue(null);

    const { result: navigationRef } = renderHook(() => useNavigation());
    const navigation = navigationRef.current;
    // Must render before the page: a render() after it leaves the page queries detached
    const { result: userStateRef } = renderHook(() => UserState.useState((s) => s));
    const { getByTestId } = render(<AddUser navigation={navigation} />);

    const passcodeEl = getByTestId('input-name');
    expect(passcodeEl).toBeDefined();

    const passcodeVal = 's3crEt';
    fireEvent.changeText(passcodeEl, passcodeVal);

    const saveButton = getByTestId('button-save');
    expect(saveButton).toBeDefined();
    fireEvent.press(saveButton);

    const newUser = {
      id: 2,
      name: 'User2',
      active: 0,
      token: 'tokenUser2',
    };

    const mockResponse = {
      name: newUser.name,
      syncToken: newUser.token,
      formsUrl: [
        {
          id: 21,
          version: '1',
          url: '/form/21',
        },
      ],
    };

    api.post.mockImplementation(() => Promise.resolve({ data: mockResponse }));
    crudForms.addForm.mockImplementation(() =>
      Promise.resolve({ id: 21, userId: 2, formJSON: '{"form":"21", "question_group":[]}' }),
    );
    /**
     * Mock switch active user and insert new user
     */
    const allUsers = [...existingUserData, newUser].map((u) =>
      u.id === newUser.id ? { ...u, active: 1 } : { ...u, active: 0 },
    );
    const mockSelectSql = jest.fn((query, params, successCallback) => {
      successCallback(null, { rows: { length: allUsers.length, _array: allUsers } });
    });
    mockDb.transaction.mockImplementation((transactionFunction) => {
      transactionFunction({
        executeSql: mockSelectSql,
      });
    });

    act(() => {
      // switch current user with the new one
      UserState.update((s) => {
        s.id = newUser.id;
        s.name = newUser.name;
      });
    });

    const { name: currentUserName } = userStateRef.current;
    expect(currentUserName).toEqual('User2');

    await new Promise((resolve) => {
      setTimeout(resolve, 500);
    });

    await waitFor(() => {
      expect(navigation.navigate).toHaveBeenCalledWith('Home', { newForms: true });
    });
  });

  test('rejects a passcode that already belongs to a user', async () => {
    crudUsers.checkPasscode.mockResolvedValue({ id: 1, name: 'User1', password: 's3crEt' });

    const { result: navigationRef } = renderHook(() => useNavigation());
    const navigation = navigationRef.current;
    const { getByTestId, findByText } = render(<AddUser navigation={navigation} />);

    fireEvent.changeText(getByTestId('input-name'), 's3crEt');
    fireEvent.press(getByTestId('button-save'));

    expect(await findByText('Passcode already exists')).toBeDefined();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('should redirect to list users when click arrow back', () => {
    const { result: navigationRef } = renderHook(() => useNavigation());
    const navigation = navigationRef.current;
    const { getByTestId } = render(<AddUser navigation={navigation} />);

    const arrowBackEl = getByTestId('arrow-back-button');
    expect(arrowBackEl).toBeDefined();
    fireEvent.press(arrowBackEl);

    expect(navigation.navigate).toHaveBeenCalledWith('Users');
  });
});
