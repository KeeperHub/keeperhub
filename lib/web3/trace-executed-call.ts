/**
 * Shared helper that resolves the normalized executed call for a just-sent
 * transaction, on the endpoint serving the route now.
 *
 * Web3 write actions (write-contract, approve-token, transfer-token, ...) all
 * face the same problem: a gas-sponsored send routes through a relayer/wrapper,
 * so the on-chain transaction's top-level `to`/calldata no longer describe the
 * action that ran. This helper traces the transaction and decodes the actual
 * call against the target contract's ABI, so every action can attach a
 * consistent "what executed" view regardless of sponsorship.
 *
 * It is intentionally best-effort: when tracing is unavailable (RPC without
 * `debug_traceTransaction`, or no matching call found) it resolves to
 * `undefined` so callers degrade gracefully instead of failing the action.
 * It never retries or fails over: an endpoint without tracing is healthy, and
 * moving the route to its fallback for a decode would send the organization's
 * later calls there too.
 */
import "server-only";

import { ethers } from "ethers";
import type { RpcProviderManager } from "@/lib/rpc/providers";
import {
  type ExecutedCall,
  resolveExecutedCall,
  type TraceProvider,
} from "@/lib/web3/trace-decode";

export type TraceExecutedCallOptions = {
  /** Address whose call we want to recover (the action's target contract). */
  target: string;
  /** ABI used to decode the call (array or JSON string). */
  abi: unknown;
  /** Restrict to a specific function name. */
  functionName?: string;
  /** Positional argument filter; "" entries are wildcards. */
  filterArgs?: string[] | null;
};

function buildInterface(abi: unknown): ethers.Interface | null {
  try {
    return new ethers.Interface(abi as ethers.InterfaceAbi);
  } catch {
    return null;
  }
}

export async function traceExecutedCall(
  rpcManager: RpcProviderManager,
  txHash: string,
  options: TraceExecutedCallOptions
): Promise<ExecutedCall | undefined> {
  const iface = buildInterface(options.abi);
  if (!iface) {
    return;
  }

  try {
    const executed = await rpcManager.executeOnActive((provider) =>
      resolveExecutedCall(provider as unknown as TraceProvider, txHash, {
        target: options.target,
        iface,
        functionName: options.functionName,
        filterArgs: options.filterArgs ?? null,
      })
    );
    return executed ?? undefined;
  } catch {
    return;
  }
}
