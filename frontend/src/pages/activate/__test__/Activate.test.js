import { render, screen, fireEvent } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import axios from "axios";
import Activate from "../Activate";
import "@testing-library/jest-dom";

jest.mock("axios");

const renderAt = (token) =>
  render(
    <MemoryRouter initialEntries={[`/activate/${token}`]}>
      <Routes>
        <Route path="/activate/:token" element={<Activate />} />
        <Route path="/configure" element={<div>configure reached</div>} />
        <Route
          path="/control-center"
          element={<div>control center reached</div>}
        />
      </Routes>
    </MemoryRouter>
  );

describe("Activate", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    try {
      window.localStorage.clear();
    } catch (err) {
      // ignore
    }
  });

  test("a good token confirms, then carries the user on", async () => {
    // A whole profile, because adopting the session runs it through
    // reloadData, which reads the assignment fields.
    axios.mockResolvedValue({
      status: 200,
      data: {
        token: "jwt",
        expiration_time: "2030-01-01",
        configured: false,
        email: "founder@acme.org",
        is_superuser: true,
        roles: [],
        forms: [],
      },
    });
    renderAt("good-token");
    // The confirmation is the only moment the registrant is told their
    // address is verified, so it gets a screen before the hand-off.
    expect(await screen.findByText(/Email verified/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Continue to setup/i }));
    expect(await screen.findByText(/configure reached/i)).toBeInTheDocument();
  });

  test("an onboarding sign-up auto-configures from meta.place and lands in the control center", async () => {
    // The wizard staged the visitor's answers on the tenant; activation returns
    // them as `onboarding`. With a place present, Activate drives /configure
    // automatically and drops the user in the control center — the manual
    // configure form is never shown.
    axios.mockResolvedValue({
      status: 200,
      data: {
        token: "jwt",
        expiration_time: "2030-01-01",
        configured: false,
        email: "founder@acme.org",
        is_superuser: true,
        roles: [],
        forms: [],
        onboarding: {
          place: "Kenya",
          org: "Acme Water",
          adminName: "Ada Founder",
        },
      },
    });
    renderAt("good-token");

    expect(
      await screen.findByText(/control center reached/i)
    ).toBeInTheDocument();

    // The country the visitor typed (meta.place) is what becomes the tenant's
    // root administration unit, sent here as root_unit_name under a generic
    // "Country" level-0 label the admin can rename later.
    const configureCall = axios.mock.calls.find(
      ([cfg]) => cfg.url === "register/configure"
    );
    expect(configureCall).toBeTruthy();
    expect(configureCall[0].data).toMatchObject({
      level_0_name: "Country",
      root_unit_name: "Kenya",
      organisation: "Acme Water",
    });
  });

  test("a dead token offers a resend instead of a dead end", async () => {
    axios.mockRejectedValue({ response: { status: 400, data: {} } });
    renderAt("stale-token");
    expect(await screen.findByText(/This link has expired/i)).toBeVisible();
    expect(
      screen.getByRole("button", { name: /Resend the activation email/i })
    ).toBeInTheDocument();
  });

  test("a failure that is not the token's fault does not blame the link", async () => {
    // No response at all — the backend was unreachable. Calling that an
    // expired link sends the visitor to a resend that cannot help.
    axios.mockRejectedValue(new Error("Network Error"));
    renderAt("good-token");
    expect(await screen.findByText(/could not check your link/i)).toBeVisible();
    expect(
      screen.queryByText(/This link has expired/i)
    ).not.toBeInTheDocument();
  });
});
