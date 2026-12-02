import React from "react";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { BrowserRouter } from "react-router-dom";
import Sidebar from "../index";
import { store, uiText } from "../../../lib";
import { ability as defineAbility, AbilityContext } from "../../can";

// Use the live i18n labels so renaming a menu item doesn't break these tests.
const { menuAskCommunity, menuLogIssue } = uiText.en;

describe("Sidebar Tour Menu & Data Attributes", () => {
  beforeEach(() => {
    store.update((s) => {
      s.isLoggedIn = true;
      s.user = { id: 1, email: "admin@akvo.org", is_superuser: true };
      s.tourOpen = false;
      s.tourStep = 0;
      s.tourGoal = null;
    });
  });

  test("renders 'Take a tour' menu item below documentation and clicking it opens the tour in store", () => {
    const testAbility = defineAbility({ is_superuser: true });

    const { container } = render(
      <AbilityContext.Provider value={testAbility}>
        <BrowserRouter>
          <Sidebar />
        </BrowserRouter>
      </AbilityContext.Provider>
    );

    // Verify Documentation exists
    expect(screen.getByText("Documentation")).toBeInTheDocument();

    // Verify Take a tour exists
    const tourMenuItem = screen.getByText(/Take a tour/i);
    expect(tourMenuItem).toBeInTheDocument();

    // Verify data-tour attributes are present in DOM
    expect(
      container.querySelector('[data-tour="sidebar-product-tour"]')
    ).toBeInTheDocument();
    expect(
      container.querySelector('[data-tour="sidebar-documentation"]')
    ).toBeInTheDocument();

    // Click Take a tour inside act
    act(() => {
      fireEvent.click(tourMenuItem);
    });

    // Verify store is updated
    const rawState = store.getRawState();
    expect(rawState.tourOpen).toBe(true);
    expect(rawState.tourStep).toBe(0);
    expect(rawState.tourGoal).toBeNull();
  });

  test("Ask the Community opens community.<base domain> in a new tab", () => {
    const openSpy = jest.spyOn(window, "open").mockImplementation(() => {});
    window.appConfig = { baseDomain: "aims.akvo.org" };
    const testAbility = defineAbility({ is_superuser: true });

    render(
      <AbilityContext.Provider value={testAbility}>
        <BrowserRouter>
          <Sidebar />
        </BrowserRouter>
      </AbilityContext.Provider>
    );

    act(() => {
      fireEvent.click(screen.getByText(menuAskCommunity));
    });

    // Derived from the deployment base domain (jsdom protocol is http:)
    expect(openSpy).toHaveBeenCalledWith(
      "http://community.aims.akvo.org",
      "_blank",
      "noopener,noreferrer"
    );
    delete window.appConfig;
    openSpy.mockRestore();
  });

  test("Log an Issue is hidden without appConfig.issueReportUrl and opens it when set", () => {
    const openSpy = jest.spyOn(window, "open").mockImplementation(() => {});
    const testAbility = defineAbility({ is_superuser: true });

    // Hidden when no issue-report URL is configured
    const { unmount } = render(
      <AbilityContext.Provider value={testAbility}>
        <BrowserRouter>
          <Sidebar />
        </BrowserRouter>
      </AbilityContext.Provider>
    );
    expect(screen.queryByText(menuLogIssue)).not.toBeInTheDocument();
    unmount();

    // Shown and opens the configured URL. Render fresh rather than rerender:
    // antd's Menu does not reliably mount newly-added items on update.
    window.appConfig = { issueReportUrl: "https://asana.example/form" };
    render(
      <AbilityContext.Provider value={testAbility}>
        <BrowserRouter>
          <Sidebar />
        </BrowserRouter>
      </AbilityContext.Provider>
    );

    act(() => {
      fireEvent.click(screen.getByText(menuLogIssue));
    });
    expect(openSpy).toHaveBeenCalledWith(
      "https://asana.example/form",
      "_blank",
      "noopener,noreferrer"
    );

    delete window.appConfig;
    openSpy.mockRestore();
  });
});
