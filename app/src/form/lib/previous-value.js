import moment from 'moment';
import { QUESTION_TYPES } from '../../lib/constants';

// Types whose previous value is meaningful as a one-line hint (APP-606 D-5, extended by
// APP-616 to include autofield). Plain single-line inputs have type 'input', which has no
// QUESTION_TYPES entry (it is the renderer's default case), so it is listed as a literal.
// An autofield's stored value is a single computed scalar, shown raw like text/number.
// Everything else — media, spatial, cascade, table — shows no hint.
const SCALAR_TYPES = [
  QUESTION_TYPES.text,
  QUESTION_TYPES.number,
  QUESTION_TYPES.autofield,
  'input',
];

const formatScalar = (rawValue) => {
  if (Array.isArray(rawValue)) {
    return rawValue.length ? rawValue.join(', ') : null;
  }
  // Zero is a valid answer; only an empty string hides (APP-606 Q-2).
  const str = `${rawValue}`;
  return str === '' ? null : str;
};

const formatOptions = (rawValue, options = []) => {
  const values = Array.isArray(rawValue) ? rawValue : [rawValue];
  const labels = values
    .filter((v) => v !== null && v !== undefined && v !== '')
    // Options already carry active-language labels (transformForm runs upstream). If a stored
    // value is no longer in the current form version's option list, fall back to the raw value
    // (APP-606 Q-3).
    .map((v) => options.find((o) => o.value === v)?.label ?? `${v}`);
  return labels.length ? labels.join(', ') : null;
};

/**
 * Display string for a question's previous answer, or null to hide the hint.
 *
 * Pure and dependency-light so it can be unit-tested directly. `questionField` is the
 * (already translated) question object; `rawValue` is the value stored under that question
 * id in the previous submission's answers.
 */
export const formatPreviousValue = (questionField, rawValue) => {
  if (rawValue === null || rawValue === undefined) {
    return null;
  }
  const type = questionField?.type;

  if (type === QUESTION_TYPES.option || type === QUESTION_TYPES.multiple_option) {
    return formatOptions(rawValue, questionField?.option);
  }
  if (type === QUESTION_TYPES.date) {
    const d = moment(rawValue);
    return d.isValid() ? d.format('YYYY-MM-DD') : null;
  }
  if (SCALAR_TYPES.includes(type)) {
    return formatScalar(rawValue);
  }
  return null;
};

export default formatPreviousValue;
