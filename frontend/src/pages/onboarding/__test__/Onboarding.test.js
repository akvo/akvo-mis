import { render, screen, fireEvent } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import axios from "axios";
import Onboarding from "../Onboarding";
import "@testing-library/jest-dom";

jest.mock("axios");

// LP-004: the wizard's step 1 is driven by GET /register/form-library and a new
// step 2 lets the visitor tick starter templates of the chosen category.
const CATEGORIES = {
  categories: [
    {
      id: 4,
      name: "WASH",
      slug: "wash",
      templates: [
        {
          id: 901,
          name: "JMP Core WASH Household",
          description: "Household WASH survey",
          children: [
            {
              id: 902,
              name: "WASH Monitoring Visit",
              description: "Quarterly follow-up visit",
            },
          ],
        },
        {
          id: 905,
          name: "Water Point Mapping",
          description: null,
          children: [],
        },
      ],
    },
  ],
};

const renderWizard = () =>
  render(
    <MemoryRouter>
      <Onboarding />
    </MemoryRouter>
  );

// The step indicator renders "Step {n} of {total}" across separate text nodes,
// so read the whole <p>'s normalised text rather than matching one node.
const stepLabel = () => {
  const el = screen.getByText((_, node) => {
    const txt = (node?.textContent || "").replace(/\s+/g, " ").trim();
    return node?.tagName === "P" && /^Step \d+ of \d+$/.test(txt);
  });
  return el.textContent.replace(/\s+/g, " ").trim();
};

