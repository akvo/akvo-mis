import React, { useRef } from 'react';
import { View, Text } from 'react-native';
import { MultiSelect } from 'react-native-element-dropdown';
import Icon from 'react-native-vector-icons/Ionicons';
import { FieldLabel, OptionItem } from '../support';
import getStyles from '../styles';
import { FormState } from '../../store';
import { i18n } from '../../lib';
import useTheme from '../../lib/theme';
import useDropdownPlacement from '../lib/dropdown-placement';

const SelectedChip = ({ color, label, name, theme }) => {
  const bgColor = color || theme.bg.surfaceChip;
  const textColor = color ? theme.buttonPrimary.text : theme.text.primary;
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: bgColor,
        paddingHorizontal: 12,
        paddingVertical: 8,
        marginLeft: 10,
        marginTop: 5,
        borderRadius: 12,
      }}
    >
      <Text style={{ color: textColor, fontWeight: color ? 'bold' : 'normal' }}>
        {label || name}
      </Text>
      <Icon name="close-circle" size={14} color={textColor} style={{ marginLeft: 6 }} />
    </View>
  );
};

const searchInputStyle = (theme) => ({
  borderRadius: 12,
  backgroundColor: theme.bg.surfaceTertiary,
  borderColor: 'transparent',
  color: theme.text.primary,
  paddingHorizontal: 12,
});

const MultiOptionItem = ({ item, selected }) => (
  <OptionItem label={item.label} name={item.name} color={item.color} selected={selected} isMulti />
);

const MultiOptionDropdown = ({
  anchor,
  style,
  placement,
  place,
  styles,
  theme,
  option,
  showSearch,
  trans,
  value,
  onChange,
  id,
  disabled,
}) => (
  <View ref={anchor} collapsable={false}>
    <MultiSelect
      style={style}
      dropdownPosition={placement.dropdownPosition}
      onFocus={() => place(anchor)}
      selectedStyle={styles.dropdownSelectedList}
      containerStyle={{ backgroundColor: theme.bg.surfaceElevated1, borderRadius: 12 }}
      activeColor={theme.bg.surfaceTranslucent}
      data={option}
      search={showSearch}
      maxHeight={placement.maxHeight}
      labelField="label"
      valueField="value"
      searchPlaceholder={trans.searchPlaceholder}
      placeholder={trans.selectMultiItem}
      placeholderStyle={{ color: theme.input.text }}
      inputSearchStyle={searchInputStyle(theme)}
      value={value || []}
      onChange={(v) => {
        if (onChange) {
          onChange(id, v);
        }
      }}
      renderItem={(item, selected) => <MultiOptionItem item={item} selected={selected} />}
      renderSelectedItem={(item) => (
        <SelectedChip color={item.color} label={item.label} name={item.name} theme={theme} />
      )}
      testID="type-multiple-option-dropdown"
      confirmUnSelectItem
      disable={disabled}
    />
  </View>
);

const TypeMultipleOption = ({
  onChange,
  value,
  keyform,
  id,
  label,
  required,
  requiredSign = '*',
  disabled = false,
  option = [],
  tooltip = null,
  hasError = false,
}) => {
  const theme = useTheme();
  const styles = getStyles(theme);
  const showSearch = React.useMemo(() => option.length > 3, [option]);
  const anchor = useRef(null);
  const { placement, place } = useDropdownPlacement();
  const activeLang = FormState.useState((s) => s.lang);
  const trans = i18n.text(activeLang);
  const requiredValue = required ? requiredSign : null;
  const style = {
    ...styles.dropdownField,
    ...(disabled ? styles.dropdownFieldDisabled : {}),
    ...(hasError ? styles.inputFieldError : {}),
  };

  return (
    <View style={styles.multipleOptionContainer}>
      <FieldLabel keyform={keyform} name={label} tooltip={tooltip} requiredSign={requiredValue} />
      <MultiOptionDropdown
        anchor={anchor}
        style={style}
        placement={placement}
        place={place}
        styles={styles}
        theme={theme}
        option={option}
        showSearch={showSearch}
        trans={trans}
        value={value}
        onChange={onChange}
        id={id}
        disabled={disabled}
      />
    </View>
  );
};

export default TypeMultipleOption;
