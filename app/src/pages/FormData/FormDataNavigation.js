import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { UIState } from '../../store';
import { i18n } from '../../lib';
import useTheme from '../../lib/theme';

const NavButton = ({ onPress, disabled, testID, containerStyle, textStyle, label }) => (
  <TouchableOpacity style={containerStyle} onPress={onPress} disabled={disabled} testID={testID}>
    <Text style={textStyle}>{label}</Text>
  </TouchableOpacity>
);

const FormDataNavigation = ({ totalPage, currentPage, setCurrentPage }) => {
  const theme = useTheme();
  const activeLang = UIState.useState((s) => s.lang);
  const trans = i18n.text(activeLang);

  const goBack = () => {
    setCurrentPage(currentPage - 1);
  };
  const goNext = () => {
    setCurrentPage(currentPage + 1);
  };

  const disabledBack = currentPage === 0;
  const disabledNext = currentPage === totalPage - 1;

  return (
    <View
      style={[
        styles.container,
        { backgroundColor: theme.bg.surfaceElevated3, borderTopColor: theme.border.listDivider },
      ]}
    >
      <NavButton
        onPress={goBack}
        disabled={disabledBack}
        testID="button-back"
        containerStyle={styles.backButton}
        textStyle={[
          styles.backText,
          { color: disabledBack ? theme.text.tertiary : theme.buttonGhost.color },
        ]}
        label={trans.buttonBack}
      />
      <NavButton
        onPress={goNext}
        disabled={disabledNext}
        testID="button-next"
        containerStyle={[
          styles.nextButton,
          { backgroundColor: disabledNext ? theme.bg.surfaceTertiary : theme.buttonPrimary.bg },
        ]}
        textStyle={[
          styles.nextText,
          { color: disabledNext ? theme.text.tertiary : theme.buttonPrimary.text },
        ]}
        label={trans.buttonNext}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 16,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  backButton: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 14,
  },
  backText: {
    fontSize: 18,
    fontWeight: '600',
  },
  nextButton: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 16,
    borderRadius: 16,
  },
  nextText: {
    fontSize: 18,
    fontWeight: '600',
  },
});

export default FormDataNavigation;
