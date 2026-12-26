import React from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import "@testing-library/jest-dom";
import PendingAnswers from "../PendingAnswers";
import { api, store } from "../../lib";

jest.mock("../../lib/api", () => ({ get: jest.fn(), put: jest.fn() }));

const forms = [
  {
    id: 10,
    name: "Water",
    content: {
      question_group: [
        {
          id: 1,
          label: "Point",
          repeatable: true,
          question: [{ id: 1, label: "Pump", type: "input" }],
        },
        {
          id: 2,
          label: "Other",
          question: [{ id: 2, label: "Remark", type: "input" }],
        },
      ],
    },
  },
];
const answers = [
  { question: 1, index: 0, value: "first", history: null },
  { question: 1, index: 1, value: "second", history: null },
];

const setup = async (props = {}) => {
  const onEditedChange = jest.fn();
  render(
    <PendingAnswers
      record={{ id: 5, form: 10 }}
      editable
      onEditedChange={onEditedChange}
      {...props}
    />
  );
  await screen.findByText("first");
  return { onEditedChange };
};
const type = (from, to) => {
  fireEvent.click(screen.getByText(from));
  fireEvent.change(screen.getByDisplayValue(from), { target: { value: to } });
};
const saveCell = () =>
  fireEvent.click(screen.getByRole("button", { name: /^save Save$/ }));
const saveAll = () => screen.getByRole("button", { name: "Save Edits" });

describe("PendingAnswers", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    store.update((s) => {
      s.allForms = forms;
    });
    api.get.mockResolvedValue({ data: answers });
    api.put.mockResolvedValue({ data: {} });
  });

  test("changes and saves only the edited repeat", async () => {
    const { onEditedChange } = await setup();
    expect(saveAll()).toBeDisabled();
    type("second", "fixed");
    saveCell();
    expect(screen.getByText("first")).toBeInTheDocument();
    expect(onEditedChange).toHaveBeenLastCalledWith(5, true);
    api.get.mockResolvedValue({
      data: [answers[0], { ...answers[1], value: "fixed" }],
    });
    fireEvent.click(saveAll());
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith(
        "form-pending-data/10?pending_data_id=5",
        [{ question: 1, index: 1, value: "fixed" }]
      )
    );
    await waitFor(() =>
      expect(onEditedChange).toHaveBeenLastCalledWith(5, false)
    );
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  test("counts a cell that is still open as unsaved", async () => {
    const { onEditedChange } = await setup();
    type("second", "typing");
    expect(onEditedChange).toHaveBeenLastCalledWith(5, true);
  });

  test("closing a cell brings back the saved answer", async () => {
    const { onEditedChange } = await setup();
    type("second", "typing");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByText("second")).toBeInTheDocument();
    expect(screen.queryByText("typing")).not.toBeInTheDocument();
    expect(onEditedChange).toHaveBeenLastCalledWith(5, false);
  });

  test("keeps the edit and says why when saving fails", async () => {
    api.put.mockRejectedValue({
      response: { data: { message: "Not your submission" } },
    });
    const { onEditedChange } = await setup();
    type("second", "fixed");
    saveCell();
    fireEvent.click(saveAll());
    expect(await screen.findByText("Not your submission")).toBeInTheDocument();
    expect(screen.getByText("fixed")).toBeInTheDocument();
    expect(onEditedChange).toHaveBeenLastCalledWith(5, true);
  });

  test("says so when the answers cannot be loaded", async () => {
    api.get.mockRejectedValue(new Error("down"));
    render(<PendingAnswers record={{ id: 5, form: 10 }} editable />);
    expect(
      await screen.findByText("The answers could not be loaded.")
    ).toBeInTheDocument();
  });

  test("compares an uploaded edit with its original", async () => {
    api.get.mockResolvedValue({
      data: [{ question: 2, index: 0, value: "first", last_value: "before" }],
    });
    await setup({ record: { id: 5, form: 10, edit_of: 3 } });
    expect(screen.getByText("before")).toBeInTheDocument();
    expect(screen.queryByText("Pump")).not.toBeInTheDocument();
  });

  test("cannot be edited when it is read-only", async () => {
    await setup({ editable: false });
    fireEvent.click(screen.getByText("first"));
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(
      within(document.body).queryByRole("button", { name: "Save Edits" })
    ).not.toBeInTheDocument();
  });
});
