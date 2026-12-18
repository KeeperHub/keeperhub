import { buildAssetArn, buildContractCallArn } from "../arn";
import { Capability } from "../capabilities";
import { FactProvenance, FactState } from "../constants";
import type { Fact, PolicyFacts } from "../types";
import { capabilityForAction } from "./action-capability";
import { httpFacts, nativeAmountWei, readCounterparties } from "./readers";
import { fromConfig, str, UNKNOWN } from "./values";

export type ExtractInput = {
  actionType: string;
  config: Record<string, unknown>;
  chainId?: number;
  /** Derived from the ABI at dispatch when available. */
  selector?: string;
  triggerType?: string;
  workflowId?: string;
};

/**
 * Build the fact set for one node.
 *
 * Anything that cannot be determined stays UNKNOWN rather than being guessed,
 * because an allow will not match on unknown and a deny will. Guessing here
 * would quietly move the fail-closed line.
 */
export function extractFacts(input: ExtractInput): PolicyFacts {
  const capability =
    capabilityForAction(input.actionType) ?? Capability.CONTRACT_WRITE;
  const { config } = input;

  const contractAddress =
    str(config, "contractAddress") ?? str(config, "programId");
  const tokenAddress = str(config, "tokenAddress") ?? str(config, "mint");
  const recipient =
    str(config, "recipientAddress") ?? str(config, "spenderAddress");

  let resource: Fact<string> = UNKNOWN;
  if (input.chainId !== undefined && contractAddress) {
    resource = {
      state: FactState.KNOWN,
      value: buildContractCallArn({
        chainId: input.chainId,
        contractAddress,
        selector: input.selector ?? null,
      }),
      provenance: FactProvenance.WORKFLOW_DERIVED,
    };
  } else if (input.chainId !== undefined && tokenAddress) {
    resource = {
      state: FactState.KNOWN,
      value: buildAssetArn({
        chainId: input.chainId,
        tokenAddress,
      }),
      provenance: FactProvenance.WORKFLOW_DERIVED,
    };
  }

  const amount = str(config, "amount") ?? str(config, "ethValue");
  // "max" on an approval is the unbounded case, and it is worth naming rather
  // than letting it read as an ordinary amount.
  const unbounded =
    capability === Capability.ASSET_APPROVE && amount?.toLowerCase() === "max";

  const nativeWei = nativeAmountWei(capability, config);
  const counterparties = readCounterparties(config);

  return {
    capability,
    resource,
    chainId:
      input.chainId === undefined
        ? UNKNOWN
        : {
            state: FactState.KNOWN,
            value: input.chainId,
            provenance: FactProvenance.AUTHORITATIVE,
          },
    contractAddress: fromConfig(contractAddress?.toLowerCase()),
    selector: input.selector
      ? {
          state: FactState.KNOWN,
          value: input.selector,
          provenance: FactProvenance.AUTHORITATIVE,
        }
      : UNKNOWN,
    protocolSlug: fromConfig(input.actionType.split("/")[0]),
    // A rule naming an asset or a counterparty is the commonest kind there is,
    // so leaving these unread made those rules refuse every action rather than
    // govern it.
    assets: tokenAddress
      ? {
          state: FactState.KNOWN,
          value: [{ address: tokenAddress.toLowerCase(), amount }],
          provenance: FactProvenance.WORKFLOW_DERIVED,
        }
      : UNKNOWN,
    counterparties:
      counterparties.length > 0
        ? {
            state: FactState.KNOWN,
            value: counterparties,
            provenance: FactProvenance.WORKFLOW_DERIVED,
          }
        : UNKNOWN,
    // The native amount needs no oracle: it is the value field on the node.
    // Reading it here is what lets a rule cap a transfer in the chain's own
    // currency without any price being involved.
    nativeValueWei: nativeWei
      ? {
          state: FactState.KNOWN,
          value: nativeWei,
          provenance: FactProvenance.WORKFLOW_DERIVED,
        }
      : UNKNOWN,
    // Pricing needs an oracle read, which does not belong in a pure extractor.
    // Leaving it unknown means a USD limit refuses rather than passes, which is
    // the correct direction until the pricing step is wired in.
    usdValue: UNKNOWN,
    unbounded:
      unbounded === undefined
        ? UNKNOWN
        : {
            state: FactState.KNOWN,
            value: unbounded,
            provenance: FactProvenance.WORKFLOW_DERIVED,
          },
    gasPriceGwei: fromConfig(
      str(config, "gasPriceGwei") ?? str(config, "maxFeePerGas")
    ),
    gasLimit: fromConfig(str(config, "gasLimit")),
    signerMode: fromConfig(str(config, "web3Connection")),
    triggerType: input.triggerType
      ? {
          state: FactState.KNOWN,
          value: input.triggerType,
          provenance: FactProvenance.AUTHORITATIVE,
        }
      : UNKNOWN,
    workflowId: input.workflowId
      ? {
          state: FactState.KNOWN,
          value: input.workflowId,
          provenance: FactProvenance.AUTHORITATIVE,
        }
      : UNKNOWN,
    workflowTags: UNKNOWN,
    projectId: UNKNOWN,
    sourceIp: UNKNOWN,
    ...httpFacts(config),
    resourceId: fromConfig(recipient?.toLowerCase()),
  };
}
