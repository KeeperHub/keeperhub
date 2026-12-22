import "server-only";
import "@/protocols";

import { ethers } from "ethers";
import {
  type WriteContractCoreInput,
  type WriteContractResult,
  writeContractCore,
} from "@/plugins/web3/steps/write-contract-core";
import { resolveAbi } from "@/lib/abi/cache";
import {
  isSolidityArrayType,
  normalizeProtocolArrayValue,
} from "@/lib/protocol-array-value";
import { type AbiItem, findAbiFunction } from "@/lib/abi/utils";
import { withStepValueCap } from "@/lib/execute/value-ledger";
import { checkProtocolInputGuards } from "@/lib/protocol-input-guards";
import { checkProtocolOnchainGuards } from "@/lib/protocol-input-guards-onchain";
import { ErrorCategory, logUserError } from "@/lib/logging";
import { getProtocol, resolveContractAddress } from "@/lib/protocol-registry";
import { linkStepContext } from "@/lib/org-wallets/step-wallet-record";
import { RPC_SELECTION_CONFIG_KEY } from "@/lib/rpc/engine";
import { type StepInput, withStepLogging } from "@/lib/workflow/executor/step-handler";
import { applyEncodeTransformsNamed } from "@/lib/protocol-encode-transforms";
import {
  findProtocolAction,
  resolvePayableEther,
} from "@/lib/execute/protocol-eth-value";
import {
  PAYER_PLACEHOLDER,
  payerParamOf,
  refuseSuppliedPayer,
} from "@/lib/execute/protocol-payer";
import {
  type ProtocolMeta,
  resolveProtocolMeta,
} from "./resolve-protocol-meta";
import { rpcScopeFromStep } from "@/lib/rpc/engine";

type ProtocolWriteInput = StepInput & {
  network: string;
  contractAddress?: string;
  gasLimitMultiplier?: string;
  // Per-node "Sponsor gas" toggle. Forwarded to writeContractCore.
  sponsorGas?: boolean;
  // "Send as" and its legacy flag, both forwarded to writeContractCore.
  sendMode?: string;
  usePrivateMempool?: unknown;
  strict?: boolean;
  _protocolMeta?: string;
  _actionType?: string;
  [key: string]: unknown;
};

const UNISWAP_PAYABLE_SWAP_FUNCTIONS: ReadonlySet<string> = new Set([
  "exactInputSingle",
  "exactOutputSingle",
]);

type PreflightResult =
  | { ok: true }
  | { ok: false; error: string };

/** The run's ids only, still recording the signing wallet on this step's log. */
function narrowedContext(
  context: NonNullable<StepInput["_context"]>
): { executionId?: string; workflowId?: string } {
  const narrowed = {
    executionId: context.executionId,
    workflowId: context.workflowId,
  };
  linkStepContext(narrowed, context);
  return narrowed;
}

function resolveEthValue(
  rawEthValue: unknown,
  abi: string,
  functionName: string,
  protocolSlug: string
): string | undefined {
  if (typeof rawEthValue !== "string" || rawEthValue.trim() === "") {
    return undefined;
  }
  const trimmed = rawEthValue.trim();

  let parsedAbi: unknown;
  try {
    parsedAbi = JSON.parse(abi);
  } catch {
    return trimmed;
  }
  if (!Array.isArray(parsedAbi)) {
    return trimmed;
  }

  // Drop ethValue when the resolved function is positively non-payable. Form
  // state can retain stale ethValue from a previous payable configuration
  // when the user reconfigures the action to a non-payable target (e.g. a
  // WETH.deposit action reconfigured into Compound.supply). Letting the
  // value through would either revert on-chain with an opaque "function is
  // not payable" or, worse, get masked by RPC simulation. If the function is
  // missing from the ABI or its mutability is unknown, pass the value
  // through and let writeContractCore's existing payable/not-found errors
  // surface.
  const fn = findAbiFunction(parsedAbi as AbiItem[], functionName);
  if (fn?.stateMutability && fn.stateMutability !== "payable") {
    logUserError(
      ErrorCategory.CONFIGURATION,
      `[Protocol Write] Dropped ethValue for non-payable function '${functionName}' (was '${trimmed}')`,
      undefined,
      {
        plugin_name: "protocol",
        action_name: "protocol-write",
        protocol_slug: protocolSlug,
        function_name: functionName,
        state_mutability: fn.stateMutability,
      }
    );
    return undefined;
  }
  return trimmed;
}

