import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import Forms from "../Forms";
import { api, store } from "../../../lib";

jest.mock("../../../lib/api", () => ({ get: jest.fn(), post: jest.fn() }));

jest.mock("akvo-react-form", () => {
  const Webform = (props) => (
    <button onClick={() => props.onFinish({ 1: "forty" })}>Submit form</button>
  );
  return { Webform };
});

const show = (user) => {
  store.update((s) => {
    s.user = {
      is_superuser: false,
      administration: { id: 1, name: "Tobi", level: 1 },
      ...user,
    };
    s.initialValue = [];
  });
  return render(
    <MemoryRouter initialEntries={["/form/10"]}>
      <Routes>
        <Route path="/form/:formId" element={<Forms />} />
        <Route path="/control-center/data/submissions" element={<p>List</p>} />
      </Routes>
    </MemoryRouter>
  );
};

const submit = async () => {
  fireEvent.click(await screen.findByText("Submit form"));
  await screen.findByText(
    "Thank you for the submission",
    {},
    { timeout: 4500 }
  );
};

describe("What the web form says about approval", () => {
  beforeEach(() => {
    api.get.mockResolvedValue({
      data: {
        id: 10,
        name: "Health",
        question_group: [
          { id: 1, question: [{ id: 1, label: "Beds", type: "input" }] },
        ],
      },
    });
    api.post.mockResolvedValue({ data: { message: "ok" } });
  });

  test("does not mention batches with simple approval", async () => {
    const { container } = show({ simple_approval: true });
    await submit();
    expect(screen.getByText(/An approver will review it/)).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/batch/i);
    fireEvent.click(
      screen.getByRole("button", { name: "Finish and Go to Submissions" })
    );
    await waitFor(() => expect(screen.getByText("List")).toBeInTheDocument());
  });

  test("asks for a batch without simple approval", async () => {
    const { container } = show({ simple_approval: false });
    await submit();
    expect(container).toHaveTextContent(/as part of a batch/);
    expect(screen.getByText(/please create a batch/)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Finish and Go to Batch" })
    ).toBeInTheDocument();
  });

  test("tells a superadmin the data is published", async () => {
    show({ simple_approval: true, is_superuser: true });
    await submit();
    expect(screen.getByText(/submitted by SUPER ADMIN/)).toBeInTheDocument();
  });
});
