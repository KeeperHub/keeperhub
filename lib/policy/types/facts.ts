import type { Capability } from "../capabilities";
import type { FactProvenance, FactState, PolicySignalKey } from "../constants";

/**
 * A single extracted fact. Provenance decides whether it may be used to grant:
 * a workflow-derived fact can only ever tighten a decision, because it can be
 * influenced by whoever controls the upstream data that produced it.
 */
export type Fact<T> =
  | { state: typeof FactState.KNOWN; value: T; provenance: FactProvenance }
  | { state: typeof FactState.ABSENT }
  | { state: typeof FactState.UNKNOWN; reason?: string };

export type AssetFact = {
  address?: string;
  symbol?: string;
  decimals?: number;
  /** Raw on-chain amount, as a decimal string to survive bigint precision. */
  amount?: string;
  /** Converted at decision time from an authoritative price source. */
  usdValue?: string;
  isStablecoin?: boolean;
};

export type CounterpartyRole = "recipient" | "spender" | "owner";

export type CounterpartyFact = {
  address: string;
  role: CounterpartyRole;
  /** Set when the address resolves to an address book entry. */
  label?: string;
};

/**
 * The structured view of a request that a decision is made from. Every field is
 * three-valued so "could not determine" is distinguishable from "does not
 * apply", which is what makes the fail-closed rule precise rather than
 * approximate.
 */
export type PolicyFacts = {
  capability: Capability;
  /** Canonical resource identifier, built by ./arn. */
  resource: Fact<string>;
  chainId: Fact<number>;
  contractAddress: Fact<string>;
  selector: Fact<string>;
  protocolSlug: Fact<string>;
  assets: Fact<readonly AssetFact[]>;
  counterparties: Fact<readonly CounterpartyFact[]>;
  nativeValueWei: Fact<string>;
  usdValue: Fact<string>;
  unbounded: Fact<boolean>;
  /** Gas ceiling the node declares, where it declares one. */
  gasPriceGwei: Fact<string>;
  gasLimit: Fact<string>;
  signerMode: Fact<string>;
  triggerType: Fact<string>;
  workflowId: Fact<string>;
  workflowTags: Fact<readonly string[]>;
  /** The project a control-plane action targets, where one applies. */
  projectId: Fact<string>;
  /** The IP the request came from, where the entry point knows it. */
  sourceIp: Fact<string>;
  /** The host, full URL and method of an outbound HTTP call. */
  httpHost: Fact<string>;
  httpUrl: Fact<string>;
  httpMethod: Fact<string>;
  /** Control-plane target, e.g. the workflow being updated. */
  resourceId: Fact<string>;
};

/**
 * A probabilistic input. Never sufficient to grant: signal-backed conditions are
 * rejected inside `allow` statements when a policy is compiled.
 */
export type PolicySignal =
  | {
      available: true;
      value: number | boolean;
      confidence: number;
      computedAt: number;
    }
  | { available: false };

export type PolicySignalBundle = Partial<Record<PolicySignalKey, PolicySignal>>;

// ---------------------------------------------------------------------------
// Policy document
