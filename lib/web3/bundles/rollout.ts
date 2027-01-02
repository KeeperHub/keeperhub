import { ErrorCategory, logInfo, logSystemError, logWarn } from "@/lib/logging";
import { isEnabledForOrg, isRolloutActive } from "@/lib/rollout";
import { searcherKeyState } from "./searcher-key-state";

const warnedPercent = new Set<string>();

function isPercent(
  rollout: string | undefined,
  setting = "BUNDLE_SEND_ROLLOUT"
): boolean {
  if (!rollout?.trim().startsWith("percent:")) {
    return false;
  }
  if (!warnedPercent.has(setting)) {
    warnedPercent.add(setting);
    logWarn(
      `[Bundle] ${setting} takes off, all or orgs:<ids>; a percent turns it off`
    );
  }
  return true;
}

/**
 * BUNDLE_SEND_ROLLOUT: off | all | orgs:<ids> (off by default). A percent is
 * refused: anyone can create organizations until one lands in the bucket.
 */
export function isBundleSendEnabledForOrg(
  organizationId: string,
  rollout: string | undefined = process.env.BUNDLE_SEND_ROLLOUT
): boolean {
  return !isPercent(rollout) && isEnabledForOrg(organizationId, rollout);
}

/**
 * Whether the editor and the save checks offer bundles to this organization:
 * the rollout includes it and the searcher key is usable. A run checks the two
 * apart, so a bad key fails it as a system error.
 */
export function bundlesOfferedToOrg(organizationId: string): boolean {
  return (
    isBundleSendEnabledForOrg(organizationId) && searcherKeyState() === "ok"
  );
}

/**
 * BUNDLE_AUTO_FEE_ROLLOUT, read as BUNDLE_SEND_ROLLOUT: who has the automatic
 * bundle fee, and whose bundle runs are recorded for it. Off by default.
 */
export function isBundleAutoFeeEnabledForOrg(
  organizationId: string,
  rollout: string | undefined = process.env.BUNDLE_AUTO_FEE_ROLLOUT
): boolean {
  return (
    !isPercent(rollout, "BUNDLE_AUTO_FEE_ROLLOUT") &&
    isEnabledForOrg(organizationId, rollout)
  );
}

/** Whether any organization is in BUNDLE_AUTO_FEE_ROLLOUT. */
export function isBundleAutoFeeActive(
  rollout: string | undefined = process.env.BUNDLE_AUTO_FEE_ROLLOUT
): boolean {
  return (
    !isPercent(rollout, "BUNDLE_AUTO_FEE_ROLLOUT") && isRolloutActive(rollout)
  );
}

/** One line at startup when the rollout is on: whether the searcher key is usable. */
export function reportBundleSetup(
  rollout: string | undefined = process.env.BUNDLE_SEND_ROLLOUT
): void {
  if (!isRolloutActive(rollout) || isPercent(rollout)) {
    return;
  }
  const state = searcherKeyState();
  if (state === "ok") {
    logInfo("[Bundle] Bundle sends are on for the rollout; searcher key ok");
    return;
  }
  logSystemError(
    ErrorCategory.CONFIGURATION,
    `[Bundle] BUNDLE_SEND_ROLLOUT is on but BUNDLE_SEARCHER_PRIVATE_KEY is ${state}: bundles are offered to no one`,
    new Error(`searcher key ${state}`)
  );
}
