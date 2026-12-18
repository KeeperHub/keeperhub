import type { PolicyEffect } from "@/lib/policy/constants";
import type { PolicyConditionMap, PolicyLimit } from "@/lib/policy/types";
import type { StatementTarget } from "../control-plane";
import type { SelectorCatalogEntry } from "../types";

export type StatementDraft = {
  sid: string;
  effect: PolicyEffect;
  /** Which plane this rule governs. Defaults to an onchain call. */
  target?: StatementTarget;
  /** Control-plane capabilities chosen for a non-onchain target. */
  controlCapabilities?: readonly string[];
  /** A single resource id, or empty for every resource of that kind. */
  controlResourceId?: string;
  /** Projects the rule is limited to. Empty means every project. */
  projectIds?: readonly string[];
  /** Tags the rule is limited to. Empty means every tag. */
  tagIds?: readonly string[];
  /** Roles the rule applies to. Empty means every role. */
  actorRoles?: readonly string[];
  /** Specific people the rule applies to. Empty means everyone. */
  actorIds?: readonly string[];
  chainId: number | null;
  address: string;
  /** Selectors chosen in the picker. Empty means the whole contract. */
  selectors: readonly string[];
  /** Catalog entries for the chosen selectors, for capability derivation. */
  entries: readonly SelectorCatalogEntry[];
  /** Asset identifiers the statement is limited to. Empty means any. */
  assets?: readonly string[];
  /** Counterparty identifiers the statement names. Empty means any. */
  counterparties?: readonly string[];
  /** Whether those counterparties are the only ones allowed, or the excluded ones. */
  counterpartyScope?: "any" | "only" | "except";
  /** Whether the selectors are the functions covered, or the ones carved out. */
  selectorScope?: "these" | "except";
  condition?: PolicyConditionMap;
  limit?: readonly PolicyLimit[];
};

/**
 * The `none` sentinel a null selector produces means empty calldata, not any
 * function. A contract-wide rule that used it would claim only bare native
 * transfers and leave every real call unmanaged, so these builders write the
 * function segment explicitly instead.
 */

/** The plain values the builder form holds for one statement. */
export type ParsedStatement = {
  sid: string;
  effect: PolicyEffect;
  target: StatementTarget;
  controlCapabilities: string[];
  controlResourceId: string;
  projectIds: string[];
  tagIds: string[];
  actorRoles: string[];
  actorIds: string[];
  chainId: number | null;
  address: string;
  selectors: string[];
  assets: string[];
  counterparties: string[];
  counterpartyScope: "any" | "only" | "except";
  selectorScope: "these" | "except";
  /** Ceiling per action, as a decimal string. Empty when unset. */
  maxUsd: string;
  /** Rolling daily ceiling, as a decimal string. Empty when unset. */
  dailyUsd: string;
};

/** Why a stored statement cannot be shown in the builder. */
export type UnrepresentableReason = {
  sid: string;
  reason: string;
};
