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
import Approvals from "../Approvals";
import PanelApprovals from "../../control-center/components/PanelApprovals";
import { api, store } from "../../../lib";

jest.mock("../../../lib/api", () => ({
  get: jest.fn(),
  post: jest.fn(),
  put: jest.fn(),
  delete: jest.fn(),
}));

const item = (id, rest = {}) => ({
  id,
  name: `Clinic ${id}`,
  form: { id: 10, name: "Health" },
  administration: "Tobi",
  created_by: "Ben",
  created: "2026-12-12 09:00 AM",
  review_status: null,
  reviewed_by: null,
  reviewed_at: null,
  parent: null,
  edit_of: null,
  version: `v${id}`,
  ...rest,
});

let pending;
let rejected;
let batches;

const calls = (path) =>
  api.get.mock.calls.map(([url]) => url).filter((url) => url.includes(path));

const setUser = (user) =>
  store.update((s) => {
    s.user = { simple_approval: true, is_superuser: false, forms: [], ...user };
    s.allForms = [
      {
        id: 10,
        name: "Health",
        content: {
          question_group: [
            {
              id: 1,
              label: "Main",
              question: [{ id: 1, label: "Beds", type: "input" }],
            },
          ],
        },
      },
    ];
  });

const show = (Page = Approvals, url = "/") =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <Page />
    </MemoryRouter>
  );

const row = (name) => screen.getByText(name).closest("tr");
const inRow = (name, button) =>
  within(row(name)).getByRole("button", { name: button });
const confirm = async (button) => {
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: button }));
};

