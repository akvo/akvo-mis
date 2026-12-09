import React from 'react';
import { render, act } from '@testing-library/react-native';
import { NavigationContainer } from '@react-navigation/native';
import { BackHandler } from 'react-native';
import * as Notifications from 'expo-notifications';
import Navigation from '../index';
import { AuthState, UIState } from '../../store';

// The shared bottom-tabs mock lacks createBottomTabNavigator, which the tab bar needs since
// #503. Nothing below the navigator is rendered, as with the native-stack mock.
jest.mock('@react-navigation/bottom-tabs', () => {
  const { createContext } = jest.requireActual('react');
  return {
    BottomTabBarHeightContext: createContext(undefined),
    createBottomTabNavigator: () => ({ Navigator: () => null, Screen: () => null }),
  };
});

jest.mock('expo-notifications');
jest.mock('expo-task-manager');
jest.mock('../../lib/background-task');
jest.mock('../../lib/notification');

describe('Navigation Component', () => {
  const mockAddEventListener = jest.fn((taskName, taskFn) => {
    taskFn();
  });
  const mockRemoveEventListener = jest.fn();

  BackHandler.addEventListener = mockAddEventListener.mockImplementation(() => ({
    remove: jest.fn(),
  }));
  BackHandler.removeEventListener = mockRemoveEventListener;
  Notifications.addNotificationResponseReceivedListener.mockReturnValue({ remove: jest.fn() });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should call set up hardware back press function listener and allow navigation if user not logged in', () => {
    const { unmount } = render(
      <NavigationContainer>
        <Navigation />
      </NavigationContainer>,
    );

    act(() => {
      UIState.update((s) => {
        s.currentPage = 'GetStarted';
      });
      AuthState.update((s) => {
        s.token = null;
      });
    });

    expect(BackHandler.addEventListener).toHaveBeenCalledWith(
      'hardwareBackPress',
      expect.any(Function),
    );
    unmount();
  });

  it('should call set up hardware back press function listener and not allow navigation if user logged in', () => {
    const { unmount } = render(
      <NavigationContainer>
        <Navigation />
      </NavigationContainer>,
    );

    act(() => {
      UIState.update((s) => {
        s.currentPage = 'GetStarted';
      });
      AuthState.update((s) => {
        s.token = 'eyj Token';
      });
    });

    expect(BackHandler.addEventListener).toHaveBeenCalledWith(
      'hardwareBackPress',
      expect.any(Function),
    );
    unmount();
  });
});
