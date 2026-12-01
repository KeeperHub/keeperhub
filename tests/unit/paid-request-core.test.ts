import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const state = vi.hoisted(() => ({
  listedRows: [] as { isListed: boolean }[],
  spentRaw: BigInt(0),
}));

vi.mock("drizzle-orm", () => ({
  eq: () => ({}),
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve(state.listedRows),
        }),
      }),
    }),
  },
}));

vi.mock("@/lib/db/schema", () => ({
  workflows: { id: "id", isListed: "isListed" },
}));

vi.mock("@/lib/features/server", () => ({
  isFeatureEnabledForOrg: vi.fn(),
}));

vi.mock("@/lib/web3/resolve-org-context", () => ({
  resolveOrganizationContext: vi.fn(),
}));

vi.mock("@/lib/web3/wallet-helpers", () => ({
  getOrganizationWallet: vi.fn(),
}));

vi.mock("@/lib/agentic-wallet/sign-typed-data", () => {
  class PolicyBlockedError extends Error {}
  class TurnkeyUpstreamError extends Error {}
  return {
    PolicyBlockedError,
    TurnkeyUpstreamError,
    signTypedDataWithTurnkey: vi.fn(),
  };
});

vi.mock("@/lib/safe-fetch", () => {
  class SsrfBlockedError extends Error {}
  return {
    SsrfBlockedError,
    assertUrlIsPublic: vi.fn(),
    safeFetch: vi.fn(),
  };
});

vi.mock("@/lib/address-utils", () => ({
  toChecksumAddress: (address: string) => address,
}));

vi.mock("@/lib/logging", () => ({
  ErrorCategory: {
    DATABASE: "database",
    EXTERNAL_SERVICE: "external_service",
  },
  logInfo: vi.fn(),
  logSystemError: vi.fn(),
}));

// Stateful stand-in for the daily-cap store: same reserve-and-release
// arithmetic against a 100 USDC cap (100_000_000 raw at 6 decimals, the
// default from lib/execute/spend-cap-defaults.ts), with the day's total
// held in state.spentRaw so tests can seed and inspect it. The
// reservation reports a fixed day, and the release must name that same
// day, mirroring the real store's day-addressed release.
const RESERVATION_DAY = "2026-12-01";
vi.mock("@/lib/payments/x402/daily-cap", () => ({
  getPaidRequestDailyCapRaw: () => BigInt(100_000_000),
  reservePaidRequestSpend: vi.fn(
    async (_organizationId: string, amountRaw: bigint) => {
      const totalAfter = state.spentRaw + amountRaw;
      if (totalAfter > BigInt(100_000_000)) {
        return {
          ok: false as const,
          totalBeforeRaw: state.spentRaw,
          dayUtc: RESERVATION_DAY,
        };
      }
      state.spentRaw = totalAfter;
      return {
        ok: true as const,
        totalAfterRaw: totalAfter,
        dayUtc: RESERVATION_DAY,
      };
    }
  ),
  releasePaidRequestSpend: vi.fn(
    async (_organizationId: string, amountRaw: bigint, _dayUtc: string) => {
      state.spentRaw =
        state.spentRaw > amountRaw ? state.spentRaw - amountRaw : BigInt(0);
    }
  ),
}));

// Faithful stand-ins for the shared HTTP helpers: same defaults, clamps
// and streaming byte cap as lib/workflow/nodes/http-request/perform.ts,
// which has its own tests. The core's use of them is what is under test.
vi.mock("@/lib/workflow/nodes/http-request/perform", () => ({
  resolveTimeoutMs: (timeout: unknown): number => {
    if (timeout === undefined || timeout === null || timeout === "") {
      return 5000;
    }
    const requested = typeof timeout === "number" ? timeout : Number(timeout);
    const seconds = Number.isFinite(requested)
      ? Math.min(Math.max(1, requested), 30)
      : 5;
    return seconds * 1000;
  },
  resolveHttpMethod: (method: unknown): string => {
    if (typeof method !== "string" || method.trim() === "") {
      return "POST";
    }
    return method.trim().toUpperCase();
  },
  readBoundedBody: async (
    response: Response & { body: ReadableStream<Uint8Array> },
    maxBytes: number
  ): Promise<{ ok: true; text: string } | { ok: false; bytes: number }> => {
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, bytes: declared };
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      received += value.byteLength;
      if (received > maxBytes) {
        return { ok: false, bytes: received };
      }
      chunks.push(value);
    }
    return {
      ok: true,
      text: new TextDecoder("utf-8").decode(Buffer.concat(chunks)),
    };
  },
}));

