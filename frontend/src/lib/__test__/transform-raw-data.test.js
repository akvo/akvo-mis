import {
  countHiddenAnswers,
  getChangedAnswers,
  transformRawData,
} from "../transformers";

const group = (question, rest = {}) => ({
  id: 1,
  label: "Points",
  question,
  ...rest,
});
const question = (id, rest = {}) => ({ id, type: "input", ...rest });

describe("transformRawData", () => {
  test("shows every repeat, also without a required question", () => {
    const groups = transformRawData(
      [group([question(1), question(2)], { repeatable: true })],
      [
        { question: 1, index: 0, value: "a" },
        { question: 2, index: 2, value: "c" },
      ]
    );
    expect(groups.map((g) => g.label)).toEqual([
      "Points #1",
      "Points #2",
      "Points #3",
    ]);
    expect(groups[2].question[1].value).toBe("c");
  });

  test("stays small when a repeat has a very high number", () => {
    const groups = transformRawData(
      [group([question(1)], { repeatable: true })],
      [
        { question: 1, index: 0, value: "a" },
        { question: 1, index: 5000000, value: "z" },
      ]
    );
    expect(groups.length).toBeLessThan(100);
    expect(groups[groups.length - 1]).toMatchObject({
      label: "Points #5000001",
      question: [{ index: 5000000, value: "z" }],
    });
  });

  test("gives each repeat of a question its own id", () => {
    const groups = transformRawData(
      [group([question(1)], { repeatable: true })],
      [
        { question: 1, index: 0, value: "a" },
        { question: 1, index: 1, value: "b" },
      ]
    );
    expect(
      groups.map(({ question: [q] }) => [q.id, q.questionId, q.index])
    ).toEqual([
      [1, 1, 0],
      ["1-1", 1, 1],
    ]);
  });

  test("keeps blank questions so they can be answered", () => {
    const [{ question: questions }] = transformRawData(
      [group([question(1), question(2)])],
      [{ question: 1, index: 0, value: 0 }]
    );
    expect(questions.map((q) => q.value)).toEqual([0, null]);
  });

  test("leaves out blank questions that were never asked", () => {
    const dependent = question(2, {
      dependency: [{ id: 1, options: ["yes"] }],
    });
    const ids = (value) =>
      transformRawData(
        [group([question(1), dependent])],
        [{ question: 1, index: 0, value }]
      )[0].question.map((q) => q.id);
    expect(ids(["no"])).toEqual([1]);
    expect(ids(["yes"])).toEqual([1, 2]);
  });

  test("follows the dependency rule, which is AND by default", () => {
    const shown = (rest) => {
      const dependent = question(3, {
        dependency: [
          { id: 1, options: ["yes"] },
          { id: 2, options: ["yes"] },
        ],
        ...rest,
      });
      return transformRawData(
        [group([question(1), question(2), dependent])],
        [
          { question: 1, index: 0, value: ["yes"] },
          { question: 2, index: 0, value: ["no"] },
        ]
      )[0].question.some((q) => q.id === 3);
    };
    expect(shown({})).toBe(false);
    expect(shown({ dependency_rule: "OR" })).toBe(true);
  });

  test("shows every answer that belongs to a question of the form", () => {
    const questionGroups = [
      group([question(1), question(2, { display_only: true })]),
    ];
    const answers = [
      { question: 1, index: 0, value: "a" },
      { question: 1, index: 1, value: "left from a repeat" },
      { question: 2, index: 0, value: "display only" },
    ];
    const values = transformRawData(questionGroups, answers)
      .flatMap((g) => g.question)
      .map((q) => q.value);
    expect(values).toEqual(
      expect.arrayContaining(["a", "left from a repeat", "display only"])
    );
    expect(countHiddenAnswers(questionGroups, answers)).toBe(0);
  });

  test("counts answers whose question is gone", () => {
    expect(
      countHiddenAnswers(
        [group([question(1)])],
        [
          { question: 1, index: 0, value: "a" },
          { question: 99, index: 0, value: "b" },
        ]
      )
    ).toBe(1);
  });

  test("lists only the answers of an uploaded edit", () => {
    const groups = transformRawData(
      [group([question(1), question(2)]), group([question(3)])],
      [{ question: 2, index: 0, value: "new", last_value: "old" }],
      { answeredOnly: true }
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].question).toHaveLength(1);
    expect(groups[0].question[0]).toMatchObject({
      id: 2,
      value: "new",
      lastValue: "old",
    });
  });
});

describe("getChangedAnswers", () => {
  test("says which repeat was changed and sends numbers as numbers", () => {
    const groups = [
      group([
        question(1, { questionId: 1, index: 0, value: "same" }),
        question("2-1", {
          questionId: 2,
          index: 1,
          type: "number",
          value: 5,
          newValue: "2.5",
        }),
        question(3, {
          questionId: 3,
          index: 0,
          type: "number",
          value: 5,
          newValue: 0,
        }),
        question(4, { questionId: 4, index: 0, value: "x", newValue: "x" }),
      ]),
    ];
    expect(getChangedAnswers(groups)).toEqual([
      { question: 2, index: 1, value: 2.5 },
      { question: 3, index: 0, value: 0 },
    ]);
  });
});
