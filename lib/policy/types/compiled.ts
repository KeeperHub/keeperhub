import type { Capability } from "../capabilities";
import type { PolicyEffect, PolicyEnforcementMode } from "../constants";
import type { PolicyConditionMap } from "./conditions";
import type { PolicyLimit, PolicyPostcondition } from "./document";

/**
 * A statement with its patterns parsed and its ontology references expanded.
 * Compilation is where the two soundness invariants are enforced, so an invalid
 * document fails when it is saved rather than when it fails to protect
 * something.
 */
export type CompiledStatement = {
  sid: string;
  policyId: string;
  effect: PolicyEffect;
  capabilities: readonly Capability[];
  resourcePatterns: readonly string[];
  counterpartyPatterns: readonly string[];
  condition: PolicyConditionMap;
  limits: readonly PolicyLimit[];
  postcondition: PolicyPostcondition;
};

export type CompiledPolicy = {
  policyId: string;
  name: string;
  enforcement: PolicyEnforcementMode;
  managedCapabilities: readonly Capability[];
  managedResourcePatterns: readonly string[];
  statements: readonly CompiledStatement[];
};

export type CompiledPolicySet = {
  organizationId: string;
  /** Pinned for the lifetime of a run so a mid-flight edit cannot split it. */
  version: string;
  policies: readonly CompiledPolicy[];
  compiledAt: number;
};

export type PolicyCompileError = {
  policyId?: string;
  sid?: string;
  message: string;
};

export type PolicyCompileResult =
  | { ok: true; compiled: CompiledPolicy }
  | { ok: false; errors: readonly PolicyCompileError[] };

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------
