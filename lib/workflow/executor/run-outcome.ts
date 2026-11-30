import { type AnyColumn, type SQL, sql } from "drizzle-orm";
import {
  BUNDLE_ROUTES,
  BUNDLE_STEP_ACTION_TYPES,
  RUN_OUTCOME_CODE,
  RUN_OUTCOME_OUTPUT,
  RUN_OUTCOME_REASON,
  type RunOutcomeCode,
  type RunOutcomeSignals,
} from "./run-outcome-keys";

export {
  NO_RUN_OUTCOME_SIGNALS,
  type RunOutcomeSignals,
  signalsOfStep,
  skippedMetricReason,
} from "./run-outcome-keys";

/**
 * A finished run that would be a success but is not: a bundle in it did not
 * land (`not_landed`), or a bundle step sent nothing because an earlier run's
 * bundle was still in flight (`skipped`, even when other steps sent) or Not
 * before was too far ahead (`skipped`, unless another bundle step sent).
 */
export type RunOutcome = "skipped" | "not_landed";

export function mergeSignals(
  a: RunOutcomeSignals,
  b: RunOutcomeSignals
): RunOutcomeSignals {
  return {
    skippedInFlight: a.skippedInFlight || b.skippedInFlight,
    ...((a.skippedPublicCopy === true || b.skippedPublicCopy === true) && {
      skippedPublicCopy: true,
    }),
    notIncluded: a.notIncluded || b.notIncluded,
    waiting: a.waiting || b.waiting,
    ...((a.paused === true || b.paused === true) && { paused: true }),
    ...((a.switchUnread === true || b.switchUnread === true) && {
      switchUnread: true,
    }),
    bundleSent: a.bundleSent || b.bundleSent,
  };
}

export function hasSignal(signals: RunOutcomeSignals): boolean {
  return (
    signals.skippedInFlight ||
    signals.notIncluded ||
    signals.waiting ||
    signals.bundleSent
  );
}

/**
 * The outcome of a run that would otherwise be a success. A bundle that may
 * still land wins; a skip in flight is `skipped` whatever other steps sent;
 * waiting is `skipped` unless another bundle step sent (its landing or miss shows).
 */
export function runOutcomeOf(
  signals: RunOutcomeSignals
): RunOutcome | undefined {
  if (signals.notIncluded) {
    return "not_landed";
  }
  if (signals.skippedInFlight || (signals.waiting && !signals.bundleSent)) {
    return "skipped";
  }
  return;
}

/**
 * The stable code a run with this outcome stores in `errorCode`; null unless it waited. An unread switch wins
 * over paused, so a run is free only when every pause came from an operator.
 */
export function runOutcomeCode(
  outcome: RunOutcome,
  signals: RunOutcomeSignals
): RunOutcomeCode | null {
  if (outcome !== "skipped" || signals.skippedInFlight || !signals.waiting) {
    return null;
  }
  if (signals.switchUnread === true) {
    return RUN_OUTCOME_CODE.switchUnread;
  }
  return signals.paused === true
    ? RUN_OUTCOME_CODE.paused
    : RUN_OUTCOME_CODE.waiting;
}

/**
 * Whether a finishing run is not billed: skipped because KeeperHub had paused bundle sends, and it sent no
 * transaction and paid no gas. A run whose other steps sent stays billable, like any run that did work.
 */
export function pausedRunIsFree(
  code: RunOutcomeCode | null | undefined,
  transactionHashes: readonly unknown[] | null | undefined,
  gasUsedWei: string | null | undefined
): boolean {
  return (
    code === RUN_OUTCOME_CODE.paused &&
    (transactionHashes?.length ?? 0) === 0 &&
    (gasUsedWei === null ||
      gasUsedWei === undefined ||
      Number(gasUsedWei) === 0)
  );
}

/**
 * The billing write for a run ending with this status: `billable: false` when KeeperHub's pause made it free
 * (pausedRunIsFree), else nothing. Finalize, the self-heal and the reconciler all write it.
 */
export function pausedRunBilling(run: {
  status: string;
  code: RunOutcomeCode | null | undefined;
  transactionHashes: readonly unknown[] | null | undefined;
  gasUsedWei: string | null | undefined;
}): { billable?: false } {
  return run.status === "skipped" &&
    pausedRunIsFree(run.code, run.transactionHashes, run.gasUsedWei)
    ? { billable: false }
    : {};
}

/**
 * The short reason a not landed or skipped run carries in `error`, so the
 * runs list says why. A skip in flight wins over waiting. A late landing that
 * settles the run clears it.
 */
export function runOutcomeReason(
  outcome: RunOutcome,
  signals: RunOutcomeSignals
): string {
  const code = runOutcomeCode(outcome, signals);
  // Same skip key and billing as a skip behind a bundle (skipReasonOf); only the words differ.
  if (outcome === "skipped" && signals.skippedPublicCopy === true) {
    return RUN_OUTCOME_REASON.skippedPublicCopy;
  }
  if (code === RUN_OUTCOME_CODE.waiting) {
    return RUN_OUTCOME_REASON.waiting;
  }
  if (code === RUN_OUTCOME_CODE.paused) {
    return RUN_OUTCOME_REASON.paused;
  }
  if (code === RUN_OUTCOME_CODE.switchUnread) {
    return RUN_OUTCOME_REASON.switchUnread;
  }
  return RUN_OUTCOME_REASON[outcome];
}

// Characters the SQL filter strips: a subset of what hasVisibleText skips,
// so the SQL stays a superset (space, tab to CR, zero-width, BOM).
const BLANK_CHARS_SQL = sql.raw(
  "U&' \\0009\\000A\\000B\\000C\\000D\\200B\\200C\\200D\\FEFF'"
);

