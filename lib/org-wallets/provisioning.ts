import "server-only";

import { createHmac } from "node:crypto";
import { db } from "@/lib/db";
import { isUniqueViolationOn } from "@/lib/db/errors";
import type { WalletCreationRequest } from "@/lib/db/schema";
import { sendWalletEmailCode } from "@/lib/email";
import {
  ErrorCategory,
  logInfo,
  logSystemError,
  logSystemWarn,
} from "@/lib/logging";
import { constantTimeEquals, newSixDigitCode } from "@/lib/mfa/six-digit-code";
import {
  createOrFindEvmSubOrg,
  TurnkeyCreateUnansweredError,
  type TurnkeyWalletResult,
  turnkeySubOrgName,
} from "@/lib/turnkey/turnkey-client";
import { generateId } from "@/lib/utils/id";
import { maxOrgEvmWallets } from "./config";
import {
  CODE_TTL_MINUTES,
  CREATE_PENDING_MINUTES,
  REQUEST_START,
  WALLET_ERROR,
  WALLET_INDEX,
  WALLET_REQUEST_INDEX,
  WALLET_REQUEST_LIMITS,
} from "./constants";
import {
  checkWalletCreationAllowed,
  cleanWalletEmail,
  cleanWalletLabel,
  refuse,
} from "./policy";
import {
  claimResend,
  countOrgActiveWallets,
  findCreationRequest,
  findOrgWallet,
  giveBackCodeTry,
  insertSecondaryWallet,
  lockOrgWalletCreation,
  lockPendingCreationRequest,
  markCreationRequestUsed,
  markTurnkeyUnanswered,
  releaseResend,
  renameOrgWallet,
  replaceCreationRequest,
  storeResentCode,
  takeCodeTry,
} from "./repository";
import type {
  CodeBinding,
  CreationRequestResult,
  OpenRequest,
  OwnerContext,
  RenameResult,
  RequestStartResult,
  ResendResult,
  WalletAddResult,
  WalletPolicyCheck,
  WalletRefused,
} from "./types";

const PLUS_TAG = /\+[^@]*@/;
// A hung call would hold the org lock; a retry finds the sub-org by name.
const TURNKEY_TIMEOUT_MS = 30_000;
const { CREATE_PENDING_MS } = WALLET_REQUEST_LIMITS;

class TurnkeyTimeoutError extends Error {}

function createPending(): WalletRefused {
  return refuse(
    WALLET_ERROR.CREATE_PENDING,
    `Adding the wallet is taking longer than usual. Wait about ${CREATE_PENDING_MINUTES} minutes, then enter a new authenticator code to finish.`
  );
}

/** Refused while an earlier attempt's Turnkey call may still finish. */
function pendingRefusal(request: WalletCreationRequest): WalletRefused | null {
  const at = request.turnkeyUnansweredAt?.getTime();
  return at !== undefined && Date.now() - at < CREATE_PENDING_MS
    ? createPending()
    : null;
}
const { MAX_CODE_TRIES, MAX_RESENDS } = WALLET_REQUEST_LIMITS;

const REQUEST_CLOSED = {
  MISSING: "This request was not found. Start again.",
  USED: "This wallet was already added.",
  REPLACED: "A newer wallet request replaced this one. Start again.",
} as const;

type OpenRequestCheck = OpenRequest | WalletRefused;

/** Keyed so a database copy alone cannot recover a 6-digit code. */
function hashCode(binding: CodeBinding, code: string): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) {
    throw new Error("BETTER_AUTH_SECRET is not configured");
  }
  const inbox = binding.email.toLowerCase().replace(PLUS_TAG, "@");
  return createHmac("sha256", secret)
    .update(
      [
        "wallet-email-code",
        binding.organizationId,
        binding.ownerUserId,
        inbox,
        binding.requestId,
        code,
      ].join("\n")
    )
    .digest("hex");
}

