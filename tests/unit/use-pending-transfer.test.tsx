// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  getOwnershipTransfer,
  resendOwnershipTransfer,
  cancelOwnershipTransfer,
  toastSuccess,
  toastError,
  toastInfo,
} = vi.hoisted(() => ({
  getOwnershipTransfer: vi.fn(),
  resendOwnershipTransfer: vi.fn(),
  cancelOwnershipTransfer: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: { success: toastSuccess, error: toastError, info: toastInfo },
}));
vi.mock("@/lib/api-client", () => ({
  getOwnershipTransfer,
  resendOwnershipTransfer,
  cancelOwnershipTransfer,
}));

import type { OrgMember } from "@/components/settings/hub/hooks/use-org-members";
import {
  type PendingTransferState,
  usePendingTransfer,
} from "@/components/settings/hub/hooks/use-pending-transfer";
import { PendingTransferNotice } from "@/components/settings/hub/members/pending-transfer-notice";
import type { PendingOwnershipTransfer } from "@/lib/api-client";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SAM: OrgMember = {
  id: "m_admin",
  userId: "u_admin",
  role: "admin",
  createdAt: new Date("2026-01-01"),
  user: { name: "Sam Lee", email: "sam@example.com" },
};

// Noon UTC, so the shown day is the same in any nearby time zone.
const PENDING: PendingOwnershipTransfer = {
  memberId: SAM.id,
  name: "Sam Lee",
  expiresAt: "2026-12-10T12:00:00.000Z",
};

const ASKED = "We asked Sam Lee to accept. Nothing changes until they do.";

let state: PendingTransferState;
let root: Root;
let container: HTMLDivElement;

function answer(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status });
}

function pendingIs(pending: PendingOwnershipTransfer | null): void {
  getOwnershipTransfer.mockImplementation(async () => answer(200, { pending }));
}

function Harness({
  organizationId,
  enabled,
}: {
  organizationId: string | null;
  enabled: boolean;
}): null {
  state = usePendingTransfer(organizationId, enabled);
  return null;
}

