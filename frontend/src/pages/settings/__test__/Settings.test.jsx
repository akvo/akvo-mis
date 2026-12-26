import React from "react";
import { render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import { MemoryRouter } from "react-router-dom";
import Settings from "../Settings";
import { store } from "../../../lib";
import { AbilityContext } from "../../../components/can";
import { defineAbility } from "@casl/ability";

jest.mock("../../../components/sidebar", () => {
  const Sidebar = () => null;
  return Sidebar;
});

const show = (define) => {
  store.update((s) => {
    s.user = { is_superuser: true, simple_approval: false };
  });
  render(
    <AbilityContext.Provider value={defineAbility(define)}>
      <MemoryRouter>
        <Settings />
      </MemoryRouter>
    </AbilityContext.Provider>
  );
};

describe("Settings", () => {
  test("lists one row per workspace setting", () => {
    show((can) => can("manage", "all"));
    const rows = document.querySelectorAll(".setting-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Workspace Branding");
    expect(rows[1]).toHaveTextContent("Simple approval");
  });

  test("offers nothing to who may not manage the workspace", () => {
    show(() => {});
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(screen.queryByText("Workspace Branding")).not.toBeInTheDocument();
  });
});
