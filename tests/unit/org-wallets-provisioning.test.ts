import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

type StoredRequest = {
  id: string;
  organizationId: string;
  ownerUserId: string;
  label: string;
  email: string;
  emailCodeHash: string;
  resends: number;
  attempts: number;
  codeExpiresAt: Date;
  expiresAt: Date;
  consumedAt: Date | null;
  cancelledAt: Date | null;
  turnkeyUnansweredAt?: Date | null;
  walletId?: string | null;
};

const state = vi.hoisted(() => ({
  stored: null as StoredRequest | null,
  sentCodes: [] as string[],
  tryLeft: true,
  underLimit: true,
}));

// A stateful fake of the request rows, keyed like the real queries.
vi.mock("@/lib/org-wallets/repository", () => ({
  countOrgActiveWallets: vi.fn(async () => 1),
  replaceCreationRequest: vi.fn(async (request: StoredRequest) => {
    if (!state.underLimit) {
      return { outcome: "limit" };
    }
    state.stored = {
      ...request,
      resends: 0,
      attempts: 0,
      consumedAt: null,
      cancelledAt: null,
    };
    return { outcome: "started", abandonedAfterFailure: [] };
  }),
  findCreationRequest: vi.fn(async (org: string, owner: string, id: string) =>
    state.stored?.organizationId === org &&
    state.stored.ownerUserId === owner &&
    state.stored.id === id
      ? state.stored
      : null
  ),
  takeCodeTry: vi.fn(async () => state.tryLeft),
  giveBackCodeTry: vi.fn(),
  claimResend: vi.fn(async (_id: string, max: number) => {
    if (!state.stored || state.stored.resends >= max) {
      return null;
    }
    state.stored.resends += 1;
    return state.stored.resends;
  }),
  releaseResend: vi.fn(async () => {
    if (state.stored && state.stored.resends > 0) {
      state.stored.resends -= 1;
    }
  }),
  storeResentCode: vi.fn(
    async (_id: string, hash: string, codeExpiresAt: Date) => {
      if (!state.stored || state.stored.cancelledAt) {
        return false;
      }
      state.stored = { ...state.stored, emailCodeHash: hash, codeExpiresAt };
      return true;
    }
  ),
  findOrgWallet: vi.fn(),
  renameOrgWallet: vi.fn(),
  insertSecondaryWallet: vi.fn(),
  lockOrgWalletCreation: vi.fn(),
  lockPendingCreationRequest: vi.fn(async () => state.stored),
  markCreationRequestUsed: vi.fn(),
  markTurnkeyUnanswered: vi.fn(async () => {
    if (state.stored) {
      state.stored.turnkeyUnansweredAt = new Date();
    }
  }),
}));
vi.mock("@/lib/org-wallets/policy", () => ({
  checkWalletCreationAllowed: vi.fn(async () => ({ ok: true })),
  cleanWalletLabel: vi.fn(async (_org: string, raw: string) => ({
    ok: true,
    value: raw,
  })),
  cleanWalletEmail: vi.fn(async (_org: string, raw: string) => ({
    ok: true,
    value: raw.toLowerCase(),
  })),
  refuse: (code: string, message: string) => ({ ok: false, code, message }),
}));
const sendCode = vi.hoisted(() =>
  vi.fn(async (data: { code: string }) => {
    state.sentCodes.push(data.code);
    return true;
  })
);
vi.mock("@/lib/email", () => ({ sendWalletEmailCode: sendCode }));
vi.mock("@/lib/turnkey/turnkey-client", () => ({
  turnkeySubOrgName: (name: string) => `keeperhub-${name}`,
  createOrFindEvmSubOrg: vi.fn(),
  TurnkeyCreateUnansweredError: class extends Error {},
}));
vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logSystemWarn: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  db: { transaction: async (fn: (tx: object) => unknown) => await fn({}) },
}));

import { logSystemWarn } from "@/lib/logging";
import {
  WALLET_ERROR,
  WALLET_REQUEST_LIMITS,
} from "@/lib/org-wallets/constants";
import { checkWalletCreationAllowed } from "@/lib/org-wallets/policy";
import {
  checkOpenRequest,
  completeWalletCreation,
  resendWalletCode,
  startWalletCreation,
  subOrgNameFor,
  verifyWalletEmailCode,
  walletCreateDetails,
} from "@/lib/org-wallets/provisioning";
import {
  giveBackCodeTry,
  insertSecondaryWallet,
  replaceCreationRequest,
  storeResentCode,
  takeCodeTry,
} from "@/lib/org-wallets/repository";
import {
  createOrFindEvmSubOrg,
  TurnkeyCreateUnansweredError,
} from "@/lib/turnkey/turnkey-client";

