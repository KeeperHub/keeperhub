import type { AddWalletStatus } from "@/lib/org-wallets/types";
import type { WalletPlanState } from "@/lib/org-wallets/workflow-wallet-shared";
import { runWalletStepUp, type StepUpExtra } from "@/lib/wallet/step-up-client";
import type {
  ChainData,
  OrgWalletRow,
  SupportedToken,
  TokenData,
  WalletData,
} from "@/lib/wallet/types";

export type SafeRow = {
  id: string;
  chainId: number;
  safeAddress: string;
  status: string;
  isSigningActive: boolean;
};

export type ChainsResult = {
  evmChains: ChainData[];
  /** True when the org has Solana enabled but only on a testnet cluster. */
  solanaIsTestnet: boolean;
};

export async function fetchWallet(): Promise<WalletData> {
  const response = await fetch("/api/user/wallet");
  return (await response.json()) as WalletData;
}

export async function fetchChains(): Promise<ChainsResult> {
  try {
    const response = await fetch("/api/chains");
    const data: ChainData[] = await response.json();
    const solanaChains = data.filter(
      (chain) => chain.chainType === "solana" && chain.isEnabled
    );
    return {
      evmChains: data.filter((chain) => chain.chainType === "evm"),
      solanaIsTestnet:
        solanaChains.length > 0 && !solanaChains.some((c) => !c.isTestnet),
    };
  } catch {
    return { evmChains: [], solanaIsTestnet: false };
  }
}

export async function fetchTrackedTokens(): Promise<TokenData[]> {
  try {
    const response = await fetch("/api/user/wallet/tokens");
    const data = await response.json();
    return data.tokens ?? [];
  } catch {
    return [];
  }
}

export async function fetchSupportedTokens(): Promise<SupportedToken[]> {
  try {
    const response = await fetch("/api/supported-tokens");
    const data = await response.json();
    return data.tokens ?? [];
  } catch {
    return [];
  }
}

export async function fetchDeployedSafes(): Promise<SafeRow[]> {
  try {
    const response = await fetch("/api/user/safe");
    if (!response.ok) {
      return [];
    }
    const data = (await response.json()) as { safes?: SafeRow[] };
    return (data.safes ?? []).filter((s) => s.status === "deployed");
  } catch {
    return [];
  }
}

export async function addTrackedToken(
  chainId: number,
  tokenAddress: string
): Promise<string> {
  const response = await fetch("/api/user/wallet/tokens", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chainId, tokenAddress }),
  });
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error ?? "Failed to add token");
  }
  return data.token.symbol as string;
}

export async function removeTrackedToken(tokenId: string): Promise<void> {
  const response = await fetch("/api/user/wallet/tokens", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tokenId }),
  });
  if (!response.ok) {
    const data = await response.json();
    throw new Error(data.error ?? "Failed to remove token");
  }
}

export async function createWallet(email: string): Promise<void> {
  const response = await fetch("/api/user/wallet", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  });
  const data: { error?: string } = await response.json();
  if (!response.ok) {
    throw new Error(data.error ?? "Failed to create wallet");
  }
}

// Org EVM wallets: results instead of throws, so the dialog can route each code.

/** A failed call's message and code, as the wallet routes send them. */
export type WalletCallError = {
  status: number;
  message: string;
  code: string | null;
  /** Set when a request was saved but its code email did not go out. */
  requestId?: string;
  /** Sent with requestId, so the dialog knows the owner's factors. */
  ownerFactors?: string[];
  /** The call may have gone through: no answer came back. */
  noAnswer?: true;
  /** The wallet's own error text, for the console only. */
  detail?: string;
};

type WalletCallOk<T> = { ok: true; data: T };
type WalletCallFailed = { ok: false; error: WalletCallError };
export type WalletCallResult<T> = WalletCallOk<T> | WalletCallFailed;

export type OrgWalletList = {
  wallets: OrgWalletRow[];
  addWallet: AddWalletStatus;
};

type WalletRequestStarted = {
  requestId: string;
  codeExpiresAt: string;
  ownerFactors: string[];
  resendsLeft?: number;
};

