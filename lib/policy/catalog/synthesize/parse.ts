import type { Capability } from "@/lib/policy/capabilities";
import { isOnchainCapability } from "@/lib/policy/capabilities";
import { PolicyConditionKey } from "@/lib/policy/constants";
import type { PolicyCondition, PolicyStatement } from "@/lib/policy/types";
import { describeResource as describeArn } from "../compatibility";
import { StatementTarget, targetForCapability } from "../control-plane";
import { unrepresentable } from "./representable";
import type { ParsedStatement } from "./types";

/**
 * Reads a counterparty condition back, keeping which way round it was written.
 *
 * "only these" and "anything but these" are different rules and the form has to
 * show the one that was saved.
 */
export function readCounterparties(condition: PolicyCondition | undefined): {
  values: string[];
  scope: "any" | "only" | "except";
} {
  const excluded = condition?.notIn;
  if (Array.isArray(excluded) && excluded.length > 0) {
    return { values: [...excluded], scope: "except" };
  }
  const allowed = condition?.in;
  if (Array.isArray(allowed) && allowed.length > 0) {
    return { values: [...allowed], scope: "only" };
  }
  return { values: [], scope: "any" };
}

export function readStringList(
  condition: PolicyCondition | undefined
): string[] {
  const value = condition?.in;
  return Array.isArray(value) ? [...value] : [];
}

/** The id a control-plane identifier pins, or empty when it covers them all. */
export function readControlResourceId(resource: string | undefined): string {
  if (!resource) {
    return "";
  }
  const id = resource.split("/")[1] ?? "";
  return id === "*" || id === "**" ? "" : id;
}

export function readCeiling(condition: PolicyCondition | undefined): string {
  const value = condition?.lte;
  return typeof value === "string" || typeof value === "number"
    ? String(value)
    : "";
}

/**
 * Read a stored statement back into the form the builder edits.
 *
 * Returns null when the statement cannot be shown, which the caller turns into
 * a message naming the reason and a fall back to the source editor. Without
 * this, opening a saved policy in the builder would present an empty form and
 * overwrite the policy on save.
 */
export function fromStatement(
  statement: PolicyStatement
): ParsedStatement | null {
  if (unrepresentable(statement)) {
    return null;
  }

  const resources = statement.resource ?? [];
  const [first] = resources;

  const offchain =
    statement.capability.length > 0 &&
    statement.capability.every(
      (capability) =>
        !isOnchainCapability(capability as Capability) &&
        targetForCapability(capability) === null
    );

  const controlTarget = offchain
    ? StatementTarget.OFFCHAIN
    : statement.capability
        .map((capability) => targetForCapability(capability))
        .find((target): target is StatementTarget => target !== null);

  if (controlTarget) {
    return {
      sid: statement.sid,
      effect: statement.effect,
      target: controlTarget,
      controlCapabilities: [...statement.capability],
      controlResourceId: readControlResourceId(first),
      projectIds: readStringList(
        statement.condition?.[PolicyConditionKey.PROJECT_ID]
      ),
      tagIds: readStringList(
        statement.condition?.[PolicyConditionKey.WORKFLOW_TAG]
      ),
      actorRoles: readStringList(
        statement.condition?.[PolicyConditionKey.ACTOR_ROLE]
      ),
      actorIds: readStringList(
        statement.condition?.[PolicyConditionKey.ACTOR_ID]
      ),
      chainId: null,
      address: "",
      selectors: [],
      assets: [],
      counterparties: [],
      counterpartyScope: "any",
      selectorScope: "these",
      maxUsd: readCeiling(statement.condition?.[PolicyConditionKey.USD_VALUE]),
      dailyUsd: "",
    };
  }

  const counterparty = readCounterparties(
    statement.condition?.[PolicyConditionKey.COUNTERPARTY]
  );
  const described = describeArn(first);

  // A carve-out lives in the condition, not the resource, so the functions are
  // read back from there when one is present.
  const carved = readStringList(
    statement.condition?.[PolicyConditionKey.SELECTOR]
  );
  const selectors =
    carved.length > 0
      ? carved
      : resources
          .map((resource) => describeArn(resource).selector)
          .filter((selector): selector is string => selector !== null);

  const dailyLimit = statement.limit?.find(
    (limit) => limit.metric === "usd" && limit.window === "1d"
  );

  return {
    sid: statement.sid,
    effect: statement.effect,
    target: StatementTarget.ONCHAIN,
    controlCapabilities: [],
    controlResourceId: "",
    projectIds: [],
    tagIds: [],
    actorRoles: readStringList(
      statement.condition?.[PolicyConditionKey.ACTOR_ROLE]
    ),
    actorIds: readStringList(
      statement.condition?.[PolicyConditionKey.ACTOR_ID]
    ),
    chainId: described.chainId,
    address: described.address ?? "",
    selectors,
    assets: readStringList(statement.condition?.[PolicyConditionKey.ASSET]),
    counterparties: counterparty.values,
    counterpartyScope: counterparty.scope,
    selectorScope: carved.length > 0 ? "except" : "these",
    maxUsd: readCeiling(statement.condition?.[PolicyConditionKey.USD_VALUE]),
    dailyUsd: dailyLimit?.max ?? "",
  };
}
