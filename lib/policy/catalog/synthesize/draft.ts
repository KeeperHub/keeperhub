import { buildContractCallArn } from "@/lib/policy";
import { PolicyConditionKey } from "@/lib/policy/constants";
import type { PolicyConditionMap, PolicyStatement } from "@/lib/policy/types";
import { PolicyRiskClass, RISK_CLASS_CAPABILITIES } from "../constants";
import {
  buildControlManagedScope,
  buildControlResourceArn,
  StatementTarget,
} from "../control-plane";
import {
  chainWideArn,
  contractWideArn,
  deepChainScope,
  deepContractScope,
} from "./arn";
import type { StatementDraft } from "./types";

/**
 * Resource identifiers for a draft.
 *
 * One identifier per selected function, so each is concrete and checkable. No
 * selection means the rule covers the contract, which is written as an open
 * function segment rather than by enumerating every selector: enumerating would
 * silently stop covering a function added by an implementation upgrade.
 */
export function draftResources(draft: StatementDraft): string[] {
  const target = draft.target ?? StatementTarget.ONCHAIN;
  // An offchain action names no resource the identifier grammar can hold, so
  // the statement is governed by its capability alone.
  if (target === StatementTarget.OFFCHAIN) {
    return [];
  }
  if (target !== StatementTarget.ONCHAIN) {
    return [buildControlResourceArn(target, draft.controlResourceId)];
  }
  if (!draft.chainId) {
    return [];
  }
  // A chain with no contract yet still says something: any contract on that
  // chain. Emitting nothing would lose the chain the moment the document round
  // trips through the text view.
  if (draft.address.length === 0) {
    return [chainWideArn(draft.chainId)];
  }
  // Carving functions out keeps the resource contract-wide: the rule is about
  // the whole contract, with the named functions removed by a condition. Pinning
  // the resource to them would say the opposite.
  if (draft.selectors.length === 0 || draft.selectorScope === "except") {
    return [contractWideArn(draft.chainId, draft.address)];
  }
  return draft.selectors.map((selector) =>
    buildContractCallArn({
      chainId: draft.chainId as number,
      contractAddress: draft.address,
      selector,
    })
  );
}

/** The capabilities implied by the selection, deduplicated. */
export function draftCapabilities(draft: StatementDraft): string[] {
  const target = draft.target ?? StatementTarget.ONCHAIN;
  if (target !== StatementTarget.ONCHAIN) {
    return [...(draft.controlCapabilities ?? [])];
  }

  // Each selected function names its own capability, read from the contract's
  // ABI. Falling back to the risk class would say "a contract write" where the
  // catalog knows it is a lending supply, and a rule about lending would then
  // not match the very function the author picked.
  if (draft.entries.length === 0) {
    return [...RISK_CLASS_CAPABILITIES[PolicyRiskClass.UNKNOWN]];
  }

  const capabilities = new Set<string>();
  for (const entry of draft.entries) {
    capabilities.add(entry.capability);
    // The plain form as well. At decision time the semantic capability is read
    // from the same catalog, and where that cannot be reached the request
    // carries the plain one instead. Listing only the semantic form would let a
    // rule stop matching the exact function it names, silently, because a
    // lookup failed. The resource still pins which function this is about, so
    // naming both widens the verb and not the reach.
    for (const base of RISK_CLASS_CAPABILITIES[entry.riskClass]) {
      capabilities.add(base);
    }
  }
  return [...capabilities];
}

/** Turn a draft into the statement the document stores. */
export function toStatement(draft: StatementDraft): PolicyStatement {
  const condition: PolicyConditionMap = { ...draft.condition };
  if (draft.assets?.length) {
    condition[PolicyConditionKey.ASSET] = { in: [...draft.assets] };
  }
  if (draft.counterparties?.length) {
    // An exception is written as the negation it is, so the document says what
    // the form said rather than leaving the reader to infer it.
    condition[PolicyConditionKey.COUNTERPARTY] =
      draft.counterpartyScope === "except"
        ? { notIn: [...draft.counterparties] }
        : { in: [...draft.counterparties] };
  }
  if (draft.selectorScope === "except" && draft.selectors.length > 0) {
    condition[PolicyConditionKey.SELECTOR] = { notIn: [...draft.selectors] };
  }
  if (draft.projectIds?.length) {
    condition[PolicyConditionKey.PROJECT_ID] = { in: [...draft.projectIds] };
  }
  if (draft.tagIds?.length) {
    condition[PolicyConditionKey.WORKFLOW_TAG] = { in: [...draft.tagIds] };
  }
  if (draft.actorRoles?.length) {
    condition[PolicyConditionKey.ACTOR_ROLE] = { in: [...draft.actorRoles] };
  }
  if (draft.actorIds?.length) {
    condition[PolicyConditionKey.ACTOR_ID] = { in: [...draft.actorIds] };
  }

  const statement: PolicyStatement = {
    sid: draft.sid,
    effect: draft.effect,
    capability: draftCapabilities(draft),
    resource: draftResources(draft),
  };
  if (Object.keys(condition).length > 0) {
    statement.condition = condition;
  }
  if (draft.limit?.length) {
    statement.limit = draft.limit;
  }
  return statement;
}

/**
 * The scopes a set of drafts claims authority over.
 *
 * Contract-level, not selector-level, and that difference is the whole point:
 * claiming only the functions a statement allows would leave every other
 * function on the same contract unmanaged and therefore permitted. Claiming the
 * contract makes anything not allowed inside it denied, which is what an author
 * choosing "allow supply and withdraw" actually means.
 */
export function draftManagedScopes(
  drafts: readonly StatementDraft[]
): string[] {
  const scopes = new Set<string>();
  for (const draft of drafts) {
    const target = draft.target ?? StatementTarget.ONCHAIN;
    // An offchain rule claims the capabilities it names, since there is no
    // resource to claim. `manages` accepts capability patterns for exactly this.
    if (target === StatementTarget.OFFCHAIN) {
      for (const capability of draft.controlCapabilities ?? []) {
        scopes.add(capability);
      }
      continue;
    }
    if (target !== StatementTarget.ONCHAIN) {
      scopes.add(buildControlManagedScope(target));
      continue;
    }
    if (!draft.chainId) {
      continue;
    }
    scopes.add(
      draft.address.length === 0
        ? deepChainScope(draft.chainId)
        : deepContractScope(draft.chainId, draft.address)
    );
  }
  return [...scopes];
}
