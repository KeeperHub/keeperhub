import { isConcreteArn, type ParsedArn, parseArn } from "../arn";
import {
  isSignalConditionKey,
  PolicyEffect,
  PolicyLimitMetric,
} from "../constants";
import type { PolicyConditionMap, PolicyStatement } from "../types";
import { CONDITION_GROUP } from "../types";
import type { Ctx } from "./context";
import { fail } from "./context";
import {
  CONDITION_KEYS,
  LIMIT_METRICS,
  LIMIT_SCOPES,
  LIMIT_WINDOWS,
  OPERATORS,
} from "./vocabulary";

/**
 * The monotonicity and provenance invariants.
 *
 * A signal is a guess, so it may tighten a decision but never produce one that
 * grants. Rejecting it at compile time makes that a property of the document
 * rather than a hope about how the document is used.
 */
export function checkConditions(ctx: Ctx, statement: PolicyStatement): void {
  if (!statement.condition) {
    return;
  }
  checkConditionMap(ctx, statement, statement.condition, 0);
}

/** How deep a condition may nest before it stops being readable by a person. */
const MAX_CONDITION_DEPTH = 5;

/**
 * One condition map, and any groups inside it.
 *
 * This recurses because the invariants have to hold everywhere, not just at the
 * top. A signal buried two levels inside an `anyOf` on an allow is the same
 * hole as one written plainly, and the only thing that would have made it
 * different is that nobody looked.
 */
function checkConditionMap(
  ctx: Ctx,
  statement: PolicyStatement,
  condition: PolicyConditionMap,
  depth: number
): void {
  if (depth > MAX_CONDITION_DEPTH) {
    fail(
      ctx,
      `Statement "${statement.sid}" nests conditions more than ${MAX_CONDITION_DEPTH} deep. A rule nobody can read is a rule nobody can check.`,
      statement.sid
    );
    return;
  }

  for (const [key, value] of Object.entries(condition)) {
    if (key === CONDITION_GROUP.ANY_OF || key === CONDITION_GROUP.ALL_OF) {
      checkConditionGroup(ctx, statement, key, value, depth);
      continue;
    }

    if (isSignalConditionKey(key)) {
      if (statement.effect === PolicyEffect.ALLOW) {
        fail(
          ctx,
          `Statement "${statement.sid}" uses the signal "${key}" in an allow. A probabilistic signal may only tighten a decision, never grant one, so it is permitted in a deny only.`,
          statement.sid
        );
      }
    } else if (!CONDITION_KEYS.has(key)) {
      fail(
        ctx,
        `Statement "${statement.sid}" uses the unknown condition "${key}". An unrecognised key would evaluate to nothing and silently fail to protect.`,
        statement.sid
      );
    }

    if (!value || typeof value !== "object") {
      fail(ctx, `Condition "${key}" has no operator.`, statement.sid);
      continue;
    }
    for (const op of Object.keys(value)) {
      if (!OPERATORS.has(op)) {
        fail(
          ctx,
          `Condition "${key}" uses the unknown operator "${op}".`,
          statement.sid
        );
      }
    }
  }
}

function checkConditionGroup(
  ctx: Ctx,
  statement: PolicyStatement,
  key: string,
  value: unknown,
  depth: number
): void {
  if (!Array.isArray(value)) {
    fail(
      ctx,
      `Statement "${statement.sid}" gives "${key}" something that is not a list of conditions.`,
      statement.sid
    );
    return;
  }
  if (value.length === 0) {
    // An empty either-or names no alternative, so nothing satisfies it and the
    // statement can never match. That is always a mistake rather than a choice.
    fail(
      ctx,
      `Statement "${statement.sid}" has an empty "${key}", so it can never match.`,
      statement.sid
    );
    return;
  }
  for (const branch of value) {
    if (!branch || typeof branch !== "object" || Array.isArray(branch)) {
      fail(
        ctx,
        `Statement "${statement.sid}" has a branch in "${key}" that is not a set of conditions.`,
        statement.sid
      );
      continue;
    }
    checkConditionMap(ctx, statement, branch as PolicyConditionMap, depth + 1);
  }
}

export function checkLimits(ctx: Ctx, statement: PolicyStatement): void {
  for (const limit of statement.limit ?? []) {
    if (!LIMIT_METRICS.has(limit.metric)) {
      fail(ctx, `Unknown limit metric "${limit.metric}".`, statement.sid);
    }
    if (!LIMIT_WINDOWS.has(limit.window)) {
      fail(ctx, `Unknown limit window "${limit.window}".`, statement.sid);
    }
    if (!LIMIT_SCOPES.has(limit.scope)) {
      fail(ctx, `Unknown limit scope "${limit.scope}".`, statement.sid);
    }
    // A token limit counts one asset's own units, so it is meaningless without
    // naming that asset, and naming one on a dollar or count limit would read
    // as a restriction the engine does not apply.
    if (limit.metric === PolicyLimitMetric.TOKEN && !limit.asset) {
      fail(
        ctx,
        `Statement "${statement.sid}" has a token limit with no asset. A limit counted in token units must name the token it counts.`,
        statement.sid
      );
    }
    if (limit.metric !== PolicyLimitMetric.TOKEN && limit.asset) {
      fail(
        ctx,
        `Statement "${statement.sid}" names an asset on a ${limit.metric} limit. Only a token limit counts a single asset.`,
        statement.sid
      );
    }
    // A limit only bounds an allow. Attaching one to a deny reads as a budget
    // for how much may be denied, which means nothing.
    if (statement.effect !== PolicyEffect.ALLOW) {
      fail(
        ctx,
        `Statement "${statement.sid}" attaches a limit to a ${statement.effect}. Limits bound what an allow permits and have no meaning on any other effect.`,
        statement.sid
      );
    }
  }
}

export function checkResources(
  ctx: Ctx,
  patterns: readonly string[],
  sid: string
): void {
  for (const pattern of patterns) {
    const parsed = parseArn(pattern);
    if (!parsed.ok) {
      fail(ctx, `Resource "${pattern}": ${parsed.error}`, sid);
      continue;
    }
    rejectAbstract(ctx, pattern, parsed.arn, sid);
  }
}

/**
 * Refuse an identifier that names an ontology class rather than onchain state.
 *
 * A decision is matched against a concrete identifier, the chain, contract and
 * selector that were actually called, so a class never matches one and a rule
 * written with one governs nothing. It compiles, the editor shows it, and the
 * action it was meant to catch comes back unmanaged.
 *
 * Expanding a class into the deployments behind it is the ontology's job and is
 * not built yet, so the rule is refused rather than stored in a form that
 * cannot bite. This is the same reason an unrecognised condition key is
 * refused: a rule that silently fails to protect is worse than one that will
 * not save.
 */
export function rejectAbstract(
  ctx: Ctx,
  pattern: string,
  arn: ParsedArn,
  sid?: string
): void {
  if (isConcreteArn(arn)) {
    return;
  }
  fail(
    ctx,
    `Resource "${pattern}" names a class rather than something onchain. A decision is matched against the chain, contract and function that were called, so this would govern nothing. Name the deployment instead, as in kh:chain/8453/contract/0x.../fn/0x....`,
    sid
  );
}
