import { createRequire } from "node:module";
import {
  type HTTPFacilitatorClient,
  x402ResourceServer,
} from "@x402/core/server";
import type { PaymentRequirements } from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@x402/next", () => createRequire(import.meta.url)("@x402/next"));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { BILLING: "billing", VALIDATION: "validation" },
  logSystemError: vi.fn(),
  logSystemWarn: vi.fn(),
  logUserError: vi.fn(),
}));
vi.mock("@/lib/idempotency", () => ({
  safeRecordIdempotentResponse: vi.fn(
    async (_outcome: unknown, response: Response) => response
  ),
}));

const { mockFindExistingPayment, facilitator } = vi.hoisted(() => ({
  mockFindExistingPayment: vi.fn(),
  facilitator: {
    verify: vi.fn(),
    settle: vi.fn(),
    getSupported: vi.fn(),
  },
}));

vi.mock("@/lib/payments/x402/payment-gate", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/payments/x402/payment-gate")
  >("@/lib/payments/x402/payment-gate");
  return { ...actual, findExistingPayment: mockFindExistingPayment };
});
vi.mock("@/lib/payments/x402/server", () => {
  const server = new x402ResourceServer(
    facilitator as unknown as HTTPFacilitatorClient
  );
  server.register("eip155:8453", new ExactEvmScheme());
  return { server };
});

import { gatePayment } from "@/lib/payments/router";
import type { CallRouteWorkflow } from "@/lib/payments/x402/types";

const PAYER = "0x00000000000000000000000000000000000000aa";
const CREATOR = "0x1234000000000000000000000000000000005678";
const WORKFLOW = {
  id: "wf-1",
  name: "Paid",
  listedSlug: "paid",
  priceUsdcPerCall: "0.01",
} as unknown as CallRouteWorkflow;
const URL_UNDER_TEST = "http://localhost/api/mcp/workflows/paid/call";

function decodeHeader<T>(value: string | null): T {
  return JSON.parse(Buffer.from(value ?? "", "base64").toString("utf-8")) as T;
}

async function fetchRequirements(): Promise<PaymentRequirements> {
  const response = await gatePayment(
    new Request(URL_UNDER_TEST, { method: "POST" }),
    WORKFLOW,
    CREATOR,
    () => async () => NextResponse.json({})
  );
  const body = (await response.json()) as {
    accepts: PaymentRequirements[];
  };
  return body.accepts[0];
}

function signedHeader(accepted: PaymentRequirements): string {
  const payload = {
    x402Version: 2,
    accepted,
    payload: {
      signature: "0xsig",
      authorization: { from: PAYER, to: CREATOR, value: accepted.amount },
    },
  };
  return Buffer.from(JSON.stringify(payload)).toString("base64");
}

function paidRequest(header: string): NextRequest {
  return new NextRequest(URL_UNDER_TEST, {
    method: "POST",
    headers: { "PAYMENT-SIGNATURE": header },
  });
}

describe("x402 settles before the paid handler runs", () => {
  const handler = vi.fn();
  const createHandler = vi.fn(
    () => async (_req: NextRequest) => handler() as Promise<NextResponse>
  );

  beforeEach(() => {
    vi.clearAllMocks();
    handler.mockResolvedValue(NextResponse.json({ executionId: "exec-1" }));
    mockFindExistingPayment.mockResolvedValue(null);
    facilitator.getSupported.mockResolvedValue({
      kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }],
      extensions: [],
      signers: {},
    });
    facilitator.verify.mockResolvedValue({ isValid: true, payer: PAYER });
  });

  it("advertises the settle-first flow in the 402 requirements", async () => {
    const requirements = await fetchRequirements();
    expect(requirements.extra).toMatchObject({
      name: "USD Coin",
      version: "2",
      paymentFlow: "upfront",
    });
  });

  it("does not run the handler when settlement fails", async () => {
    facilitator.settle.mockResolvedValue({
      success: false,
      errorReason: "insufficient_funds",
      transaction: "",
      network: "eip155:8453",
    });
    const header = signedHeader(await fetchRequirements());

    const response = await gatePayment(
      paidRequest(header),
      WORKFLOW,
      CREATOR,
      createHandler
    );

    expect(response.status).toBe(402);
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not serve a stored result for a replayed unsettled header", async () => {
    facilitator.settle.mockResolvedValue({
      success: false,
      errorReason: "nonce_already_used",
      transaction: "",
      network: "eip155:8453",
    });
    const header = signedHeader(await fetchRequirements());

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await gatePayment(
        paidRequest(header),
        WORKFLOW,
        CREATOR,
        createHandler
      );
      expect(response.status).toBe(402);
    }

    expect(facilitator.settle).toHaveBeenCalledTimes(2);
    expect(handler).not.toHaveBeenCalled();
  });

  it("runs the handler once after settlement and returns the settlement header", async () => {
    facilitator.settle.mockResolvedValue({
      success: true,
      payer: PAYER,
      transaction: "0xtx",
      network: "eip155:8453",
    });
    const header = signedHeader(await fetchRequirements());

    const response = await gatePayment(
      paidRequest(header),
      WORKFLOW,
      CREATOR,
      createHandler
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ executionId: "exec-1" });
    expect(handler).toHaveBeenCalledTimes(1);
    const settlement = decodeHeader<{ success: boolean; transaction: string }>(
      response.headers.get("PAYMENT-RESPONSE")
    );
    expect(settlement).toMatchObject({ success: true, transaction: "0xtx" });
  });
});
