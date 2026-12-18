import { ethers } from "ethers";
import { Capability } from "../capabilities";
import type { CounterpartyFact, PolicyFacts } from "../types";
import { fromConfig, str } from "./values";

/**
 * Addresses a call sends value to, with the role each plays.
 *
 * The role matters: "may approve this spender" and "may send to this recipient"
 * are different rules, and a spender read as a recipient would satisfy the
 * wrong one.
 */
export function readCounterparties(
  config: Record<string, unknown>
): CounterpartyFact[] {
  const out: CounterpartyFact[] = [];
  const recipient =
    str(config, "recipientAddress") ??
    str(config, "toAddress") ??
    str(config, "to");
  const spender = str(config, "spenderAddress") ?? str(config, "spender");
  if (recipient) {
    out.push({ address: recipient.toLowerCase(), role: "recipient" });
  }
  if (spender) {
    out.push({ address: spender.toLowerCase(), role: "spender" });
  }
  return out;
}

/**
 * What an outbound HTTP call targets.
 *
 * The host is parsed out separately because that is what a domain rule reads: a
 * rule blocking "*.internal.corp" should not have to match on a full URL, and a
 * URL that will not parse yields no host, which makes a deny about hosts fire.
 */
export function httpFacts(
  config: Record<string, unknown>
): Pick<PolicyFacts, "httpHost" | "httpUrl" | "httpMethod"> {
  const url = str(config, "url") ?? str(config, "endpoint");
  const method = str(config, "method");
  let host: string | undefined;
  if (url) {
    try {
      host = new URL(url).hostname;
    } catch {
      // An unresolved template, or a malformed address. Left unknown so a rule
      // about hosts refuses rather than reading the wrong one.
      host = undefined;
    }
  }
  return {
    httpHost: fromConfig(host),
    httpUrl: fromConfig(url),
    httpMethod: fromConfig(method?.toUpperCase()),
  };
}

/** Capabilities whose amount is denominated in the chain's own currency. */
const NATIVE_VALUE_CAPABILITIES: readonly Capability[] = [
  Capability.ASSET_TRANSFER_NATIVE,
];

/**
 * The native amount a node moves, in wei.
 *
 * Only for actions that move native value: a token transfer's `amount` is
 * denominated in that token, and reading it as wei would compare a USDC figure
 * against an ether ceiling.
 */
export function nativeAmountWei(
  capability: Capability,
  config: Record<string, unknown>
): string | null {
  const raw = str(config, "amount") ?? str(config, "ethValue");
  if (!(raw && NATIVE_VALUE_CAPABILITIES.includes(capability))) {
    return null;
  }
  try {
    return ethers.parseEther(raw).toString();
  } catch {
    // A template that has not resolved, or a malformed figure. Leaving it
    // unknown makes a limit refuse rather than read a wrong number.
    return null;
  }
}
