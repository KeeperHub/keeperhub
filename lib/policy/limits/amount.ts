import { FactState, PolicyLimitMetric } from "../constants";
import type { PolicyFacts, PolicyLimit } from "../types";

export function knownValue<T>(fact: {
  state: string;
  value?: unknown;
}): T | null {
  return fact.state === FactState.KNOWN ? ((fact.value as T) ?? null) : null;
}

/**
 * What one limit counts for this action.
 *
 * Null when the action carries nothing that limit measures: a dollar limit on
 * an action with no readable value charges nothing rather than charging zero,
 * because zero would silently pass a cap the action should have been checked
 * against. A null is refused by the caller rather than skipped: a ceiling the
 * policy states is a ceiling, and an amount nobody could establish is a reason
 * to stop rather than a reason to proceed unmeasured.
 */
export function amountFor(
  limit: PolicyLimit,
  facts: PolicyFacts
): string | null {
  if (limit.metric === PolicyLimitMetric.COUNT) {
    return "1";
  }
  if (limit.metric === PolicyLimitMetric.USD) {
    return knownValue<string>(facts.usdValue);
  }
  // A token limit counts the named asset's own units.
  const assets = knownValue<{ address?: string; amount?: string }[]>(
    facts.assets
  );
  // Both sides are lowered before comparing. The address on the fact arrives in
  // whatever case the chain or the ABI produced, usually checksummed, so
  // lowering only the policy's side meant a checksummed address never matched:
  // the amount came back null and the caller skipped the limit entirely, which
  // is the silent pass this function exists to avoid. `includes` stays so the
  // limit can name the asset by its identifier as well as by a bare address.
  const wanted = limit.asset?.toLowerCase();
  const match = assets?.find((asset) => {
    const address = asset.address?.toLowerCase();
    return Boolean(
      address && wanted && (wanted === address || wanted.includes(address))
    );
  });
  return match?.amount ?? null;
}