import { signTypedDataWithTurnkey } from "@/lib/agentic-wallet/sign-typed-data";
import { isFeatureEnabledForOrg } from "@/lib/features/server";
import { logSystemError } from "@/lib/logging";
import { BASE_RAIL } from "@/lib/payments/rails";
import { releasePaidRequestSpend } from "@/lib/payments/x402/daily-cap";
import { safeFetch } from "@/lib/safe-fetch";
import { resolveOrganizationContext } from "@/lib/web3/resolve-org-context";
import { getOrganizationWallet } from "@/lib/web3/wallet-helpers";
import { paidRequestCore } from "@/plugins/web3/steps/paid-request-core";

const WALLET = "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const PAYEE = "0x1111111111111111111111111111111111111111";
const URL_ = "https://api.example.com/paid-endpoint";
const SIGNATURE = `0x${"ab".repeat(65)}`;
const TX_HASH = `0x${"11".repeat(32)}`;

const baseInput = {
  url: URL_,
  method: "POST",
  maxPriceUsdc: "0.25",
  expectedPayTo: PAYEE,
  _context: { organizationId: "org-1", executionId: "exec-1" },
};

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function challengeResponse(amount: string): Response {
  const challenge = {
    x402Version: 2,
    resource: { url: URL_ },
    accepts: [
      {
        scheme: "exact",
        network: "eip155:8453",
        amount,
        asset: BASE_RAIL.asset,
        payTo: PAYEE,
        maxTimeoutSeconds: 300,
        extra: { name: "USD Coin", version: "2" },
      },
    ],
  };
  return jsonResponse({}, 402, {
    "PAYMENT-REQUIRED": Buffer.from(
      JSON.stringify(challenge),
      "utf-8"
    ).toString("base64"),
  });
}

function settlementHeader(): string {
  const settlement = {
    success: true,
    transaction: TX_HASH,
    network: "eip155:8453",
    payer: WALLET,
  };
  return Buffer.from(JSON.stringify(settlement), "utf-8").toString("base64");
}

beforeEach(() => {
  vi.clearAllMocks();
  state.listedRows = [];
  state.spentRaw = BigInt(0);
  vi.mocked(isFeatureEnabledForOrg).mockResolvedValue(true);
  vi.mocked(resolveOrganizationContext).mockResolvedValue({
    success: true,
    organizationId: "org-1",
    userId: "user-1",
  });
  vi.mocked(getOrganizationWallet).mockResolvedValue({
    walletAddress: WALLET,
    turnkeySubOrgId: "sub-1",
  } as Awaited<ReturnType<typeof getOrganizationWallet>>);
  vi.mocked(signTypedDataWithTurnkey).mockResolvedValue(SIGNATURE);
});

