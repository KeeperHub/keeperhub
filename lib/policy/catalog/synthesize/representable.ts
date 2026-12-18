import { PolicyConditionKey } from "@/lib/policy/constants";
import type { PolicyLimit, PolicyStatement } from "@/lib/policy/types";
import type { UnrepresentableReason } from "./types";

/**
 * The only condition keys the builder can edit.
 *
 * A statement carrying anything else must not open in the builder: the form
 * would not show it, and saving would drop it. Naming the key and falling back
 * to the source editor is the difference between a limitation and data loss.
 */
export const BUILDER_CONDITION_KEYS: readonly string[] = [
  PolicyConditionKey.ASSET,
  PolicyConditionKey.COUNTERPARTY,
  PolicyConditionKey.USD_VALUE,
  PolicyConditionKey.PROJECT_ID,
  PolicyConditionKey.WORKFLOW_TAG,
  PolicyConditionKey.ACTOR_ROLE,
  PolicyConditionKey.ACTOR_ID,
  PolicyConditionKey.SELECTOR,
];

/** The only limit shape the builder can edit: a rolling daily dollar cap. */
export function isBuilderLimit(limit: PolicyLimit): boolean {
  return (
    limit.metric === "usd" &&
    limit.window === "1d" &&
    limit.scope === "organization"
  );
}

/**
 * Check whether a stored statement can be rendered by the builder.
 *
 * Returns null when it can. The builder never refuses to open a policy: an
 * unrepresentable statement sends the author to the source editor with this
 * reason named, rather than with a generic failure.
 */
export function unrepresentable(
  statement: PolicyStatement
): UnrepresentableReason | null {
  // An empty resource list is not a problem to report. An offchain rule names
  // no resource by design, and an onchain rule whose contract has not been
  // chosen yet is simply unfinished: refusing it here wiped every half-built
  // rule the moment the author looked at the text view.
  const resources = statement.resource ?? [];

  const contracts = new Set(
    resources.map((resource) => resource.split("/fn/")[0])
  );
  if (contracts.size > 1) {
    return {
      sid: statement.sid,
      reason:
        "it spans more than one contract, and the builder shows one contract per statement",
    };
  }

  if (statement.counterparty?.length) {
    return {
      sid: statement.sid,
      reason: "it constrains counterparties, which the builder cannot yet edit",
    };
  }

  if (statement.postcondition) {
    return {
      sid: statement.sid,
      reason: "it carries a postcondition, which the builder cannot yet edit",
    };
  }

  const foreignKeys = Object.keys(statement.condition ?? {}).filter(
    (key) => !BUILDER_CONDITION_KEYS.includes(key)
  );
  if (foreignKeys.length > 0) {
    return {
      sid: statement.sid,
      reason: `it uses ${foreignKeys.join(", ")}, which the builder cannot yet edit`,
    };
  }

  const foreignLimits = (statement.limit ?? []).filter(
    (limit) => !isBuilderLimit(limit)
  );
  if (foreignLimits.length > 0) {
    return {
      sid: statement.sid,
      reason:
        "it carries a limit the builder cannot edit, which only handles a rolling daily dollar cap",
    };
  }

  return null;
}
