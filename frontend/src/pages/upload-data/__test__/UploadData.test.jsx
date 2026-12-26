import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import { MemoryRouter } from "react-router-dom";
import UploadData from "../UploadData";
import { api, store } from "../../../lib";

jest.mock("../../../lib/api", () => ({ get: jest.fn(), post: jest.fn() }));

jest.mock("../../../components/filters/AdministrationDropdown", () => {
  const AdministrationDropdown = () => null;
  return AdministrationDropdown;
});

const chooseForm = async (simple_approval) => {
  store.update((s) => {
    s.user = { name: "Ben", simple_approval, administration: { id: 1 } };
    s.forms = [{ id: 10, name: "Health", content: {} }];
    s.administration = [{ id: 1, name: "Tobi" }];
  });
  render(
    <MemoryRouter>
      <UploadData />
    </MemoryRouter>
  );
  fireEvent.mouseDown(screen.getAllByRole("combobox")[1]);
  fireEvent.click(
    await screen.findByText("Health", {
      selector: ".ant-select-item-option-content",
    })
  );
};

const browse = () =>
  screen.getByRole("button", { name: "Browse your computer" });

describe("Uploading to a form nobody can approve", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    api.get.mockResolvedValue({ data: { count: 0 } });
  });

  test("is allowed with simple approval, which publishes it", async () => {
    await chooseForm(true);
    await waitFor(() => expect(browse()).toBeEnabled());
  });

  test("is refused without simple approval", async () => {
    await chooseForm(false);
    expect(await screen.findAllByText(/no approver yet/)).not.toHaveLength(0);
    expect(browse()).toBeDisabled();
  });
});
