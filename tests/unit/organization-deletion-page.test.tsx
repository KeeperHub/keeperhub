// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ read: vi.fn(), cancel: vi.fn() }));
vi.mock("@/lib/api-client", () => ({
  getDeletionLink: mocks.read,
  cancelDeletionLink: mocks.cancel,
}));
vi.mock("next/navigation", () => ({ useParams: () => ({ token: "tok" }) }));

import OrganizationDeletionPage from "@/app/organization-deletion/[token]/page";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const answer = (status: number, body: object = {}): Response =>
  new Response(JSON.stringify(body), { status });
const text = (): string => container.textContent ?? "";
const button = (): HTMLButtonElement | null =>
  container.querySelector("button");
const settle = (work: () => void): Promise<void> =>
  act(async () => {
    work();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
const show = (): Promise<void> =>
  settle(() => root.render(<OrganizationDeletionPage />));
const OPEN = {
  state: "open",
  organizationName: "Acme",
  deleteAfter: "2027-01-02T03:04:00.000Z",
};

beforeEach(() => {
  vi.resetAllMocks();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("cancels only by its button", async () => {
  mocks.read.mockResolvedValue(answer(200, OPEN));
  mocks.cancel
    .mockResolvedValueOnce(answer(500, { error: "Try later." }))
    .mockResolvedValueOnce(answer(200, { ...OPEN, state: "cancelled" }));
  await show();
  expect(text()).toContain("Keep Acme?");
  expect(text()).toContain("2 Jan 2027, 03:04 UTC");
  expect(mocks.cancel).not.toHaveBeenCalled();
  await settle(() => button()?.click());
  expect(text()).toContain("Try later.");
  await settle(() => button()?.click());
  expect(mocks.cancel).toHaveBeenLastCalledWith("tok");
  expect(text()).toContain("Acme stays");
  expect(button()).toBeNull();
});

it.each([
  ["cancelled", "Acme stays"],
  ["deleted", "Acme was already deleted"],
  ["over", "Acme was not deleted"],
  ["newer", "Acme still has an open deletion"],
  ["restored", "Acme was restored"],
])("says what an old link is about: %s", async (state, title) => {
  mocks.read.mockResolvedValue(answer(200, { ...OPEN, state }));
  await show();
  expect(text()).toContain(title);
  expect(button()).toBeNull();
});

it("tells a wrong link from a failed read", async () => {
  mocks.read.mockResolvedValueOnce(answer(404));
  await show();
  expect(text()).toContain("This link is not valid");
  act(() => root.unmount());
  root = createRoot(container);
  mocks.read.mockRejectedValueOnce(new TypeError("offline"));
  await show();
  expect(text()).toContain("We could not load this request");
  mocks.read.mockReset();
  mocks.read
    .mockResolvedValueOnce(answer(429))
    .mockResolvedValueOnce(answer(200, OPEN));
  await settle(() => button()?.click());
  expect(text()).toContain("Wait a few minutes");
  await settle(() => button()?.click());
  expect(text()).toContain("Keep Acme?");
});
