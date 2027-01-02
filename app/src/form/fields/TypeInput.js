/* eslint-disable react/jsx-props-no-spreading */
import React, { isValidElement } from 'react';
import { View } from 'react-native';
import { Input, Text } from '@rneui/themed';
import { FieldLabel } from '../support';
import getStyles from '../styles';
import useTheme from '../../lib/theme';

// A unit addon (e.g. "L", "kg") renders as a muted, vertically-centred label inside the field,
// not a filled gray block — the block was shorter than the 52px field and poked out its corner.
const addonUnitStyle = (theme) => ({ color: theme.text.tertiary, fontSize: 15, fontWeight: '500' });

export const addPreffix = (addonBefore, theme) => {
  if (!addonBefore) {
    return {};
  }
  const testID = 'field-preffix';
  const element = isValidElement(addonBefore) ? (
    <View testID={testID}>{addonBefore}</View>
  ) : (
    <Text testID={testID} style={addonUnitStyle(theme)}>
      {addonBefore}
    </Text>
  );
  return {
    leftIcon: element,
    leftIconContainerStyle: { marginVertical: 0, marginLeft: -4, marginRight: 8 },
  };
};

export const addSuffix = (addonAfter, theme) => {
  if (!addonAfter) {
    return {};
  }
  const testID = 'field-suffix';
  const element = isValidElement(addonAfter) ? (
    <View testID={testID}>{addonAfter}</View>
  ) : (
    <Text testID={testID} style={addonUnitStyle(theme)}>
      {addonAfter}
    </Text>
  );
  return {
    rightIcon: element,
    rightIconContainerStyle: { marginVertical: 0, marginRight: -4, marginLeft: 8 },
  };
};

const inputFieldStyle = (styles, { metaUUID, disabled, hasError }) => ({
  ...styles.inputFieldContainer,
  ...(metaUUID || disabled ? styles.inputFieldDisabled : {}),
  ...(hasError ? styles.inputFieldError : {}),
});

const TypeInput = ({
  onChange,
  value,
  keyform,
  id,
  label,
  required,
  requiredSign = '*',
  meta_uuid: metaUUID,
  disabled = false,
  addonAfter = null,
  addonBefore = null,
  tooltip = null,
  onFocus = null,
  hasError = false,
}) => {
  const theme = useTheme();
  const styles = getStyles(theme);
  const requiredValue = required ? requiredSign : null;
  const inputContainerStyle = inputFieldStyle(styles, { metaUUID, disabled, hasError });

  const handleFocus = () => {
    if (onFocus) {
      onFocus();
    }
  };

  return (
    <View>
      <FieldLabel keyform={keyform} name={label} tooltip={tooltip} requiredSign={requiredValue} />
      <Input
        inputContainerStyle={inputContainerStyle}
        inputStyle={{ color: theme.input.textInput }}
        renderErrorMessage={false}
        onChangeText={(val) => {
          if (onChange) {
            onChange(id, val);
          }
        }}
        value={value}
        testID="type-input"
        onFocus={handleFocus}
        placeholderTextColor={theme.input.text}
        {...addPreffix(addonBefore, theme)}
        {...addSuffix(addonAfter, theme)}
        disabled={metaUUID || disabled}
      />
    </View>
  );
};

export default TypeInput;