// Constants only, as SQL literals: a bare parameter after -> is ambiguous (text or int).
const literal = (value: string): SQL => sql.raw(`'${value}'`);

type LogColumns = { nodeType: AnyColumn; outputRaw: AnyColumn };

/**
 * Each signal as a condition on one log row: this, not signalsOfStep, decides at
 * finalize. It strips fewer blanks, so it can say not landed where JS says landed.
 */
export function runOutcomeSignalSql(
  log: LogColumns
): Record<keyof RunOutcomeSignals, SQL> {
  const types = sql.join(BUNDLE_STEP_ACTION_TYPES.map(literal), sql`, `);
  const route = literal(RUN_OUTCOME_OUTPUT.routeKey);
  const reason = literal(RUN_OUTCOME_OUTPUT.notIncludedReasonKey);
  const writeContract = sql`${log.nodeType} IN (${types})`;
  const bundleRoutes = sql.join(BUNDLE_ROUTES.map(literal), sql`, `);
  return {
    skippedInFlight: sql`(${writeContract}
      AND ${log.outputRaw}->>${route} = ${literal(RUN_OUTCOME_OUTPUT.skippedInFlightRoute)})`,
    skippedPublicCopy: sql`(${writeContract}
      AND ${log.outputRaw}->>${route} = ${literal(RUN_OUTCOME_OUTPUT.skippedInFlightRoute)}
      AND coalesce(jsonb_typeof(${log.outputRaw}->'inFlightHash') = 'string', false))`,
    notIncluded: sql`(${writeContract}
      AND jsonb_typeof(${log.outputRaw}->${reason}) = 'string'
      AND btrim(${log.outputRaw}->>${reason}, ${BLANK_CHARS_SQL}) <> '')`,
    waiting: sql`(${writeContract}
      AND ${log.outputRaw}->>${route} = ${literal(RUN_OUTCOME_OUTPUT.waitingRoute)})`,
    paused: sql`(${writeContract}
      AND ${log.outputRaw}->>${route} = ${literal(RUN_OUTCOME_OUTPUT.waitingRoute)}
      AND coalesce(${log.outputRaw}->${literal(RUN_OUTCOME_OUTPUT.pausedKey)} = 'true'::jsonb, false))`,
    switchUnread: sql`(${writeContract}
      AND ${log.outputRaw}->>${route} = ${literal(RUN_OUTCOME_OUTPUT.waitingRoute)}
      AND coalesce(${log.outputRaw}->${literal(RUN_OUTCOME_OUTPUT.switchUnreadKey)} = 'true'::jsonb, false))`,
    bundleSent: sql`(${writeContract}
      AND ${log.outputRaw}->>${route} IN (${bundleRoutes}))`,
  };
}

/** Log rows that may carry a signal: a superset of the rows signalsOfStep reads one from. */
export function runOutcomeLogSql(log: LogColumns): SQL {
  const { skippedInFlight, notIncluded, waiting, bundleSent } =
    runOutcomeSignalSql(log);
  return sql`(${skippedInFlight} OR ${notIncluded} OR ${waiting} OR ${bundleSent})`;
}

/**
 * A failed bundle step whose transaction was mined while it ran (an on-time revert): a bundle
 * route, `included` true and its hash. The one guard: the route check keeps out sponsored rows,
 * which also set included and a hash.
 */
export function minedFailedStepLogSql(log: LogColumns): SQL {
  const types = sql.join(BUNDLE_STEP_ACTION_TYPES.map(literal), sql`, `);
  const bundleRoutes = sql.join(BUNDLE_ROUTES.map(literal), sql`, `);
  return sql`(${log.nodeType} IN (${types})
    AND ${log.outputRaw}->>${literal(RUN_OUTCOME_OUTPUT.routeKey)} IN (${bundleRoutes})
    AND ${log.outputRaw}->'included' = 'true'::jsonb
    AND jsonb_typeof(${log.outputRaw}->'transactionHash') = 'string')`;
}

/**
 * The output keys a run view's step outcome reads, as SQL text (no step body
 * read). Only Write Contract rows can carry them: the outer CASE keeps every
 * other row from touching (detoasting) its output.
 */
export function stepOutcomeKeysSql(log: {
  nodeType: AnyColumn;
  output: AnyColumn;
}): {
  route: SQL<string | null>;
  notIncludedReason: SQL<string | null>;
  pending: SQL<boolean | null>;
  transactionHash: SQL<string | null>;
} {
  const { nodeType, output } = log;
  const types = sql.join(BUNDLE_STEP_ACTION_TYPES.map(literal), sql`, `);
  // Only a JSON string counts, as in signalsOfStep (->> would turn a number into text).
  const stringAt = (key: string): SQL<string | null> =>
    sql<string | null>`CASE WHEN ${nodeType} IN (${types})
      THEN CASE WHEN jsonb_typeof(${output}->${literal(key)}) = 'string'
        THEN ${output}->>${literal(key)} END END`;
  return {
    route: stringAt(RUN_OUTCOME_OUTPUT.routeKey),
    notIncludedReason: stringAt(RUN_OUTCOME_OUTPUT.notIncludedReasonKey),
    // Only a JSON true, as stepOutcomeOf reads it.
    pending: sql<boolean | null>`CASE WHEN ${nodeType} IN (${types})
      THEN ${output}->${literal(RUN_OUTCOME_OUTPUT.pendingKey)} = 'true'::jsonb END`,
    // A pending row's own hash: with several passes of the step, only it is matched.
    transactionHash: stringAt("transactionHash"),
  };
}
