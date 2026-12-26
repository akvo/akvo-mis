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
import SimpleApprovalSetting from "../SimpleApprovalSetting";
import { api, store } from "../../../lib";

jest.mock("../../../lib/api", () => ({ put: jest.fn() }));

const show = (simple_approval) => {
  store.update((s) => {
    s.user = { is_superuser: true, simple_approval };
  });
  render(
    <MemoryRouter>
      <SimpleApprovalSetting />
    </MemoryRouter>
  );
  return screen.getByRole("switch", { name: "Simple approval" });
};

const confirm = async (button) => {
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: button }));
};

describe("SimpleApprovalSetting", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  test("turns on after confirming, for the whole app", async () => {
    api.put.mockResolvedValue({ data: { simple_approval: true } });
    const toggle = show(false);
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(api.put).not.toHaveBeenCalled();
    await confirm("Turn on");
    await waitFor(() => expect(toggle).toBeChecked());
    expect(api.put).toHaveBeenCalledWith("tenant/simple-approval", {
      simple_approval: true,
    });
    expect(store.getRawState().user.simple_approval).toBe(true);
    expect(store.getRawState().user.is_superuser).toBe(true);
  });

  test("changes nothing when cancelled", async () => {
    const toggle = show(true);
    fireEvent.click(toggle);
    await confirm("Cancel");
    expect(api.put).not.toHaveBeenCalled();
    expect(toggle).toBeChecked();
  });

  test("explains that rejected submissions block turning off", async () => {
    api.put.mockRejectedValue({ response: { data: { rejected: 3 } } });
    const toggle = show(true);
    fireEvent.click(toggle);
    await confirm("Turn off");
    expect(
      await screen.findByText(/3 rejected submission\(s\)/)
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Show rejected submissions" })
    ).toHaveAttribute("href", "/control-center/approvals?status=rejected");
    expect(toggle).toBeChecked();
    expect(store.getRawState().user.simple_approval).toBe(true);
  });

  test("shows any other error and stays as it was", async () => {
    api.put.mockRejectedValue({ response: { data: { message: "No way" } } });
    const toggle = show(false);
    fireEvent.click(toggle);
    await confirm("Turn on");
    expect(await screen.findByText("No way")).toBeInTheDocument();
    expect(toggle).not.toBeChecked();
  });
});
