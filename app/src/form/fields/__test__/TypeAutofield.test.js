import React from 'react';
import { render, waitFor, act } from '@testing-library/react-native';
import { FormState } from '../../../store';
import TypeAutofield from '../TypeAutofield';

// The form renderer passes a FLAT question list (FormContainer:
// `question_group.flatMap((qg) => qg.question)`), and generateFnBody resolves `#name#`
// placeholders to ids via that list. Fixtures must match: flat objects with { id, name }.
const numberQuestions = [
  { id: 1, name: 'total_male', type: 'number' },
  { id: 2, name: 'total_female', type: 'number' },
];

const optionQuestions = [
  { id: 1, name: 'qty', type: 'number' },
  {
    id: 2,
    name: 'tags',
    type: 'multiple_option',
    options: [
      { id: 21, value: 'A', label: 'A' },
      { id: 22, value: 'B', label: 'B' },
    ],
  },
];

// Mirrors how QuestionField wires the field: the stored answer for this id is fed back in as
// the `value` prop, so the component's store-sync (clearing included) round-trips exactly as
// it does in the app.
const Harness = ({ id, label, fn, keyform, questions }) => {
  const stored = FormState.useState((s) => s.currentValues[id]);
  return (
    <TypeAutofield
      id={id}
      value={stored}
      label={label}
      fn={fn}
      keyform={keyform}
      questions={questions}
    />
  );
};

const setValues = (vals) =>
  act(() => {
    FormState.update((s) => {
      s.currentValues = vals;
    });
  });

const mergeValues = (vals) =>
  act(() => {
    FormState.update((s) => {
      s.currentValues = { ...s.currentValues, ...vals };
    });
  });

