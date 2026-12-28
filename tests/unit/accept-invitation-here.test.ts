import { beforeEach, describe, expect, it, vi } from "vitest";

const { acceptInvitation, setActive, reportPageBehind } = vi.hoisted(() => ({
  acceptInvitation: vi.fn(),
  setActive: vi.fn(),
  reportPageBehind: vi.fn(),
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { organization: { acceptInvitation, setActive } },
}));
vi.mock("@/components/organization/org-switch-runner", () => ({
  holdOrgSwitching: (work: () => Promise<unknown>) => work(),
  reportPageBehind,
}));

import { acceptInvitationHere } from "@/components/organization/accept-invitation-here";

const quiet = { fetchOptions: { disableSignal: true } };

describe("accepting an invitation inside the app", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    acceptInvitation.mockResolvedValue({
      data: { invitation: { organizationId: "org-2" } },
      error: null,
    });
    setActive.mockResolvedValue({ error: null });
  });

  it("stays in the organization shown", async () => {
    expect(await acceptInvitationHere("inv", "org-1")).toEqual({
      error: null,
      stayed: true,
    });
    expect(acceptInvitation).toHaveBeenCalledWith({
      invitationId: "inv",
      ...quiet,
    });
    expect(setActive).toHaveBeenCalledWith({
      organizationId: "org-1",
      ...quiet,
    });
    expect(reportPageBehind).not.toHaveBeenCalled();
  });

  it("changes nothing when the invitation is refused", async () => {
    acceptInvitation.mockResolvedValue({ error: { code: "NO_ACTIVE_OWNER" } });
    expect(await acceptInvitationHere("inv", "org-1")).toEqual({
      error: { code: "NO_ACTIVE_OWNER" },
    });
    expect(setActive).not.toHaveBeenCalled();
  });

  it.each([
    [
      "is refused",
      () => setActive.mockResolvedValue({ error: { status: 500 } }),
    ],
    ["gets no answer", () => setActive.mockRejectedValue(new TypeError("x"))],
  ])("offers a reload when going back %s", async (_, fail) => {
    fail();
    expect(await acceptInvitationHere("inv", "org-1")).toEqual({
      error: null,
      stayed: false,
    });
    expect(reportPageBehind).toHaveBeenCalledWith("org-2", expect.anything());
  });

  it("opens the joined one when none was shown", async () => {
    await acceptInvitationHere("inv", undefined);
    expect(setActive).not.toHaveBeenCalled();
  });
});