/** The Turnkey sub-org name of one request, so a retry finds what it made. */
export function subOrgNameFor(
  organizationId: string,
  requestId: string
): string {
  // Not prefixed by a primary's name (org-<id>), so a name lookup cannot mix them.
  return `wallet-${organizationId.slice(0, 8)}-${requestId}`;
}

/** Lines the wallet-account signature covers. */
export function walletCreateDetails(
  owner: OwnerContext,
  label: string,
  email: string
): string[] {
  return [
    "Confirms: adding an EVM wallet",
    `Organization: ${owner.organizationName}`,
    `Organization ID: ${owner.organizationId}`,
    `New wallet: ${label}`,
    `Recovery email: ${email}`,
  ];
}

async function emailCode(
  owner: OwnerContext,
  email: string,
  label: string,
  code: string
): Promise<boolean> {
  return await sendWalletEmailCode({
    email,
    code,
    organizationName: owner.organizationName,
    walletLabel: label,
    requestedBy: owner.ownerLabel,
    expiresInMinutes: CODE_TTL_MINUTES,
  });
}

function closedRefusal(request: WalletCreationRequest | null): WalletRefused {
  if (request?.consumedAt) {
    return {
      ...refuse(WALLET_ERROR.REQUEST_USED, REQUEST_CLOSED.USED),
      walletId: request.walletId ?? undefined,
    };
  }
  if (request?.cancelledAt) {
    return refuse(WALLET_ERROR.REQUEST_NOT_FOUND, REQUEST_CLOSED.REPLACED);
  }
  return refuse(WALLET_ERROR.REQUEST_NOT_FOUND, REQUEST_CLOSED.MISSING);
}

function codeRefusal(request: WalletCreationRequest): WalletRefused | null {
  const next =
    request.resends < MAX_RESENDS ? "Send a new code." : "Start again.";
  if (request.codeExpiresAt.getTime() <= Date.now()) {
    return refuse(WALLET_ERROR.CODE_EXPIRED, `This code has expired. ${next}`);
  }
  if (request.attempts >= MAX_CODE_TRIES) {
    return refuse(
      WALLET_ERROR.CODE_TRIES_USED,
      `This code was tried too many times. ${next}`
    );
  }
  return null;
}

/**
 * The owner's open request, or why it cannot be used. With `needCode`, its
 * code must also still be usable, so no step-up is spent on a dead code.
 */
export async function checkOpenRequest(
  owner: OwnerContext,
  requestId: string,
  needCode = false
): Promise<OpenRequestCheck> {
  const request = await findCreationRequest(
    owner.organizationId,
    owner.ownerUserId,
    requestId
  );
  if (request === null || request.consumedAt || request.cancelledAt) {
    return closedRefusal(request);
  }
  if (request.expiresAt.getTime() <= Date.now()) {
    return refuse(
      WALLET_ERROR.REQUEST_EXPIRED,
      "This request has expired. Start again."
    );
  }
  const dead = needCode
    ? (pendingRefusal(request) ?? codeRefusal(request))
    : null;
  return dead ?? { ok: true, request };
}

