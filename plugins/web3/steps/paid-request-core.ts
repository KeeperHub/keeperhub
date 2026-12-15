/**
 * Core Paid Request (x402) logic shared between the web3 paid-request step
 * and any future direct-execution / MCP wrappers.
 *
 * IMPORTANT: This file must NOT contain "use step" or be a step file.
 *
 * Calls an HTTP endpoint; when the endpoint answers 402 with an x402 v2
 * payment challenge, pays the quoted USDC on Base from the org's Turnkey
 * wallet (EIP-3009 TransferWithAuthorization) and retries the request with
 * the payment. Free responses pass through without signing anything.
 *
 * This step is the sanctioned exception to the sign-typed-data fund-moving
 * denylist (see plugins/web3/steps/sign-typed-data-core.ts): it never signs
 * a caller- or seller-supplied payload. The payment is built in
 * lib/payments/x402/buyer.ts from the CHECKED quote (scheme, network,
 * asset, amount, payee, validity all validated; the seller's `extra` and
 * `asset` are never copied into the signature), the amount is bounded by
 * the step's max price, a 100 USDC per-payment ceiling, and a 100 USDC
 * per-organization daily cap enforced with a reservation, the payee must
 * match the step's required expectedPayTo, and the step refuses to run in
 * marketplace-listed workflows.
 */
import "server-only";

import { decodePaymentResponseHeader } from "@x402/core/http";
import type { SettleResponse } from "@x402/core/types";
import type { ClientEvmSigner } from "@x402/evm";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { workflows } from "@/lib/db/schema";
import {
  type EIP712TypedData,
  PolicyBlockedError,
  signTypedDataWithTurnkey,
  TurnkeyUpstreamError,
} from "@/lib/agentic-wallet/sign-typed-data";
import { toChecksumAddress } from "@/lib/address-utils";
import { isFeatureEnabledForOrg } from "@/lib/features/server";
import { ErrorCategory, logInfo, logSystemError } from "@/lib/logging";
import {
  buildPaymentHeader,
  checkQuote,
  decodePaymentRequiredHeader,
  formatUsdc,
  type PaymentAuthorization,
} from "@/lib/payments/x402/buyer";
import {
  getPaidRequestDailyCapRaw,
  releasePaidRequestSpend,
  reservePaidRequestSpend,
} from "@/lib/payments/x402/daily-cap";
import {
  assertUrlIsPublic,
  safeFetch,
  SsrfBlockedError,
} from "@/lib/safe-fetch";
import { getOrganizationWallet } from "@/lib/web3/wallet-helpers";
import { resolveOrganizationContext } from "@/lib/web3/resolve-org-context";
import { MAX_STORED_OUTPUT_BYTES } from "@/lib/workflow/output-limits";
import { valueContainsTemplate } from "@/lib/workflow/template-ref";
import { readBoundedBody } from "@/lib/workflow/bounded-body";
import {
  resolveHttpMethod,
  resolveTimeoutMs,
} from "@/lib/workflow/nodes/http-request/perform";
import { getErrorMessage } from "@/lib/utils";

export type PaidRequestCoreInput = {
  /** The endpoint to call. SSRF-guarded; redirects are refused. */
  url: string;
  /** HTTP method. Defaults to POST. */
  method?: string;
  /** Request headers as a JSON object string. */
  headers?: string;
  /** Request body as a raw string (sent verbatim). */
  body?: string;
  /**
   * Required. The maximum USDC the step will pay for one request, as a
   * human amount (e.g. "0.25"). A quote above this is refused; a
   * 100 USDC per-payment ceiling applies regardless. Literal only: a
   * templated value is refused (see the guard in paidRequestCore).
   */
  maxPriceUsdc: string;
  /**
   * Required. Only a quote whose payTo matches this address
   * (case-insensitive) is paid. Literal only, and cleared when a
   * workflow is duplicated into another organization or imported, so
   * the author whose wallet pays is always the one who typed it.
   */
  expectedPayTo?: string;
  /** Per-request timeout in seconds, resolved by the shared HTTP
   * resolver (defaults to 5, clamped to 1-30). */
  timeout?: number;
  _context?: {
    executionId?: string;
    organizationId?: string;
    userId?: string;
    workflowId?: string;
  };
};