describe("Approvals", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    pending = [item(1), item(2)];
    rejected = [];
    batches = 0;
    setUser();
    api.get.mockImplementation((url) => {
      if (url.includes("pending-review")) {
        const data = url.includes("status=rejected") ? rejected : pending;
        return Promise.resolve({
          data: { current: 1, total: data.length, total_page: 1, data },
        });
      }
      if (url.includes("form-pending-batch")) {
        return Promise.resolve({ data: { batch: [], total: batches } });
      }
      if (url.startsWith("pending-data/")) {
        return Promise.resolve({
          data: [{ question: 1, index: 0, value: "forty", history: null }],
        });
      }
      return Promise.reject(new Error(url));
    });
  });

  test("keeps the batch screen when simple approval is off", async () => {
    setUser({ simple_approval: false });
    show();
    expect(await screen.findByText("Subordinates Approvals")).toBeVisible();
    expect(calls("pending-review")).toHaveLength(0);
  });

  test("lists submissions with a count on each tab", async () => {
    rejected = [item(3, { reviewed_by: "Ana" })];
    show();
    expect(await screen.findByText("Clinic 1")).toBeInTheDocument();
    expect(await screen.findByText("Pending (2)")).toBeInTheDocument();
    fireEvent.click(await screen.findByText("Rejected (1)"));
    expect(await screen.findByText("Clinic 3")).toBeInTheDocument();
    expect(screen.queryByText("Clinic 1")).not.toBeInTheDocument();
  });

  test("offers batches only while some are unfinished", async () => {
    const { unmount } = show();
    await screen.findByText("Clinic 1");
    await waitFor(() => expect(calls("form-pending-batch")).toHaveLength(2));
    expect(screen.queryByText("Batches")).not.toBeInTheDocument();
    unmount();
    batches = 1;
    show();
    expect(await screen.findByText("Batches")).toBeInTheDocument();
  });

  test("approves one submission", async () => {
    api.post.mockResolvedValue({ data: { updated: [1], skipped: [] } });
    show();
    await screen.findByText("Clinic 1");
    fireEvent.click(inRow("Clinic 1", "Approve"));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith("pending-review/approve", {
        ids: [1],
        versions: { 1: "v1" },
      })
    );
    expect(await screen.findByText("1 submission(s) approved")).toBeVisible();
    await waitFor(() =>
      expect(calls("status=pending").length).toBeGreaterThan(1)
    );
  });

  test("approves the selection and explains what was skipped", async () => {
    api.post.mockResolvedValue({
      data: {
        updated: [1],
        skipped: [{ id: 2, reason: "parent_pending" }],
      },
    });
    show();
    await screen.findByText("Clinic 1");
    expect(
      screen.getByRole("button", { name: "Approve selected" })
    ).toBeDisabled();
    fireEvent.click(screen.getAllByRole("checkbox")[0]);
    fireEvent.click(screen.getByRole("button", { name: "Approve selected" }));
    await confirm("Approve");
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith("pending-review/approve", {
        ids: [1, 2],
        versions: { 1: "v1", 2: "v2" },
      })
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Clinic 2");
    expect(alert).toHaveTextContent("Its registration must be approved first.");
  });

  test("asks before rejecting", async () => {
    api.post.mockResolvedValue({ data: { updated: [2], skipped: [] } });
    show();
    await screen.findByText("Clinic 2");
    fireEvent.click(inRow("Clinic 2", "Reject"));
    expect(api.post).not.toHaveBeenCalled();
    await confirm("Reject");
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith("pending-review/reject", {
        ids: [2],
        versions: { 2: "v2" },
      })
    );
  });

  test("shows the server's reason when a decision fails", async () => {
    api.post.mockRejectedValue({
      response: { data: { message: "Submission not found" } },
    });
    show();
    await screen.findByText("Clinic 1");
    fireEvent.click(inRow("Clinic 1", "Approve"));
    expect(await screen.findByText("Submission not found")).toBeVisible();
  });

  test("does not decide on a submission with unsaved edits", async () => {
    show();
    await screen.findByText("Clinic 1");
    fireEvent.click(screen.getByText("Clinic 1"));
    fireEvent.click(await screen.findByText("forty"));
    await waitFor(() => expect(inRow("Clinic 1", "Approve")).toBeDisabled());
    expect(row("Clinic 1")).toHaveTextContent("Save or undo your edits first.");
    expect(inRow("Clinic 2", "Approve")).toBeEnabled();
    fireEvent.click(screen.getAllByRole("checkbox")[0]);
    expect(
      screen.getByRole("button", { name: "Approve selected" })
    ).toBeDisabled();
  });

  test("decides only on answers that are on the screen", async () => {
    show();
    await screen.findByText("Clinic 1");
    const list = api.get.getMockImplementation();
    let load;
    api.get.mockImplementation((url) =>
      url.startsWith("pending-data/")
        ? new Promise((resolve) => {
            load = () =>
              resolve({ data: [{ question: 1, index: 0, value: "forty" }] });
          })
        : list(url)
    );
    fireEvent.click(screen.getByText("Clinic 1"));
    await waitFor(() => expect(inRow("Clinic 1", "Approve")).toBeDisabled());
    expect(inRow("Clinic 1", "Reject")).toBeDisabled();
    expect(inRow("Clinic 2", "Approve")).toBeEnabled();
    fireEvent.click(screen.getAllByRole("checkbox")[0]);
    expect(
      screen.getByRole("button", { name: "Approve selected" })
    ).toBeDisabled();
    load();
    await screen.findByText("forty");
    await waitFor(() => expect(inRow("Clinic 1", "Approve")).toBeEnabled());
    expect(inRow("Clinic 1", "Reject")).toBeEnabled();
  });

  test("opens the answers with a button, for the keyboard", async () => {
    show();
    await screen.findByText("Clinic 1");
    const toggle = inRow("Clinic 1", "Show answers");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(await screen.findByText("forty")).toBeInTheDocument();
    expect(inRow("Clinic 1", "Show answers")).toHaveAttribute(
      "aria-expanded",
      "true"
    );
  });

  test("does not approve answers of an unpublished form", async () => {
    pending = [item(1, { form: { id: 77, name: "Old" } }), item(2)];
    show();
    await screen.findByText("Clinic 1");
    expect(inRow("Clinic 1", "Approve")).toBeDisabled();
    expect(inRow("Clinic 1", "Reject")).toBeEnabled();
    fireEvent.click(screen.getAllByRole("checkbox")[0]);
    expect(
      screen.getByRole("button", { name: "Approve selected" })
    ).toBeDisabled();
  });

  test("goes back to the first page when the last one is empty", async () => {
    show();
    await screen.findByText("Clinic 1");
    const list = api.get.getMockImplementation();
    pending = Array.from({ length: 10 }, (_, i) => item(i + 1));
    api.get.mockImplementation((url) =>
      url.includes("page=2")
        ? Promise.reject({ response: { status: 404 } })
        : list(url).then((res) => ({ data: { ...res.data, total: 11 } }))
    );
    fireEvent.click(screen.getByText("Rejected (0)"));
    await waitFor(() => expect(calls("status=rejected").length).toBe(2));
    fireEvent.click(screen.getByText(/^Pending/));
    fireEvent.click(await screen.findByTitle("2"));
    await waitFor(() => expect(calls("page=2").length).toBe(1));
    expect(await screen.findByText("Clinic 10")).toBeInTheDocument();
  });

  test("marks a visit whose registration is still waiting", async () => {
    pending = [
      item(1, { parent: { id: 9, name: "Clinic", form: 9, is_pending: true } }),
      item(2, { parent: { id: 8, name: "Post", form: 9, is_pending: false } }),
    ];
    show();
    await screen.findByText("Clinic 1");
    expect(row("Clinic 1")).toHaveTextContent("Parent awaiting approval");
    expect(row("Clinic 2")).not.toHaveTextContent("Parent awaiting approval");
  });

  test("lets only a superadmin delete", async () => {
    const { unmount } = show();
    await screen.findByText("Clinic 1");
    expect(
      within(row("Clinic 1")).queryByRole("button", { name: "Delete" })
    ).not.toBeInTheDocument();
    unmount();
    setUser({ is_superuser: true });
    api.delete.mockResolvedValue({});
    show();
    await screen.findByText("Clinic 1");
    fireEvent.click(inRow("Clinic 1", "Delete"));
    await confirm("Delete");
    await waitFor(() =>
      expect(api.delete).toHaveBeenCalledWith("pending-data/1")
    );
  });

  test("filters by name on the server", async () => {
    show();
    await screen.findByText("Clinic 1");
    const search = screen.getByPlaceholderText("Search...");
    fireEvent.change(search, { target: { value: "tobi & co" } });
    fireEvent.keyDown(search, { key: "Enter", code: "Enter", keyCode: 13 });
    await waitFor(() =>
      expect(calls("search=tobi+%26+co").length).toBeGreaterThan(0)
    );
  });

  test("shows the latest submissions in the Control Center", async () => {
    show(PanelApprovals);
    expect(await screen.findByText("Clinic 1")).toBeInTheDocument();
    expect(
      await screen.findByText("2 submission(s) waiting for your review")
    ).toBeInTheDocument();
    expect(calls("form-pending-batch")).toHaveLength(0);
    expect(screen.queryByText(/subordinate/)).not.toBeInTheDocument();
  });

  test("opens the rejected submissions from a link", async () => {
    rejected = [item(3, { reviewed_by: "Ana" })];
    show(Approvals, "/control-center/approvals?status=rejected");
    expect(await screen.findByText("Clinic 3")).toBeInTheDocument();
    expect(screen.queryByText("Clinic 1")).not.toBeInTheDocument();
  });
});
