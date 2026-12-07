import React from 'react';
import { render, act } from '@testing-library/react-native';
import QuestionGroupList, { countValidRequiredQuestions } from '../QuestionGroupList';
import QuestionGroupListItem from '../QuestionGroupListItem';
import { FormState } from '../../../store';

jest.useFakeTimers();
jest.mock('expo-font');
jest.mock('expo-asset');

const example = {
  name: 'Testing Form',
  languages: ['en', 'id'],
  defaultLanguage: 'en',
  translations: [
    {
      name: 'Formulir untuk Testing',
      language: 'id',
    },
  ],
  question_group: [
    {
      id: 1,
      name: 'Group 1',
      order: 1,
      translations: [
        {
          name: 'Grup 1',
          language: 'id',
        },
      ],
      question: [
        {
          id: 1,
          name: 'Your Name',
          order: 1,
          type: 'input',
          required: true,
          meta: true,
          translations: [
            {
              name: 'Nama Anda',
              language: 'id',
            },
          ],
        },
      ],
    },
    {
      id: 2,
      name: 'Group 2',
      order: 2,
      translations: [
        {
          name: 'Grup 2',
          language: 'id',
        },
      ],
      question: [
        {
          id: 2,
          name: 'Birth Date',
          order: 2,
          type: 'date',
          required: true,
          translations: [
            {
              name: 'Tanggal Lahir',
              language: 'id',
            },
          ],
        },
        {
          id: 3,
          name: 'Age',
          order: 3,
          type: 'number',
          required: true,
          translations: [
            {
              name: 'Umur',
              language: 'id',
            },
          ],
        },
      ],
    },
    {
      id: 3,
      name: 'Group 3',
      order: 3,
      translations: [
        {
          name: 'Grup 3',
          language: 'id',
        },
      ],
      question: [
        {
          id: 4,
          name: 'Gender',
          order: 4,
          type: 'option',
          required: true,
          option: [
            {
              id: 1,
              name: 'Male',
              order: 1,
            },
            {
              id: 2,
              name: 'Female',
              order: 2,
            },
          ],
          meta: false,
          translations: [
            {
              name: 'Jenis Kelamin',
              language: 'id',
            },
          ],
        },
        {
          id: 5,
          name: 'Comment',
          order: 5,
          type: 'text',
          required: false,
          meta: false,
          translations: [
            {
              name: 'Komentar',
              language: 'id',
            },
          ],
        },
        {
          id: 6,
          name: 'Depend to Gender Male',
          order: 6,
          type: 'text',
          required: true,
          meta: false,
          dependency: [
            {
              id: 4,
              options: ['Male'],
            },
          ],
        },
        {
          id: 7,
          name: 'Depend to Gender Female',
          order: 7,
          type: 'text',
          required: false,
          meta: false,
          dependency: [
            {
              id: 4,
              options: ['Female'],
            },
          ],
        },
      ],
    },
    {
      id: 4,
      name: 'Group 4',
      order: 4,
      translations: [
        {
          name: 'Grup 4',
          language: 'id',
        },
      ],
      question: [
        {
          id: 8,
          name: 'Hobby',
          order: 8,
          type: 'option',
          required: false,
          option: [
            {
              id: 3,
              name: 'Reading',
              order: 1,
            },
            {
              id: 4,
              name: 'Programming',
              order: 2,
            },
          ],
          meta: false,
        },
        {
          id: 9,
          name: 'What programming language?',
          order: 9,
          type: 'input',
          required: true,
          meta: false,
          dependency: [
            {
              id: 8,
              options: ['Programming'],
            },
          ],
        },
      ],
    },
  ],
};