describe('TypeAutofield component', () => {
  beforeAll(() => {
    FormState.update((s) => {
      s.surveyStart = '2024-06-26-14.50.35.123';
    });
  });

  afterEach(() => {
    act(() => {
      FormState.update((s) => {
        s.currentValues = {};
        s.surveyStart = '2024-06-26-14.50.35.123';
      });
    });
  });

  test('renders its label and computes the value from other answers', async () => {
    setValues({ 1: 2, 2: 3 });
    const { getByText, getByTestId } = render(
      <Harness
        id={3}
        label="Auto Field"
        fn={{ fnString: '#total_male# + #total_female#' }}
        keyform={1}
        questions={numberQuestions}
      />,
    );

    expect(getByText('1. Auto Field')).toBeDefined();
    await waitFor(() => {
      expect(getByTestId('type-autofield').props.value).toBe('5');
    });
  });

  test('keeps 0 as a valid computed value (APP-616)', async () => {
    setValues({ 1: 0, 2: 0 });
    const { getByTestId } = render(
      <Harness
        id={3}
        label="Auto Field"
        fn={{ fnString: '#total_male# + #total_female#' }}
        keyform={1}
        questions={numberQuestions}
      />,
    );

    await waitFor(() => {
      expect(getByTestId('type-autofield').props.value).toBe('0');
    });
    expect(FormState.getRawState().currentValues[3]).toBe(0);
  });

  test('refreshes when a driving answer changes — does not stick on the old value (APP-616)', async () => {
    setValues({ 1: 1, 2: 1 });
    const { getByTestId } = render(
      <Harness
        id={3}
        label="Auto Field"
        fn={{ fnString: '#total_male# + #total_female#' }}
        keyform={1}
        questions={numberQuestions}
      />,
    );

    await waitFor(() => {
      expect(getByTestId('type-autofield').props.value).toBe('2');
    });

    // Edit the inputs; the computed value must update immediately (the "not refreshing" bug).
    mergeValues({ 1: 10, 2: 5 });
    await waitFor(() => {
      expect(getByTestId('type-autofield').props.value).toBe('15');
    });
    expect(FormState.getRawState().currentValues[3]).toBe(15);
  });

  test('clears the display and the stored value when the result becomes empty (APP-616)', async () => {
    setValues({ 1: 2, 2: ['A', 'B'] });
    const fn = { fnString: '#tags#.includes("A") ? #qty# : ""' };
    const { getByTestId } = render(
      <Harness id={9} label="Service Level" fn={fn} keyform={1} questions={optionQuestions} />,
    );

    await waitFor(() => {
      expect(getByTestId('type-autofield').props.value).toBe('2');
    });
    expect(FormState.getRawState().currentValues[9]).toBe(2);

    // Change the driving answer so the result is empty: the field must clear (not keep "2"),
    // and the stored value must clear too so copies stay consistent.
    mergeValues({ 2: ['B'] });
    await waitFor(() => {
      expect(getByTestId('type-autofield').props.value).toBeNull();
    });
    expect(FormState.getRawState().currentValues[9]).toBeNull();
  });

  test('a copy that reads the stored value stays consistent with the source (APP-616)', async () => {
    // Reproduces the reported symptom: two autofields over the same data — the second reads
    // the first's stored value (#svc#). When the source clears, the copy must clear too.
    const questions = [
      { id: 1, name: 'qty', type: 'number' },
      {
        id: 2,
        name: 'tags',
        type: 'multiple_option',
        options: [{ id: 21, value: 'A', label: 'A' }],
      },
      { id: 20, name: 'svc', type: 'autofield' },
    ];
    setValues({ 1: 2, 2: ['A'] });
    render(
      <>
        <Harness
          id={20}
          label="Source"
          fn={{ fnString: '#tags#.includes("A") ? #qty# : ""' }}
          keyform={1}
          questions={questions}
        />
        <Harness
          id={21}
          label="Copy"
          fn={{ fnString: '#svc#' }}
          keyform={2}
          questions={questions}
        />
      </>,
    );

    // Both show the source value.
    await waitFor(() => {
      expect(FormState.getRawState().currentValues[20]).toBe(2);
      expect(FormState.getRawState().currentValues[21]).toBe(2);
    });

    // Source clears -> copy clears; neither keeps a stale value.
    mergeValues({ 2: [] });
    await waitFor(() => {
      expect(FormState.getRawState().currentValues[20]).toBeNull();
      expect(FormState.getRawState().currentValues[21]).toBeNull();
    });
  });

  test('seeds from the stored value so a re-mount shows it instead of empty (APP-616)', () => {
    // A re-mount (e.g. navigating Next then Back) before the first recompute: with no survey
    // in progress the subscription returns early, so the field must fall back to its stored
    // value rather than flashing empty.
    act(() => {
      FormState.update((s) => {
        s.surveyStart = null;
        s.currentValues = {};
      });
    });
    const { getByTestId } = render(
      <TypeAutofield
        id={3}
        label="Auto Field"
        value="Limited"
        fn={{ fnString: '#total_male#' }}
        keyform={1}
        questions={numberQuestions}
      />,
    );

    expect(getByTestId('type-autofield').props.value).toBe('Limited');
  });

  test('does not write to the store when displayOnly (APP-616)', async () => {
    setValues({ 1: 4, 2: 5 });
    const { getByTestId } = render(
      <TypeAutofield
        id={8}
        label="Auto Field"
        displayOnly
        fn={{ fnString: '#total_male# + #total_female#' }}
        keyform={1}
        questions={numberQuestions}
      />,
    );

    await waitFor(() => {
      expect(getByTestId('type-autofield').props.value).toBe('9');
    });
    expect(FormState.getRawState().currentValues[8]).toBeUndefined();
  });

  test('colours the field from the fnColor map for the computed value (APP-616)', async () => {
    setValues({ 1: 1, 2: 1 });
    const colored = render(
      <Harness
        id={3}
        label="Coloured"
        fn={{ fnString: '#total_male# + #total_female#', fnColor: { 2: '#ff0000' } }}
        keyform={1}
        questions={numberQuestions}
      />,
    );
    const plain = render(
      <Harness
        id={4}
        label="Plain"
        fn={{ fnString: '#total_male# + #total_female#' }}
        keyform={2}
        questions={numberQuestions}
      />,
    );

    await waitFor(() => {
      expect(colored.getByTestId('type-autofield').props.value).toBe('2');
      expect(plain.getByTestId('type-autofield').props.value).toBe('2');
    });

    // With a colour mapped for the value, the text colour switches to the "on colour" token;
    // without a colour it stays the default — so the two differ, proving fnColor is applied.
    const coloredColor = colored.getByTestId('type-autofield').props.style.color;
    const plainColor = plain.getByTestId('type-autofield').props.style.color;
    expect(coloredColor).not.toBe(plainColor);
  });

  test('shows no value when the function errors', async () => {
    setValues({ 1: 2 });
    // A number has no .split, so the function throws when called -> caught -> no value.
    const { getByTestId } = render(
      <TypeAutofield
        id={4}
        label="Auto Field"
        fn={{ fnString: '#total_male#.split(" ")' }}
        keyform={1}
        questions={numberQuestions}
      />,
    );
    await waitFor(() => {
      expect(getByTestId('type-autofield').props.value).toBeNull();
    });
  });

  test('shows no value when the function string is empty', async () => {
    setValues({});
    const { getByTestId } = render(
      <TypeAutofield id={4} label="Auto Field" fn={{ fnString: '' }} keyform={1} />,
    );
    await waitFor(() => {
      expect(getByTestId('type-autofield').props.value).toBeNull();
    });
  });
});