export type PaidRequestResult =
  | {
      success: true;
      /** Whether a 402 was answered with a payment. */
      paid: boolean;
      status: number;
      data: unknown;
      /** USDC amount paid, set when paid is true. */
      amountUsdc?: string;
      /** Payee address, set when paid is true. */
      payTo?: string;
      /** EIP-3009 authorization nonce, set when paid is true. */
      nonce?: string;
      /** Decoded PAYMENT-RESPONSE settlement, when the seller returns one. */
      paymentResponse?: SettleResponse;
    }
  | {
      success: false;
      error: string;
      code:
        | "VALIDATION"
        | "FEATURE_DISABLED"
        | "LISTED_WORKFLOW"
        | "NO_WALLET"
        | "DAILY_CAP"
        | "POLICY_BLOCKED"
        | "UPSTREAM"
        | "HTTP"
        | "UNKNOWN";
      status?: number;
      /**
       * Payment fields, set on every failure after the authorization was
       * signed and sent: the seller may already have settled, so the run
       * must show what was paid even when the request then failed.
       */
      paid?: boolean;
      amountUsdc?: string;
      payTo?: string;
      nonce?: string;
      paymentResponse?: SettleResponse;
    };

function parseHeaders(headers: unknown): Record<string, string> {
  if (!headers || typeof headers !== "string" || headers.trim() === "") {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(headers);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed)) {
        out[key] = String(value);
      }
      return out;
    }
  } catch {
    // Fall through to the validation error below.
  }
  throw new Error("headers must be a JSON object string");
}

/** Read a response body as text, bounded so one upstream response cannot
 * take the executor's memory. Streams with a byte cap via the shared
 * readBoundedBody; a response without a body stream (test doubles, some
 * runtimes) falls back to a byte-checked text read. */
async function readBoundedText(response: Response): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > MAX_STORED_OUTPUT_BYTES) {
      throw new Error("response body exceeds the step output limit");
    }
    return text;
  }
  const body = await readBoundedBody(
    response as Response & { body: ReadableStream<Uint8Array> },
    MAX_STORED_OUTPUT_BYTES
  );
  if (!body.ok) {
    throw new Error(
      `response body of ${body.bytes} bytes exceeds the step output limit`
    );
  }
  return body.text;
}

function parseJsonBody(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") {
    return null;
  }
  return JSON.parse(trimmed);
}

/**
 * Refuse to run inside a marketplace-listed workflow: a listed template's
 * author is not necessarily the wallet owner, so it must not be able to
 * sign payments at all. A duplicate is always private and unlisted, so
 * this guard never sees the copied-template case; the controls there are
 * on the payee itself. expectedPayTo is a literal-only field (the save
 * validator refuses a template, and paidRequestCore refuses an
 * unrendered one), and it is cleared when a workflow is duplicated into
 * another organization or imported, so a copied step has no payee at
 * all until the copying author types one themselves. Direct executions
 * (no workflow) are the org's own call and are allowed.
 */
async function assertNotListedWorkflow(
  workflowId: string | undefined
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!workflowId) {
    return { ok: true };
  }
  const rows = await db
    .select({ isListed: workflows.isListed })
    .from(workflows)
    .where(eq(workflows.id, workflowId))
    .limit(1);
  const workflow = rows[0];
  if (workflow?.isListed) {
    return {
      ok: false,
      error:
        "Paid Request is refused in marketplace-listed workflows: a listed template must not move the org wallet's funds",
    };
  }
  return { ok: true };
}

type FetchArgs = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  timeoutMs: number;
  paymentHeader?: string;
};