type WalletCodeResent = {
  codeExpiresAt: string;
  resendsLeft: number;
};

type WalletAdded = {
  wallet: OrgWalletRow;
};

type WalletRenamed = {
  id: string;
  label: string;
};

type ConfirmFactors = {
  walletEmailCode: string;
  code: string;
};

const NO_ANSWER: WalletCallFailed = {
  ok: false,
  error: {
    status: 0,
    message: "No answer from the server. Check your connection and try again.",
    code: null,
    noAnswer: true,
  },
};

// EIP-1193 user rejection, and the wording wallets use for it.
const USER_REJECTED_CODE = 4001;
const USER_REJECTED = /user (denied|rejected|cancell?ed)/i;

/** Thrown by the confirm fetch only, so a signer error is never read as no answer. */
class NoAnswerError extends Error {}

function signerFailure(error: unknown): WalletCallFailed {
  const text = error instanceof Error ? error.message : "";
  const rejected =
    (error as { code?: unknown } | null)?.code === USER_REJECTED_CODE ||
    USER_REJECTED.test(text);
  const message = rejected
    ? "You cancelled the signature."
    : "Your wallet could not sign. Check it is connected and try again.";
  return {
    ok: false,
    error: {
      status: 0,
      message,
      code: null,
      detail: rejected || !text ? undefined : text,
    },
  };
}

async function readWalletResponse<T>(
  response: Response
): Promise<WalletCallResult<T>> {
  const data = (await response.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  if (response.ok) {
    return { ok: true, data: data as T };
  }
  return {
    ok: false,
    error: {
      status: response.status,
      message:
        typeof data.error === "string"
          ? data.error
          : "Something went wrong. Try again in a moment.",
      code: typeof data.code === "string" ? data.code : null,
      requestId:
        typeof data.requestId === "string" ? data.requestId : undefined,
      ownerFactors: Array.isArray(data.ownerFactors)
        ? data.ownerFactors.filter((f): f is string => typeof f === "string")
        : undefined,
    },
  };
}

async function sendWalletCall<T>(
  path: string,
  method: string,
  body?: Record<string, unknown>
): Promise<WalletCallResult<T>> {
  try {
    const response = await fetch(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return await readWalletResponse<T>(response);
  } catch {
    return NO_ANSWER;
  }
}

/** Wallet accounts sign the returned challenge, then the call is retried once. Never throws. */
async function sendSteppedUpCall<T>(
  path: string,
  method: string,
  body: Record<string, unknown>
): Promise<WalletCallResult<T>> {
  let response: Response;
  try {
    response = await runWalletStepUp((extra: StepUpExtra) =>
      fetch(path, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, ...extra }),
      }).catch(() => {
        throw new NoAnswerError();
      })
    );
  } catch (error) {
    return error instanceof NoAnswerError ? NO_ANSWER : signerFailure(error);
  }
  return await readWalletResponse<T>(response);
}

const walletsPath = (organizationId: string): string =>
  `/api/organizations/${encodeURIComponent(organizationId)}/wallets`;

const requestPath = (organizationId: string, requestId: string): string =>
  `${walletsPath(organizationId)}/requests/${encodeURIComponent(requestId)}`;

export function fetchOrgWallets(
  organizationId: string
): Promise<WalletCallResult<OrgWalletList>> {
  return sendWalletCall(walletsPath(organizationId), "GET");
}

export function startWalletRequest(
  organizationId: string,
  label: string,
  email: string
): Promise<WalletCallResult<WalletRequestStarted>> {
  return sendWalletCall(`${walletsPath(organizationId)}/requests`, "POST", {
    label,
    email,
  });
}

export function resendWalletRequestCode(
  organizationId: string,
  requestId: string
): Promise<WalletCallResult<WalletCodeResent>> {
  return sendWalletCall(
    `${requestPath(organizationId, requestId)}/resend`,
    "POST",
    {}
  );
}

