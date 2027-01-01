/* eslint-disable no-console */
import React, { useState, useEffect, useMemo, useCallback } from 'react';
import Icon from 'react-native-vector-icons/Ionicons';
import {
  BackHandler,
  Platform,
  StyleSheet,
  Text,
  ToastAndroid,
  TouchableOpacity,
} from 'react-native';
import * as Notifications from 'expo-notifications';
import * as Location from 'expo-location';
import * as Sentry from '@sentry/react-native';
import { useSQLiteContext } from 'expo-sqlite';
import { BaseLayout, ConfirmDialog, EmptyState, SyncButton } from '../components';
import {
  FormState,
  UserState,
  UIState,
  BuildParamsState,
  DatapointSyncState,
  AuthState,
} from '../store';
import useTheme from '../lib/theme';
import { crudForms, crudUsers, crudDataPoints } from '../database/crud';
import { api, cascades, i18n } from '../lib';
import { syncAllowedNow } from '../lib/media-gate';
import useVersionCheck from '../hooks/use-version-check';
import crudJobs from '../database/crud/crud-jobs';
import {
  SYNC_DATAPOINT_JOB_NAME,
  SYNC_FORM_SUBMISSION_TASK_NAME,
  jobStatus,
} from '../lib/constants';

const Home = ({ navigation, route }) => {
  const params = route?.params || null;
  const [search, setSearch] = useState(null);
  const [data, setData] = useState([]);
  const [appLang, setAppLang] = useState('en');
  const [loading, setloading] = useState(true);
  const [syncLoading, setSyncLoading] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);

  // Disable the sync button for the WHOLE sync sequence. `syncing` is owned by
  // SyncService.runSyncSequence (start → finally), so it spans registration
  // upload/download AND the monitoring pull + photo download that follow —
  // unlike `inProgress`, which a single phase clears mid-sequence, re-enabling
  // the button while monitoring is still downloading and letting a second tap
  // strand the state. A selector re-renders on every value, so it also catches a
  // sync already running at mount or started by SyncService's own job pickup.
  const datapointSyncRunning = DatapointSyncState.useState((s) => s.syncing);
  const locationIsGranted = UserState.useState((s) => s.locationIsGranted);
  const gpsAccuracyLevel = BuildParamsState.useState((s) => s.gpsAccuracyLevel);
  const gpsInterval = BuildParamsState.useState((s) => s.gpsInterval);
  const authenticationType = BuildParamsState.useState((s) => s.authenticationType);
  // Same rule as Settings' add-more-forms: assigned logins can't add forms themselves.
  const canAddForms = !authenticationType?.includes('code_assignment');
  const userId = UserState.useState((s) => s.id);
  const passcode = AuthState.useState((s) => s.authenticationCode);
  const isOnline = UIState.useState((s) => s.online);
  const syncWifiOnly = UserState.useState((s) => s.syncWifiOnly);
  const networkType = UIState.useState((s) => s.networkType);
  // "Sync Wi-Fi only" is on but the device is online over a non-Wi-Fi connection.
  // Drives the Sync button's blocked state; the tap itself re-checks live network
  // via syncAllowedNow so a stale store value never lets a cellular sync through.
  const wifiBlocked = !!syncWifiOnly && isOnline && !!networkType && networkType !== 'WIFI';
  const refreshPage = UIState.useState((s) => s.refreshPage);
  const activeLang = UIState.useState((s) => s.lang);
  const trans = i18n.text(activeLang);
  const theme = useTheme();
  const db = useSQLiteContext();

  const { id: currentUserId } = UserState.useState((s) => s);

  const {
    visible: updateDialogVisible,
    updateInfo,
    handleUpdate,
    handleSkip,
  } = useVersionCheck({ autoCheck: true });

  // Shared by parent cards and sub-form cards: a sub-form row has the same shape
  // (parentId, formId, json) so Submission opens it just like a registration form.
  const openSubmissionForm = (form) => {
    if (!form) {
      return;
    }
    FormState.update((s) => {
      s.form = form;
    });
    navigation.push('Submission', {
      id: form.id,
      name: form.name,
      formId: form.formId,
      draft: form?.draft,
    });
  };

  const goToSubmission = (id) => {
    openSubmissionForm(data.find((d) => d?.id === id));
  };

  const goToAddForm = () => {
    navigation.navigate('AddNewForm', {});
  };

  const goToUsers = () => {
    navigation.navigate('Users');
  };
  const syncAllForms = async (myForms = [], newForms = []) => {
    try {
      await cascades.dropFiles();
      const endpoints = [...myForms, ...newForms]?.map((d) => api.get(`/form/${d.formId}`));
      const results = await Promise.allSettled(endpoints);
      const responses = results.filter(({ status }) => status === 'fulfilled');
      const cascadeFiles = responses.flatMap(({ value: res }) => res.data.cascades);
      const downloadFiles = [...new Set(cascadeFiles)];

      await downloadFiles.reduce(async (prev, file) => {
        await prev;
        await cascades.download(api.getConfig().baseURL + file, file, true);
      }, Promise.resolve());

      await responses.reduce(async (prev, { value: res }) => {
        await prev;
        const { data: apiData } = res;
        const { id: formId, version, parent: parentId } = apiData;
        const findNew = newForms.find((n) => n.id === formId);
        await crudForms.upsertForm(db, {
          ...(findNew || {}),
          id: formId,
          parentId,
          userId,
          version,
          formJSON: apiData,
        });
      }, Promise.resolve());
    } catch (error) {
      Sentry.captureMessage('[Home] Unable sync all forms');
      Sentry.captureException(error);
      Promise.reject(error);
    }
  };

  const syncUserForms = async () => {
    const { data: apiData } = await api.post('/auth?keep_last_synced_at=true', { code: passcode });
    api.setToken(apiData.syncToken);

    const myForms = await crudForms.getMyForms(db);

    if (myForms.length > apiData.formsUrl.length) {
      const formsToDelete = myForms.filter(
        (mf) => !apiData.formsUrl.map((n) => n?.id).includes(mf.formId),
      );
      await formsToDelete.reduce(async (prev, mf) => {
        await prev;
        await crudForms.deleteForm(db, mf.id);
      }, Promise.resolve());
    }

    const newForms = apiData.formsUrl
      .filter((f) => !myForms?.map((mf) => mf.formId)?.includes(f.id))
      .map((f) => ({ ...f, formId: f.id }));

    await syncAllForms(myForms, newForms);
  };

  const runSyncSubmisionManually = async () => {
    UIState.update((s) => {
      s.isManualSynced = true;
    });
  };

  const handleOnSync = async () => {
    // Whole-sync Wi-Fi gate (APP-649): on cellular with "Sync Wi-Fi only" on, make NO
    // sync call (not even the re-auth/form pull) and tell the user why — instead of
    // silently withholding the upload while downloads run and the status bar lies green.
    if (!(await syncAllowedNow(db))) {
      ToastAndroid.show(trans.wifiBlockedSyncText, ToastAndroid.LONG);
      return;
    }
    setSyncLoading(true);
    try {
      await runSyncSubmisionManually();
      await syncUserForms();
      await crudUsers.updateLastSynced(db, userId);
      const existingDatapointJob = await crudJobs.getActiveJob(db, SYNC_DATAPOINT_JOB_NAME);
      if (!existingDatapointJob) {
        await crudJobs.addJob(db, {
          user: userId,
          type: SYNC_DATAPOINT_JOB_NAME,
          status: jobStatus.PENDING,
        });
      }
      const existingSubmissionJob = await crudJobs.getActiveJob(db, SYNC_FORM_SUBMISSION_TASK_NAME);
      if (!existingSubmissionJob) {
        await crudJobs.addJob(db, {
          user: userId,
          type: SYNC_FORM_SUBMISSION_TASK_NAME,
          status: jobStatus.PENDING,
        });
      }
      DatapointSyncState.update((s) => {
        s.inProgress = true;
        s.added = true;
      });
    } catch (error) {
      ToastAndroid.show(`[ERROR SYNC DATAPOINT]: ${error}`, ToastAndroid.LONG);
      Sentry.captureMessage('[Home] Unable to sync data-points');
      Sentry.captureException(error);
      setSyncLoading(false);
    }
  };

  const getUserForms = useCallback(async () => {
    /**
     * The Form List will be refreshed when:
     * - parameter change
     * - current user id exists
     * - active language change
     * - manual synced change as True
     */
    if (params || currentUserId || activeLang !== appLang || refreshPage) {
      if (activeLang !== appLang) {
        setAppLang(activeLang);
      }

      if (refreshPage) {
        UIState.update((s) => {
          s.refreshPage = false;
        });
      }

      try {
        const results = await crudForms.selectLatestFormVersion(db, { user: currentUserId });
        const forms = results.filter((r) => r?.userId === currentUserId);
        setData(forms);
        setloading(false);
        const pending = await crudDataPoints.countPendingSync(db, { user: currentUserId });
        setPendingCount(pending);
      } catch (error) {
        setloading(false);
        Sentry.captureMessage("[Home] Unable to refresh user's forms");
        Sentry.captureException(error);
        if (Platform.OS === 'android') {
          ToastAndroid.show(`SQL: ${error}`, ToastAndroid.SHORT);
        }
      }
    }
  }, [db, params, currentUserId, activeLang, appLang, refreshPage]);

  useEffect(() => {
    getUserForms();
  }, [getUserForms]);

  // Safeguard: refetch whenever Home regains focus (returning from Submission/FormPage),
  // so the card counts and pending badge are never left stale by a missed refreshPage tick.
  useEffect(() => {
    const unsubscribe = navigation.addListener('focus', () => {
      getUserForms();
    });
    return unsubscribe;
  }, [navigation, getUserForms]);

  // While a sync is running, monitoring rows are inserted continuously but the
  // card counts/badge only refresh on focus — so progress was only visible by
  // leaving and returning. Poll the same refresh every 3s during a sync.
  useEffect(() => {
    if (!syncLoading && !datapointSyncRunning) {
      return () => {};
    }
    const id = setInterval(getUserForms, 3000);
    return () => clearInterval(id);
  }, [syncLoading, datapointSyncRunning, getUserForms]);

  useEffect(() => {
    if (!updateDialogVisible) {
      return () => {};
    }
    // Dismissing suppresses the prompt for 24h, so it must be a deliberate
    // press on "Later" — not a stray back press. The dialog always offers it.
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => subscription.remove();
  }, [updateDialogVisible]);

  useEffect(() => {
    if (loading) {
      if (Platform.OS === 'android') {
        ToastAndroid.show(trans.downloadingData, ToastAndroid.SHORT);
      }
    }
  }, [loading, trans.downloadingData]);

  // One flat list, filtered by name (APP-585): no Latest/Earlier split — a mobile
  // assignment is never large enough to need it.
  const filteredData = useMemo(
    () =>
      data.filter(
        (d) => (search && d?.name?.toLowerCase().includes(search.toLowerCase())) || !search,
      ),
    [data, search],
  );

  useEffect(() => {
    const subscription = Notifications.addNotificationReceivedListener(() => {
      getUserForms();
    });

    return () => subscription.remove();
  }, [getUserForms]);

  const watchCurrentPosition = useCallback(
    async (unsubscribe = false) => {
      if (!locationIsGranted) {
        return;
      }
      const timeInterval = gpsInterval * 1000; // miliseconds
      /**
       * Subscribe to the user's current location
       * @tutorial https://docs.expo.dev/versions/latest/sdk/location/#locationwatchpositionasyncoptions-callback
       */
      const watch = await Location.watchPositionAsync(
        {
          accuracy: gpsAccuracyLevel,
          timeInterval,
        },
        (res) => {
          UserState.update((s) => {
            s.currentLocation = res;
          });
        },
      );

      if (unsubscribe) {
        watch.remove();
      }
    },
    [gpsAccuracyLevel, gpsInterval, locationIsGranted],
  );

  useEffect(() => {
    watchCurrentPosition();
    return () => {
      watchCurrentPosition(true);
    };
  }, [watchCurrentPosition]);

  useEffect(() => {
    const unsubsDataSync = DatapointSyncState.subscribe(
      (s) => s.inProgress,
      (inProgress) => {
        if (!syncLoading && inProgress) {
          setSyncLoading(true);
        }
        if (!inProgress) {
          setSyncLoading(false);
          // A finished sync drains pending rows — refresh the badge.
          crudDataPoints
            .countPendingSync(db, { user: userId })
            .then(setPendingCount)
            .catch(() => {});
        }
      },
    );

    return () => {
      unsubsDataSync();
    };
  }, [syncLoading, db, userId]);

  useEffect(() => {
    const unsub = UIState.subscribe(
      (s) => s.triggerSync,
      (triggered) => {
        if (!triggered) {
          return;
        }
        UIState.update((s) => {
          s.triggerSync = false;
        });
        // handleOnSync re-checks the live Wi-Fi gate itself; `wifiBlocked` here just
        // avoids the toast-then-return round-trip when we already know it is blocked.
        if (!syncLoading && !datapointSyncRunning && !wifiBlocked && isOnline) {
          handleOnSync();
        }
      },
    );
    return () => {
      unsub();
    };
  });

  return (
    <BaseLayout
      title={trans.homePageTitle}
      search={{
        show: true,
        placeholder: trans.homeSearch,
        value: search,
        action: setSearch,
      }}
      rightComponent={
        <TouchableOpacity
          style={[homeStyles.headerButton, { backgroundColor: theme.bg.surfaceTranslucent }]}
          onPress={goToUsers}
          testID="button-users"
        >
          <Icon name="person-circle-outline" size={20} color={theme.topNav.icon} />
        </TouchableOpacity>
      }
    >
      <BaseLayout.Content
        action={goToSubmission}
        data={filteredData}
        footer={
          canAddForms && (
            <TouchableOpacity
              style={homeStyles.addFormRow}
              onPress={goToAddForm}
              testID="home-add-form"
            >
              <Icon name="add-circle-outline" size={20} color={theme.text.tertiary} />
              <Text style={[homeStyles.addFormText, { color: theme.text.tertiary }]}>
                {trans.settingAddFormTitle}
              </Text>
            </TouchableOpacity>
          )
        }
      >
        {/* Only a truly empty list: a search with no match must not claim there are no forms */}
        {!loading && !data.length && (
          // The arrow ends on the centre line, over the Settings tab (A23); assigned
          // logins can't add forms, so they get no arrow (A8).
          <EmptyState
            arrowTip="centre"
            title={trans.emptyFormsTitle}
            body={canAddForms ? trans.emptyFormsBody : trans.emptyFormsAssignedBody}
            showArrow={canAddForms}
            style={{ backgroundColor: theme.bg.surfaceTertiary }}
            testID="home-empty-state"
          />
        )}
      </BaseLayout.Content>
      <SyncButton
        pending={pendingCount}
        online={isOnline}
        syncing={syncLoading || datapointSyncRunning}
        wifiBlocked={wifiBlocked}
        onPress={handleOnSync}
      />
      <ConfirmDialog
        visible={updateDialogVisible}
        title={trans.updateRequiredTitle}
        message={updateInfo.text}
        onClose={() => {}}
        actions={[
          {
            label: trans.buttonLater,
            type: 'secondary',
            onPress: handleSkip,
            testID: 'update-skip-button',
          },
          {
            label: trans.buttonUpdate,
            type: 'primary',
            onPress: handleUpdate,
            testID: 'update-confirm-button',
          },
        ]}
      />
    </BaseLayout>
  );
};

const homeStyles = StyleSheet.create({
  headerButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 4,
  },
  addFormRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    height: 24,
  },
  addFormText: {
    fontSize: 16,
    fontWeight: '500',
  },
});

export default Home;
