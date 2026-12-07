/* eslint-disable no-console */
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Platform,
  ToastAndroid,
  BackHandler,
  ActivityIndicator,
  StyleSheet,
  View,
  Text,
} from 'react-native';
import { Button } from '@rneui/themed';
import Icon from 'react-native-vector-icons/Ionicons';
import * as SQLite from 'expo-sqlite';
import * as Sentry from '@sentry/react-native';
import * as Crypto from 'expo-crypto';
import moment from 'moment';
import FormContainer from '../form/FormContainer';
import { SaveDialogMenu, SaveDropdownMenu } from '../form/support';
import { BaseLayout, ConfirmDialog } from '../components';
import { crudDataPoints, crudForms } from '../database/crud';
import { persistSubmission, refreshStorageWarning } from '../lib/submission-fallback';
import useTheme from '../lib/theme';

import { UserState, UIState, FormState } from '../store';
import {
  generateDataPointName,
  getDurationInMinutes,
  resolveSubmissionName,
  transformAnswers,
} from '../form/lib';
import { getAssignmentAdmName } from '../form/lib/assignment-admin';
import { i18n } from '../lib';
import crudJobs from '../database/crud/crud-jobs';
import { SYNC_FORM_SUBMISSION_TASK_NAME, QUESTION_TYPES, jobStatus } from '../lib/constants';

/**
 * Geoshape question ids by name. A monitoring form and its registration parent share question
 * names, not ids, so this is how a monitoring geoshape finds the parent's question in the index.
 */
const geoshapeIdsByName = (json) =>
  (json?.question_group || [])
    .flatMap((group) => group?.question || [])
    .filter((q) => q?.type === QUESTION_TYPES.geoshape && q?.name)
    .reduce((acc, q) => ({ ...acc, [q.name]: q.id }), {});

