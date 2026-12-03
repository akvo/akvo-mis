import { formatPreviousValue } from '../previous-value';

const q = (type, option) => ({ id: 1, type, option });

describe('formatPreviousValue (APP-606)', () => {
  it('hides when the value is missing', () => {
    expect(formatPreviousValue(q('number'), null)).toBeNull();
    expect(formatPreviousValue(q('number'), undefined)).toBeNull();
    expect(formatPreviousValue(q('text'), '')).toBeNull();
    expect(formatPreviousValue(q('option', []), [])).toBeNull();
  });

  it('shows zero as a valid answer (Q-2)', () => {
    expect(formatPreviousValue(q('number'), 0)).toBe('0');
    expect(formatPreviousValue(q('number'), '0')).toBe('0');
  });

  it('shows scalar number / text / plain input / autofield', () => {
    expect(formatPreviousValue(q('number'), 42)).toBe('42');
    expect(formatPreviousValue(q('text'), 'hello')).toBe('hello');
    expect(formatPreviousValue(q('input'), 'plain')).toBe('plain');
    // APP-616: an autofield's computed value is shown raw, like text/number.
    expect(formatPreviousValue(q('autofield'), 'Limited')).toBe('Limited');
  });

  it('resolves option values to their (translated) labels', () => {
    const opts = [
      { value: 'y', label: 'Yes' },
      { value: 'n', label: 'No' },
    ];
    expect(formatPreviousValue(q('option', opts), ['y'])).toBe('Yes');
    expect(formatPreviousValue(q('multiple_option', opts), ['y', 'n'])).toBe('Yes, No');
  });

  it('falls back to the raw value for a stale option (Q-3)', () => {
    const opts = [{ value: 'y', label: 'Yes' }];
    expect(formatPreviousValue(q('option', opts), ['gone'])).toBe('gone');
  });

  it('formats a date the way the date field displays it (Q-1)', () => {
    expect(formatPreviousValue(q('date'), '2026-03-15')).toBe('2026-03-15');
    expect(formatPreviousValue(q('date'), 'not-a-date')).toBeNull();
  });

  it('renders no hint for unsupported types (D-5)', () => {
    ['image', 'geo', 'cascade', 'signature', 'attachment', 'geoshape'].forEach((type) => {
      expect(formatPreviousValue(q(type), 'anything')).toBeNull();
    });
  });
});