describe("paidRequestCore", () => {
  it("passes a free response through without signing", async () => {
    vi.mocked(safeFetch).mockResolvedValue(jsonResponse({ hello: "world" }));

    const result = await paidRequestCore(baseInput);

    expect(result).toEqual({
      success: true,
      paid: false,
      status: 200,
      data: { hello: "world" },
    });
    expect(signTypedDataWithTurnkey).not.toHaveBeenCalled();
    expect(safeFetch).toHaveBeenCalledTimes(1);
  });

  it("refuses an over-priced quote without signing", async () => {
    // 2 USDC quoted against a 0.25 max price.
    vi.mocked(safeFetch).mockResolvedValue(challengeResponse("2000000"));

    const result = await paidRequestCore(baseInput);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.code).toBe("VALIDATION");
    }
    expect(signTypedDataWithTurnkey).not.toHaveBeenCalled();
    expect(safeFetch).toHaveBeenCalledTimes(1);
  });

  it("refuses before any fetch when the feature is disabled", async () => {
    vi.mocked(isFeatureEnabledForOrg).mockResolvedValue(false);

    const result = await paidRequestCore(baseInput);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.code).toBe("FEATURE_DISABLED");
    }
    expect(safeFetch).not.toHaveBeenCalled();
    expect(signTypedDataWithTurnkey).not.toHaveBeenCalled();
  });

  it("refuses before any fetch inside a listed workflow", async () => {
    state.listedRows = [{ isListed: true }];

    const result = await paidRequestCore({
      ...baseInput,
      _context: { organizationId: "org-1", workflowId: "wf-1" },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.code).toBe("LISTED_WORKFLOW");
    }
    expect(safeFetch).not.toHaveBeenCalled();
    expect(signTypedDataWithTurnkey).not.toHaveBeenCalled();
  });

  it("requires expectedPayTo before any fetch", async () => {
    const { expectedPayTo: _omitted, ...withoutPayee } = baseInput;

    const result = await paidRequestCore(withoutPayee);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.code).toBe("VALIDATION");
    }
    expect(safeFetch).not.toHaveBeenCalled();
  });

  it("refuses a templated payee or max price before any fetch", async () => {
    // Both fields are literal-only: a template would let an earlier
    // step's output name the payee or set the cap.
    for (const input of [
      { ...baseInput, expectedPayTo: "{{@a:A.payee}}" },
      { ...baseInput, maxPriceUsdc: "{{@a:A.price}}" },
    ]) {
      const result = await paidRequestCore(input);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.code).toBe("VALIDATION");
      }
    }
    expect(safeFetch).not.toHaveBeenCalled();
    expect(signTypedDataWithTurnkey).not.toHaveBeenCalled();
  });

  it("pays a valid quote and retries with the exact payment header", async () => {
    vi.mocked(safeFetch)
      .mockResolvedValueOnce(challengeResponse("10000"))
      .mockResolvedValueOnce(
        jsonResponse({ done: true }, 200, {
          "PAYMENT-RESPONSE": settlementHeader(),
        })
      );

    const result = await paidRequestCore(baseInput);

    expect(signTypedDataWithTurnkey).toHaveBeenCalledTimes(1);
    expect(signTypedDataWithTurnkey).toHaveBeenCalledWith(
      "sub-1",
      WALLET,
      expect.anything()
    );
    expect(safeFetch).toHaveBeenCalledTimes(2);

    const retryOptions = vi.mocked(safeFetch).mock.calls[1]?.[1] as {
      headers: Record<string, string>;
    };
    const header = retryOptions.headers["PAYMENT-SIGNATURE"];
    expect(header).toBeDefined();
    const decoded = JSON.parse(
      Buffer.from(header as string, "base64").toString("utf-8")
    ) as {
      x402Version: number;
      resource: { url: string };
      accepted: Record<string, unknown>;
      payload: {
        signature: string;
        authorization: Record<string, unknown>;
      };
    };
    expect(decoded.x402Version).toBe(2);
    expect(decoded.resource).toEqual({ url: URL_ });
    expect(decoded.accepted).toEqual({
      scheme: "exact",
      network: "eip155:8453",
      amount: "10000",
      asset: BASE_RAIL.asset,
      payTo: PAYEE,
      maxTimeoutSeconds: 300,
      extra: { name: "USD Coin", version: "2" },
    });
    expect(decoded.payload.signature).toBe(SIGNATURE);
    expect(decoded.payload.authorization).toMatchObject({
      from: WALLET,
      to: PAYEE,
      value: "10000",
      validAfter: "0",
    });
    expect(decoded.payload.authorization.nonce).toMatch(/^0x[0-9a-f]{64}$/);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.paid).toBe(true);
      expect(result.amountUsdc).toBe("0.01");
      expect(result.payTo).toBe(PAYEE);
      expect(result.nonce).toBe(decoded.payload.authorization.nonce);
      expect(result.paymentResponse?.transaction).toBe(TX_HASH);
      expect(result.data).toEqual({ done: true });
    }
  });

  it("keeps the payment fields when the paid retry fails", async () => {
    vi.mocked(safeFetch)
      .mockResolvedValueOnce(challengeResponse("10000"))
      .mockResolvedValueOnce(jsonResponse({ error: "nope" }, 500));

    const result = await paidRequestCore(baseInput);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.code).toBe("HTTP");
      expect(result.status).toBe(500);
      // The authorization was signed and sent, so the failure still
      // reports what was paid.
      expect(result.paid).toBe(true);
      expect(result.amountUsdc).toBe("0.01");
      expect(result.payTo).toBe(PAYEE);
      expect(result.nonce).toMatch(/^0x[0-9a-f]{64}$/);
    }
  });

  it("logs an unexpected signing failure before returning UNKNOWN", async () => {
    vi.mocked(safeFetch).mockResolvedValue(challengeResponse("10000"));
    vi.mocked(signTypedDataWithTurnkey).mockRejectedValue(
      new Error("signing exploded")
    );

    const result = await paidRequestCore(baseInput);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.code).toBe("UNKNOWN");
    }
    expect(logSystemError).toHaveBeenCalledTimes(1);
    expect(safeFetch).toHaveBeenCalledTimes(1);
  });

  it("refuses before signing when the payment would exceed the daily cap", async () => {
    // 99.995 USDC already spent or reserved today; the 0.01 USDC quote
    // would take the day to 100.005, over the 100 USDC cap.
    state.spentRaw = BigInt(99_995_000);
    vi.mocked(safeFetch).mockResolvedValue(challengeResponse("10000"));

    const result = await paidRequestCore(baseInput);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.code).toBe("DAILY_CAP");
    }
    expect(signTypedDataWithTurnkey).not.toHaveBeenCalled();
    expect(safeFetch).toHaveBeenCalledTimes(1);
    // The refused reservation left the day's total untouched.
    expect(state.spentRaw).toBe(BigInt(99_995_000));
  });

  it("releases the daily-cap reservation when signing fails", async () => {
    vi.mocked(safeFetch).mockResolvedValue(challengeResponse("10000"));
    vi.mocked(signTypedDataWithTurnkey).mockRejectedValue(
      new Error("signing exploded")
    );

    const result = await paidRequestCore(baseInput);

    expect(result.success).toBe(false);
    expect(releasePaidRequestSpend).toHaveBeenCalledWith(
      "org-1",
      BigInt(10_000),
      RESERVATION_DAY
    );
    expect(state.spentRaw).toBe(BigInt(0));
  });

  it("keeps a signed payment counted against the daily cap", async () => {
    vi.mocked(safeFetch)
      .mockResolvedValueOnce(challengeResponse("10000"))
      .mockResolvedValueOnce(jsonResponse({ done: true }));

    const result = await paidRequestCore(baseInput);

    expect(result.success).toBe(true);
    expect(releasePaidRequestSpend).not.toHaveBeenCalled();
    expect(state.spentRaw).toBe(BigInt(10_000));
  });

  it("keeps the spend counted when the paid retry fails after signing", async () => {
    vi.mocked(safeFetch)
      .mockResolvedValueOnce(challengeResponse("10000"))
      .mockResolvedValueOnce(jsonResponse({ error: "nope" }, 500));

    const result = await paidRequestCore(baseInput);

    expect(result.success).toBe(false);
    // The seller may have settled the signed authorization, so the
    // reservation stands even though the run failed.
    expect(releasePaidRequestSpend).not.toHaveBeenCalled();
    expect(state.spentRaw).toBe(BigInt(10_000));
  });
});
