/* eslint-disable react/jsx-props-no-spreading */
import React, { useEffect, useState } from 'react';
import { View } from 'react-native';
import { Input } from '@rneui/themed';
import { FieldLabel } from '../support';
import getStyles from '../styles';
import { addPreffix, addSuffix } from './TypeInput';
import { strToFunction } from '../lib';
import useTheme from '../../lib/theme';

// Evaluate an optional fnColor expression to a colour string. Early returns keep
// this flat (the inline version tripped max-depth); a bad expression must never
// break the form, so any throw resolves to null.
const evalFnColor = (fnColor, values, questions) => {
  if (typeof fnColor !== 'string') {
    return null;
  }
  try {
    const fnColorFunction = strToFunction(fnColor, values, questions);
    return typeof fnColorFunction === 'function' ? fnColorFunction() : null;
  } catch {
    return null;
  }
};

const NumberInput = ({
  styles,
  theme,
  fieldColor,
  hasError,
  value,
  onChange,
  id,
  onFocus,
  addonBefore,
  addonAfter,
  disabled,
}) => (
  <Input
    inputContainerStyle={{
      ...styles.inputFieldContainer,
      backgroundColor: fieldColor || styles.inputFieldContainer.backgroundColor,
      ...(hasError ? styles.inputFieldError : {}),
    }}
    style={{ color: fieldColor ? theme.buttonPrimary.text : theme.input.textInput }}
    keyboardType="numeric"
    onChangeText={(val) => {
      if (onChange) {
        onChange(id, val);
      }
    }}
    onFocus={() => onFocus?.()}
    defaultValue={value === null || typeof value === 'undefined' ? '' : String(value)}
    value={value}
    testID="type-number"
    placeholderTextColor={theme.input.text}
    {...addPreffix(addonBefore, theme)}
    {...addSuffix(addonAfter, theme)}
    disabled={disabled}
    renderErrorMessage={false}
  />
);

const TypeNumber = ({
  onChange,
  value,
  keyform,
  id,
  label,
  required,
  requiredSign = '*',
  disabled = false,
  addonAfter = null,
  addonBefore = null,
  tooltip = null,
  questions = [],
  fn = null,
  onFocus = null,
  hasError = false,
}) => {
  const theme = useTheme();
  const styles = getStyles(theme);
  const [fieldColor, setFieldColor] = useState(null);
  const requiredValue = required ? requiredSign : null;
  const { fnColor } = fn || {};

  useEffect(() => {
    const color = evalFnColor(fnColor, { [id]: value }, questions);
    if (color && color !== fieldColor) {
      setFieldColor(color);
    }
  }, [fnColor, fieldColor, id, value, questions, keyform]);

  return (
    <View>
      <FieldLabel keyform={keyform} name={label} tooltip={tooltip} requiredSign={requiredValue} />
      <NumberInput
        styles={styles}
        theme={theme}
        fieldColor={fieldColor}
        hasError={hasError}
        value={value}
        onChange={onChange}
        id={id}
        onFocus={onFocus}
        addonBefore={addonBefore}
        addonAfter={addonAfter}
        disabled={disabled}
      />
    </View>
  );
};

export default TypeNumber;
