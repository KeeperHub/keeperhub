import { beforeEach, describe, expect, it, vi } from "vitest";

const { acceptInvitation, setActive, reportPageBehind, held } = vi.hoisted(
  () => ({
    held: { now: false },
    acceptInvitation: vi.fn(),
    setActive: vi.fn(),
    reportPageBehind: vi.fn(),
  })
);
vi.mock("@/lib/auth-client", () => ({
  authClient: { organization: { acceptInvitation, setActive } },
}));
vi.mock("@/components/organization/org-switch-runner", () => ({
  holdOrgSwitching: async (work: () => Promise<unknown>) => {
    held.now = true;
    try {
      return await work();
    } finally {
      held.now = false;
    }
  },
  reportPageBehind,
}));

import { acceptInvitationHere } from "@/components/organization/accept-invitation-here";

const quiet = { fetchOptions: { disableSignal: true } };
const invitation = { id: "inv", organizationId: "org-2" };
const wentBack = { organizationId: "org-1", ...quiet };

describe("accepting an invitation inside the app", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    acceptInvitation.mockResolvedValue({ data: {}, error: null });
    setActive.mockResolvedValue({ error: null });
  });

  it("stays in the organization shown", async () => {
    expect(await acceptInvitationHere(invitation, "org-1")).toEqual({
      error: null,
      stayed: true,
    });
    expect(acceptInvitation).toHaveBeenCalledWith({
      invitationId: "inv",
      ...quiet,
    });
    expect(setActive).toHaveBeenCalledExactlyOnceWith(wentBack);
    expect(reportPageBehind).not.toHaveBeenCalled();
  });

  it("holds the switchers during both calls", async () => {
    const seen: boolean[] = [];
    const answer = async (): Promise<unknown> => {
      seen.push(held.now);
      return { data: {}, error: null };
    };
    acceptInvitation.mockImplementation(answer);
    setActive.mockImplementation(answer);
    await acceptInvitationHere(invitation, "org-1");
    expect(seen).toEqual([true, true]);
  });

  it("goes back also when the accept is refused after all", async () => {
    const error = { code: "NO_ACTIVE_OWNER" };
    acceptInvitation.mockResolvedValue({ error });
    expect(await acceptInvitationHere(invitation, "org-1")).toEqual({
      error,
      stayed: true,
    });
    expect(setActive).toHaveBeenCalledExactlyOnceWith(wentBack);
  });

  it("goes back also when the accept gets no answer", async () => {
    const lost = new TypeError("Failed to fetch");
    acceptInvitation.mockRejectedValue(lost);
    await expect(acceptInvitationHere(invitation, "org-1")).rejects.toBe(lost);
    expect(setActive).toHaveBeenCalledExactlyOnceWith(wentBack);
  });

  it.each([
    [
      "is refused",
      () => setActive.mockResolvedValue({ error: { status: 500 } }),
    ],
    ["gets no answer", () => setActive.mockRejectedValue(new TypeError("x"))],
  ])("offers a reload when going back %s", async (_, fail) => {
    fail();
    expect(await acceptInvitationHere(invitation, "org-1")).toEqual({
      error: null,
      stayed: false,
    });
    expect(reportPageBehind).toHaveBeenCalledWith("org-2", {
      message:
        "Invitation accepted, but this page may be out of date. Reload to continue.",
    });
  });

  it("does not say accepted when it was not", async () => {
    acceptInvitation.mockResolvedValue({ error: { code: "X" } });
    setActive.mockResolvedValue({ error: { status: 500 } });
    await acceptInvitationHere(invitation, "org-1");
    expect(reportPageBehind).toHaveBeenCalledWith("org-2", {
      message: "This page may be out of date. Reload to continue.",
    });
  });

  it("does not go back when none was shown", async () => {
    await acceptInvitationHere(invitation, undefined);
    expect(setActive).not.toHaveBeenCalled();
  });
});