// KEEP-408: Uniswap swap functions are `payable` so SwapRouter02 can wrap
// msg.value into WETH internally - but only when tokenIn IS the chain's WETH
// address. Setting ETH Value with any other tokenIn strands the ETH in the
// router (the contract has no way to refund it without an explicit refundETH
// in a multicall, which we don't expose). Catch this before the tx is sent.
//
// Runs before ABI resolution: it only needs `network`, raw `ethValue`, and
// raw `tokenIn`, so a misconfigured swap fails fast without paying for an
// Etherscan ABI fetch on the user-specified-address path.
//
// Note the seam: this is the one ethValue consumer that reads the field
// *before* applyEthValueTransform, so it sees the user's raw units. That is
// harmless today - it only asks "is this zero" and compares tokenIn - and
// both answers survive a wei-to-ether conversion, since a value is zero in
// either unit or neither. It stops being harmless the moment this preflight
// grows a threshold or an amount comparison. If that happens, move it after
// the transform rather than teaching it about units.
function checkUniswapNativeEthPreflight(
  input: ProtocolWriteInput,
  meta: ProtocolMeta
): PreflightResult {
  const isUniswapSwap =
    meta.protocolSlug === "uniswap" &&
    UNISWAP_PAYABLE_SWAP_FUNCTIONS.has(meta.functionName);
  if (!isUniswapSwap) {
    return { ok: true };
  }

  const rawEthValue = input.ethValue;
  if (typeof rawEthValue !== "string" || rawEthValue.trim() === "") {
    return { ok: true };
  }

  // Use parseEther for the zero check rather than a regex: the regex would
  // false-positive on inputs like "00", ".0", or "0.0e0" by treating them as
  // non-zero, even though the downstream parseEther sees them as zero (or
  // throws). Letting parseEther decide makes the preflight semantics match
  // what actually reaches the contract.
  let parsedEthValue: bigint;
  try {
    parsedEthValue = ethers.parseEther(rawEthValue.trim());
  } catch {
    // Malformed value - let writeContractCore's existing parseEther guard
    // produce the canonical "Invalid payable value" error rather than
    // shadowing it with a misleading WETH-address error.
    return { ok: true };
  }
  if (parsedEthValue === BigInt(0)) {
    return { ok: true };
  }

  const wrapped = getProtocol("wrapped");
  const wethAddress = wrapped?.contracts.weth?.addresses[input.network];
  if (!wethAddress) {
    return {
      ok: false,
      error: `ETH Value is set but the WETH address for chain "${input.network}" is not registered. Cannot verify that this swap accepts native ETH; remove ETH Value or add WETH for this chain in protocols/wrapped.ts.`,
    };
  }

  const tokenIn = input.tokenIn;
  if (typeof tokenIn !== "string" || tokenIn.trim() === "") {
    return {
      ok: false,
      error:
        "ETH Value is set but Input Token Address is missing. To swap native ETH, set Input Token to the WETH address for this chain.",
    };
  }

  if (tokenIn.trim().toLowerCase() !== wethAddress.toLowerCase()) {
    return {
      ok: false,
      error: `ETH Value is set but Input Token (${tokenIn}) is not the WETH address for chain "${input.network}" (${wethAddress}). To swap native ETH, set Input Token to the WETH address; otherwise the ETH would be stranded in SwapRouter02.`,
    };
  }

  return { ok: true };
}

// Both the args builder and the ethValue transform pass resolve the action
// through findProtocolAction in lib/execute/protocol-eth-value.ts, the one
// lookup rule every entrance shares, so the two paths cannot drift.
function buildFunctionArgs(
  input: ProtocolWriteInput,
  meta: ProtocolMeta
): string | undefined {
  const protocolAction = findProtocolAction(meta);
  if (!protocolAction || protocolAction.inputs.length === 0) {
    return undefined;
  }

  const rawInputs = protocolAction.inputs.map((inp) => {
    if (inp.payer) {
      // A payer argument is never caller-supplied: writeContractCore
      // overwrites the placeholder with the paying address after it
      // resolves the signer.
      return { name: inp.name, value: PAYER_PLACEHOLDER };
    }
    const raw = input[inp.name];
    if (raw === undefined || raw === "") {
      return {
        name: inp.name,
        value: isSolidityArrayType(inp.type)
          ? normalizeProtocolArrayValue(String(inp.default ?? ""), inp.type)
          : (inp.default ?? ""),
      };
    }
    // Array inputs normalise; everything else keeps the coercion the ABI encoder expects.
    const value = isSolidityArrayType(inp.type)
      ? normalizeProtocolArrayValue(raw, inp.type)
      : typeof raw === "object"
        ? JSON.stringify(raw)
        : String(raw);
    return { name: inp.name, value };
  });

  const actionSlug = protocolAction.slug;
  const transformed = applyEncodeTransformsNamed(
    meta.protocolSlug,
    actionSlug,
    rawInputs
  );

  const args = transformed.map((t) => t.value);
  return JSON.stringify(args);
}

// The ETH Value field is a virtual input resolved on its own path, so the
// per-input transform pass inside buildFunctionArgs never sees it. The
// transform registered under "ethValue" is applied by applyEthValueTransform
// (lib/execute/protocol-eth-value.ts, shared with the direct-execute routes)
// before resolveEthValue, so the converted value reaches both consumers: the
// core write and the org daily-value cap. It fails closed on an unresolvable
// action; the reasoning is documented on the helper.

