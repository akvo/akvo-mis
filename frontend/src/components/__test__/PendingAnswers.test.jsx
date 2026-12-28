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

  test("tries again after the answers could not be loaded", async () => {
    api.get.mockRejectedValueOnce(new Error("down"));
    render(<PendingAnswers record={{ id: 5, form: 10 }} editable />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("first")).toBeInTheDocument();
  });

  test("a saved edit is not unsaved when reloading fails", async () => {
    const { onEditedChange } = await setup();
    type("second", "fixed");
    saveCell();
    api.get.mockRejectedValue(new Error("down"));
    fireEvent.click(saveAll());
    await screen.findByText("The answers could not be loaded.");
    expect(onEditedChange).toHaveBeenLastCalledWith(5, false);
  });

  test("does not save while a cell is still open", async () => {
    await setup();
    type("second", "fixed");
    saveCell();
    fireEvent.click(screen.getByText("first"));
    expect(saveAll()).toBeDisabled();
  });

  test("saving one cell keeps what is typed in another", async () => {
    await setup();
    type("first", "still typing");
    fireEvent.click(screen.getByText("second"));
    fireEvent.change(screen.getByDisplayValue("second"), {
      target: { value: "fixed" },
    });
    fireEvent.click(screen.getAllByRole("button", { name: /^save Save$/ })[1]);
    expect(screen.getByText("fixed")).toBeInTheDocument();
    expect(screen.getByDisplayValue("still typing")).toBeInTheDocument();
  });

  test("counts kept corrections as unsaved until the answers load", async () => {
    const drafts = { current: { 5: { "1-1": "fixed" } } };
    const onEditedChange = jest.fn();
    const props = { record: { id: 5, form: 10 }, editable: true, drafts };
    api.get.mockRejectedValue(new Error("down"));
    const { unmount } = render(
      <PendingAnswers {...props} onEditedChange={onEditedChange} />
    );
    expect(onEditedChange).toHaveBeenLastCalledWith(5, true);
    await screen.findByText("The answers could not be loaded.");
    expect(onEditedChange).toHaveBeenLastCalledWith(5, true);
    unmount();
    expect(onEditedChange).toHaveBeenLastCalledWith(5, true);
  });

  test("says whether the current answers are on the screen", async () => {
    const onLoadedChange = jest.fn();
    const record = { id: 5, form: 10, version: "1" };
    const { rerender, unmount } = render(
      <PendingAnswers record={record} onLoadedChange={onLoadedChange} />
    );
    expect(onLoadedChange).toHaveBeenLastCalledWith(5, false);
    await screen.findByText("first");
    expect(onLoadedChange).toHaveBeenLastCalledWith(5, true);
    api.get.mockRejectedValue(new Error("down"));
    rerender(
      <PendingAnswers
        record={{ ...record, version: "2" }}
        onLoadedChange={onLoadedChange}
      />
    );
    expect(onLoadedChange).toHaveBeenLastCalledWith(5, false);
    await screen.findByText("The answers could not be loaded.");
    expect(onLoadedChange).toHaveBeenLastCalledWith(5, false);
    unmount();
    // A closed row does not hold a decision back
    expect(onLoadedChange).toHaveBeenLastCalledWith(5, true);
  });

  test("keeps corrections when the row is closed by paging", async () => {
    const drafts = { current: {} };
    const onEditedChange = jest.fn();
    const answersOf = () => (
      <PendingAnswers
        record={{ id: 5, form: 10 }}
        editable
        drafts={drafts}
        onEditedChange={onEditedChange}
      />
    );
    const { unmount } = render(answersOf());
    await screen.findByText("first");
    type("second", "fixed");
    saveCell();
    unmount();
    expect(onEditedChange).toHaveBeenLastCalledWith(5, true);
    render(answersOf());
    expect(await screen.findByText("fixed")).toBeInTheDocument();
    expect(saveAll()).toBeEnabled();
  });

  test("loads the answers again when the submission has changed", async () => {
    const record = { id: 5, form: 10, version: "1" };
    const { rerender } = render(<PendingAnswers record={record} editable />);
    await screen.findByText("first");
    api.get.mockResolvedValue({
      data: [{ ...answers[0], value: "by someone else" }],
    });
    rerender(<PendingAnswers record={{ ...record, version: "2" }} editable />);
    expect(await screen.findByText("by someone else")).toBeInTheDocument();
  });

  test("warns about answers it cannot show", async () => {
    api.get.mockResolvedValue({
      data: [...answers, { question: 99, index: 0, value: "lost" }],
    });
    await setup();
    expect(
      screen.getByText(/1 answer\(s\) cannot be shown/)
    ).toBeInTheDocument();
  });

  test("says so when the form is not published", async () => {
    render(<PendingAnswers record={{ id: 5, form: 77 }} editable />);
    expect(
      await screen.findByText(/This form is not published/)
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
