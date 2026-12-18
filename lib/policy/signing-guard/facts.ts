import { buildContractCallArn } from "@/lib/policy/arn";
import type { Capability } from "@/lib/policy/capabilities";
import { FactProvenance, FactState } from "@/lib/policy/constants";
import { EMPTY_CALLDATA } from "@/lib/policy/intent-digest";
import type { Fact, PolicyFacts } from "@/lib/policy/types";

const UNKNOWN = { state: FactState.UNKNOWN } as const;

function known<T>(value: T): Fact<T> {
  return {
    state: FactState.KNOWN,
    value,
    provenance: FactProvenance.AUTHORITATIVE,
  };
}

/**
 * What the signing checkpoint can establish about a call.
 *
 * There is no ABI here, so the asset and counterparty a call names cannot be
 * decoded. They stay unknown, which makes a deny about them fire and an allow
 * about them not match.
 */
export function signingFacts(input: {
  chainId: number;
  to: string;
  selector: string;
  valueWei: string;
  capability: Capability;
}): PolicyFacts {
  const hasCalldata = input.selector !== EMPTY_CALLDATA;

  return {
    capability: input.capability,
    resource: known(
      buildContractCallArn({
        chainId: input.chainId,
        contractAddress: input.to,
        selector: hasCalldata ? input.selector : null,
      })
    ),
    chainId: known(input.chainId),
    contractAddress: known(input.to.toLowerCase()),
    selector: hasCalldata ? known(input.selector) : UNKNOWN,
    protocolSlug: UNKNOWN,
    assets: UNKNOWN,
    counterparties: UNKNOWN,
    nativeValueWei: known(input.valueWei),
    usdValue: UNKNOWN,
    unbounded: UNKNOWN,
    gasPriceGwei: UNKNOWN,
    gasLimit: UNKNOWN,
    signerMode: UNKNOWN,
    triggerType: UNKNOWN,
    workflowId: UNKNOWN,
    workflowTags: UNKNOWN,
    projectId: UNKNOWN,
    sourceIp: UNKNOWN,
    httpHost: UNKNOWN,
    httpUrl: UNKNOWN,
    httpMethod: UNKNOWN,
    resourceId: UNKNOWN,
  };
}
