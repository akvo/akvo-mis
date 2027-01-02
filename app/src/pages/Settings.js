import React from 'react';
import { ScrollView, StyleSheet } from 'react-native';
import * as Sentry from '@sentry/react-native';
import { useSQLiteContext } from 'expo-sqlite';

import { BaseLayout, SettingRow, SettingSection } from '../components';
import { config } from './Settings/config';
import { UIState, BuildParamsState } from '../store';
import { i18n } from '../lib';
import { crudConfig } from '../database/crud';

const darkModeOptions = ['auto', 'light', 'dark'];
const darkModeLabels = { auto: 'appearanceAuto', light: 'appearanceLight', dark: 'appearanceDark' };

const Settings = ({ navigation }) => {
  const activeLang = UIState.useState((s) => s.lang);
  const darkModePreference = UIState.useState((s) => s.darkModePreference) || 'auto';
  const trans = i18n.text(activeLang);
  const nonEnglish = activeLang !== 'en';
  const authenticationType = BuildParamsState.useState((s) => s.authenticationType);
  const db = useSQLiteContext();

  const handleCycleDarkMode = async () => {
    const nextIndex = (darkModeOptions.indexOf(darkModePreference) + 1) % darkModeOptions.length;
    const next = darkModeOptions[nextIndex];
    UIState.update((s) => {
      s.darkModePreference = next;
    });
    try {
      await crudConfig.updateConfig(db, { darkModePreference: next });
    } catch (err) {
      Sentry.captureException(err);
    }
  };

  const goToForm = (id) => {
    const findConfig = config.find((c) => c?.id === id);
    navigation.navigate('SettingsForm', { id, name: findConfig?.name });
  };

  return (
    <BaseLayout title={trans.settingsPageTitle} rightComponent={false}>
      <BaseLayout.Content>
        <ScrollView contentContainerStyle={styles.content}>
          <SettingSection title={trans.settingsApplication} testID="settings-section-application">
            {config.map((c, i) => (
              <SettingRow
                key={c.id}
                icon={c.icon}
                label={nonEnglish ? i18n.transform(activeLang, c)?.name : c.name}
                onPress={() => goToForm(c.id)}
                testID={`goto-settings-form-${i}`}
              />
            ))}
            {/* Show this only if no code_assignment in auth type */}
            {!authenticationType.includes('code_assignment') && (
              <SettingRow
                icon="add-circle-outline"
                label={trans.settingAddFormTitle}
                onPress={() => navigation.navigate('AddNewForm', {})}
                testID="add-more-forms"
              />
            )}
            <SettingRow
              icon="language-outline"
              label={trans.langTitle}
              onPress={() => navigation.navigate('Language')}
              testID="settings-language"
            />
            <SettingRow
              icon="cloud-download-outline"
              label={trans.offlineDataTitle}
              onPress={() => navigation.navigate('OfflineData')}
              testID="settings-offline-data"
            />
            <SettingRow
              icon="contrast-outline"
              label={trans.appearance}
              description={trans[darkModeLabels[darkModePreference]]}
              onPress={handleCycleDarkMode}
              testID="dark-mode-toggle"
            />
            <SettingRow
              icon="help-circle-outline"
              label={trans.about}
              onPress={() => navigation.navigate('About')}
              testID="settings-about"
            />
          </SettingSection>
        </ScrollView>
      </BaseLayout.Content>
    </BaseLayout>
  );
};

const styles = StyleSheet.create({
  content: {
    paddingTop: 8,
    paddingBottom: 16,
  },
});

export default Settings;
