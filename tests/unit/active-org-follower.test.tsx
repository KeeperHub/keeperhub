// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  followOrganization: vi.fn(),
  switching: false,
  shownId: "org-1" as string | null,
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: { getSession: mocks.getSession },
}));
vi.mock("@/lib/hooks/use-organization", () => ({
  isSwitchingOrganization: () => mocks.switching,
  useOrganization: () => ({
    organization: mocks.shownId ? { id: mocks.shownId } : null,
    followOrganization: mocks.followOrganization,
  }),
}));

import { ActiveOrgFollower } from "@/components/active-org-follower";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function sessionOn(orgId: string | null): void {
  mocks.getSession.mockResolvedValue({
    data: { session: { activeOrganizationId: orgId } },
  });
}

async function focusTab(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.switching = false;
  mocks.shownId = "org-1";
  mocks.followOrganization.mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("ActiveOrgFollower", () => {
  it("follows the session when another tab switched organizations", async () => {
    sessionOn("org-2");
    act(() => root.render(<ActiveOrgFollower />));
    await focusTab();
    expect(mocks.followOrganization).toHaveBeenCalledWith("org-2");
  });

  it("does nothing when the session is on the organization shown", async () => {
    sessionOn("org-1");
    act(() => root.render(<ActiveOrgFollower />));
    await focusTab();
    expect(mocks.followOrganization).not.toHaveBeenCalled();
  });

  it("leaves a switch this tab is making to that switch", async () => {
    sessionOn("org-2");
    mocks.switching = true;
    act(() => root.render(<ActiveOrgFollower />));
    await focusTab();
    expect(mocks.getSession).not.toHaveBeenCalled();
    expect(mocks.followOrganization).not.toHaveBeenCalled();
  });

  it("does not check without an organization shown", async () => {
    mocks.shownId = null;
    sessionOn("org-2");
    act(() => root.render(<ActiveOrgFollower />));
    await focusTab();
    expect(mocks.getSession).not.toHaveBeenCalled();
  });

  it("stops checking once unmounted", async () => {
    sessionOn("org-2");
    act(() => root.render(<ActiveOrgFollower />));
    act(() => root.unmount());
    root = createRoot(container);
    await focusTab();
    expect(mocks.getSession).not.toHaveBeenCalled();
  });
});
