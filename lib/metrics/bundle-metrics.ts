/**
 * Bundle send counters (keeperhub_bundle_*). Recorded where the step runs and
 * shipped from runner pods to the executor with the other counters.
 */

import "server-only";

import {
  bundleBuilderAnswersTotal,
  bundlePaidRevertsTotal,
  bundleSearcherKeyProblemsTotal,
  bundleSendsTotal,
} from "./collectors/prometheus";

export type BundleSendOutcomeLabel =
  | "landed"
  | "not_landed"
  | "pending"
  | "skipped"
  | "refused"
  | "failed";

export type BuilderAnswerLabel =
  | "accepted"
  | "refused"
  | "unknown"
  | "rate_limited"
  | "not_sent";

export function recordBundleSend(
  chainId: number,
  outcome: BundleSendOutcomeLabel
): void {
  bundleSendsTotal.inc({ chain_id: String(chainId), outcome });
}

export function recordBuilderAnswer(
  chainId: number,
  builder: string,
  answer: BuilderAnswerLabel
): void {
  bundleBuilderAnswersTotal.inc({
    chain_id: String(chainId),
    builder,
    answer,
  });
}

/** A bundle transaction mined although it reverts (not the public copy): a builder broke the bundle rules, or it leaked. */
export function recordBundlePaidRevert(chainId: number): void {
  bundlePaidRevertsTotal.inc({ chain_id: String(chainId) });
}

export function recordSearcherKeyProblem(reason: "missing" | "invalid"): void {
  bundleSearcherKeyProblemsTotal.inc({ reason });
}
