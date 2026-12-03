import React, { useEffect, useState } from 'react';
import { View } from 'react-native';
import { Input } from '@rneui/themed';

import { FieldLabel } from '../support';
import getStyles from '../styles';
import { FormState } from '../../store';
import { strToFunction } from '../lib';
import useTheme from '../../lib/theme';

const TypeAutofield = ({
  keyform,
  id,
  label,
  fn,
  tooltip = null,
  displayOnly = false,
  questions = [],
  value: autofieldValue = null,
}) => {
  const theme = useTheme();
  const styles = getStyles(theme);
  // Seed from the stored value so a re-mount (e.g. navigating back) shows the last value
  // immediately instead of flashing empty, and so the mount pass does not clobber the store
  // before the first recompute (APP-616).
  const [value, setValue] = useState(autofieldValue);
  const [fieldColor, setFieldColor] = useState(null);
  const { fnString: nameFnString, fnColor } = fn;

  useEffect(() => {
    const unsubsValues = FormState.subscribe(({ currentValues, surveyStart }) => {
      if (!surveyStart) {
        return;
      }
      try {
        const automateValue = strToFunction(nameFnString, currentValues, questions);
        if (typeof automateValue !== 'function') {
          return;
        }
        const answer = automateValue();
        // Apply the live result on every change, including when it clears. Keep 0 (a valid
        // answer); collapse '', NaN, false, null and undefined to null so the field reflects
        // the current computation instead of sticking on a stale value (APP-616).
        const nextValue = answer === 0 ? 0 : answer || null;
        setValue(nextValue);

        // Recompute colour every tick from the current result; reset when there is none.
        let nextColor = null;
        if (typeof fnColor === 'string') {
          const fnColorFunction = strToFunction(fnColor, currentValues, questions);
          if (typeof fnColorFunction === 'function') {
            nextColor = fnColorFunction() || null;
          }
        } else if (typeof fnColor === 'object' && fnColor?.[nextValue]) {
          nextColor = fnColor[nextValue];
        }
        setFieldColor(nextColor);
      } catch {
        // Ignore errors in fnString evaluation to avoid breaking the form
      }
    });

    return () => {
      unsubsValues();
    };
  }, [fnColor, nameFnString, questions]);

  useEffect(() => {
    // Keep the stored answer in sync with what is shown, including clearing it when the
    // result is empty, so dependent fields and copies of this question stay consistent.
    // The fn never references this field's own id, so writing the value settles on the next
    // tick (answer unchanged) without looping (APP-616).
    if (value !== autofieldValue && !displayOnly) {
      FormState.update((s) => {
        s.currentValues[id] = value;
      });
    }
  }, [value, id, autofieldValue, displayOnly]);

  return (
    <View testID="type-autofield-wrapper">
      <FieldLabel keyform={keyform} name={label} tooltip={tooltip} />
      <Input
        inputContainerStyle={{
          ...styles.autoFieldContainer,
          backgroundColor: fieldColor || styles.autoFieldContainer.backgroundColor,
        }}
        value={value || value === 0 ? String(value) : null}
        testID="type-autofield"
        multiline
        numberOfLines={2}
        disabled
        renderErrorMessage={false}
        style={{
          fontWeight: 'bold',
          opacity: 1,
          color: fieldColor ? theme.buttonPrimary.text : theme.text.primary,
        }}
      />
    </View>
  );
};

export default TypeAutofield;