const MINUTE = 60_000;

const OWNER = {
  organizationId: "org_1",
  organizationName: "Acme",
  ownerUserId: "user_1",
  ownerLabel: "Ada",
};

async function started(): Promise<string> {
  const result = await startWalletCreation(OWNER, "Ops", "Ops@Example.com");
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.requestId;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.BETTER_AUTH_SECRET = "unit-test-secret";
  state.stored = null;
  state.sentCodes.length = 0;
  state.tryLeft = true;
  state.underLimit = true;
  sendCode.mockImplementation(async (data: { code: string }) => {
    state.sentCodes.push(data.code);
    return true;
  });
});

describe("startWalletCreation", () => {
  it("emails a 6-digit code and stores only its keyed hash", async () => {
    const requestId = await started();
    const [code] = state.sentCodes;
    expect(code).toMatch(/^\d{6}$/);
    expect(state.stored?.emailCodeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(state.stored?.emailCodeHash).not.toContain(code);
    expect(sendCode).toHaveBeenCalledWith({
      email: "ops@example.com",
      code,
      organizationName: "Acme",
      walletLabel: "Ops",
      requestedBy: "Ada",
      expiresInMinutes: 10,
    });
    expect(state.stored?.id).toBe(requestId);
  });

  it("refuses a sixth request in a day before emailing", async () => {
    state.underLimit = false;
    const result = await startWalletCreation(OWNER, "Ops", "ops@example.com");
    expect(result).toMatchObject({
      ok: false,
      code: WALLET_ERROR.REQUEST_LIMIT,
    });
    expect(sendCode).not.toHaveBeenCalled();
  });

  it("keeps the request and returns its id when the email could not be sent", async () => {
    sendCode.mockResolvedValueOnce(false);
    const result = await startWalletCreation(OWNER, "Ops", "ops@example.com");
    expect(result).toMatchObject({
      ok: false,
      code: WALLET_ERROR.EMAIL_SEND_FAILED,
      requestId: state.stored?.id,
    });
    expect(state.stored).not.toBeNull();
  });

  it("gives the code 10 minutes and the request 24 hours, counting a rolling day", async () => {
    const before = Date.now();
    await started();
    const codeMs = (state.stored?.codeExpiresAt.getTime() ?? 0) - before;
    const requestMs = (state.stored?.expiresAt.getTime() ?? 0) - before;
    expect(codeMs).toBeGreaterThanOrEqual(10 * MINUTE);
    expect(codeMs).toBeLessThan(10 * MINUTE + 5000);
    expect(requestMs).toBeGreaterThanOrEqual(24 * 60 * MINUTE);
    expect(requestMs).toBeLessThan(24 * 60 * MINUTE + 5000);
    const [, since, max] = vi.mocked(replaceCreationRequest).mock.calls[0];
    expect(max).toBe(5);
    expect(before - since.getTime()).toBeGreaterThanOrEqual(
      24 * 60 * MINUTE - 5000
    );
    expect(before - since.getTime()).toBeLessThan(24 * 60 * MINUTE + 5000);
  });
});

describe("walletCreateDetails", () => {
  it("names the organization by name and id, the label and the email", () => {
    expect(walletCreateDetails(OWNER, "Ops", "ops@example.com")).toEqual([
      "Confirms: adding an EVM wallet",
      "Organization: Acme",
      "Organization ID: org_1",
      "New wallet: Ops",
      "Recovery email: ops@example.com",
    ]);
  });
});

describe("verifyWalletEmailCode", () => {
  it("accepts the emailed code and gives its try back", async () => {
    const requestId = await started();
    expect(
      await verifyWalletEmailCode(OWNER, requestId, state.sentCodes[0])
    ).toEqual({ ok: true });
    // A failed step-up or creation after a right code costs no try.
    expect(giveBackCodeTry).toHaveBeenCalledWith(requestId);
  });

  it("refuses a wrong code, using up one try first", async () => {
    const requestId = await started();
    const wrong = state.sentCodes[0] === "111111" ? "222222" : "111111";
    expect(await verifyWalletEmailCode(OWNER, requestId, wrong)).toMatchObject({
      ok: false,
      code: WALLET_ERROR.CODE_INVALID,
    });
    expect(takeCodeTry).toHaveBeenCalledWith(
      requestId,
      WALLET_REQUEST_LIMITS.MAX_CODE_TRIES
    );
    expect(giveBackCodeTry).not.toHaveBeenCalled();
  });

  it.each([
    ["organization", { organizationId: "org_2" }],
    ["owner", { ownerUserId: "user_2" }],
    ["request", { id: "other" }],
  ] as const)("binds the code to the %s", async (_name, moved) => {
    await started();
    const code = state.sentCodes[0];
    if (!state.stored) {
      throw new Error("no request");
    }
    // The same stored hash, found under another org, owner or id.
    state.stored = { ...state.stored, ...moved };
    const caller = {
      ...OWNER,
      organizationId: state.stored.organizationId,
      ownerUserId: state.stored.ownerUserId,
    };
    expect(
      await verifyWalletEmailCode(caller, state.stored.id, code)
    ).toMatchObject({ code: WALLET_ERROR.CODE_INVALID });
  });

  it("binds the code to the inbox, ignoring case and plus tags", async () => {
    const requestId = await started();
    const code = state.sentCodes[0];
    if (!state.stored) {
      throw new Error("no request");
    }
    state.stored.email = "OPS+billing@example.com";
    expect(await verifyWalletEmailCode(OWNER, requestId, code)).toEqual({
      ok: true,
    });
    state.stored.email = "ops2@example.com";
    expect(await verifyWalletEmailCode(OWNER, requestId, code)).toMatchObject({
      code: WALLET_ERROR.CODE_INVALID,
    });
  });

  it("refuses once the tries are used, without comparing", async () => {
    const requestId = await started();
    state.tryLeft = false;
    expect(
      await verifyWalletEmailCode(OWNER, requestId, state.sentCodes[0])
    ).toMatchObject({ code: WALLET_ERROR.CODE_TRIES_USED });
  });

  it("refuses an expired code and an expired request", async () => {
    const requestId = await started();
    const code = state.sentCodes[0];
    if (!state.stored) {
      throw new Error("no request");
    }
    state.stored.codeExpiresAt = new Date(Date.now() - 1);
    expect(await verifyWalletEmailCode(OWNER, requestId, code)).toMatchObject({
      code: WALLET_ERROR.CODE_EXPIRED,
    });
    state.stored.expiresAt = new Date(Date.now() - 1);
    expect(await verifyWalletEmailCode(OWNER, requestId, code)).toMatchObject({
      code: WALLET_ERROR.REQUEST_EXPIRED,
    });
  });
});

describe("checkOpenRequest", () => {
  it("says why a request cannot be used", async () => {
    const requestId = await started();
    if (!state.stored) {
      throw new Error("no request");
    }
    expect(await checkOpenRequest(OWNER, "missing")).toMatchObject({
      code: WALLET_ERROR.REQUEST_NOT_FOUND,
      message: "This request was not found. Start again.",
    });
    state.stored.cancelledAt = new Date();
    expect(await checkOpenRequest(OWNER, requestId)).toMatchObject({
      code: WALLET_ERROR.REQUEST_NOT_FOUND,
      message: "A newer wallet request replaced this one. Start again.",
    });
    state.stored.cancelledAt = null;
    state.stored.consumedAt = new Date();
    state.stored.walletId = "wallet_9";
    // A retry after a lost reply learns the wallet exists, not "start again".
    expect(await checkOpenRequest(OWNER, requestId)).toMatchObject({
      code: WALLET_ERROR.REQUEST_USED,
      message: "This wallet was already added.",
      walletId: "wallet_9",
    });
  });

  it("with needCode, refuses a dead code and says whether a resend is left", async () => {
    const requestId = await started();
    if (!state.stored) {
      throw new Error("no request");
    }
    expect(await checkOpenRequest(OWNER, requestId, true)).toMatchObject({
      ok: true,
    });
    state.stored.attempts = WALLET_REQUEST_LIMITS.MAX_CODE_TRIES;
    expect(await checkOpenRequest(OWNER, requestId)).toMatchObject({
      ok: true,
    });
    expect(await checkOpenRequest(OWNER, requestId, true)).toMatchObject({
      code: WALLET_ERROR.CODE_TRIES_USED,
      message: "This code was tried too many times. Send a new code.",
    });
    state.stored.attempts = 0;
    state.stored.codeExpiresAt = new Date(Date.now() - 1);
    state.stored.resends = WALLET_REQUEST_LIMITS.MAX_RESENDS;
    expect(await checkOpenRequest(OWNER, requestId, true)).toMatchObject({
      code: WALLET_ERROR.CODE_EXPIRED,
      message: "This code has expired. Start again.",
    });
  });
});

describe("resendWalletCode", () => {
  it("replaces the code twice, then refuses", async () => {
    const requestId = await started();
    const first = state.sentCodes[0];
    const once = await resendWalletCode(OWNER, requestId);
    expect(once).toMatchObject({ ok: true, resendsLeft: 1 });
    const second = state.sentCodes[1];
    if (first !== second) {
      expect(
        await verifyWalletEmailCode(OWNER, requestId, first)
      ).toMatchObject({ code: WALLET_ERROR.CODE_INVALID });
    }
    expect(await verifyWalletEmailCode(OWNER, requestId, second)).toEqual({
      ok: true,
    });
    expect(await resendWalletCode(OWNER, requestId)).toMatchObject({
      ok: true,
      resendsLeft: 0,
    });
    expect(await resendWalletCode(OWNER, requestId)).toMatchObject({
      ok: false,
      code: WALLET_ERROR.RESEND_LIMIT,
    });
    expect(state.sentCodes).toHaveLength(3);
  });

  it("never emails more than the resends left, even when called at once", async () => {
    const requestId = await started();
    // Every call passes the open check before any claims a resend.
    const results = await Promise.all(
      Array.from({ length: 6 }, () => resendWalletCode(OWNER, requestId))
    );
    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect(state.sentCodes).toHaveLength(3);
  });

  it("says the request was replaced when it closed while the email went out", async () => {
    const requestId = await started();
    sendCode.mockImplementationOnce(async (data: { code: string }) => {
      state.sentCodes.push(data.code);
      if (state.stored) {
        state.stored.cancelledAt = new Date();
      }
      return true;
    });
    expect(await resendWalletCode(OWNER, requestId)).toMatchObject({
      code: WALLET_ERROR.REQUEST_NOT_FOUND,
      message: "A newer wallet request replaced this one. Start again.",
    });
  });

  it("keeps the current code when the new one could not be sent", async () => {
    const requestId = await started();
    const first = state.sentCodes[0];
    sendCode.mockResolvedValueOnce(false);
    expect(await resendWalletCode(OWNER, requestId)).toMatchObject({
      ok: false,
      code: WALLET_ERROR.EMAIL_SEND_FAILED,
      message: "We could not send a new code. Try again in a minute.",
    });
    // The resend is given back, so it can be tried again.
    expect(state.stored?.resends).toBe(0);
    expect(await verifyWalletEmailCode(OWNER, requestId, first)).toEqual({
      ok: true,
    });
  });

  it("gives the resend back when storing the new code fails", async () => {
    const requestId = await started();
    vi.mocked(storeResentCode).mockRejectedValueOnce(new Error("db down"));
    await expect(resendWalletCode(OWNER, requestId)).rejects.toThrow("db down");
    expect(state.stored?.resends).toBe(0);
  });

  it("sends no code once the org can no longer add wallets", async () => {
    const requestId = await started();
    vi.mocked(checkWalletCreationAllowed).mockResolvedValueOnce({
      ok: false,
      code: WALLET_ERROR.NOT_ENTERPRISE,
      message: "Adding wallets is available on the Enterprise plan.",
    });
    expect(await resendWalletCode(OWNER, requestId)).toMatchObject({
      code: WALLET_ERROR.NOT_ENTERPRISE,
    });
    expect(state.sentCodes).toHaveLength(1);
  });

  it("refuses an expired request without emailing", async () => {
    const requestId = await started();
    if (!state.stored) {
      throw new Error("no request");
    }
    state.stored.expiresAt = new Date(Date.now() - 1);
    expect(await resendWalletCode(OWNER, requestId)).toMatchObject({
      code: WALLET_ERROR.REQUEST_EXPIRED,
    });
    expect(state.sentCodes).toHaveLength(1);
  });
});

describe("subOrgNameFor", () => {
  it("is the same for a request every time and differs between requests", () => {
    // Not prefixed by the primary's "org-<id8>", which a name lookup could match.
    expect(subOrgNameFor("org_12345678xyz", "r1")).toBe("wallet-org_1234-r1");
    expect(subOrgNameFor("org_12345678xyz", "r2")).not.toBe(
      subOrgNameFor("org_12345678xyz", "r1")
    );
  });
});

describe("completeWalletCreation when Turnkey does not answer", () => {
  it("stops at 30 s, makes no wallet, and holds retries off until a late sub-org can be found", async () => {
    vi.stubEnv("MAX_ORG_EVM_WALLETS", "5");
    const requestId = await started();
    vi.useFakeTimers();
    try {
      vi.mocked(createOrFindEvmSubOrg).mockReturnValue(
        new Promise(() => undefined)
      );
      const attempt = completeWalletCreation(OWNER, requestId);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await attempt).toMatchObject({
        code: WALLET_ERROR.CREATE_PENDING,
      });
      expect(insertSecondaryWallet).not.toHaveBeenCalled();
      expect(state.stored?.consumedAt).toBeNull();
      // A confirm that got past the first check is refused under the lock too.
      expect(await completeWalletCreation(OWNER, requestId)).toMatchObject({
        code: WALLET_ERROR.CREATE_PENDING,
      });
      expect(createOrFindEvmSubOrg).toHaveBeenCalledTimes(1);
      // Refused before any factor is spent, then allowed after 3 minutes.
      expect(await checkOpenRequest(OWNER, requestId, true)).toMatchObject({
        code: WALLET_ERROR.CREATE_PENDING,
      });
      vi.advanceTimersByTime(3 * MINUTE);
      expect(await checkOpenRequest(OWNER, requestId, true)).toMatchObject({
        ok: true,
      });
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });
});

describe("completeWalletCreation when the Turnkey call fails", () => {
  it("answers create_pending when the create call got no clear answer", async () => {
    vi.stubEnv("MAX_ORG_EVM_WALLETS", "5");
    try {
      const requestId = await started();
      vi.mocked(createOrFindEvmSubOrg).mockRejectedValueOnce(
        new TurnkeyCreateUnansweredError("socket hang up")
      );
      expect(await completeWalletCreation(OWNER, requestId)).toMatchObject({
        code: WALLET_ERROR.CREATE_PENDING,
      });
      expect(state.stored?.turnkeyUnansweredAt).not.toBeNull();
      expect(insertSecondaryWallet).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("answers create_failed, with no wait, when Turnkey refused", async () => {
    vi.stubEnv("MAX_ORG_EVM_WALLETS", "5");
    try {
      const requestId = await started();
      vi.mocked(createOrFindEvmSubOrg).mockRejectedValueOnce(
        new Error("Turnkey error 7: permission denied")
      );
      expect(await completeWalletCreation(OWNER, requestId)).toMatchObject({
        code: WALLET_ERROR.CREATE_FAILED,
      });
      expect(state.stored?.turnkeyUnansweredAt ?? null).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("startWalletCreation while an earlier attempt may still finish", () => {
  it("refuses a new request and emails nothing", async () => {
    vi.mocked(replaceCreationRequest).mockResolvedValueOnce({
      outcome: "pending",
    });
    expect(
      await startWalletCreation(OWNER, "Ops", "ops@example.com")
    ).toMatchObject({ ok: false, code: WALLET_ERROR.CREATE_PENDING });
    expect(state.sentCodes).toHaveLength(0);
  });
});

describe("startWalletCreation replacing an unanswered request", () => {
  it("logs the replaced request's sub-org as a possible orphan", async () => {
    vi.mocked(replaceCreationRequest).mockResolvedValueOnce({
      outcome: "started",
      abandonedAfterFailure: ["req_old"],
    });
    await startWalletCreation(OWNER, "Ops", "ops@example.com");
    expect(logSystemWarn).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("orphan"),
      expect.anything(),
      expect.objectContaining({
        request_id: "req_old",
        sub_org_name: `keeperhub-${subOrgNameFor("org_1", "req_old")}`,
      })
    );
  });
});
