import { transformRawData, getChangedAnswers } from "../transformers";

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
