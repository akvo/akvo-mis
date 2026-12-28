import React from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import "@testing-library/jest-dom";
import { MemoryRouter } from "react-router-dom";
import Submissions from "../Submissions";
import PanelSubmissions from "../../control-center/components/PanelSubmissions";
import { api, store } from "../../../lib";

jest.mock("../../../lib/api", () => ({
  get: jest.fn(),
  post: jest.fn(),
  put: jest.fn(),
  delete: jest.fn(),
}));

jest.mock("../../../components/filters/DataFilters.js", () => {
  const DataFilters = () => null;
  return DataFilters;
});

const REJECTED = 3;

const item = (id, rest = {}) => ({
  id,
  uuid: `uuid-${id}`,
  name: `Clinic ${id}`,
  form: 10,
  administration: "Tobi",
  submitter: null,
  duration: null,
  created_by: "Ben",
  created: "2026-12-12 09:00 AM",
  answer_history: false,
  parent: null,
  review_status: null,
  edit_of: null,
  ...rest,
});

const oldBatch = {
  id: 5,
  name: "Old batch",
  created: "2026-11-01 09:00 AM",
  form: { id: 10, name: "Health" },
  administration: { id: 1, name: "Tobi" },
  file: null,
  total_data: 2,
  status: 1,
  approvers: [],
};

let pending;
let openBatches;
let approvedBatches;
let total;
let failBatches;

const calls = (path) =>
  api.get.mock.calls.map(([url]) => url).filter((url) => url.includes(path));

const setUp = (simple_approval, selectedForm = 10) =>
  store.update((s) => {
    s.user = { simple_approval, is_superuser: false, forms: [] };
    s.selectedForm = selectedForm;
    s.dateRange = null;
    s.allForms = [
      {
        id: 10,
        name: "Health",
        content: {
          question_group: [
            {
              id: 1,
              label: "Main",
              question: [
                { id: 1, label: "Beds", type: "input" },
                { id: 2, label: "Rooms", type: "input" },
              ],
            },
          ],
        },
      },
    ];
  });

const show = (Page = Submissions) =>
  render(
    <MemoryRouter>
      <Page />
    </MemoryRouter>
  );

const row = (name) => screen.getByText(name).closest("tr");

const changeAnswer = async (from, to) => {
  fireEvent.click(await screen.findByText(from));
  const input = await screen.findByDisplayValue(from);
  fireEvent.change(input, { target: { value: to } });
  fireEvent.click(
    within(input.closest("tr")).getByRole("button", { name: /^save Save$/ })
  );
};

const PAGES = [
  ["Submissions page", Submissions],
  ["Control Center panel", PanelSubmissions],
];