/** Checks the label and email, then emails the new wallet's code. */
export async function startWalletCreation(
  owner: OwnerContext,
  rawLabel: unknown,
  rawEmail: unknown
): Promise<CreationRequestResult> {
  const { organizationId } = owner;
  const allowed = await checkWalletCreationAllowed(organizationId);
  if (!allowed.ok) {
    return allowed;
  }
  const label = await cleanWalletLabel(organizationId, rawLabel);
  if (!label.ok) {
    return label;
  }
  const email = await cleanWalletEmail(organizationId, rawEmail);
  if (!email.ok) {
    return email;
  }
  const requestId = generateId();
  const code = newSixDigitCode();
  const now = Date.now();
  const codeExpiresAt = new Date(now + WALLET_REQUEST_LIMITS.CODE_TTL_MS);
  let started: RequestStartResult;
  try {
    started = await replaceCreationRequest(
      {
        id: requestId,
        organizationId,
        ownerUserId: owner.ownerUserId,
        label: label.value,
        email: email.value,
        emailCodeHash: hashCode(
          {
            organizationId,
            ownerUserId: owner.ownerUserId,
            email: email.value,
            requestId,
          },
          code
        ),
        codeExpiresAt,
        expiresAt: new Date(now + WALLET_REQUEST_LIMITS.REQUEST_TTL_MS),
      },
      new Date(now - WALLET_REQUEST_LIMITS.REQUEST_WINDOW_MS),
      WALLET_REQUEST_LIMITS.MAX_REQUESTS_PER_DAY
    );
  } catch (error) {
    if (isUniqueViolationOn(error, WALLET_REQUEST_INDEX.ORG_PENDING)) {
      return refuse(
        WALLET_ERROR.REQUEST_CONFLICT,
        "Another wallet request was just started. Try again."
      );
    }
    throw error;
  }
  if (started.outcome === REQUEST_START.PENDING) {
    return refuse(
      WALLET_ERROR.CREATE_PENDING,
      `A wallet is still being added to this organization. Try again in about ${CREATE_PENDING_MINUTES} minutes; a new request then cancels that one.`
    );
  }
  if (started.outcome === REQUEST_START.LIMIT) {
    return refuse(
      WALLET_ERROR.REQUEST_LIMIT,
      `Your organization started ${WALLET_REQUEST_LIMITS.MAX_REQUESTS_PER_DAY} wallet requests in the last 24 hours. Try again later.`
    );
  }
  for (const abandoned of started.abandonedAfterFailure) {
    // Turnkey may hold a sub-org for it that no wallet row points to.
    logSystemWarn(
      ErrorCategory.EXTERNAL_SERVICE,
      "[OrgWallets] Replaced a request whose Turnkey call failed; check for an orphan sub-org",
      new Error("possible orphan sub-org"),
      {
        organization_id: organizationId,
        request_id: abandoned,
        sub_org_name: turnkeySubOrgName(
          subOrgNameFor(organizationId, abandoned)
        ),
      }
    );
  }
  if (!(await emailCode(owner, email.value, label.value, code))) {
    // The request stays, so the owner can ask for a new code.
    return {
      ...refuse(
        WALLET_ERROR.EMAIL_SEND_FAILED,
        "We could not send the code. Ask for a new code in a minute."
      ),
      requestId,
    };
  }
  return { ok: true, requestId, codeExpiresAt, resendsLeft: MAX_RESENDS };
}

/** A new code for the same request; the old one stops working once it is sent. */
export async function resendWalletCode(
  owner: OwnerContext,
  requestId: string
): Promise<ResendResult> {
  const open = await checkOpenRequest(owner, requestId);
  if (!open.ok) {
    return open;
  }
  // No code for a request that can no longer be confirmed (e.g. after a downgrade).
  const allowed = await checkWalletCreationAllowed(owner.organizationId);
  if (!allowed.ok) {
    return allowed;
  }
  const { request } = open;
  // Taken before the email goes out, so parallel calls cannot send more.
  const used = await claimResend(requestId, MAX_RESENDS);
  if (used === null) {
    return refuse(
      WALLET_ERROR.RESEND_LIMIT,
      "No more codes can be sent for this request. Start again."
    );
  }
  const code = newSixDigitCode();
  if (!(await emailCode(owner, request.email, request.label, code))) {
    await releaseResend(requestId);
    return refuse(
      WALLET_ERROR.EMAIL_SEND_FAILED,
      "We could not send a new code. Try again in a minute."
    );
  }
  const codeExpiresAt = new Date(
    Date.now() + WALLET_REQUEST_LIMITS.CODE_TTL_MS
  );
  const binding = {
    organizationId: owner.organizationId,
    ownerUserId: owner.ownerUserId,
    email: request.email,
    requestId,
  };
  let stored: boolean;
  try {
    stored = await storeResentCode(
      requestId,
      hashCode(binding, code),
      codeExpiresAt
    );
  } catch (error) {
    await releaseResend(requestId);
    throw error;
  }
  if (!stored) {
    return closedRefusal(
      await findCreationRequest(
        owner.organizationId,
        owner.ownerUserId,
        requestId
      )
    );
  }
  return {
    ok: true,
    codeExpiresAt,
    resendsLeft: MAX_RESENDS - used,
  };
}

