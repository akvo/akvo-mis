import React, { Suspense, useCallback, useEffect } from 'react';
import { View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import NetInfo from '@react-native-community/netinfo';
import * as Notifications from 'expo-notifications';
import * as TaskManager from 'expo-task-manager';
import * as BackgroundTask from 'expo-background-task';
import * as Sentry from '@sentry/react-native';
import * as Location from 'expo-location';
import { SENTRY_DSN, SENTRY_ENV } from '@env';
import { SQLiteProvider } from 'expo-sqlite';
import * as SplashScreen from 'expo-splash-screen';

import Navigation, { reactNavigationIntegration } from './src/navigation';
import { UIState, AuthState, UserState, BuildParamsState, FormState } from './src/store';
import { crudUsers, crudConfig, crudDataPoints } from './src/database/crud';
import { api } from './src/lib';
import { StatusBanner, SyncService } from './src/components';
import backgroundTask, {
  defineSyncFormVersionTask,
  defineSyncDatapointBackgroundTask,
} from './src/lib/background-task';
import crudJobs from './src/database/crud/crud-jobs';
import {
  SYNC_DATAPOINT_BACKGROUND_TASK_NAME,
  SYNC_FORM_SUBMISSION_TASK_NAME,
  SYNC_FORM_VERSION_TASK_NAME,
  DATABASE_NAME,
  DATABASE_VERSION,
  MAX_ATTEMPT,
  jobStatus,
} from './src/lib/constants';
import { tables, openDatabase } from './src/database';
import { recoverPendingSubmissions, refreshStorageWarning } from './src/lib/submission-fallback';
import sql from './src/database/sql';
import {
  m03,
  m04,
  m05,
  m06,
  m07,
  m08,
  m09,
  m10,
  m11,
  m12,
  m13,
  m14,
  m15,
  m16,
} from './src/database/migrations';

export const setNotificationHandler = () =>
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldPlaySound: true,
      shouldSetBadge: true,
    }),
  });

setNotificationHandler();
defineSyncFormVersionTask();
defineSyncDatapointBackgroundTask();

// Hold the native splash up through the first launch's bootstrap (DB migrate,
// config, session) and hide it in finishInit() once the app is ready to render.
// Without this it auto-hides the instant React mounts, so the splash only
// flickers and can't be seen.
SplashScreen.preventAutoHideAsync();