beforeEach(() => {
  jest.clearAllMocks();
  pending = [item(1), item(2, { review_status: REJECTED })];
  openBatches = [];
  approvedBatches = [];
  total = null;
  failBatches = false;
  setUp(true);
  api.get.mockImplementation((url) => {
    const page = (data) =>
      Promise.resolve({
        data: { current: 1, total: total || data.length, total_page: 1, data },
      });
    if (url.includes("form-pending-data")) {
      return page(pending);
    }
    if (url.includes("batch/")) {
      if (failBatches) {
        return Promise.reject(new Error(url));
      }
      return page(
        url.includes("approved=true") ? approvedBatches : openBatches
      );
    }
    if (url.startsWith("pending-data/")) {
      return Promise.resolve({
        data: [{ question: 1, index: 0, value: "forty", history: null }],
      });
    }
    return Promise.reject(new Error(url));
  });
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe.each(PAGES)("%s", (_, Page) => {
  test("shows the review status instead of batching", async () => {
    show(Page);
    expect(await screen.findByText("Clinic 1")).toBeInTheDocument();
    expect(within(row("Clinic 1")).getByText("Pending review")).toBeVisible();
    expect(within(row("Clinic 2")).getByText("Rejected")).toBeVisible();
    expect(screen.queryByText("Batch Selected Datasets")).toBeNull();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
  });

  test("tags an edit that came from a spreadsheet", async () => {
    pending = [item(1, { edit_of: 9 }), item(2)];
    show(Page);
    expect(await screen.findByText("Clinic 1")).toBeInTheDocument();
    expect(
      within(row("Clinic 1")).getByText("Spreadsheet edit")
    ).toBeInTheDocument();
    expect(within(row("Clinic 2")).queryByText("Spreadsheet edit")).toBeNull();
  });

  test("offers the batch tabs only to who has batches", async () => {
    const { unmount } = show(Page);
    await screen.findByText("Clinic 1");
    await waitFor(() => expect(calls("batch/")).toHaveLength(2));
    expect(screen.queryByText("Approved batches")).toBeNull();
    unmount();
    approvedBatches = [oldBatch];
    show(Page);
    fireEvent.click(await screen.findByText("Approved batches"));
    expect(await screen.findAllByText("Old batch")).not.toHaveLength(0);
  });

  test("goes back to the submissions of a form without batches", async () => {
    openBatches = [oldBatch];
    show(Page);
    fireEvent.click(await screen.findByText("Batches awaiting approval"));
    expect(await screen.findAllByText("Old batch")).not.toHaveLength(0);
    openBatches = [];
    store.update((s) => {
      s.selectedForm = 11;
    });
    expect(await screen.findByText("Clinic 1")).toBeInTheDocument();
    expect(screen.queryByText("Batches awaiting approval")).toBeNull();
  });

  test("starts at the first page of another form", async () => {
    pending = Array.from({ length: 10 }, (_, i) => item(i + 1));
    total = 20;
    show(Page);
    await screen.findByText("Clinic 1");
    fireEvent.click(screen.getByTitle("2"));
    await waitFor(() =>
      expect(calls("form-pending-data/10/?page=2")).toHaveLength(1)
    );
    store.update((s) => {
      s.selectedForm = 11;
    });
    await waitFor(() =>
      expect(calls("form-pending-data/11").pop()).toContain("page=1")
    );
  });

  test("hides the batch tabs when the check for batches fails", async () => {
    openBatches = [oldBatch];
    show(Page);
    expect(
      await screen.findByText("Batches awaiting approval")
    ).toBeInTheDocument();
    failBatches = true;
    store.update((s) => {
      s.selectedForm = 11;
    });
    await waitFor(() =>
      expect(screen.queryByText("Batches awaiting approval")).toBeNull()
    );
  });

  test("keeps batching when simple approval is off", async () => {
    setUp(false);
    pending = [item(1, { edit_of: 9 })];
    show(Page);
    expect(await screen.findByText("Clinic 1")).toBeInTheDocument();
    expect(screen.getByText("Batch Selected Datasets")).toBeInTheDocument();
    expect(screen.getByText("Pending Approval")).toBeInTheDocument();
    expect(screen.queryAllByRole("checkbox").length).toBeGreaterThan(0);
    expect(screen.queryByText("Pending review")).toBeNull();
    expect(screen.queryByText("Spreadsheet edit")).toBeNull();
    expect(calls("batch/")).toHaveLength(0);
  });
});

describe("Submissions page in simple approval mode", () => {
  test("refreshes the status after every saved edit", async () => {
    pending = [item(2, { review_status: REJECTED })];
    api.put.mockImplementation(() => {
      pending = [item(2)];
      return Promise.resolve({ data: { message: "ok" } });
    });
    show();
    fireEvent.click(await screen.findByText("Clinic 2"));
    await changeAnswer("forty", "fifty");
    fireEvent.click(screen.getByRole("button", { name: "Save Edits" }));
    expect(await screen.findByText("Pending review")).toBeInTheDocument();

    // Rejected again, and edited again without leaving the page
    const before = calls("form-pending-data").length;
    fireEvent.click(await screen.findByText("Clinic 2"));
    await changeAnswer("forty", "sixty");
    fireEvent.click(screen.getByRole("button", { name: "Save Edits" }));
    await waitFor(() =>
      expect(calls("form-pending-data").length).toBeGreaterThan(before)
    );
  });

  test("lists only the changed answers of a spreadsheet edit", async () => {
    pending = [item(1, { edit_of: 9 })];
    show();
    fireEvent.click(await screen.findByText("Clinic 1"));
    expect(await screen.findByText("Beds")).toBeInTheDocument();
    expect(screen.queryByText("Rooms")).toBeNull();
  });

  test("asks to delete the submission, not a batch", async () => {
    api.delete.mockResolvedValue({});
    show();
    await screen.findByText("Clinic 1");
    fireEvent.click(
      within(row("Clinic 1")).getByRole("button", { name: "Delete" })
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Delete Clinic 1?")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(api.delete.mock.calls[0][0]).toBe("pending-data/1")
    );
    expect(await screen.findByText("Submission deleted")).toBeInTheDocument();
  });
});
