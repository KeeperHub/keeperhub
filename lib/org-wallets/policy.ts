import "server-only";

import { validateNewEmail } from "@/lib/auth/email-change";
import { isBillingEnabled } from "@/lib/billing/feature-flag";
import { resolveOrgPlan } from "@/lib/billing/subscription-read";
import { db } from "@/lib/db";
import { isOrgHalted } from "@/lib/execute/org-circuit-breaker";
import { isFeatureEnabled } from "@/lib/features/check";
import { stripControlChars } from "@/lib/utils/control-chars";
import { maxOrgEvmWallets } from "./config";
import {
  ADD_WALLET_STATE,
  MULTI_WALLET_FEATURE,
  PRIMARY_WALLET_LABEL,
  WALLET_ERROR,
  WALLET_LABEL_MAX_LENGTH,
} from "./constants";
import {
  countOrgActiveWallets,
  findWalletByLabel,
  hasPrimaryWallet,
  walletEmailInUse,
} from "./repository";
import type {
  AddWalletState,
  AddWalletStatus,
  CleanedInput,
  LabelCheckOptions,
  WalletDb,
  WalletErrorCode,
  WalletPolicyCheck,
  WalletRefused,
} from "./types";

const EMAIL_MAX_LENGTH = 254;

export function refuse(code: WalletErrorCode, message: string): WalletRefused {
  return { ok: false, code, message };
}

/** Off with billing off or a cap of 1, unlike other plan features. */
function featureSwitchedOn(cap: number): boolean {
  return isBillingEnabled() && cap > 1;
}

const STATE_OF_REFUSAL: Partial<Record<WalletErrorCode, AddWalletState>> = {
  [WALLET_ERROR.FEATURE_OFF]: ADD_WALLET_STATE.HIDDEN,
  [WALLET_ERROR.NOT_ENTERPRISE]: ADD_WALLET_STATE.NOT_ENTERPRISE,
  [WALLET_ERROR.AT_CAP]: ADD_WALLET_STATE.AT_CAP,
};

/** For the Wallets page: the same checks as adding, worded as a state. */
export async function addWalletStatus(
  organizationId: string
): Promise<AddWalletStatus> {
  const [allowed, count] = await Promise.all([
    checkWalletCreationAllowed(organizationId),
    countOrgActiveWallets(organizationId),
  ]);
  const cap = maxOrgEvmWallets();
  if (allowed.ok) {
    return { state: ADD_WALLET_STATE.AVAILABLE, cap, count, reason: null };
  }
  const state = STATE_OF_REFUSAL[allowed.code];
  return state === undefined
    ? {
        state: ADD_WALLET_STATE.UNAVAILABLE,
        cap,
        count,
        reason: allowed.message,
      }
    : {
        state,
        cap,
        count,
        reason: state === ADD_WALLET_STATE.HIDDEN ? null : allowed.message,
      };
}

/** Billing on, a cap above 1 and the Enterprise plan. */
export async function checkMultiWalletPlan(
  organizationId: string
): Promise<WalletPolicyCheck> {
  if (!featureSwitchedOn(maxOrgEvmWallets())) {
    return refuse(
      WALLET_ERROR.FEATURE_OFF,
      "More than one wallet is not available on this installation."
    );
  }
  const resolved = await resolveOrgPlan(organizationId);
  if (resolved === null) {
    return refuse(
      WALLET_ERROR.PLAN_UNKNOWN,
      "Your plan could not be checked. Try again in a moment."
    );
  }
  if (!isFeatureEnabled(MULTI_WALLET_FEATURE, resolved.plan)) {
    return refuse(
      WALLET_ERROR.NOT_ENTERPRISE,
      "More than one wallet is available on the Enterprise plan."
    );
  }
  return { ok: true };
}

const ADDING_REFUSAL: Partial<Record<WalletErrorCode, string>> = {
  [WALLET_ERROR.FEATURE_OFF]:
    "Adding wallets is not available on this installation.",
  [WALLET_ERROR.NOT_ENTERPRISE]:
    "Adding wallets is available on the Enterprise plan.",
};

/** Plan, halt and cap. The confirm step counts again under the org lock. */
export async function checkWalletCreationAllowed(
  organizationId: string
): Promise<WalletPolicyCheck> {
  const cap = maxOrgEvmWallets();
  const plan = await checkMultiWalletPlan(organizationId);
  if (!plan.ok) {
    return refuse(plan.code, ADDING_REFUSAL[plan.code] ?? plan.message);
  }
  if (await isOrgHalted(db, organizationId)) {
    return refuse(
      WALLET_ERROR.ORG_HALTED,
      "This organization is halted, so wallets cannot be added until it resumes."
    );
  }
  if (!(await hasPrimaryWallet(organizationId))) {
    return refuse(
      WALLET_ERROR.NO_PRIMARY,
      "Create the organization wallet before adding more."
    );
  }
  if ((await countOrgActiveWallets(organizationId)) >= cap) {
    return refuse(
      WALLET_ERROR.AT_CAP,
      `Your organization has the maximum of ${cap} wallets.`
    );
  }
  return { ok: true };
}

/** 1-40 characters, no hidden characters, unique in the org (any case). */
export async function cleanWalletLabel(
  organizationId: string,
  raw: unknown,
  options: LabelCheckOptions = {}
): Promise<CleanedInput> {
  const { exceptWalletId, isPrimary = false, client = db } = options;
  const label = typeof raw === "string" ? raw.trim() : "";
  if (label.length === 0 || label.length > WALLET_LABEL_MAX_LENGTH) {
    return refuse(
      WALLET_ERROR.LABEL_INVALID,
      `Enter a label of 1 to ${WALLET_LABEL_MAX_LENGTH} characters.`
    );
  }
  if (stripControlChars(label) !== label) {
    return refuse(
      WALLET_ERROR.LABEL_INVALID,
      "Remove hidden or control characters from the label."
    );
  }
  if (
    !isPrimary &&
    label.toLowerCase() === PRIMARY_WALLET_LABEL.toLowerCase()
  ) {
    return refuse(
      WALLET_ERROR.LABEL_INVALID,
      `"${PRIMARY_WALLET_LABEL}" is kept for the primary wallet. Choose another label.`
    );
  }
  const clash = await findWalletByLabel(organizationId, label, client);
  if (clash !== null && clash !== exceptWalletId) {
    return refuse(
      WALLET_ERROR.LABEL_TAKEN,
      "Another wallet in this organization has that label."
    );
  }
  return { ok: true, value: label };
}

/** A real inbox, not used by another active wallet of the org. */
export async function cleanWalletEmail(
  organizationId: string,
  raw: unknown,
  client: WalletDb = db
): Promise<CleanedInput> {
  const typed = typeof raw === "string" ? raw.trim() : "";
  if (typed.length > EMAIL_MAX_LENGTH) {
    return refuse(WALLET_ERROR.EMAIL_INVALID, "Enter a valid email address");
  }
  const checked = validateNewEmail(typed);
  if (!checked.ok) {
    return refuse(WALLET_ERROR.EMAIL_INVALID, checked.error);
  }
  if (await walletEmailInUse(organizationId, checked.email, client)) {
    return refuse(
      WALLET_ERROR.EMAIL_TAKEN,
      "Another wallet in this organization uses that inbox (addresses that differ only after a + count as one)."
    );
  }
  return { ok: true, value: checked.email };
}