/** Wallet accounts sign the returned challenge, then the call is retried once. Never throws. */
export function confirmWalletRequest(
  organizationId: string,
  requestId: string,
  factors: ConfirmFactors
): Promise<WalletCallResult<WalletAdded>> {
  return sendSteppedUpCall(
    `${requestPath(organizationId, requestId)}/confirm`,
    "POST",
    { ...factors }
  );
}

export function renameOrgWallet(
  organizationId: string,
  walletId: string,
  label: string
): Promise<WalletCallResult<WalletRenamed>> {
  return sendWalletCall(
    `${walletsPath(organizationId)}/${encodeURIComponent(walletId)}`,
    "PATCH",
    { label }
  );
}

// Workflow wallets: which wallet each workflow signs with, and its fallback.

/** A wallet as the workflow wallet screens show it. */
export type WalletChoice = {
  id: string;
  label: string;
  address: string;
  isPrimary: boolean;
};

export type WalletAssignment = {
  workflowId: string;
  name: string;
  projectId: string | null;
  enabled: boolean;
  deactivatedAt: string | null;
  triggerType: string | null;
  walletId: string;
  fallbackWalletId: string | null;
  lastRunWalletId: string | null;
  lastRunUsedFallback: boolean;
  lastRunFallbackChainIds: number[];
};

export type WalletAssignments = {
  assignments: WalletAssignment[];
  wallets: WalletChoice[];
  canChange: boolean;
  /** False off the plan: a workflow keeps its wallets or moves to the primary. */
  choicesOpen: boolean;
  planState: WalletPlanState;
  safeSender: boolean;
};

export type WorkflowWallet = {
  workflowId: string;
  walletId: string;
  fallbackWalletId: string | null;
  canChange: boolean;
  walletChoices: string[];
  fallbackChoices: string[];
  wallets: WalletChoice[];
  planState: WalletPlanState;
  safeSender: boolean;
};

/** A check answers like a save, with `checked`, or `changed: false` when nothing would change. */
export type WorkflowWalletChecked = WorkflowWalletSaved & { checked?: boolean };

export type WorkflowWalletSaved = {
  workflowId: string;
  walletId: string;
  fallbackWalletId: string | null;
  changed: boolean;
  /** What the change means for default steps when the org sends from a Safe. */
  notice?: string;
};

/** The tab of Settings > Wallets that lists every workflow's wallets. */
export const ASSIGNMENTS_TAB = "assignments";

export function workflowAssignmentsHref(organizationId: string): string {
  return `/settings/${encodeURIComponent(organizationId)}/wallets?tab=${ASSIGNMENTS_TAB}`;
}

/** A wallet's label, or "Removed wallet" for one no longer listed. */
export function walletName(wallets: WalletChoice[], id: string | null): string {
  if (id === null) {
    return "None";
  }
  return wallets.find((wallet) => wallet.id === id)?.label ?? "Removed wallet";
}

export function fetchWalletAssignments(
  organizationId: string
): Promise<WalletCallResult<WalletAssignments>> {
  return sendWalletCall(`${walletsPath(organizationId)}/assignments`, "GET");
}

const workflowWalletPath = (workflowId: string): string =>
  `/api/workflows/${encodeURIComponent(workflowId)}/wallet`;

export function fetchWorkflowWallet(
  workflowId: string
): Promise<WalletCallResult<WorkflowWallet>> {
  return sendWalletCall(workflowWalletPath(workflowId), "GET");
}

/** Wallet accounts sign the returned challenge, then the call is retried once. Never throws. */
export function saveWorkflowWallet(
  workflowId: string,
  next: { walletId: string; fallbackWalletId: string | null; code: string }
): Promise<WalletCallResult<WorkflowWalletSaved>> {
  return sendSteppedUpCall(workflowWalletPath(workflowId), "PUT", next);
}

/** Whether a save would be accepted, and its notice; saves nothing and asks no code. */
export function checkWorkflowWallet(
  workflowId: string,
  next: { walletId: string; fallbackWalletId: string | null }
): Promise<WalletCallResult<WorkflowWalletChecked>> {
  return sendWalletCall(workflowWalletPath(workflowId), "PUT", {
    ...next,
    check: true,
  });
}
