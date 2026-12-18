import { parseArn } from "../arn";
import { type Capability, expandCapabilityPattern } from "../capabilities";
import { PolicyEffect } from "../constants";
import type {
  CompiledStatement,
  PolicyDocument,
  PolicyStatement,
} from "../types";
import {
  checkConditions,
  checkLimits,
  checkResources,
  rejectAbstract,
} from "./checks";
import type { Ctx } from "./context";
import { fail } from "./context";
import { expandCapabilities } from "./expand";
import { isSelfReferential } from "./self-referential";
import { EFFECTS } from "./vocabulary";

export function compileStatement(
  ctx: Ctx,
  statement: PolicyStatement,
  acknowledgeSelfReferential: boolean
): CompiledStatement | null {
  if (!statement.sid) {
    fail(
      ctx,
      "A statement has no sid. Decisions reference it, so it is required."
    );
    return null;
  }
  if (!EFFECTS.has(statement.effect)) {
    fail(ctx, `Unknown effect "${statement.effect}".`, statement.sid);
    return null;
  }

  const capabilities = expandCapabilities(
    ctx,
    statement.capability ?? [],
    statement.sid
  );
  if (capabilities.length === 0) {
    fail(
      ctx,
      `Statement "${statement.sid}" names no capability, so it can never match.`,
      statement.sid
    );
  }

  if (statement.effect === PolicyEffect.ALLOW && !acknowledgeSelfReferential) {
    const escalating = capabilities.filter(isSelfReferential);
    if (escalating.length > 0) {
      fail(
        ctx,
        `Statement "${statement.sid}" grants authority over the policy system itself (${escalating.join(", ")}). Set "acknowledgeSelfReferential": true on the document to confirm this is intended.`,
        statement.sid
      );
    }
  }

  checkConditions(ctx, statement);
  checkLimits(ctx, statement);
  checkResources(ctx, statement.resource ?? [], statement.sid);
  checkResources(ctx, statement.counterparty ?? [], statement.sid);

  return {
    sid: statement.sid,
    policyId: ctx.policyId,
    effect: statement.effect,
    capabilities,
    resourcePatterns: statement.resource ?? [],
    counterpartyPatterns: statement.counterparty ?? [],
    condition: statement.condition ?? {},
    limits: statement.limit ?? [],
    postcondition: statement.postcondition ?? {},
  };
}

/**
 * The managed scope: what this policy claims authority over.
 *
 * A capability inside the scope with no allow covering it is denied, which is
 * the allowlist behaviour. That is correct and it is also the single most
 * likely authoring mistake, so it is reported as a warning the editor can show
 * rather than left to be discovered when a workflow breaks.
 */
export function compileManagedScope(
  ctx: Ctx,
  document: PolicyDocument
): { capabilities: Capability[]; resourcePatterns: string[] } {
  const capabilities = new Set<Capability>();
  const resourcePatterns: string[] = [];

  for (const entry of document.manages) {
    const asResource = parseArn(entry);
    if (asResource.ok) {
      rejectAbstract(ctx, entry, asResource.arn);
      resourcePatterns.push(asResource.arn.value);
      continue;
    }
    const expanded = expandCapabilityPattern(entry);
    if (expanded.length === 0) {
      fail(
        ctx,
        `Managed scope "${entry}" matches no capability and is not a valid resource identifier.`
      );
      continue;
    }
    for (const c of expanded) {
      capabilities.add(c);
    }
  }

  return { capabilities: [...capabilities], resourcePatterns };
}