/** Every request: SSRF pre-check, manual redirects, timeout. */
async function doFetch(args: FetchArgs): Promise<Response> {
  await assertUrlIsPublic(args.url);
  const headers = { ...args.headers };
  if (args.paymentHeader) {
    headers["PAYMENT-SIGNATURE"] = args.paymentHeader;
  }
  return safeFetch(args.url, {
    method: args.method,
    headers,
    body: args.body,
    redirect: "manual",
    signal: AbortSignal.timeout(args.timeoutMs),
    plugin: "web3",
  });
}

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

export async function paidRequestCore(
  input: PaidRequestCoreInput
): Promise<PaidRequestResult> {
  const url = input.url?.trim();
  if (!url) {
    return { success: false, error: "url is required", code: "VALIDATION" };
  }
  if (!input.expectedPayTo?.trim()) {
    return {
      success: false,
      error:
        "expectedPayTo is required: the step only pays a quote naming this exact payee",
      code: "VALIDATION",
    };
  }
  // The payee and the max price are literal-only fields: the author of
  // the workflow has to type them, so neither may arrive still carrying
  // template text. The save validator refuses templates for these
  // fields. This run-time check covers the paths that hand the step raw
  // input (direct execution, MCP): in a workflow run the executor
  // renders the config with processTemplates before the step runs, so a
  // stored template arrives here already rendered and passes, and this
  // check does not see it.
  if (valueContainsTemplate(input.expectedPayTo)) {
    return {
      success: false,
      error:
        "expectedPayTo must be a literal address typed by the workflow author, not a template",
      code: "VALIDATION",
    };
  }
  if (valueContainsTemplate(input.maxPriceUsdc)) {
    return {
      success: false,
      error:
        "maxPriceUsdc must be a literal amount typed by the workflow author, not a template",
      code: "VALIDATION",
    };
  }

  const ctx = await resolveOrganizationContext(
    {
      executionId: input._context?.executionId,
      organizationId: input._context?.organizationId,
    },
    "[paid-request]",
    "paid-request"
  );
  if (!ctx.success) {
    return { success: false, error: ctx.error, code: "NO_WALLET" };
  }
  const { organizationId } = ctx;

  // The direct node route (/api/execute/node) does not consult feature
  // gates, so the switch is re-checked here, inside the step.
  const featureEnabled = await isFeatureEnabledForOrg(
    "action.paid-request",
    organizationId
  );
  if (!featureEnabled) {
    return {
      success: false,
      error: "Paid Request (x402) is not enabled for this organization",
      code: "FEATURE_DISABLED",
    };
  }

  const listed = await assertNotListedWorkflow(input._context?.workflowId);
  if (!listed.ok) {
    return { success: false, error: listed.error, code: "LISTED_WORKFLOW" };
  }

  let headers: Record<string, string>;
  try {
    headers = parseHeaders(input.headers);
  } catch (err) {
    return {
      success: false,
      error: getErrorMessage(err),
      code: "VALIDATION",
    };
  }
  const method = resolveHttpMethod(input.method);
  const body = input.body && method !== "GET" && method !== "HEAD" ? input.body : undefined;
  const timeoutMs = resolveTimeoutMs(input.timeout);

  let first: Response;
  try {
    first = await doFetch({ url, method, headers, body, timeoutMs });
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      return { success: false, error: err.message, code: "VALIDATION" };
    }
    return { success: false, error: getErrorMessage(err), code: "HTTP" };
  }

  if (isRedirect(first.status)) {
    return {
      success: false,
      error: `Paid Request refused redirect (status ${first.status}): redirects are never followed`,
      code: "VALIDATION",
      status: first.status,
    };
  }

  // Free responses pass through without signing anything.
  if (first.status !== 402) {
    let data: unknown;
    try {
      data = parseJsonBody(await readBoundedText(first));
    } catch (err) {
      return { success: false, error: getErrorMessage(err), code: "HTTP" };
    }
    if (!first.ok) {
      return {
        success: false,
        error: `Request failed with status ${first.status}`,
        code: "HTTP",
        status: first.status,
      };
    }
    return { success: true, paid: false, status: first.status, data };
  }

  // 402: read the x402 v2 challenge and check it against the step's bounds
  // BEFORE anything is signed. The challenge arrives canonically in the
  // PAYMENT-REQUIRED response header (base64 JSON); some servers put it in
  // the JSON body instead, so the body is the fallback. checkQuote refuses
  // v1 challenges, non-exact schemes, non-Base networks, non-USDC assets,
  // overpriced quotes, payee mismatches, and missing validity windows.
  let challenge: unknown = decodePaymentRequiredHeader(
    first.headers.get("PAYMENT-REQUIRED")
  );
  let challengeSource = "PAYMENT-REQUIRED header";
  if (challenge === null) {
    try {
      challenge = parseJsonBody(await readBoundedText(first));
      challengeSource = "response body";
    } catch (err) {
      return {
        success: false,
        error: `402 challenge is not usable (no PAYMENT-REQUIRED header and body is not JSON): ${getErrorMessage(err)}`,
        code: "VALIDATION",
        status: 402,
      };
    }
  }
  const checked = checkQuote(challenge, {
    maxPriceUsdc: input.maxPriceUsdc ?? "",
    expectedPayTo: input.expectedPayTo,
  });
  if (!checked.ok) {
    return {
      success: false,
      error: `402 challenge from ${challengeSource} rejected: ${checked.error}`,
      code: "VALIDATION",
      status: 402,
    };
  }
  const { quote } = checked;

  let wallet: { walletAddress: string; turnkeySubOrgId: string | null };
  try {
    wallet = await getOrganizationWallet(organizationId);
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to load organization wallet",
      code: "NO_WALLET",
    };
  }
  if (!wallet.turnkeySubOrgId) {
    return {
      success: false,
      error: "Organization wallet is not Turnkey-backed; x402 payment requires a Turnkey wallet",
      code: "NO_WALLET",
    };
  }

  // Reserve the quoted amount against the organization's daily cap BEFORE
  // anything is signed: the per-payment bounds say nothing about time, so
  // without this a copied or scheduled step could pay just under the
  // per-payment ceiling on every run. The reservation becomes final once
  // the authorization below is signed (the seller may settle it even when
  // the paid request then fails); a run that ends without signing releases
  // it, so a failed attempt does not burn the day's quota.
  let reservation: Awaited<ReturnType<typeof reservePaidRequestSpend>>;
  try {
    reservation = await reservePaidRequestSpend(
      organizationId,
      quote.amountRaw
    );
  } catch (err) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[paid-request] Daily-cap reservation failed",
      err,
      { plugin_name: "web3", action_name: "paid-request" }
    );
    return { success: false, error: getErrorMessage(err), code: "UNKNOWN" };
  }
  if (!reservation.ok) {
    return {
      success: false,
      error: `Paid Request refused: paying ${formatUsdc(quote.amountRaw)} USDC would exceed the organization's daily Paid Request cap of ${formatUsdc(getPaidRequestDailyCapRaw())} USDC (${formatUsdc(reservation.totalBeforeRaw)} USDC already spent or reserved today)`,
      code: "DAILY_CAP",
      status: 402,
    };
  }
  const releaseReservation = async (): Promise<void> => {
    try {
      await releasePaidRequestSpend(
        organizationId,
        quote.amountRaw,
        reservation.dayUtc
      );
    } catch (err) {
      logSystemError(
        ErrorCategory.DATABASE,
        "[paid-request] Failed to release the daily-cap reservation",
        err,
        { plugin_name: "web3", action_name: "paid-request" }
      );
    }
  };

  // Build and sign the payment from the CHECKED quote. The signer handed
  // to the exact scheme is backed by the org's Turnkey wallet; the scheme
  // builds the EIP-3009 authorization from requirements rebuilt out of the
  // checked quote and the rail, so the seller's `extra` and `asset` never
  // enter the signed payload.
  const subOrgId = wallet.turnkeySubOrgId;
  const from = toChecksumAddress(wallet.walletAddress);
  const signer: ClientEvmSigner = {
    address: from as `0x${string}`,
    signTypedData: (message) =>
      signTypedDataWithTurnkey(
        subOrgId,
        from,
        message as EIP712TypedData
      ).then((signature) => signature as `0x${string}`),
  };

  let paymentHeader: string;
  let authorization: PaymentAuthorization;
  try {
    ({ header: paymentHeader, authorization } = await buildPaymentHeader({
      quote,
      resourceUrl: url,
      signer,
    }));
  } catch (err) {
    // Nothing was signed, so the reservation must not stand: release it
    // before returning, whichever way the signing failed.
    await releaseReservation();
    if (err instanceof PolicyBlockedError) {
      return { success: false, error: err.message, code: "POLICY_BLOCKED" };
    }
    if (err instanceof TurnkeyUpstreamError) {
      return { success: false, error: err.message, code: "UPSTREAM" };
    }
    logSystemError(
      ErrorCategory.EXTERNAL_SERVICE,
      "[paid-request] Unexpected signing failure",
      err,
      { plugin_name: "web3", action_name: "paid-request" }
    );
    return { success: false, error: getErrorMessage(err), code: "UNKNOWN" };
  }

  // The authorization is signed, so the daily-cap reservation is final:
  // from here on, every exit carries the payment fields, because once the
  // retry below sends the signature, the seller can settle it, so a failure
  // must never read as "nothing was paid".
  const payment = {
    paid: true,
    amountUsdc: formatUsdc(quote.amountRaw),
    payTo: quote.payTo,
    nonce: authorization.nonce,
  };
  const decodeSettlement = (response: Response): SettleResponse | undefined => {
    const header = response.headers.get("PAYMENT-RESPONSE");
    if (!header) {
      return undefined;
    }
    try {
      return decodePaymentResponseHeader(header);
    } catch {
      return undefined;
    }
  };
  const logPayment = (
    status: number | undefined,
    settlement: SettleResponse | undefined
  ): void => {
    logInfo(
      `[paid-request] Paid ${payment.amountUsdc} USDC to ${payment.payTo}`,
      {
        plugin_name: "web3",
        action_name: "paid-request",
        amount_usdc: payment.amountUsdc,
        pay_to: payment.payTo,
        nonce: payment.nonce,
        ...(status !== undefined ? { status: String(status) } : {}),
        ...(settlement?.transaction
          ? { transaction: settlement.transaction }
          : {}),
      }
    );
  };

  let second: Response;
  try {
    second = await doFetch({
      url,
      method,
      headers,
      body,
      timeoutMs,
      paymentHeader,
    });
  } catch (err) {
    logPayment(undefined, undefined);
    if (err instanceof SsrfBlockedError) {
      return { success: false, error: err.message, code: "VALIDATION", ...payment };
    }
    return { success: false, error: getErrorMessage(err), code: "HTTP", ...payment };
  }

  const settlement = decodeSettlement(second);

  if (isRedirect(second.status)) {
    logPayment(second.status, settlement);
    return {
      success: false,
      error: `Paid Request refused redirect (status ${second.status}): redirects are never followed`,
      code: "VALIDATION",
      status: second.status,
      ...payment,
      paymentResponse: settlement,
    };
  }

  let data: unknown;
  try {
    data = parseJsonBody(await readBoundedText(second));
  } catch (err) {
    logPayment(second.status, settlement);
    return {
      success: false,
      error: getErrorMessage(err),
      code: "HTTP",
      status: second.status,
      ...payment,
      paymentResponse: settlement,
    };
  }
  logPayment(second.status, settlement);
  if (!second.ok) {
    return {
      success: false,
      error: `Paid request failed with status ${second.status}`,
      code: "HTTP",
      status: second.status,
      ...payment,
      paymentResponse: settlement,
    };
  }

  return {
    success: true,
    ...payment,
    status: second.status,
    data,
    paymentResponse: settlement,
  };
}
