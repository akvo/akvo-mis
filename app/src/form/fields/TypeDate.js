import React, { useState } from 'react';
import { View } from 'react-native';
import moment from 'moment';
import { Input } from '@rneui/themed';
import Icon from 'react-native-vector-icons/Ionicons';
import DateTimePicker from '@react-native-community/datetimepicker';
import { FieldLabel } from '../support';
import getStyles from '../styles';
import useTheme from '../../lib/theme';

const getDate = (v) => (typeof v === 'string' ? moment(v, 'YYYY-MM-DD').toDate() : v || new Date());

const dateFieldStyle = (styles, hasError) => ({
  ...styles.inputFieldContainer,
  ...(hasError ? styles.inputFieldError : {}),
});

const DatePopover = ({ show, value, onPick }) => {
  if (!show) {
    return null;
  }
  return (
    <DateTimePicker
      testID="date-time-picker"
      value={value}
      mode="date"
      onChange={({ nativeEvent: val }) => onPick(new Date(val.timestamp))}
    />
  );
};

const TypeDate = ({
  onChange,
  value,
  keyform,
  id,
  label,
  required,
  requiredSign = '*',
  disabled = false,
  tooltip = null,
  onFocus = null,
  hasError = false,
}) => {
  const theme = useTheme();
  const styles = getStyles(theme);
  const [showDatepicker, setShowDatePicker] = useState(false);
  const datePickerValue = getDate(value);
  const requiredValue = required ? requiredSign : null;
  const dateValue = value ? moment(value).format('YYYY-MM-DD') : value;

  return (
    <View>
      <FieldLabel keyform={keyform} name={label} tooltip={tooltip} requiredSign={requiredValue} />
      <Input
        inputContainerStyle={dateFieldStyle(styles, hasError)}
        inputStyle={{ color: theme.input.textInput }}
        onPressIn={() => setShowDatePicker(true)}
        onFocus={() => onFocus?.()}
        showSoftInputOnFocus={false}
        testID="type-date"
        value={dateValue}
        placeholderTextColor={theme.input.text}
        disabled={disabled}
        renderErrorMessage={false}
        rightIcon={<Icon name="calendar-outline" size={20} color={theme.icon.secondary} />}
      />
      <DatePopover
        show={showDatepicker}
        value={datePickerValue}
        onPick={(picked) => {
          setShowDatePicker(false);
          if (onChange) {
            onChange(id, picked);
          }
        }}
      />
    </View>
  );
};

export default TypeDate;
