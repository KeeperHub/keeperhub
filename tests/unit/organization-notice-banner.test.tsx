// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cancel: vi.fn(),
  again: vi.fn(),
  refresh: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));
vi.mock("@/lib/api-client", () => ({
  cancelOrganizationDeletion: mocks.cancel,
  startOrganizationAgain: mocks.again,
}));
vi.mock("@/lib/hooks/use-organization-notice", () => ({
  refreshOrganizationNotice: mocks.refresh,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("sonner", () => ({
  toast: { success: mocks.success, error: mocks.error },
}));

import { OrganizationNoticeBanner } from "@/components/organization/organization-notice-banner";
import type { OrganizationNotice } from "@/lib/org/delete-request-types";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const DELETION = {
  deleteAfter: "2027-01-02T03:04:00.000Z",
  requesterName: "Sam Lee",
  isRunning: false,
  triesUntil: null as string | null,
  canCancel: true,
};
const NOTICE: OrganizationNotice = {
  deletion: DELETION,
  stopped: false,
  canReset: true,
};
let container: HTMLDivElement;
let root: Root;

const show = async (notice: OrganizationNotice): Promise<string> => {
  await act(async () =>
    root.render(
      <OrganizationNoticeBanner
        notice={notice}
        organizationId="org-1"
        organizationName="Acme"
      />
    )
  );
  return container.textContent ?? "";
};

const buttons = (label: string): HTMLButtonElement[] =>
  [...document.body.querySelectorAll("button")].filter(
    (b) => b.textContent === label
  );

const click = async (button?: HTMLButtonElement): Promise<void> => {
  await act(async () => {
    button?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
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

it("says when and who, and cancels only after a second click", async () => {
  mocks.cancel.mockResolvedValue(
    new Response('{"planUntil":"2027-02-03T03:04:00.000Z"}')
  );
  const text = await show(NOTICE);
  expect(text).toContain(
    "Will be deleted on 2 Jan 2027, 03:04 UTC. Sam Lee asked to delete Acme."
  );
  expect(text).toContain("Deletion on 2 Jan, 03:04 UTC.");
  expect(container.querySelector("a")).toBeNull();
  expect(buttons("Start again")).toHaveLength(0);
  await click(buttons("Cancel deletion")[0]);
  expect(mocks.cancel).not.toHaveBeenCalled();
  await click(buttons("Cancel deletion").at(-1));
  expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith("org-1");
  expect(mocks.refresh).toHaveBeenCalled();
  const [message, options] = mocks.success.mock.lastCall ?? [];
  expect(message).toContain("until 3 Feb 2027");
  expect(options.action.label).toBe("Open Billing");
});

it("links to Billing only when there is a plan", async () => {
  mocks.cancel.mockResolvedValue(new Response('{"planUntil":null}'));
  await show(NOTICE);
  await click(buttons("Cancel deletion")[0]);
  await click(buttons("Cancel deletion").at(-1));
  expect(mocks.success).toHaveBeenCalledWith(
    "The deletion was cancelled. Acme stays.",
    { action: undefined }
  );
});

it("shows why a cancel failed", async () => {
  mocks.cancel.mockResolvedValue(
    new Response('{"error":"Too late."}', { status: 404 })
  );
  await show(NOTICE);
  await click(buttons("Cancel deletion")[0]);
  await click(buttons("Cancel deletion").at(-1));
  expect(mocks.error).toHaveBeenCalledWith("Too late.");
});

it("sends everybody else to support, without a button", async () => {
  await show({ ...NOTICE, deletion: { ...DELETION, canCancel: false } });
  const support = container.querySelector("a");
  expect(support?.getAttribute("href")).toBe("mailto:human@keeperhub.com");
  expect(support?.className).not.toContain("hidden");
  expect(buttons("Cancel deletion")).toHaveLength(0);
});

it("names the last day while it tries again", async () => {
  const text = await show({
    ...NOTICE,
    deletion: { ...DELETION, triesUntil: "2027-01-09T03:04:00.000Z" },
  });
  expect(text).toContain("we try again until 9 Jan 2027, 03:04 UTC");
});

it("does not promise more days while it is being deleted", async () => {
  const text = await show({
    ...NOTICE,
    deletion: {
      ...DELETION,
      isRunning: true,
      triesUntil: "2027-01-09T03:04:00.000Z",
    },
  });
  expect(text).toContain("Being deleted now, and everything in it is stopped.");
  expect(text).not.toContain("9 Jan");
  expect(buttons("Cancel deletion")).toHaveLength(1);
});

it("offers both when somebody else stopped it while its deletion is open", async () => {
  mocks.again.mockResolvedValue(new Response("{}"));
  const text = await show({ ...NOTICE, stopped: true });
  expect(text).toContain("Stopped. Deletion 2 Jan.");
  expect(buttons("Cancel deletion")).toHaveLength(1);
  await click(buttons("Start again")[0]);
  await click(buttons("Start again").at(-1));
  expect(mocks.again).toHaveBeenCalledOnce();
  expect(mocks.cancel).not.toHaveBeenCalled();
});

it("closes the window when its question is over, and asks no other", async () => {
  const stopped = { ...NOTICE, stopped: true };
  await show(stopped);
  await click(buttons("Cancel deletion")[0]);
  expect(document.body.textContent).toContain("Keep Acme?");
  await show({ ...stopped, deletion: null });
  expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
  await show(stopped);
  expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
});

it("starts a stopped organization again, for an Owner or Admin", async () => {
  mocks.again.mockResolvedValue(new Response("{}"));
  const stopped = { deletion: null, stopped: true, canReset: false };
  expect(await show(stopped)).toContain("Everything in Acme is stopped");
  expect(buttons("Start again")).toHaveLength(0);
  await show({ ...stopped, canReset: true });
  await click(buttons("Start again")[0]);
  await click(buttons("Start again").at(-1));
  expect(mocks.again).toHaveBeenCalledOnce();
  expect(mocks.cancel).not.toHaveBeenCalled();
});