async function mount(
  organizationId: string | null = "org_1",
  enabled = true
): Promise<void> {
  await act(async () => {
    root.render(<Harness enabled={enabled} organizationId={organizationId} />);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  pendingIs(null);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("usePendingTransfer", () => {
  it("loads the open request when enabled", async () => {
    pendingIs(PENDING);

    await mount();

    expect(getOwnershipTransfer).toHaveBeenCalledWith("org_1");
    expect(state.pending).toEqual(PENDING);
    expect(state.working).toBe(false);
  });

  it("does not ask when disabled or without an organization", async () => {
    pendingIs(PENDING);

    await mount("org_1", false);
    expect(state.pending).toBeNull();

    await mount(null, true);
    expect(state.pending).toBeNull();
    expect(getOwnershipTransfer).not.toHaveBeenCalled();
  });

  it("forgets the request once it is disabled", async () => {
    pendingIs(PENDING);
    await mount();
    expect(state.pending).toEqual(PENDING);

    await mount("org_1", false);

    expect(state.pending).toBeNull();
  });

  it.each([
    ["a refusal", () => Promise.resolve(answer(403, { code: "forbidden" }))],
    ["a lost connection", () => Promise.reject(new TypeError("offline"))],
  ])("shows nothing after %s", async (_, reply) => {
    getOwnershipTransfer.mockImplementation(reply);

    await mount();

    expect(state.pending).toBeNull();
  });

  it("re-reads the request on reload", async () => {
    await mount();
    expect(state.pending).toBeNull();
    pendingIs(PENDING);

    await act(async () => {
      state.reload();
    });

    expect(state.pending).toEqual(PENDING);
  });

  it("confirms a sent request and shows it", async () => {
    await mount();
    pendingIs(PENDING);

    await act(() => state.afterRequest(SAM, true));

    expect(toastSuccess).toHaveBeenCalledWith(ASKED);
    expect(getOwnershipTransfer).toHaveBeenCalledTimes(2);
    expect(state.pending).toEqual(PENDING);
  });

  it("confirms a request whose answer was lost once the reload shows it", async () => {
    await mount();
    pendingIs(PENDING);

    await act(() => state.afterRequest(SAM, false));

    expect(toastSuccess).toHaveBeenCalledWith(ASKED);
  });

  it.each([
    ["no request", null],
    ["a request for someone else", { ...PENDING, memberId: "m_other" }],
  ])(
    "says nothing when an unsure answer reloads %s",
    async (_, pending: PendingOwnershipTransfer | null) => {
      await mount();
      pendingIs(pending);

      await act(() => state.afterRequest(SAM, false));

      expect(toastSuccess).not.toHaveBeenCalled();
      expect(getOwnershipTransfer).toHaveBeenCalledTimes(2);
      expect(state.pending).toEqual(pending);
    }
  );

  it("resends the email and says the old link is dead", async () => {
    pendingIs(PENDING);
    await mount();
    resendOwnershipTransfer.mockResolvedValue(answer(200, { sent: true }));

    await act(() => state.resend());

    expect(resendOwnershipTransfer).toHaveBeenCalledWith("org_1");
    expect(toastSuccess).toHaveBeenCalledWith(
      "We emailed the request again. The earlier link no longer works."
    );
    expect(getOwnershipTransfer).toHaveBeenCalledTimes(2);
    expect(state.pending).toEqual(PENDING);
  });

  it("cancels the request and clears it", async () => {
    pendingIs(PENDING);
    await mount();
    cancelOwnershipTransfer.mockResolvedValue(answer(200, { cancelled: true }));
    pendingIs(null);

    await act(() => state.cancel());

    expect(cancelOwnershipTransfer).toHaveBeenCalledWith("org_1");
    expect(toastSuccess).toHaveBeenCalledWith(
      "Request cancelled. Its link no longer works."
    );
    expect(state.pending).toBeNull();
  });

  it("says when there was nothing left to cancel", async () => {
    pendingIs(PENDING);
    await mount();
    cancelOwnershipTransfer.mockResolvedValue(
      answer(200, { cancelled: false })
    );
    pendingIs(null);

    await act(() => state.cancel());

    expect(toastInfo).toHaveBeenCalledWith(
      "There was no open request to cancel. Check the roles below."
    );
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(state.pending).toBeNull();
  });

  it("clears a cancelled request even when the re-read fails", async () => {
    pendingIs(PENDING);
    await mount();
    cancelOwnershipTransfer.mockResolvedValue(answer(200, { cancelled: true }));
    getOwnershipTransfer.mockRejectedValue(new TypeError("offline"));

    await act(() => state.cancel());

    expect(state.pending).toBeNull();
  });

  it("keeps the latest read when an older one answers last", async () => {
    let slow: (value: Response) => void = () => undefined;
    getOwnershipTransfer.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          slow = resolve;
        })
    );
    await mount();
    pendingIs(PENDING);
    await act(async () => {
      state.reload();
    });
    expect(state.pending).toEqual(PENDING);

    await act(async () => {
      slow(answer(200, { pending: null }));
    });

    expect(state.pending).toEqual(PENDING);
  });

  it.each([
    [
      "the server's reason",
      "Wait a minute before sending it again.",
      () =>
        Promise.resolve(
          answer(429, {
            code: "too_soon",
            error: "Wait a minute before sending it again.",
          })
        ),
    ],
    [
      "a fallback without one",
      "We could not resend the email. Try again.",
      () => Promise.resolve(new Response("oops", { status: 500 })),
    ],
    [
      "a fallback after a lost connection",
      "We could not resend the email. Try again.",
      () => Promise.reject(new TypeError("offline")),
    ],
  ])(
    "shows %s when the resend fails, and reloads",
    async (_, message, reply) => {
      pendingIs(PENDING);
      await mount();
      resendOwnershipTransfer.mockImplementation(reply);

      await act(() => state.resend());

      expect(toastError).toHaveBeenCalledWith(message);
      expect(toastSuccess).not.toHaveBeenCalled();
      expect(getOwnershipTransfer).toHaveBeenCalledTimes(2);
      expect(state.working).toBe(false);
    }
  );

  it("says the cancel failed and keeps the request", async () => {
    pendingIs(PENDING);
    await mount();
    cancelOwnershipTransfer.mockRejectedValue(new TypeError("offline"));

    await act(() => state.cancel());

    expect(toastError).toHaveBeenCalledWith(
      "We could not cancel the request. Try again."
    );
    expect(state.pending).toEqual(PENDING);
  });

  it("is working while a resend runs", async () => {
    pendingIs(PENDING);
    await mount();
    let finish: (r: Response) => void = () => undefined;
    resendOwnershipTransfer.mockReturnValue(
      new Promise<Response>((resolve) => {
        finish = resolve;
      })
    );

    let running: Promise<void> = Promise.resolve();
    await act(async () => {
      running = state.resend();
    });
    expect(state.working).toBe(true);

    await act(async () => {
      finish(answer(200, { sent: true }));
      await running;
    });
    expect(state.working).toBe(false);
  });

  it("does nothing without an organization", async () => {
    await mount(null, true);

    await act(() => state.cancel());

    expect(cancelOwnershipTransfer).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe("PendingTransferNotice", () => {
  const onResend = vi.fn();
  const onCancel = vi.fn();

  function show(working: boolean): void {
    act(() =>
      root.render(
        <PendingTransferNotice
          onCancel={onCancel}
          onResend={onResend}
          pending={PENDING}
          working={working}
        />
      )
    );
  }

  function button(label: string): HTMLButtonElement {
    const found = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === label
    );
    if (!found) {
      throw new Error(`no ${label} button`);
    }
    return found;
  }

  it("names the admin and when the request expires", () => {
    show(false);

    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "Waiting for Sam Lee to accept ownership. Nothing changes until they do. The request expires on 10 Dec 2026, 12:00 UTC. Resending sends a new link (the old one stops working) and keeps the same expiry time."
    );
  });

  it("names the UTC time, the one the email names", async () => {
    const { requestExpiry } = await import("@/lib/org/request-expiry");

    expect(requestExpiry("2026-12-10T02:00:00.000Z")).toBe(
      "10 Dec 2026, 02:00 UTC"
    );
    expect(requestExpiry("2026-12-10T23:30:00.000Z")).toBe(
      "10 Dec 2026, 23:30 UTC"
    );
    // Same spelling everywhere: no "Sept", leading zeros on the time.
    expect(requestExpiry("2026-09-03T00:05:00.000Z")).toBe(
      "3 Sep 2026, 00:05 UTC"
    );
  });

  it("leaves focus alone on a later Resend once the confirm was closed", () => {
    show(false);
    act(() => button("Cancel request").click());
    act(() => button("Keep request").click());
    button("Resend email").focus();

    show(true);
    show(false);

    expect(document.activeElement).toBe(button("Resend email"));
  });

  it("resends on its button", () => {
    show(false);

    act(() => button("Resend email").click());

    expect(onResend).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("asks before cancelling, then cancels", () => {
    show(false);

    act(() => button("Cancel request").click());

    expect(onCancel).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      "Cancel the request? The link we sent Sam Lee stops working, and a new request asks for your codes again."
    );
    expect(document.activeElement).toBe(button("Keep request"));

    act(() => button("Cancel request").click());

    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("keeps the request and returns focus when not confirmed", () => {
    show(false);

    act(() => button("Cancel request").click());
    act(() => button("Keep request").click());

    expect(onCancel).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button("Cancel request"));
    expect(container.textContent).toContain("Waiting for Sam Lee");
  });

  it("returns focus to Cancel request once a failed cancel is done", () => {
    show(false);
    // The page turns the buttons off in the same click, as the real one does.
    onCancel.mockImplementationOnce(() =>
      root.render(
        <PendingTransferNotice
          onCancel={onCancel}
          onResend={onResend}
          pending={PENDING}
          working
        />
      )
    );
    act(() => button("Cancel request").click());
    act(() => button("Cancel request").click());
    show(false);

    expect(document.activeElement).toBe(button("Cancel request"));
  });

  it("turns both buttons off while working", () => {
    show(true);

    expect(button("Resend email").disabled).toBe(true);
    expect(button("Cancel request").disabled).toBe(true);
  });
});
