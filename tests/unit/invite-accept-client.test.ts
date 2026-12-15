import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/wallet/step-up-client", () => ({
  signStepUpChallenge: vi.fn().mockResolvedValue("0xsig"),
}));

import {
  acceptWalletInvite,
  WalletInviteRefused,
} from "@/lib/wallet/invite-accept-client";

const NO_OWNER = "The organization has no active Owner.";

function stubFetch(...responses: Response[]): void {
  const queue = [...responses];
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => queue.shift() ?? new Response(null, { status: 500 }))
  );
}

async function refusal(): Promise<WalletInviteRefused> {
  const error = await acceptWalletInvite("inv_1").catch((e: unknown) => e);
  expect(error).toBeInstanceOf(WalletInviteRefused);
  return error as WalletInviteRefused;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("acceptWalletInvite refusals", () => {
  it("carries the server's code when the challenge is refused", async () => {
    stubFetch(
      Response.json(
        { error: NO_OWNER, code: "no_active_owner" },
        { status: 409 }
      )
    );

    const error = await refusal();

    expect(error.code).toBe("no_active_owner");
    expect(error.message).toBe(NO_OWNER);
  });

  it("carries the server's code when the signed accept is refused", async () => {
    stubFetch(
      Response.json({ message: "sign this" }),
      Response.json(
        { error: "This invitation is no longer pending.", code: "not_pending" },
        { status: 409 }
      )
    );

    const error = await refusal();

    expect(error.code).toBe("not_pending");
    expect(error.message).toBe("This invitation is no longer pending.");
  });

  it("carries the route's not_found code, so the page can close", async () => {
    stubFetch(
      Response.json(
        { error: "Invitation not found", code: "not_found" },
        { status: 404 }
      )
    );

    const error = await refusal();

    expect(error.code).toBe("not_found");
    expect(error.message).toBe("Invitation not found");
  });

  it("falls back to a plain message when the body is not JSON", async () => {
    stubFetch(new Response("bad gateway", { status: 502 }));

    const error = await refusal();

    expect(error.code).toBeUndefined();
    expect(error.message).toBe("Couldn't start acceptance.");
  });
});
