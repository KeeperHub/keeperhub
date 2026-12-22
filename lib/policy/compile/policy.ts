import type { Capability } from "../capabilities";
import { POLICY_SCHEMA_VERSION, PolicyEffect } from "../constants";
import type {
  CompiledPolicy,
  CompiledStatement,
  OrganizationPolicy,
  PolicyCompileError,
  PolicyDocument,
} from "../types";
import type { Ctx } from "./context";
import { fail } from "./context";
import { compileManagedScope, compileStatement } from "./statement";

export type CompileInput = Pick<
  OrganizationPolicy,
  "id" | "enabled" | "document"
> & { enforcement?: PolicyDocument["enforcement"] };

export type CompileOutcome =
  | { ok: true; compiled: CompiledPolicy; warnings: readonly string[] }
  | { ok: false; errors: readonly PolicyCompileError[] };

export function compilePolicy(input: CompileInput): CompileOutcome {
  const ctx: Ctx = { policyId: input.id, errors: [] };
  const document = input.document;

  if (document.schemaVersion !== POLICY_SCHEMA_VERSION) {
    fail(
      ctx,
      `Unsupported schema version "${document.schemaVersion}". This build understands "${POLICY_SCHEMA_VERSION}".`
    );
  }
  if (!document.manages || document.manages.length === 0) {
    fail(
      ctx,
      "A policy with an empty managed scope governs nothing. Name what it claims authority over."
    );
  }

  const acknowledge = document.acknowledgeSelfReferential === true;

  const scope = compileManagedScope(ctx, document);
  const statements: CompiledStatement[] = [];
  const seen = new Set<string>();

  for (const statement of document.statements ?? []) {
    if (seen.has(statement.sid)) {
      fail(ctx, `Duplicate statement id "${statement.sid}".`, statement.sid);
      continue;
    }
    seen.add(statement.sid);
    const compiled = compileStatement(ctx, statement, acknowledge);
    if (compiled) {
      statements.push(compiled);
    }
  }

  if (ctx.errors.length > 0) {
    return { ok: false, errors: ctx.errors };
  }

  return {
    ok: true,
    compiled: {
      policyId: input.id,
      name: document.name,
      enforcement: input.enforcement ?? document.enforcement,
      managedCapabilities: scope.capabilities,
      managedResourcePatterns: scope.resourcePatterns,
      statements,
    },
    warnings: findUncoveredCapabilities(scope.capabilities, statements),
  };
}

/**
 * Capabilities the policy claims but never allows.
 *
 * Inside a managed scope the default is deny, so a claimed capability with no
 * allow is permanently refused. That is legitimate ("claim borrowing, permit
 * none of it") and it is also exactly how a workflow gets bricked by accident,
 * so it is surfaced rather than left silent.
 */
function findUncoveredCapabilities(
  managed: readonly Capability[],
  statements: readonly CompiledStatement[]
): string[] {
  const allowed = new Set<Capability>();
  for (const statement of statements) {
    if (statement.effect === PolicyEffect.ALLOW) {
      for (const c of statement.capabilities) {
        allowed.add(c);
      }
    }
  }
  const uncovered = managed.filter((c) => !allowed.has(c));
  if (uncovered.length === 0) {
    return [];
  }
  return [
    `This policy claims ${uncovered.length} capability${uncovered.length === 1 ? "" : " values"} that no allow statement covers, so they are denied: ${uncovered.join(", ")}. That is intended for a prohibition, and is the usual cause of a workflow that stops unexpectedly.`,
  ];
}

/** True when a compiled policy claims authority over a capability. */
export function policyManages(
  policy: CompiledPolicy,
  capability: Capability
): boolean {
  return policy.managedCapabilities.includes(capability);
}