describe("Onboarding starter-forms wizard (LP-004)", () => {
  beforeEach(() => {
    axios.mockImplementation((req) => {
      if (req.url === "register/form-library") {
        return Promise.resolve({ status: 200, data: CATEGORIES });
      }
      return Promise.resolve({ status: 200, data: {} });
    });
    try {
      window.localStorage.clear();
    } catch (err) {
      // ignore
    }
  });

  test("step 1 lists the fetched categories plus a skip tile", async () => {
    renderWizard();
    expect(await screen.findByText("WASH")).toBeInTheDocument();
    expect(screen.getByText("Something else / skip")).toBeInTheDocument();
  });

  test("choosing a category shows its templates on step 2 as a tree, unticked", async () => {
    renderWizard();
    fireEvent.click(await screen.findByText("WASH"));
    fireEvent.click(screen.getByText("Continue"));
    // Parent registration form names.
    expect(screen.getByText("JMP Core WASH Household")).toBeInTheDocument();
    expect(screen.getByText("Water Point Mapping")).toBeInTheDocument();
    // The monitoring child name shows beneath its parent as a read-only tree
    // row (the family with no children renders none).
    expect(screen.getByText("WASH Monitoring Visit")).toBeInTheDocument();
  });

  test("a template's description is shown on hover (Tailwind tooltip)", async () => {
    renderWizard();
    fireEvent.click(await screen.findByText("WASH"));
    fireEvent.click(screen.getByText("Continue"));
    // Parent + child descriptions render as role=tooltip elements (revealed on
    // hover/focus via CSS group-hover, no antd).
    expect(screen.getByText("Household WASH survey")).toHaveAttribute(
      "role",
      "tooltip"
    );
    expect(screen.getByText("Quarterly follow-up visit")).toHaveAttribute(
      "role",
      "tooltip"
    );
    // Only rows with a description render a tooltip; the description-less
    // "Water Point Mapping" renders none.
    expect(screen.getAllByRole("tooltip")).toHaveLength(2);
  });

  test("skip auto-advances past the forms step and renumbers to 7", async () => {
    renderWizard();
    fireEvent.click(await screen.findByText("Something else / skip"));
    // 8 input steps (LP-005 added the logo step); picking skip drops the forms
    // step from the count, so it reads 7 even before leaving step 1.
    expect(stepLabel()).toBe("Step 1 of 7");
    fireEvent.click(screen.getByText("Continue"));
    // The empty forms step is skipped entirely: we land on the org step, shown
    // as a contiguous "Step 2 of 7" — not "Step 3 of 8" with a phantom step 2,
    // and not the empty-state screen.
    expect(screen.getByText(/organisation called/i)).toBeInTheDocument();
    expect(stepLabel()).toBe("Step 2 of 7");
    expect(
      screen.queryByText(/add forms later from the Form Library/i)
    ).not.toBeInTheDocument();
  });

  test("a category with templates keeps the full 8-step count", async () => {
    renderWizard();
    fireEvent.click(await screen.findByText("WASH"));
    // WASH has templates, so the forms step stays in the count.
    expect(stepLabel()).toBe("Step 1 of 8");
    fireEvent.click(screen.getByText("Continue"));
    expect(screen.getByText("Add starter forms?")).toBeInTheDocument();
    expect(stepLabel()).toBe("Step 2 of 8");
  });

  test("prefills the workspace address from a ?subdomain= query param", async () => {
    // The WorkspaceNotFound "Create this workspace" link lands here with the
    // guessed address; the wizard starts the address step from it (sanitised,
    // lower-cased, winning over any draft).
    window.history.replaceState({}, "", "/?subdomain=Sleman");
    try {
      renderWizard();
      fireEvent.click(await screen.findByText("Something else / skip"));
      fireEvent.click(screen.getByText("Continue")); // -> org
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "Acme" },
      });
      fireEvent.click(screen.getByText("Continue")); // -> logo (LP-005, optional)
      fireEvent.click(screen.getByText("Continue")); // -> place
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "Kenya" },
      });
      fireEvent.click(screen.getByText("Continue")); // -> address
      expect(screen.getByDisplayValue("sleman")).toBeInTheDocument();
    } finally {
      window.history.replaceState({}, "", "/");
    }
  });

  test("the logo step stashes the picked image and is optional (LP-005)", async () => {
    renderWizard();
    fireEvent.click(await screen.findByText("Something else / skip")); // category
    fireEvent.click(screen.getByText("Continue")); // -> org
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Acme" },
    });
    fireEvent.click(screen.getByText("Continue")); // -> logo
    expect(screen.getByText("Add your workspace logo")).toBeInTheDocument();

    const file = new File(["img-bytes"], "logo.png", { type: "image/png" });
    const input = document.querySelector('input[type="file"]');
    fireEvent.change(input, { target: { files: [file] } });

    // FileReader resolves async; once it does, the button flips to "Replace"
    // and the data URL is stashed under its dedicated, draft-independent key.
    await screen.findByText("Replace");
    expect(window.localStorage.getItem("akvo_onboarding_pending_logo")).toMatch(
      /^data:/
    );

    // Optional: Continue advances without a pick being required.
    fireEvent.click(screen.getByText("Continue")); // -> place
    expect(screen.getByText(/Where do you work/i)).toBeInTheDocument();
  });

  test("step 1 cannot be skipped without a choice", async () => {
    renderWizard();
    await screen.findByText("WASH");
    fireEvent.click(screen.getByText("Continue"));
    // No tile chosen → still on step 1 with an error, not on step 2.
    expect(screen.getByText("Pick one to continue.")).toBeInTheDocument();
    expect(
      screen.queryByText(/add forms later from the Form Library/i)
    ).not.toBeInTheDocument();
  });

  test("the header shows a Log in link to find-workspace", async () => {
    renderWizard();
    await screen.findByText("WASH");
    expect(screen.getByText("Log in").closest("a")).toHaveAttribute(
      "href",
      "/find-workspace"
    );
  });

  test("the close button starts over in place, clearing the answers", async () => {
    // "/" is the wizard itself, so there is no landing to navigate to on close;
    // the ✕ resets the wizard rather than looping back to the same screen.
    renderWizard();
    fireEvent.click(await screen.findByText("WASH"));
    fireEvent.click(screen.getByText("Continue"));
    expect(screen.getByText("Add starter forms?")).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Start over"));
    // Back on a fresh step 1: the chosen category is gone (so the count drops to
    // 7 with the forms step skipped), and the forms screen is no longer shown.
    expect(screen.getByText(/do you want to monitor/i)).toBeInTheDocument();
    expect(screen.queryByText("Add starter forms?")).not.toBeInTheDocument();
    expect(stepLabel()).toBe("Step 1 of 7");
  });
});
