import { FactState } from "../constants";
import type { AssetFact, CounterpartyFact, PolicyFacts } from "../types";

/**
 * Written in place of a value the log cannot represent. A row carrying it
 * records that a value existed without recording what it was.
 */
export const UNSUMMARISED = "[unsummarised]" as const;

/**
 * The fields of an asset a policy can be written against. Anything a rule can
 * name is kept so the decision can be re-decided later; everything else goes.
 */
function summariseAsset(asset: AssetFact): Record<string, unknown> {
  return {
    address: asset.address,
    symbol: asset.symbol,
    decimals: asset.decimals,
    amount: asset.amount,
  };
}

function summariseCounterparty(
  counterparty: CounterpartyFact
): Record<string, unknown> {
  return {
    address: counterparty.address,
    role: counterparty.role,
    label: counterparty.label,
  };
}

/**
 * A URL without whatever was hanging off the end of it.
 *
 * A step's URL routinely carries a credential in the query string: a signed
 * object URL, an API key a provider accepts as a parameter, a webhook token.
 * The rule that matched is explainable from the origin and the path.
 */
function urlWithoutQuery(raw: string): string {
  try {
    const url = new URL(raw);
    return url.search || url.hash ? `${url.origin}${url.pathname}` : raw;
  } catch {
    // An unresolved template or a malformed address. It was never a URL.
    return UNSUMMARISED;
  }
}

/**
 * Reduce one known fact value to what the log stores.
 *
 * Assets and counterparties keep a structured, trimmed form rather than being
 * flattened, because they are what asset and counterparty allowlists are
 * written against: a log that discards them cannot answer "would this new rule
 * have blocked that", which is the question the log exists to answer.
 */
function summariseValue(key: string, raw: unknown): unknown {
  if (typeof raw === "string") {
    return key === "httpUrl" ? urlWithoutQuery(raw) : raw;
  }
  if (typeof raw === "number" || typeof raw === "boolean") {
    return raw;
  }
  if (!Array.isArray(raw)) {
    return UNSUMMARISED;
  }
  if (key === "assets") {
    return raw.map((item) => summariseAsset(item as AssetFact));
  }
  if (key === "counterparties") {
    return raw.map((item) => summariseCounterparty(item as CounterpartyFact));
  }
  if (raw.every((item) => typeof item === "string")) {
    return raw;
  }
  return UNSUMMARISED;
}

/**
 * Trim facts to what makes a verdict explainable and re-decidable. Full
 * calldata stays out: the log is read by anyone who can see policy, which is a
 * wider audience than the execution.
 */
export function summariseFactsForLog(
  facts: PolicyFacts
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(facts)) {
    if (key === "capability") {
      continue;
    }
    const fact = value as { state?: string; value?: unknown };
    if (fact?.state === FactState.KNOWN) {
      out[key] = summariseValue(key, fact.value);
    } else if (fact?.state) {
      out[key] = fact.state;
    }
  }
  return out;
}
