import { clockFacts } from "../clock-facts";
import { type FactProvenance, FactState } from "../constants";
import { readListFact } from "../fact-resolution";
import { principalFacts } from "../principal-facts";
import type { Fact, PolicyFacts, Principal } from "../types";

export function factValue<T>(fact: Fact<T> | undefined): {
  state: FactState;
  value?: T;
  provenance?: FactProvenance;
} {
  if (!fact) {
    return { state: FactState.ABSENT };
  }
  if (fact.state === FactState.KNOWN) {
    return {
      state: FactState.KNOWN,
      value: fact.value,
      provenance: fact.provenance,
    };
  }
  return { state: fact.state };
}

/**
 * Map a condition key onto the fact it reads.
 *
 * Facts about the actor are derived from the principal rather than looked up on
 * `facts`, so a caller can neither forget to supply them nor supply a different
 * actor from the one the request is being evaluated for.
 */
export function readFact(
  facts: PolicyFacts,
  key: string,
  principal?: Principal
): Fact<unknown> | undefined {
  const derived = principalFacts(principal)[key] ?? clockFacts()[key];
  if (derived) {
    return derived;
  }
  const list = readListFact(facts, key);
  if (list) {
    return list;
  }
  return (facts as unknown as Record<string, Fact<unknown>>)[key];
}
