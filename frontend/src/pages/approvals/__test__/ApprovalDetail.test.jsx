import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import ApprovalDetail from "../ApprovalDetail";
import { api, uiText } from "../../../lib";

jest.mock("../../../lib/api", () => ({
  get: jest.fn(),
  post: jest.fn(),
  put: jest.fn(),
  delete: jest.fn(),
}));

const text = uiText.en;

const batch = {
  id: 1,
  name: "Batch one",
  form: { id: 10, name: "Health", approval_instructions: null },
  approver: [{ id: 5, allow_approve: true, status_text: "Pending" }],
};

const approve = async () => {
  const setReload = jest.fn();
  render(
    <ApprovalDetail
      record={batch}
      approve
      setReload={setReload}
      expandedParentKeys={[1]}
      setExpandedParentKeys={jest.fn()}
      approvalTab="my-pending"
    />
  );
  const boxes = await screen.findAllByRole("textbox");
  fireEvent.change(boxes[boxes.length - 1], { target: { value: "ok" } });
  fireEvent.click(screen.getByRole("button", { name: text.approveText }));
  await waitFor(() => expect(api.post).toHaveBeenCalled());
  return setReload;
};

const refused = "This batch is not waiting for your decision.";

describe("ApprovalDetail", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
    api.get.mockResolvedValue({ data: [] });
  });

  afterEach(() => {
    console.error.mockRestore();
  });

  it("tells the approver when the decision is refused", async () => {
    api.post.mockRejectedValue({
      response: { status: 400, data: { message: refused } },
    });
    const setReload = await approve();
    expect(await screen.findByText(refused)).toBeInTheDocument();
    expect(setReload).not.toHaveBeenCalled();
  });

  it("reloads the list after a decision", async () => {
    api.post.mockResolvedValue({ data: {} });
    const setReload = await approve();
    await waitFor(() => expect(setReload).toHaveBeenCalledWith(1));
    expect(api.post).toHaveBeenCalledWith("pending-data/approve", {
      approval: 5,
      status: 2,
      comment: "ok",
    });
  });
});
