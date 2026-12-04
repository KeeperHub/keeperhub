import { rpc } from "@/lib/rpc/engine";
import type { RpcScope } from "@/lib/rpc/engine/types";
import type { RpcProviderManager } from "@/lib/rpc/providers";

/**
 * The manager for reads beside a send that carry no transaction data (token
 * decimals, symbol, balance; the trace of a mined transaction). A private
 * relay such as Flashbots Protect refuses eth_call and debug_traceTransaction,
 * so those go to the chain's public RPC on the same scope; the transaction
 * itself never does.
 */
export async function readRpcFor(
  sendRpc: RpcProviderManager,
  options: { chainId: number; scope: RpcScope }
): Promise<RpcProviderManager> {
  if (!sendRpc.hasPrivateRelayPrimary()) {
    return sendRpc;
  }
  const client = await rpc.evm(options.scope, options.chainId);
  return client.manager;
}