export async function protocolWriteStep(
  input: ProtocolWriteInput
): Promise<WriteContractResult> {
  "use step";

  return await withStepLogging(input, async () => {
    // 1. Resolve protocol metadata from config or action type
    const meta = resolveProtocolMeta(input);
    if (!meta) {
      return {
        success: false,
        error:
          "Invalid _protocolMeta: failed to parse JSON and could not derive from action type",
      };
    }

    // 2. Look up protocol definition from runtime registry
    const protocol = getProtocol(meta.protocolSlug);
    if (!protocol) {
      return {
        success: false,
        error: `Unknown protocol: ${meta.protocolSlug}`,
      };
    }

    // 3. Resolve contract for the selected network
    const contract = protocol.contracts[meta.contractKey];
    if (!contract) {
      return {
        success: false,
        error: `Unknown contract key "${meta.contractKey}" in protocol "${meta.protocolSlug}"`,
      };
    }

    const contractAddress = resolveContractAddress(
      contract,
      input.network,
      input.contractAddress
    );
    if (!contractAddress) {
      return {
        success: false,
        error: contract.userSpecifiedAddress
          ? `Missing contract address for "${meta.contractKey}" in protocol "${meta.protocolSlug}"`
          : `Protocol "${meta.protocolSlug}" contract "${meta.contractKey}" is not deployed on network "${input.network}"`,
      };
    }

    // Run cheap protocol-specific preflights before any network I/O so a
    // misconfigured action fails fast (no Etherscan ABI fetch, no RPC).
    const preflight = checkUniswapNativeEthPreflight(input, meta);
    if (!preflight.ok) {
      return { success: false, error: preflight.error };
    }

    // Value-level guards the ABI cannot express (a shape-valid address that
    // redirects funds). Shared with the direct-execute route so both paths
    // refuse the same values.
    const guard = checkProtocolInputGuards(
      meta.protocolSlug,
      meta.functionName,
      input as Record<string, unknown>,
      { network: input.network }
    );
    if (!guard.ok) {
      return { success: false, error: guard.error };
    }

    // 4. Resolve ABI (from definition or auto-fetch from explorer)
    let resolvedAbi: string;
    try {
      const abiResult = await resolveAbi({
        contractAddress,
        network: input.network,
        abi: contract.abi,
        rpcScope: rpcScopeFromStep(input),
      });
      resolvedAbi = abiResult.abi;
    } catch (error) {
      return {
        success: false,
        error: `Failed to resolve ABI for contract "${meta.contractKey}" in protocol "${meta.protocolSlug}": ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    // A payer argument (the OFT send's refundAddress) is assigned by the
    // core write to the resolved paying address, so a caller-supplied
    // value is refused rather than silently overwritten.
    const protocolAction = findProtocolAction(meta);
    const refusedPayer = refuseSuppliedPayer(protocolAction, input);
    if (refusedPayer) {
      return { success: false, error: refusedPayer.error };
    }

    // Guards that need a round trip run here, after ABI resolution, so the
    // cheap ones above fail first and cost nothing.
    const onchainGuard = await checkProtocolOnchainGuards({
      protocolSlug: meta.protocolSlug,
      functionName: meta.functionName,
      inputs: input as Record<string, unknown>,
      network: input.network,
      organizationId: input._context?.organizationId,
      executionId: input._context?.executionId,
      [RPC_SELECTION_CONFIG_KEY]: (input as Record<string, unknown>)[
        RPC_SELECTION_CONFIG_KEY
      ],
    });
    if (!onchainGuard.ok) {
      return { success: false, error: onchainGuard.error };
    }

    // 5. Build function arguments from named inputs ordered by action definition
    const functionArgs = buildFunctionArgs(input, meta);

    // 6. Delegate to writeContractCore
    const payableValue = resolvePayableEther(input, meta);
    if (!payableValue.ok) {
      return { success: false, error: payableValue.error };
    }
    const ethValue = resolveEthValue(
      payableValue.value,
      resolvedAbi,
      meta.functionName,
      meta.protocolSlug
    );

    const rpcSelection = input[RPC_SELECTION_CONFIG_KEY];
    const coreInput: WriteContractCoreInput = {
      contractAddress,
      network: input.network,
      abi: resolvedAbi,
      abiFunction: meta.functionName,
      functionArgs,
      ethValue,
      payerParam: payerParamOf(protocolAction),
      gasLimitMultiplier: input.gasLimitMultiplier,
      sponsorGas: input.sponsorGas,
      sendMode: input.sendMode,
      usePrivateMempool: input.usePrivateMempool,
      strict: input.strict,
      [RPC_SELECTION_CONFIG_KEY]:
        typeof rpcSelection === "string" ? rpcSelection : undefined,
      // workflowId marks a workflow run, which signs with the workflow's wallet.
      _context: input._context ? narrowedContext(input._context) : undefined,
    };

    // Charge the payable value against the org's daily cap. `ethValue` is the
    // resolved native value forwarded to writeContractCore; a non-payable /
    // absent value reserves nothing.
    return await withStepValueCap(
      {
        organizationId: input._context?.organizationId,
        stepFunction: "protocolWriteStep",
        config: { ethValue },
        executionId: input._context?.executionId,
        source: "protocol",
        valueCapReserved: input._context?.valueCapReserved,
      },
      () => writeContractCore(coreInput)
    );
  });
}

protocolWriteStep.maxRetries = 0;

export const _integrationType = "protocol";