TaskManager.defineTask(SYNC_FORM_SUBMISSION_TASK_NAME, async () => {
  try {
    const db = await openDatabase();
    const pendingToSync = await crudDataPoints.selectSubmissionToSync(db);
    const activeJob = await crudJobs.getActiveJob(db, SYNC_FORM_SUBMISSION_TASK_NAME);

    if (activeJob?.status === jobStatus.ON_PROGRESS) {
      if (activeJob.attempt < MAX_ATTEMPT && pendingToSync.length) {
        /**
         * Job is still in progress,
         * but we still have pending items; then increase the attempt value.
         */
        await crudJobs.updateJob(db, activeJob.id, {
          attempt: activeJob.attempt + 1,
        });
      }

      if (activeJob.attempt === MAX_ATTEMPT) {
        /**
         * If the status is still IN PROGRESS and has reached the maximum attempts,
         * set it to PENDING when there are still pending sync items,
         * delete the job when it's finish and there are no pending items.
         */

        if (pendingToSync.length) {
          await crudJobs.updateJob(db, activeJob.id, {
            status: jobStatus.PENDING,
            attempt: 0, // RESET attempt to 0
          });
        } else {
          await crudJobs.deleteJob(db, activeJob.id);
        }
      }
    }

    if (
      activeJob?.status === jobStatus.PENDING ||
      (activeJob?.status === jobStatus.FAILED && activeJob?.attempt <= MAX_ATTEMPT)
    ) {
      await crudJobs.updateJob(db, activeJob.id, {
        status: jobStatus.ON_PROGRESS,
      });
      await backgroundTask.syncFormSubmission(db, activeJob);
    }
    await db.closeAsync();
    return BackgroundTask.BackgroundTaskResult.Success;
  } catch (err) {
    Sentry.captureMessage(`[${SYNC_FORM_SUBMISSION_TASK_NAME}] Define task manager failed`);
    Sentry.captureException(err);
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
});

Sentry.init({
  dsn: SENTRY_DSN,
  // Set tracesSampleRate to 1.0 to capture 100%
  // of transactions for performance monitoring.
  // We recommend adjusting this value in production
  tracesSampleRate: 1.0,
  enableInExpoDevelopment: true,
  // If `true`, Sentry will try to print out useful debugging information if something goes wrong with sending the event.
  // Set it to `false` in production
  environment: SENTRY_ENV,
  debug: false,
  enableAppStartTracking: true,
  enableNativeFramesTracking: true,
  enableStallTracking: true,
  enableUserInteractionTracing: true,
  integrations: [reactNavigationIntegration],
});

// Declared at module scope so their identity never changes. SQLiteProvider keys its
// setup effect on `onInit` and its cleanup closes the database, so a function
// recreated on every render tears the connection down mid-session and every screen
// holding it from useSQLiteContext() throws on its next write.
const handleInitConfig = async (db) => {
  // Read imperatively rather than subscribing: a subscription re-renders App, which
  // changes the onInit identity and triggers exactly that teardown.
  const {
    serverURL: serverURLState,
    dataSyncInterval: syncValue,
    gpsThreshold,
    gpsAccuracyLevel,
    geoLocationTimeout,
    imageQuality,
    saveToGallery,
    appVersion,
  } = BuildParamsState.getRawState();
  const configExist = await crudConfig.getConfig(db);
  const serverURL = configExist?.serverURL || serverURLState;
  const syncInterval = configExist?.syncInterval || syncValue;
  if (!configExist) {
    await crudConfig.addConfig(db, {
      appVersion,
      serverURL,
      syncInterval,
      gpsThreshold,
      gpsAccuracyLevel,
      geoLocationTimeout,
      imageQuality,
      saveToGallery,
    });
  }
  if (serverURL) {
    BuildParamsState.update((s) => {
      s.serverURL = serverURL;
    });
    api.setServerURL(serverURL);
  }
  if (configExist) {
    /**
     * Update settings values from database
     */
    BuildParamsState.update((s) => {
      s.dataSyncInterval = configExist.syncInterval;
      s.gpsThreshold = configExist.gpsThreshold;
      s.gpsAccuracyLevel = configExist.gpsAccuracyLevel;
      s.geoLocationTimeout = configExist.geoLocationTimeout;
      s.imageQuality = configExist.imageQuality || 'low';
      s.saveToGallery = configExist.saveToGallery || 0;
      // APP-649: only an explicit 0 defers media; a missing column (pre-migration)
      // stays ON, matching the sync gate's `!== 0`.
      s.downloadMediaOnSync = configExist.downloadMediaOnSync === 0 ? 0 : 1;
      // `validatePolygonShape` / `validatePolygonArea` are deliberately NOT restored, and the
      // columns are deliberately still there. Polygon severity is the form author's call from
      // 2026-09-21 (`geoConfig.validateShape` / `validateArea`), so a leftover device value must
      // not reach the resolver - a device where someone once toggled the old switch off would
      // otherwise keep downgrading every form, invisibly to the programme. GEO-002 D-4
      // specified this retreat and specified leaving the columns: migration 11 is a rung in the
      // version ladder, and dropping it would strand any device still on user_version 10.
    });

    UserState.update((s) => {
      s.syncWifiOnly = configExist?.syncWifiOnly;
    });

    // Saved by Settings > Language (APP-487); drives the interface and translated questions.
    if (configExist.lang) {
      UIState.update((s) => {
        s.lang = configExist.lang;
      });
      FormState.update((s) => {
        s.lang = configExist.lang;
      });
    }

    // Saved by Settings > Appearance (APP-487); drives the light/dark theme.
    if (configExist.darkModePreference) {
      UIState.update((s) => {
        s.darkModePreference = configExist.darkModePreference;
      });
    }
  }
};

const handleCheckSession = async (db) => {
  // check users exist
  const user = await crudUsers.getActiveUser(db);
  if (!user) {
    UIState.update((s) => {
      s.currentPage = 'GetStarted';
    });
    return;
  }
  if (user.token) {
    api.setToken(user.token);
    UserState.update((s) => {
      s.id = user.id;
      s.name = user.name;
      s.password = user.password;
    });
    AuthState.update((s) => {
      s.token = user.token;
      s.authenticationCode = user.password;
    });
    UIState.update((s) => {
      s.currentPage = 'Home';
    });
  }
};

// Runs on every launch, migration or not: config, session, then any submission that
// had to fall back to a file because SQLite refused it last time.
const finishInit = async (db) => {
  await handleInitConfig(db);
  await handleCheckSession(db);
  await recoverPendingSubmissions(db);
  await refreshStorageWarning();
  // App is ready — reveal it. Swallow the rare "already hidden" rejection.
  await SplashScreen.hideAsync().catch(() => {});
};

const migrateDbIfNeeded = async (db) => {
  // Connection-level pragma: wait up to 5s for a concurrent writer instead of
  // failing immediately with "database is locked" (SQLITE_BUSY).
  await db.execAsync('PRAGMA busy_timeout = 5000;');
  let { user_version: currentDbVersion } = await db.getFirstAsync('PRAGMA user_version');
  if (currentDbVersion >= DATABASE_VERSION) {
    await finishInit(db);
    return;
  }

  // WAL mode must be set outside a transaction — it is a connection-level pragma.
  // user_version = 1 is set immediately after so a crash here is safely retried.
  if (currentDbVersion === 0) {
    await db.execAsync(`PRAGMA journal_mode = 'wal';`);
    await db.execAsync('PRAGMA user_version = 1');
    currentDbVersion = 1;
  }

  // Each subsequent step is wrapped in a transaction that sets user_version atomically.
  // If the migration throws, the transaction rolls back and user_version stays at the
  // previous value, so the same step is retried on next launch. Every migration's up()
  // function must be idempotent (addNewColumn / createTable already check for existence).
  if (currentDbVersion === 1) {
    await sql.withTransaction(db, async (txDb) => {
      await tables.reduce(async (prev, t) => {
        await prev;
        await sql.createTable(txDb, t.name, t.fields);
      }, Promise.resolve());
      await txDb.execAsync('PRAGMA user_version = 2');
    });
    currentDbVersion = 2;
  }
  if (currentDbVersion === 2) {
    await sql.withTransaction(db, async (txDb) => {
      await m03.up(txDb);
      await txDb.execAsync('PRAGMA user_version = 3');
    });
    currentDbVersion = 3;
  }
  if (currentDbVersion === 3) {
    await sql.withTransaction(db, async (txDb) => {
      await m04.up(txDb);
      await txDb.execAsync('PRAGMA user_version = 4');
    });
    currentDbVersion = 4;
  }
  if (currentDbVersion === 4) {
    await sql.withTransaction(db, async (txDb) => {
      await m05.up(txDb);
      await txDb.execAsync('PRAGMA user_version = 5');
    });
    currentDbVersion = 5;
  }
  if (currentDbVersion === 5) {
    await sql.withTransaction(db, async (txDb) => {
      await m06.up(txDb);
      await txDb.execAsync('PRAGMA user_version = 6');
    });
    currentDbVersion = 6;
  }
  if (currentDbVersion === 6) {
    await sql.withTransaction(db, async (txDb) => {
      await m07.up(txDb);
      await txDb.execAsync('PRAGMA user_version = 7');
    });
    currentDbVersion = 7;
  }
  if (currentDbVersion === 7) {
    await sql.withTransaction(db, async (txDb) => {
      await m08.up(txDb);
      await txDb.execAsync('PRAGMA user_version = 8');
    });
    currentDbVersion = 8;
  }
  if (currentDbVersion === 8) {
    await sql.withTransaction(db, async (txDb) => {
      await m09.up(txDb);
      await txDb.execAsync('PRAGMA user_version = 9');
    });
    currentDbVersion = 9;
  }
  if (currentDbVersion === 9) {
    await sql.withTransaction(db, async (txDb) => {
      await m10.up(txDb);
      await txDb.execAsync('PRAGMA user_version = 10');
    });
    currentDbVersion = 10;
  }
  if (currentDbVersion === 10) {
    await sql.withTransaction(db, async (txDb) => {
      await m11.up(txDb);
      await txDb.execAsync('PRAGMA user_version = 11');
    });
    currentDbVersion = 11;
  }
  if (currentDbVersion === 11) {
    await sql.withTransaction(db, async (txDb) => {
      await m12.up(txDb);
      await txDb.execAsync('PRAGMA user_version = 12');
    });
    currentDbVersion = 12;
  }
  if (currentDbVersion === 12) {
    await sql.withTransaction(db, async (txDb) => {
      await m13.up(txDb);
      await txDb.execAsync('PRAGMA user_version = 13');
    });
    currentDbVersion = 13;
  }
  if (currentDbVersion === 13) {
    await sql.withTransaction(db, async (txDb) => {
      await m14.up(txDb);
      await txDb.execAsync('PRAGMA user_version = 14');
    });
    currentDbVersion = 14;
  }
  if (currentDbVersion === 14) {
    await sql.withTransaction(db, async (txDb) => {
      await m15.up(txDb);
      await txDb.execAsync('PRAGMA user_version = 15');
    });
    currentDbVersion = 15;
  }
  if (currentDbVersion === 15) {
    await sql.withTransaction(db, async (txDb) => {
      await m16.up(txDb);
      await txDb.execAsync('PRAGMA user_version = 16');
    });
    currentDbVersion = 16;
  }

  // Every DATABASE_VERSION bump sends exactly one launch down this path. Without
  // this, the upgrade launch never sets the server URL, token or user id, and the
  // app looks logged out until it is restarted.
  await finishInit(db);
};

const BannerLayout = () => {
  const bannerVisible = UIState.useState((s) => s.bannerVisible);
  return (
    <SafeAreaView style={{ flex: 1 }} edges={bannerVisible ? ['bottom'] : []}>
      <View style={{ flex: 1 }}>
        <Navigation />
      </View>
      <StatusBanner />
    </SafeAreaView>
  );
};

const App = () => {
  const locationIsGranted = UserState.useState((s) => s.locationIsGranted);

  useEffect(() => {
    const unsubscribe = NetInfo.addEventListener((state) => {
      UIState.update((s) => {
        s.online = state.isConnected;
        s.networkType = state.type?.toUpperCase();
      });
    });

    return () => {
      unsubscribe();
    };
  }, []);

  const handleOnRegisterTask = useCallback(async () => {
    try {
      const allTasks = await TaskManager.getRegisteredTasksAsync();
      const registered = allTasks.map((a) => a.taskName);

      await allTasks.reduce(async (prev, a) => {
        await prev;
        if (
          [
            SYNC_FORM_SUBMISSION_TASK_NAME,
            SYNC_FORM_VERSION_TASK_NAME,
            SYNC_DATAPOINT_BACKGROUND_TASK_NAME,
          ].includes(a.taskName)
        ) {
          await backgroundTask.registerBackgroundTask(a.taskName);
        }
      }, Promise.resolve());

      // All three tasks are (re-)registered when absent. The two sync tasks need
      // it because a 403 unregisters them (the device stops polling once its person
      // is deactivated); without re-registering, reopening after reactivation would
      // leave sync dead. The datapoint background task needs it for a different
      // reason (APP-649): it was defined but had NO initial registration path
      // anywhere, so it never ran — the whole background monitoring + media drain
      // was dead. The 403 flow never unregisters it, so there is nothing
      // "switched off deliberately" to respect; force it on so the OS tick runs.
      await [
        SYNC_FORM_VERSION_TASK_NAME,
        SYNC_FORM_SUBMISSION_TASK_NAME,
        SYNC_DATAPOINT_BACKGROUND_TASK_NAME,
      ]
        .filter((name) => !registered.includes(name))
        .reduce(async (prev, name) => {
          await prev;
          await backgroundTask.registerBackgroundTask(name);
        }, Promise.resolve());
    } catch (error) {
      Sentry.captureMessage(`handleOnRegisterTask`);
      Sentry.captureException(error);
    }
  }, []);

  useEffect(() => {
    handleOnRegisterTask();
  }, [handleOnRegisterTask]);

  const requestAccessLocation = useCallback(async () => {
    if (locationIsGranted) {
      return;
    }
    const { status } = await Location.requestForegroundPermissionsAsync();
    if (status === 'granted') {
      UserState.update((s) => {
        s.locationIsGranted = true;
      });
    }
  }, [locationIsGranted]);

  useEffect(() => {
    requestAccessLocation();
  }, [requestAccessLocation]);

  return (
    <SafeAreaProvider>
      <Suspense fallback={null}>
        <SQLiteProvider databaseName={DATABASE_NAME} onInit={migrateDbIfNeeded}>
          <BannerLayout />
          <SyncService />
        </SQLiteProvider>
      </Suspense>
    </SafeAreaProvider>
  );
};

export default Sentry.wrap(App);