describe('QuestionGroup & QuestionGroupListItem without mock', () => {
  describe('countValidRequiredQuestions groupsValid', () => {
    // Per-group completion, as the group list ticks it.
    const groupsValid = async (values) =>
      (await countValidRequiredQuestions(example, values)).groupsValid;

    it('Should return boolean if completed/not', async () => {
      expect(await groupsValid({ 1: 'Galih' })).toEqual([true, false, false, true]);
    });

    it.failing(
      'Should failing when only one question answered from two required questions in a question group',
      async () => {
        const values = {
          2: new Date().toISOString(),
        };
        expect(await groupsValid(values)).toEqual([false, true, false, true]);
      },
    );

    it('Should check two required questions in a question group', async () => {
      const values = {
        2: new Date().toISOString(),
        3: '20',
      };
      expect(await groupsValid(values)).toEqual([false, true, false, true]);
    });

    it('Should not complete a group whose answer is filled but invalid', async () => {
      const values = {
        2: new Date().toISOString(),
        3: '20.5',
      };
      expect(await groupsValid(values)).toEqual([false, false, false, true]);
    });

    it('Should ignore not required questions', async () => {
      expect(await groupsValid({ 4: ['Female'] })).toEqual([false, false, true, true]);
    });

    it('Should ignore dependency question if not answered', async () => {
      expect(await groupsValid({})).toEqual([false, false, false, true]);
    });

    it('Should ignore dependency question if not required', async () => {
      expect(await groupsValid({ 4: ['Female'] })).toEqual([false, false, true, true]);
    });

    it('Should check dependency question if  dependent question answered and dependency question required', async () => {
      expect(await groupsValid({ 4: ['Male'], 8: ['Programming'] })).toEqual([
        false,
        false,
        false,
        false,
      ]);
    });

    it('Should complete when dependent question answered and required dependency question answered', async () => {
      const values = {
        4: ['Male'],
        6: 'Lorem ipsum',
        8: ['Programming'],
        9: 'Python Language',
      };
      expect(await groupsValid(values)).toEqual([false, false, true, true]);
    });
  });

  it('Should read form title', () => {
    // The groups sheet (#598) shows the form name in its subtitle with the current position
    const wrapper = render(<QuestionGroupList form={example} activeQuestionGroup={1} visible />);
    const groupCount = example.question_group.length;
    expect(wrapper.getByText(`${example.name} · Group 2 of ${groupCount}`)).toBeDefined();
  });

  it('Should not render datapoint name if not defined', () => {
    act(() => {
      FormState.update((s) => {
        s.form = {};
        s.currentValues = {};
      });
    });
    const wrapper = render(<QuestionGroupList form={example} />);
    const dataPointElement = wrapper.queryByTestId('datapoint-name');
    expect(dataPointElement).toBeFalsy();
  });

  it('Should render question group name', () => {
    const wrapper = render(
      <QuestionGroupListItem label="Group 1" active completedQuestionGroup={false} />,
    );
    const groupName = wrapper.getByText('Group 1');
    expect(groupName).toBeDefined();
  });

  it('Should have a active mark if completed', () => {
    const active = true;
    const completed = true;
    const wrapper = render(
      <QuestionGroupListItem label="Group 1" active={active} completedQuestionGroup={completed} />,
    );
    const iconEl = wrapper.getByTestId('icon-mark');

    const iconElProps = iconEl.props.children.props.children.props;
    expect(iconEl).toBeDefined();
    expect(iconElProps.children.props.color).toBe('#086C0C');
    expect(iconElProps.children.props.name).toBe('check-circle');
  });

  it('Should have disabled mark if not completed', () => {
    const active = true;
    const completed = false;
    const wrapper = render(
      <QuestionGroupListItem label="Group 1" active={active} completedQuestionGroup={completed} />,
    );
    const iconEl = wrapper.getByTestId('icon-mark');
    const iconElProps = iconEl.props.children.props.children.props;
    expect(iconEl).toBeDefined();
    expect(iconElProps.children.props.color).toBe('#545454');
    expect(iconElProps.children.props.name).toBe('circle');
  });

  // Groups are no longer disabled until completed: navigation between them is free (#136)

  it('Should highlight question group if active', () => {
    const wrapper = render(
      <QuestionGroupListItem label="Group 1" active completedQuestionGroup={false} />,
    );
    const itemEl = wrapper.getByTestId('question-group-list-item-wrapper');
    expect(itemEl.props.style.backgroundColor).toBe('rgba(0,0,0,0.06)');
  });

  it.failing('Should highlight question group if not active', () => {
    const wrapper = render(
      <QuestionGroupListItem label="Group 1" active={false} completedQuestionGroup={false} />,
    );
    const itemEl = wrapper.getByTestId('question-group-list-item-wrapper');
    expect(itemEl.props.style.backgroundColor).toBe('#F3F3F3');
  });
});
