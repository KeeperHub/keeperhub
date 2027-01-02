import "server-only";

import { PlatformRpcPurpose, platformScope, rpc } from "@/lib/rpc/engine";
import type { RpcProviderManager } from "@/lib/rpc/providers";

/** KeeperHub's endpoints for a chain: the sweeps run for every organization. */
export async function sendCheckManager(
  chainId: number
): Promise<RpcProviderManager> {
  const client = await rpc.evm(
    platformScope(PlatformRpcPurpose.SEND_CHECK),
    chainId
  );
  return client.manager;
}
