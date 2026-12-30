import React, { useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  SectionList,
  ToastAndroid,
  PermissionsAndroid,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import * as DocumentPicker from 'expo-document-picker';
import { useSQLiteContext } from 'expo-sqlite';
import * as Sentry from '@sentry/react-native';
import { FormState, UIState, BuildParamsState } from '../../store';
import { helpers, i18n } from '../../lib';
import { compressImage, persistImage } from '../../lib/image-compressor';
import { crudDataPoints } from '../../database/crud';
import {
  BaseLayout,
  ImageView,
  AttachmentView,
  SubtitleContent,
  SectionLabel,
  formDataDetailsStyles as getSharedStyles,
} from '../../components';
import FormDataNavigation from './FormDataNavigation';
import { QUESTION_TYPES } from '../../lib/constants';
import MIME_TYPES from '../../lib/mime_types';
import useTheme from '../../lib/theme';

const FormDataDetails = ({ navigation, route }) => {
  const theme = useTheme();
  const sharedStyles = getSharedStyles(theme);
  const selectedForm = FormState.useState((s) => s.form);
  const currentValues = FormState.useState((s) => s.currentValues);
  const [currentPage, setCurrentPage] = useState(0);
  const [retakingKey, setRetakingKey] = useState(null);
  const activeLang = UIState.useState((s) => s.lang);
  const imageQuality = BuildParamsState.useState((s) => s.imageQuality);
  const trans = i18n.text(activeLang);
  const db = useSQLiteContext();

  const datapointId = route?.params?.id;
  // Retake only repairs local rows still waiting to upload
  const canRetake = !!datapointId && !route?.params?.isSynced;

  const ensureCameraPermission = async () => {
    const isGranted = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.CAMERA);
    if (isGranted) {
      return true;
    }
    const askPermission = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.CAMERA, {
      title: trans.imageStoragePerm,
      message: trans.imageCameraPerm,
      buttonNeutral: trans.imageAskLater,
      buttonNegative: trans.buttonCancel,
      buttonPositive: trans.buttonOk,
    });
    return askPermission === PermissionsAndroid.RESULTS.GRANTED;
  };

  // Shared tail for both repair paths — camera and gallery differ only in the
  // picker call that produces imageUri.
  const savePhoto = async (questionKey, imageUri) => {
    setRetakingKey(questionKey);
    try {
      let newUri = imageUri;
      try {
        const compressed = await compressImage(imageUri, imageQuality);
        newUri = compressed.uri;
      } catch (error) {
        Sentry.captureMessage(`Image compression failed for ${imageUri}`);
        Sentry.captureException(error);
      }
      // Move out of the purgeable cache dir so the photo survives until synced
      newUri = await persistImage(newUri);
      const updatedValues = { ...currentValues, [questionKey]: newUri };
      FormState.update((s) => {
        s.currentValues = updatedValues;
      });
      await crudDataPoints.updateJson(db, datapointId, updatedValues);
      // The Submission list caches its rows and only refetches on mount or on
      // refreshPage. Without this it keeps showing the File missing badge, and
      // re-opening this screen reseeds currentValues from the stale row.
      UIState.update((s) => {
        s.refreshPage = true;
      });
      ToastAndroid.show(trans.retakeSuccess, ToastAndroid.LONG);
    } finally {
      setRetakingKey(null);
    }
  };

  const handleRetake = async (questionKey) => {
    const allowed = await ensureCameraPermission();
    if (!allowed) {
      return;
    }
    const result = await ImagePicker.launchCameraAsync({ base64: true });
    if (result?.canceled) {
      return;
    }
    await savePhoto(questionKey, result.assets[0].uri);
  };

  /**
   * No permission request is necessary for launching the image library.
   * docs: https://docs.expo.dev/versions/latest/sdk/imagepicker/#usage
   */
  const handlePickFromGallery = async (questionKey) => {
    const result = await ImagePicker.launchImageLibraryAsync({ base64: true });
    if (result?.canceled) {
      return;
    }
    await savePhoto(questionKey, result.assets[0].uri);
  };

  const handleReattach = async (questionKey, rule = null) => {
    const { allowedFileTypes } = rule || {};
    const fileTypes = allowedFileTypes?.length
      ? allowedFileTypes.map((t) => MIME_TYPES?.[t] || 'application/octet-stream')
      : '*/*';
    const result = await DocumentPicker.getDocumentAsync({
      multiple: false,
      type: fileTypes,
      copyToCacheDirectory: true,
    });
    if (result?.canceled || !result?.assets?.length) {
      return;
    }
    setRetakingKey(questionKey);
    try {
      // Move out of the purgeable cache dir so the file survives until synced
      const newUri = await persistImage(result.assets[0].uri, 'attachments');
      const updatedValues = { ...currentValues, [questionKey]: newUri };
      FormState.update((s) => {
        s.currentValues = updatedValues;
      });
      await crudDataPoints.updateJson(db, datapointId, updatedValues);
      UIState.update((s) => {
        s.refreshPage = true;
      });
      ToastAndroid.show(trans.reattachSuccess, ToastAndroid.LONG);
    } finally {
      setRetakingKey(null);
    }
  };

  const formJSON = selectedForm?.json;

  // Parsing the form definition is the heavy step (some forms are ~200 KB).
  // Memoized so it runs once per form instead of on every Next/Back, retake
  // or language re-render — that repeated parse of a large form is what made
  // this screen freeze.
  const form = useMemo(() => {
    try {
      return formJSON ? JSON.parse(formJSON) : {};
    } catch (error) {
      Sentry.captureException(error);
      return {};
    }
  }, [formJSON]);

  // Skip question groups without any answered question — repeat-suffixed
  // keys (qid-1, qid-2, ...) count for their base question id
  const questionGroups = useMemo(() => {
    const answeredQuestionIds = new Set(
      Object.entries(currentValues)
        .filter(
          ([, value]) => value != null && value !== '' && !(Array.isArray(value) && !value.length),
        )
        .map(([key]) => key.split('-')[0]),
    );
    return (form?.question_group || []).filter((qg) =>
      qg?.question?.some((q) => answeredQuestionIds.has(`${q.id}`)),
    );
  }, [form, currentValues]);

  const totalPage = questionGroups.length || 0;
  // Memoized so it is a stable dependency for the sections useMemo below.
  const currentGroup = useMemo(
    () => questionGroups[currentPage] || {},
    [questionGroups, currentPage],
  );

  // Create sections data for SectionList
  const sections = useMemo(() => {
    const questions = currentGroup?.question || [];
    const numberOfRepeat =
      Object.entries(currentValues).filter(([key]) => {
        const [questionID] = key.split('-');
        return questionID === `${questions?.[0]?.id}`;
      }).length || 1;
    return Array.from({ length: numberOfRepeat }, (_, i) => ({
      repeatIndex: i,
      title: currentGroup?.repeatable
        ? `${currentGroup?.label || currentGroup?.name} #${i + 1}`
        : currentGroup?.label || currentGroup?.name,
      data: questions.map((q, qx) => ({
        ...q,
        id: i === 0 ? q.id : `${q.id}-${i}`,
        keyform: `${i + 1}.${qx + 1}`,
        answer: currentValues?.[i === 0 ? q.id : `${q.id}-${i}`],
      })),
    }));
  }, [currentGroup, currentValues]);

  const renderItem = ({ item: q, index: qIndex }) => {
    const { label, type, source, option, answer } = q;

    if (q.type === QUESTION_TYPES.attachment && answer) {
      const fileName = answer.split('/').pop();
      const fileExtension = fileName.split('.').pop();
      if (helpers.isImageFile(fileExtension)) {
        return (
          // Keyed on the question alone: ImageView derives its error state from
          // the uri, so a replacement file updates it in place instead of
          // remounting and re-running the load from scratch.
          <ImageView
            key={q.id}
            label={q.label}
            uri={answer}
            textTestID={`text-question-${qIndex}`}
            imageTestID={`image-question-${qIndex}`}
            missingText={trans.attachmentMissingText}
            retakeLabel={trans.buttonReattachFile}
            loadFailedText={trans.photoLoadFailedText}
            tryAgainLabel={trans.buttonTryAgain}
            serverMissingText={trans.mediaNotOnServerText}
            onRetake={canRetake ? () => handleReattach(q.id, q.rule) : null}
            isRetaking={retakingKey === q.id}
            processingLabel={trans.compressingImage}
          />
        );
      }
      return (
        <AttachmentView
          key={q.id}
          label={q.label}
          uri={answer}
          index={qIndex}
          missingText={trans.attachmentMissingText}
          reattachLabel={trans.buttonReattachFile}
          openLabel={trans.openFileButton}
          openFailedText={trans.openFileFailedText}
          serverMissingText={trans.mediaNotOnServerText}
          onReattach={canRetake ? () => handleReattach(q.id, q.rule) : null}
          isReattaching={retakingKey === q.id}
          processingLabel={trans.compressingImage}
        />
      );
    }
    if ([QUESTION_TYPES.image, QUESTION_TYPES.signature].includes(q.type) && answer) {
      // Signatures are excluded from both repair paths: replacing one with an
      // arbitrary picked image would weaken what it attests to.
      const isPhoto = canRetake && q.type === QUESTION_TYPES.image;
      return (
        <ImageView
          key={q.id}
          label={q.label}
          uri={answer}
          textTestID={`text-question-${qIndex}`}
          imageTestID={`image-question-${qIndex}`}
          missingText={trans.fileMissingText}
          retakeLabel={trans.buttonRetakePhoto}
          galleryLabel={trans.buttonFromGallery}
          loadFailedText={trans.photoLoadFailedText}
          tryAgainLabel={trans.buttonTryAgain}
          serverMissingText={trans.mediaNotOnServerText}
          onRetake={isPhoto ? () => handleRetake(q.id) : null}
          onPickGallery={isPhoto ? () => handlePickFromGallery(q.id) : null}
          isRetaking={retakingKey === q.id}
          processingLabel={trans.compressingImage}
        />
      );
    }
    return (
      <View key={q.keyform} style={sharedStyles.listItem}>
        <View style={sharedStyles.listItemContent}>
          <Text style={sharedStyles.listItemTitle} testID={`text-question-${qIndex}`}>
            {label}
          </Text>
          <SubtitleContent
            index={qIndex}
            answer={answer}
            type={type}
            source={source}
            option={option}
          />
        </View>
      </View>
    );
  };

  const renderSectionHeader = ({ section }) => (
    <SectionLabel style={styles.sectionTitle}>{section.title}</SectionLabel>
  );

  useEffect(
    () =>
      navigation.addListener('beforeRemove', () => {
        // Reset the detail buffer on the way out, but never block the back.
        // The old code called preventDefault() unconditionally and only
        // re-dispatched when currentValues was non-empty; clearing it here then
        // re-fired beforeRemove with an empty buffer, hit the no-dispatch branch,
        // and trapped the user on an empty screen with a dead back button.
        if (Object.keys(currentValues).length) {
          FormState.update((s) => {
            s.currentValues = {};
          });
        }
      }),
    [navigation, currentValues],
  );

  return (
    <BaseLayout
      title={route?.params?.name}
      rightComponent={false}
      headerBg={theme.bg.surfaceElevated3}
    >
      {totalPage > 0 && (
        <View
          style={[
            styles.stepHeader,
            {
              backgroundColor: theme.bg.surfaceElevated3,
              borderBottomColor: theme.border.listDivider,
            },
          ]}
        >
          <Text style={[styles.stepIndicator, { color: theme.text.secondary }]}>
            {`${trans.stepLabel || 'Step'} ${currentPage + 1} ${
              trans.ofLabel || 'of'
            } ${totalPage}`}
            {currentGroup?.label || currentGroup?.name
              ? ` — ${currentGroup.label || currentGroup.name}`
              : ''}
          </Text>
        </View>
      )}
      <View style={styles.listContainer}>
        <SectionList
          sections={sections}
          renderItem={renderItem}
          renderSectionHeader={renderSectionHeader}
          keyExtractor={(item) => item.keyform}
          contentContainerStyle={styles.sectionList}
          initialNumToRender={8}
          maxToRenderPerBatch={8}
          windowSize={7}
        />
      </View>
      <FormDataNavigation
        totalPage={totalPage}
        currentPage={currentPage}
        setCurrentPage={setCurrentPage}
      />
    </BaseLayout>
  );
};

const styles = StyleSheet.create({
  stepHeader: {
    paddingHorizontal: 16,
    paddingBottom: 16,
    borderBottomLeftRadius: 24,
    borderBottomRightRadius: 24,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  stepIndicator: {
    fontSize: 14,
    fontWeight: '400',
  },
  sectionTitle: {
    paddingTop: 16,
    paddingBottom: 8,
    paddingHorizontal: 16,
  },
  listContainer: {
    width: '100%',
    flex: 1,
  },
  sectionList: {
    flexGrow: 1,
  },
});

export default FormDataDetails;
