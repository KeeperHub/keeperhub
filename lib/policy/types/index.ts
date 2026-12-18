/**
 * Shared policy interfaces. Types only, no runtime values apart from the
 * condition-group keys, so this is safe to import from client components,
 * `"use step"` plugin files, edge middleware and the standalone executor alike.
 */

export type {
  CompiledPolicy,
  CompiledPolicySet,
  CompiledStatement,
  PolicyCompileError,
  PolicyCompileResult,
} from "./compiled";
export type {
  ConditionGroupKey,
  PolicyCondition,
  PolicyConditionMap,
  PolicyConditionOperand,
} from "./conditions";
export { CONDITION_GROUP } from "./conditions";
export type {
  MatchedStatement,
  PolicyDecision,
  PolicyEvaluation,
  PolicyGuardAllowed,
  PolicyGuardBlocked,
  PolicyGuardResult,
  PolicyRequest,
  PolicyReservation,
} from "./decision";
export type {
  OrganizationPolicy,
  PolicyDocument,
  PolicyLimit,
  PolicyPostcondition,
  PolicyStatement,
} from "./document";
export type {
  AssetFact,
  CounterpartyFact,
  CounterpartyRole,
  Fact,
  PolicyFacts,
  PolicySignal,
  PolicySignalBundle,
} from "./facts";
export type { Principal, PrincipalOrganizationId } from "./principal";