/** Takes one of the request's tries, then compares the code. */
export async function verifyWalletEmailCode(
  owner: OwnerContext,
  requestId: string,
  rawCode: unknown
): Promise<WalletPolicyCheck> {
  const open = await checkOpenRequest(owner, requestId, true);
  if (!open.ok) {
    return open;
  }
  if (!(await takeCodeTry(requestId, MAX_CODE_TRIES))) {
    return codeRefusal({ ...open.request, attempts: MAX_CODE_TRIES }) ?? open;
  }
  const code = typeof rawCode === "string" ? rawCode.trim() : "";
  const expected = hashCode(
    {
      organizationId: owner.organizationId,
      ownerUserId: owner.ownerUserId,
      email: open.request.email,
      requestId,
    },
    code
  );
  if (!constantTimeEquals(expected, open.request.emailCodeHash)) {
    return refuse(
      WALLET_ERROR.CODE_INVALID,
      "That code is not right. Check the email and try again."
    );
  }
  // Taken first so parallel guesses stay capped; a right code costs nothing.
  await giveBackCodeTry(requestId);
  return { ok: true };
}

function takenByInsert(error: unknown): WalletRefused | null {
  if (isUniqueViolationOn(error, WALLET_INDEX.ORG_LABEL)) {
    return refuse(
      WALLET_ERROR.LABEL_TAKEN,
      "Another wallet in this organization has that label. Choose another."
    );
  }
  if (isUniqueViolationOn(error, WALLET_INDEX.ORG_EMAIL)) {
    return refuse(
      WALLET_ERROR.EMAIL_TAKEN,
      "Another wallet in this organization uses that inbox (addresses that differ only after a + count as one)."
    );
  }
  return null;
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new TurnkeyTimeoutError(`Timed out after ${ms} ms`)),
      ms
    );
  });
  try {
    return await Promise.race([work, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** Creates the wallet under the org lock; a retry reuses the request's sub-org. */
export async function completeWalletCreation(
  owner: OwnerContext,
  requestId: string
): Promise<WalletAddResult> {
  const { organizationId } = owner;
  const allowed = await checkWalletCreationAllowed(organizationId);
  if (!allowed.ok) {
    return allowed;
  }
  let failedAt: ErrorCategory = ErrorCategory.DATABASE;
  let subOrgId: string | undefined;
  try {
    const added = await db.transaction(async (tx): Promise<WalletAddResult> => {
      await lockOrgWalletCreation(tx, organizationId);
      const request = await lockPendingCreationRequest(tx, requestId);
      if (
        request === null ||
        request.organizationId !== organizationId ||
        request.ownerUserId !== owner.ownerUserId
      ) {
        // Closed since the check: say whether it was used or replaced.
        return closedRefusal(
          await findCreationRequest(
            organizationId,
            owner.ownerUserId,
            requestId
          )
        );
      }
      if (request.expiresAt.getTime() <= Date.now()) {
        return refuse(
          WALLET_ERROR.REQUEST_EXPIRED,
          "This request has expired. Start again."
        );
      }
      const pending = pendingRefusal(request);
      if (pending) {
        return pending;
      }
      const cap = maxOrgEvmWallets();
      if ((await countOrgActiveWallets(organizationId, tx)) >= cap) {
        return refuse(
          WALLET_ERROR.AT_CAP,
          `Your organization has the maximum of ${cap} wallets.`
        );
      }
      // Another wallet may have taken them since the request.
      const label = await cleanWalletLabel(organizationId, request.label, {
        client: tx,
      });
      if (!label.ok) {
        return label;
      }
      const email = await cleanWalletEmail(organizationId, request.email, tx);
      if (!email.ok) {
        return email;
      }
      failedAt = ErrorCategory.EXTERNAL_SERVICE;
      let turnkey: TurnkeyWalletResult;
      try {
        turnkey = await withTimeout(
          createOrFindEvmSubOrg(
            request.email,
            subOrgNameFor(organizationId, requestId)
          ),
          TURNKEY_TIMEOUT_MS
        );
      } catch (error) {
        if (
          !(
            error instanceof TurnkeyTimeoutError ||
            error instanceof TurnkeyCreateUnansweredError
          )
        ) {
          throw error;
        }
        // The sub-org may still appear: retries wait, then find it by name.
        // Committed before the lock is let go.
        await markTurnkeyUnanswered(tx, requestId);
        logSystemError(
          ErrorCategory.EXTERNAL_SERVICE,
          "[OrgWallets] Turnkey gave no clear answer; retries wait",
          error,
          {
            organization_id: organizationId,
            request_id: requestId,
            sub_org_name: turnkeySubOrgName(
              subOrgNameFor(organizationId, requestId)
            ),
          }
        );
        return createPending();
      }
      subOrgId = turnkey.subOrgId;
      failedAt = ErrorCategory.DATABASE;
      const wallet = await insertSecondaryWallet(tx, {
        organizationId,
        createdByUserId: owner.ownerUserId,
        label: request.label,
        email: request.email,
        walletAddress: turnkey.walletAddress,
        solanaAddress: null,
        turnkeySubOrgId: turnkey.subOrgId,
        turnkeyWalletId: turnkey.walletId,
        turnkeyPrivateKeyId: turnkey.privateKeyId,
      });
      await markCreationRequestUsed(tx, requestId, wallet.id);
      return { ok: true, wallet, subOrgId: turnkey.subOrgId };
    });
    if (added.ok) {
      // Kept apart from the audit row, which is best effort.
      logInfo("[OrgWallets] Wallet added", {
        organization_id: organizationId,
        wallet_id: added.wallet.id,
        sub_org_id: added.subOrgId,
      });
    }
    return added;
  } catch (error) {
    const labels = {
      organization_id: organizationId,
      request_id: requestId,
      sub_org_id: subOrgId ?? "none",
      // Turnkey may have made it even when the call failed.
      sub_org_name: turnkeySubOrgName(subOrgNameFor(organizationId, requestId)),
    };
    // A label or email another wallet took meanwhile is the caller's conflict.
    const taken = takenByInsert(error);
    if (taken) {
      logInfo(
        "[OrgWallets] Wallet creation lost a label or email race",
        labels
      );
      return taken;
    }
    logSystemError(
      failedAt,
      "[OrgWallets] Wallet creation failed; a retry reuses the request's sub-org",
      error,
      labels
    );
    return refuse(
      WALLET_ERROR.CREATE_FAILED,
      "The wallet could not be created. Try again with a new authenticator code; the emailed code works until it expires."
    );
  }
}

/** Renames under the creation lock, so a label stays unique without case. */
export async function renameWallet(
  organizationId: string,
  walletId: string,
  rawLabel: unknown
): Promise<RenameResult> {
  try {
    return await db.transaction(async (tx): Promise<RenameResult> => {
      await lockOrgWalletCreation(tx, organizationId);
      const wallet = await findOrgWallet(organizationId, walletId, tx);
      if (wallet === null) {
        return refuse(WALLET_ERROR.WALLET_NOT_FOUND, "Wallet not found.");
      }
      const label = await cleanWalletLabel(organizationId, rawLabel, {
        exceptWalletId: walletId,
        isPrimary: wallet.isPrimary,
        client: tx,
      });
      if (!label.ok) {
        return label;
      }
      const renamed = await renameOrgWallet(
        tx,
        organizationId,
        walletId,
        label.value
      );
      if (renamed === null) {
        return refuse(WALLET_ERROR.WALLET_NOT_FOUND, "Wallet not found.");
      }
      return { ok: true, ...renamed, label: label.value };
    });
  } catch (error) {
    const taken = takenByInsert(error);
    if (taken) {
      return taken;
    }
    throw error;
  }
}