const FormPage = ({ navigation, route }) => {
  const selectedForm = FormState.useState((s) => s.form);
  const surveyDuration = FormState.useState((s) => s.surveyDuration);
  const surveyStart = FormState.useState((s) => s.surveyStart);
  const currentValues = FormState.useState((s) => s.currentValues);
  const hasUnsavedChanges = FormState.useState((s) => s.hasUnsavedChanges);
  const cascades = FormState.useState((s) => s.cascades);
  const repeats = FormState.useState((s) => s.repeats);
  const userId = UserState.useState((s) => s.id);
  const [showDialogMenu, setShowDialogMenu] = useState(false);
  const [showDropdownMenu, setShowDropdownMenu] = useState(false);
  const [showExitConfirmationDialog, setShowExitConfirmationDialog] = useState(false);
  const activeGroupIndex = FormState.useState((s) => s.activeGroup);
  const totalGroupCount = FormState.useState((s) => s.totalGroup);
  const activeGroupLabel = FormState.useState((s) => s.activeGroupLabel);
  const activeLang = UIState.useState((s) => s.lang);
  const trans = i18n.text(activeLang);
  const theme = useTheme();

  const currentFormId = route?.params?.id;
  // continue saved submission
  const savedDataPointId = route?.params?.dataPointId;
  const isNewSubmission = route?.params?.newSubmission;
  // A monitoring form has a non-null parentId; its parent datapoint name rides in on
  // route.params.subTitle (set by FormOptions when the monitoring form is opened).
  const isMonitoring = !!selectedForm?.parentId;
  const parentDatapointName = route?.params?.subTitle;
  // Resolved from the local DB when subTitle is absent (see the effect below).
  const [resolvedParentName, setResolvedParentName] = useState(null);
  // The enumerator's administration, resolved once from administrator.sqlite (see the effect
  // below). Names an untitled registration `<admin> - MMM YYYY` to match the web frontend.
  const [assignmentAdmName, setAssignmentAdmName] = useState(null);
  // A monitoring submission's identity is always its parent datapoint name; use whichever
  // source we have. Drives both the header title and the persisted submission name.
  const effectiveParentName = parentDatapointName || resolvedParentName;
  const [currentDataPoint, setCurrentDataPoint] = useState({});
  const [loading, setLoading] = useState(false);
  const db = SQLite.useSQLiteContext();
  const submissionUuidRef = useRef(route?.params?.uuid || Crypto.randomUUID());
  // Writes made by the app itself — loading a draft, clearing the form — are not
  // changes by the user. Pullstate dispatches subscriptions synchronously inside
  // update() (_updateState iterates clientSubscriptions in a plain loop), so raising
  // this before an update and lowering it after covers exactly that update.
  const suppressTrackingRef = useRef(false);

  // Runs `write` with change tracking off. Synchronous by design: an async callback
  // would leave tracking disabled while unrelated writes land.
  const withoutTracking = (write) => {
    suppressTrackingRef.current = true;
    try {
      write();
    } finally {
      suppressTrackingRef.current = false;
    }
  };

  const formJSON = useMemo(() => {
    if (!selectedForm?.json) {
      return {};
    }
    return JSON.parse(selectedForm.json);
  }, [selectedForm]);

  // A monitoring submission's identity is its PARENT datapoint's name. It normally rides in on
  // route.params.subTitle, but some entry paths (e.g. opening a monitoring draft from a family
  // view) don't carry it. Resolve it from the local DB by the shared family uuid + parent form,
  // so the header title and the persisted name never fall back to the form name.
  useEffect(() => {
    if (!isMonitoring || parentDatapointName || !selectedForm?.parentId) {
      return undefined;
    }
    let cancelled = false;
    crudForms
      .getByFormId(db, { formId: selectedForm.parentId })
      .then((parentForm) =>
        parentForm?.id
          ? crudDataPoints.getByUUID(db, { uuid: submissionUuidRef.current, form: parentForm.id })
          : null,
      )
      .then((parentDp) => {
        if (!cancelled && parentDp?.name) {
          setResolvedParentName(parentDp.name);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isMonitoring, parentDatapointName, selectedForm?.parentId, db]);

  // Resolve the enumerator's administration once, for the untitled-registration fallback name.
  useEffect(() => {
    let cancelled = false;
    getAssignmentAdmName(db)
      .then((name) => {
        if (!cancelled) {
          setAssignmentAdmName(name);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [db]);

  // APP-606: load the previous round's answers once, so each supported question can show a
  // read-only "Last reported value" hint. Monitoring forms only, fully offline. The cutoff is
  // now for a new form and the draft's createdAt when reopening, so the current submission is
  // never its own reference. Any failure leaves previousValues empty and the form is unchanged.
  useEffect(() => {
    if (!isMonitoring || !selectedForm?.formId || !userId) {
      return undefined;
    }
    let cancelled = false;
    const resolveCutoff = async () => {
      if (!savedDataPointId) {
        return new Date().toISOString();
      }
      const draft = await crudDataPoints.selectDataPointById(db, { id: savedDataPointId });
      return draft?.createdAt || new Date().toISOString();
    };
    resolveCutoff()
      .then((cutoff) =>
        crudDataPoints.selectPreviousSubmission(db, {
          uuid: submissionUuidRef.current,
          user: userId,
          backendFormId: selectedForm.formId,
          cutoff,
        }),
      )
      .then((answers) => {
        if (!cancelled && answers) {
          FormState.update((s) => {
            s.previousValues = answers;
          });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      FormState.update((s) => {
        s.previousValues = {};
      });
    };
  }, [isMonitoring, selectedForm?.formId, userId, savedDataPointId, db]);

  const refreshForm = useCallback(async () => {
    const { cascades: cascadesFiles } = formJSON || {};
    if (cascadesFiles?.length) {
      await cascadesFiles.reduce(async (prev, csFile) => {
        await prev;
        const [dbFile] = csFile?.split('/')?.slice(-1) || [];
        const connDB = await SQLite.openDatabaseAsync(dbFile, { useNewConnection: true });
        await connDB.closeAsync();
      }, Promise.resolve());
    }

    // Suppressed, and not merely for tidiness: subscribers run inside _updateState
    // after the new state is committed, so the subscription below would fire on
    // `currentValues = {}` and set hasUnsavedChanges back to true in a nested update
    // — leaving the flag raised on a form with no answers in it.
    withoutTracking(() => {
      FormState.update((s) => {
        s.surveyStart = null;
        s.currentValues = {};
        s.visitedQuestionGroup = [];
        s.cascades = {};
        s.surveyDuration = 0;
        s.repeats = {};
        s.hasUnsavedChanges = false;
        s.feedback = {};
      });
    });
  }, [formJSON]);

  /**
   * Publish what the geoshape field needs for overlap detection, and drop the previous form's
   * verdicts.
   *
   * `polygonValidation` is cleared rather than left: FormState outlives this screen, and a
   * stored pass keyed on a question id from the last form would be read by this one's submit
   * gate. The signature check would catch it, but a verdict belonging to another submission
   * should not be in reach at all.
   *
   * GEO-007 D-6 scopes candidates to REGISTRATION plots, so a monitoring form checks against its
   * parent. `forms.parentId` is the parent's backend form id — Home stores the API's `parent`
   * there, and FormOptions / `selectLatestFormVersion` match it against `formId`. Scoping to the
   * monitoring form itself queried an index with no rows and returned a confident pass.
   *
   * The question has to move too: index rows carry the parent's question ids, and the two forms
   * share question NAMES, not ids — the same mapping monitoring prefill uses (FormContainer).
   * `overlapQuestionIds` maps this form's geoshape ids to the parent's; it is `null` for a
   * registration form (ids are used as they are) and `{}` until the parent resolves, so a
   * Validate pressed in between refuses rather than passes.
   */
  useEffect(() => {
    const parentId = selectedForm?.parentId || null;
    FormState.update((s) => {
      s.submissionUuid = submissionUuidRef.current;
      s.overlapFormId = parentId || selectedForm?.formId || null;
      s.overlapQuestionIds = parentId ? {} : null;
      s.polygonValidation = {};
    });
    if (!parentId) {
      return () => {};
    }
    let active = true;
    crudForms
      .getByFormId(db, { formId: parentId })
      .then((parent) => {
        if (!active || !parent?.json) {
          return;
        }
        const parentIds = geoshapeIdsByName(JSON.parse(parent.json));
        const ownIds = geoshapeIdsByName(formJSON);
        const mapped = Object.entries(ownIds)
          .filter(([name]) => parentIds[name] != null)
          .reduce((acc, [name, id]) => ({ ...acc, [id]: parentIds[name] }), {});
        FormState.update((s) => {
          s.overlapQuestionIds = mapped;
        });
      })
      .catch((error) => Sentry.captureException(error));
    return () => {
      active = false;
    };
  }, [selectedForm, db, formJSON]);

  useEffect(() => {
    // FormState is global and outlives this screen, so a flag left raised by the last
    // form would make the very first back press prompt, and the last form's validation
    // messages would greet a blank new submission. Reset on mount.
    FormState.update((s) => {
      s.hasUnsavedChanges = false;
      s.feedback = {};
    });

    // Subscribing catches every writer — fields, prefill, geo, autofield, map — and
    // any added later, which setting the flag at each call site would not. Installed
    // once: it captures nothing that changes.
    const unsubscribe = FormState.subscribe(
      (s) => s.currentValues,
      () => {
        if (suppressTrackingRef.current) {
          return;
        }
        FormState.update((s) => {
          s.hasUnsavedChanges = true;
        });
      },
    );

    return unsubscribe;
  }, []);

  // Every exit returns to the screen that opened the form — the list the user was
  // working in, which refetches and shows what just happened. Home is only a fallback
  // for a stack with nothing to go back to (restored state, a future deep link).
  const leaveForm = () => {
    // Home stays mounted below and computes its card counts once, so it has to be
    // told. This replaces navigating to Home purely to trigger that refresh.
    UIState.update((s) => {
      s.refreshPage = true;
    });
    if (navigation.canGoBack()) {
      navigation.goBack();
      return;
    }
    navigation.navigate('Home');
  };

  const handleOnPressArrowBackButton = async () => {
    if (hasUnsavedChanges) {
      setShowDialogMenu(true);
      return;
    }
    await refreshForm();
    leaveForm();
  };

  // Queues the upload job. Deliberately non-fatal: the answers are what matter, and
  // SyncService recreates a missing job on its next pass. Reported so that a job
  // insert failing systematically cannot hide behind that.
  const queueSyncJob = async (info = null) => {
    try {
      const activeJob = await crudJobs.getActiveJob(db, SYNC_FORM_SUBMISSION_TASK_NAME);
      if (activeJob) {
        return;
      }
      const infoVal = info ? { info } : {};
      await crudJobs.addJob(db, {
        user: userId,
        type: SYNC_FORM_SUBMISSION_TASK_NAME,
        status: jobStatus.PENDING,
        ...infoVal,
      });
    } catch (error) {
      Sentry.captureMessage('[FormPage] could not queue the sync job, saving anyway');
      Sentry.captureException(error);
    }
  };

  // Shared tail for both save paths. 'saved' and 'fallback' are durable, so leaving
  // the screen is safe; 'failed' means the answers exist only in the Pullstate store,
  // and navigating away would discard them.
  const finishSave = async (result, successText) => {
    if (result === 'failed') {
      if (Platform.OS === 'android') {
        ToastAndroid.show(trans.saveFailedKeepOpenText, ToastAndroid.LONG);
      }
      return;
    }
    if (Platform.OS === 'android') {
      ToastAndroid.show(
        result === 'fallback' ? trans.savedToDeviceText : successText,
        ToastAndroid.LONG,
      );
    }
    await refreshStorageWarning();
    await refreshForm();
    leaveForm();
  };

  // Matches the web frontend: an untitled registration is named by the enumerator's
  // administration and the current month, else the plain "Untitled".
  const untitledName = assignmentAdmName
    ? `${assignmentAdmName} - ${moment().format('MMM YYYY')}`
    : trans.untitled;

  const handleOnSaveAndExit = async () => {
    const { dpName, dpGeo } = generateDataPointName(formJSON, currentValues, cascades);
    const jsonAnswers = transformAnswers(currentValues, formJSON);
    try {
      const saveData = {
        form: currentFormId,
        user: userId,
        name: resolveSubmissionName({
          dpName,
          isMonitoring,
          parentName: effectiveParentName,
          untitledText: untitledName,
        }),
        submitted: 0,
        duration: surveyDuration,
        json: jsonAnswers,
        uuid: submissionUuidRef.current,
        geo: dpGeo,
        // A draft save is a deliberate overwrite, so each save mints a fresh
        // key. Only an unintended replay reuses one.
        submissionKey: Crypto.randomUUID(),
      };

      const duration = getDurationInMinutes(surveyStart) + surveyDuration;
      const payload = {
        ...currentDataPoint,
        ...saveData,
        duration: duration === 0 ? 1 : duration,
        repeats: Object.keys(repeats).length ? JSON.stringify(repeats) : null,
        syncedAt: null,
        ...(isNewSubmission ? { locallyCreated: 1 } : {}),
      };
      /**
       * GEO-006 D-6: the index rows land inside the same transaction as the datapoint, so a
       * polygon can never exist in `datapoints` without its index row. Null for a form with no
       * overlap-enabled geoshape, which then takes the plain single-statement path.
       */
      const geometryContext = selectedForm?.formId
        ? { formId: selectedForm.formId, formJson: formJSON }
        : null;
      const result = await persistSubmission(db, payload, isNewSubmission, geometryContext);
      await finishSave(result, trans.successSaveDatapoint);
    } catch (error) {
      Sentry.captureMessage('[FormPage] Cannot save draft submissions');
      Sentry.captureException(error);
      if (Platform.OS === 'android') {
        ToastAndroid.show(trans.saveFailedKeepOpenText, ToastAndroid.LONG);
      }
    }
  };

  const handleShowExitConfirmationDialog = () => {
    setShowDropdownMenu(false);
    setShowDialogMenu(false);
    setShowExitConfirmationDialog(true);
  };

  const handleOnExit = async () => {
    await refreshForm();
    return leaveForm();
  };

  const handleOnSubmitForm = async (values) => {
    try {
      const answers = transformAnswers(values.answers, formJSON);

      const datapoitName = resolveSubmissionName({
        dpName: values?.name,
        isMonitoring,
        parentName: effectiveParentName,
        untitledText: untitledName,
      });
      const submitData = {
        form: currentFormId,
        user: userId,
        name: datapoitName,
        geo: values.geo,
        submitted: 1,
        duration: surveyDuration,
        json: answers,
        uuid: submissionUuidRef.current,
        locallyCreated: 1,
        // Minted once here and resent unchanged on every retry. saveAsPending
        // clears syncedAt but never this, which is what makes a retry a replay
        // rather than a second submission.
        submissionKey: Crypto.randomUUID(),
      };
      const duration = getDurationInMinutes(surveyStart) + surveyDuration;
      const payload = {
        ...currentDataPoint,
        ...submitData,
        duration: duration === 0 ? 1 : duration,
        syncedAt: null,
      };
      /**
       * GEO-006 D-6: the index rows land inside the same transaction as the datapoint, so a
       * polygon can never exist in `datapoints` without its index row. Null for a form with no
       * overlap-enabled geoshape, which then takes the plain single-statement path.
       */
      const geometryContext = selectedForm?.formId
        ? { formId: selectedForm.formId, formJson: formJSON }
        : null;
      const result = await persistSubmission(db, payload, isNewSubmission, geometryContext);
      if (result !== 'failed') {
        /**
         * Create a new job for syncing form submissions.
         */
        await queueSyncJob(route.params?.uuid);
        // Kick the upload immediately instead of waiting for the interval tick.
        // SyncService.onSync owns the lock, WiFi-only gate and status bar; offline
        // submits fall back to the interval once connectivity returns.
        UIState.update((s) => {
          s.instantSync += 1;
        });
      }
      await finishSave(result, trans.successSubmitted);
    } catch (error) {
      Sentry.captureMessage('[FormPage] Cannot submit submissions');
      Sentry.captureException(error);
      if (Platform.OS === 'android') {
        ToastAndroid.show(trans.saveFailedKeepOpenText, ToastAndroid.LONG);
      }
    }
  };

  useEffect(() => {
    const backHandler = BackHandler.addEventListener('hardwareBackPress', () => {
      if (hasUnsavedChanges) {
        setShowDialogMenu(true);
        return true;
      }
      refreshForm();
      return false;
    });
    return () => backHandler.remove();
  }, [hasUnsavedChanges, refreshForm]);

  const fetchSavedSubmission = useCallback(async () => {
    if (!savedDataPointId) {
      return;
    }
    setLoading(true);
    try {
      const dpValue = await crudDataPoints.selectDataPointById(db, { id: savedDataPointId });
      setCurrentDataPoint(dpValue);
      /**
       * A saved datapoint already has an identity, and this session must use it. Not every caller
       * passes `uuid` in the route (reopening a draft from the list does not), and the random one
       * minted above then (a) failed to exclude the plot from its own overlap check, so a reopened
       * draft overlapped itself at 100%, and (b) keyed the geometry index rows written on save to
       * a uuid no datapoint has.
       */
      if (dpValue?.uuid) {
        submissionUuidRef.current = dpValue.uuid;
        FormState.update((s) => {
          s.submissionUuid = dpValue.uuid;
        });
      }
      const jsonData = dpValue?.json;
      // No stored answers (the datapoint synced without its JSON file, or the
      // column is corrupt): open the form empty rather than prefilled.
      if (jsonData && Object.keys(jsonData).length) {
        // A stored cascade answer is a bare id; the field expects an array.
        (formJSON?.question_group || [])
          .flatMap((qg) => qg.question)
          .filter((q) => q.type === QUESTION_TYPES.cascade)
          .forEach((q) => {
            const val = jsonData[q.id];
            if (val && !Array.isArray(val)) {
              jsonData[q.id] = [val];
            }
          });
        // The stored answers arriving in state is not the user changing them.
        withoutTracking(() => {
          FormState.update((s) => {
            s.currentValues = jsonData;
          });
        });
      }
    } catch (err) {
      Sentry.captureException(err);
    } finally {
      // Always leave the loading state, or the page shows a spinner forever.
      setLoading(false);
    }
  }, [db, savedDataPointId, formJSON]);

  useEffect(() => {
    fetchSavedSubmission();
  }, [fetchSavedSubmission]);

  // Header identity (APP-598). Title = the datapoint's own name; a monitoring submission
  // shows its parent datapoint name, a registration falls back to the form name until a
  // meta question produces a name. The breadcrumb is parent-form › this-form for monitoring,
  // or just the form name for a registration.
  const liveDpName = generateDataPointName(formJSON, currentValues, cascades)?.dpName;
  const formName = route?.params?.name;
  const headerTitle = isMonitoring
    ? effectiveParentName || liveDpName || formName
    : liveDpName || formName;
  // Registration: the breadcrumb would just repeat the form name already in the title, so
  // it is hidden (null). Monitoring: the title is the parent datapoint name, so the breadcrumb
  // shows this monitoring form's own name (not a parent › child path).
  const breadcrumb = isMonitoring ? formName : null;
  // Progress counts the GROUPS the user actually navigates (D-6). transformForm can collapse
  // or expand the raw JSON by dependencies, so we take totalGroup minus the synthetic Overview
  // step — the same count the groups sheet shows — instead of the raw formJSON group count,
  // which can differ (e.g. 12 raw vs 4 navigable) and left the header disagreeing with the sheet.
  const questionGroupCount = totalGroupCount > 0 ? totalGroupCount - 1 : 0;
  const isOverviewStep = totalGroupCount > 0 && activeGroupIndex >= questionGroupCount;

  return (
    <BaseLayout
      title={headerTitle}
      headerBg={theme.bg.surfaceElevated3}
      leftComponent={
        <Button type="clear" onPress={handleOnPressArrowBackButton} testID="arrow-back-button">
          <Icon name="arrow-back" size={18} color={theme.topNav.icon} />
        </Button>
      }
      rightComponent={
        <SaveDropdownMenu
          visible={showDropdownMenu}
          setVisible={setShowDropdownMenu}
          anchor={
            <Button
              type="clear"
              testID="form-page-kebab-menu"
              onPress={() => setShowDropdownMenu(true)}
            >
              <Icon name="ellipsis-vertical" size={18} color={theme.topNav.icon} />
            </Button>
          }
          handleOnExit={handleShowExitConfirmationDialog}
          handleOnSaveAndExit={handleOnSaveAndExit}
        />
      }
    >
      <View
        style={[
          styles.formHeader,
          {
            backgroundColor: theme.bg.surfaceElevated3,
            borderBottomWidth: StyleSheet.hairlineWidth,
            borderBottomColor: theme.border.listDivider,
          },
        ]}
      >
        {breadcrumb ? (
          <Text style={[styles.breadcrumb, { color: theme.text.secondary }]} numberOfLines={2}>
            {breadcrumb}
          </Text>
        ) : null}
        {questionGroupCount > 0 && (
          <View style={[styles.stepCard, { backgroundColor: theme.bg.surfaceTertiary }]}>
            {!isOverviewStep && (
              <Text style={[styles.stepCardStep, { color: theme.text.secondary }]}>
                {`${trans.stepLabel || 'Step'} ${activeGroupIndex + 1} ${
                  trans.ofLabel || 'of'
                } ${questionGroupCount}`}
              </Text>
            )}
            {activeGroupLabel ? (
              <Text style={[styles.stepCardGroup, { color: theme.topNav.text }]} numberOfLines={2}>
                {activeGroupLabel}
              </Text>
            ) : null}
          </View>
        )}
      </View>
      {!loading ? (
        <FormContainer
          forms={formJSON}
          onSubmit={handleOnSubmitForm}
          setShowDialogMenu={setShowDialogMenu}
          db={db}
          isNewSubmission={isNewSubmission}
        />
      ) : (
        <View style={styles.loadingContainer}>
          <ActivityIndicator />
        </View>
      )}
      <SaveDialogMenu
        visible={showDialogMenu}
        setVisible={setShowDialogMenu}
        handleOnExit={handleShowExitConfirmationDialog}
        handleOnSaveAndExit={handleOnSaveAndExit}
      />
      <ConfirmDialog
        visible={showExitConfirmationDialog}
        danger
        title={trans.confirmExitTitle}
        message={trans.confirmExit}
        testID="exit-confirmation-dialog"
        onClose={() => setShowExitConfirmationDialog(false)}
        actions={[
          {
            label: trans.buttonCancel,
            type: 'secondary',
            onPress: () => setShowExitConfirmationDialog(false),
            testID: 'exit-confirmation-cancel',
          },
          {
            label: trans.buttonExit,
            type: 'danger',
            onPress: handleOnExit,
            testID: 'exit-confirmation-ok',
          },
        ]}
      />
    </BaseLayout>
  );
};

const styles = StyleSheet.create({
  formHeader: {
    paddingHorizontal: 16,
    paddingTop: 4,
    paddingBottom: 16,
    borderBottomLeftRadius: 24,
    borderBottomRightRadius: 24,
  },
  breadcrumb: {
    fontSize: 15,
    lineHeight: 22,
    fontWeight: '400',
  },
  stepCard: {
    minHeight: 56,
    marginTop: 8,
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 14,
    justifyContent: 'center',
  },
  stepCardStep: {
    fontSize: 13,
  },
  stepCardGroup: {
    fontSize: 17,
    fontWeight: '700',
    lineHeight: 22,
  },
  loadingContainer: {
    flex: 1,
    flexDirection: 'column',
    justifyContent: 'center',
  },
});

export default FormPage;
