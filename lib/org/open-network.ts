import "server-only";

import {
  type EvmRpcClient,
  PlatformRpcPurpose,
  platformScope,
  type RpcRoute,
  rpc,
  type SolanaRpcClient,
} from "@/lib/rpc/engine";
import { RpcProviderManager } from "@/lib/rpc/providers";
import { SolanaProviderManager } from "@/lib/rpc/providers/solana";
import { SOLANA_GENESIS_HASHES } from "@/lib/rpc/solana-chains";
import { withTimeout } from "@/lib/utils/with-timeout";

const SCOPE = platformScope(PlatformRpcPurpose.ORGANIZATION_DELETE);
// Nobody watches the connection of a switched-off network, so do not wait long.
const TIMEOUT_MS = 10_000;

export type EvmManager = EvmRpcClient["manager"];
type SolanaManager = SolanaRpcClient["manager"];

type Network = { chainId: number; switchedOff: boolean };
export type Opened<Manager> = {
  manager: Manager;
  /** One saved connection did not say what it serves, so it is not asked. */
  silent: boolean;
};
type Endpoints = { primaryRpcUrl: string; fallbackRpcUrl?: string };

/**
 * A manager over the saved connections that serve this network now, and no
 * other: a dead one may come back, and one for another network looks empty.
 * Built new each time, so no earlier failover decides which one is asked.
 */
async function openChecked<Manager>(
  { primary, fallback }: RpcRoute,
  build: (endpoints: Endpoints) => Manager,
  isRight: (manager: Manager) => Promise<boolean>
): Promise<Opened<Manager>> {
  const urls = [primary, fallback].flatMap((one) =>
    one ? [one.url.reveal()] : []
  );
  const checks = await Promise.allSettled(
    urls.map((primaryRpcUrl) =>
      withTimeout(isRight(build({ primaryRpcUrl })), TIMEOUT_MS)
    )
  );
  const [primaryRpcUrl, fallbackRpcUrl] = urls.filter((_, index) => {
    const check = checks[index];
    return check.status === "fulfilled" && check.value;
  });
  if (!primaryRpcUrl) {
    throw new Error("No saved connection serves this network");
  }
  return {
    manager: build({ primaryRpcUrl, fallbackRpcUrl }),
    silent: checks.some(({ status }) => status === "rejected"),
  };
}

/** KeeperHub's own connection, also to a network that is switched off. */
export async function openEvm({
  chainId,
  switchedOff,
}: Network): Promise<Opened<EvmManager>> {
  if (!switchedOff) {
    const { manager } = await rpc.evm(SCOPE, chainId);
    return { manager, silent: false };
  }
  const route = await rpc.route(SCOPE, chainId, { includeSwitchedOff: true });
  return openChecked(
    route,
    (endpoints) =>
      new RpcProviderManager({
        config: {
          ...endpoints,
          chainId,
          chainName: route.chain.name,
          maxRetries: 1,
          timeoutMs: TIMEOUT_MS,
        },
      }),
    async (manager) =>
      Number(await manager.getProvider().send("eth_chainId", [])) === chainId
  );
}

export async function openSolana({
  chainId,
  switchedOff,
}: Network): Promise<Opened<SolanaManager>> {
  if (!switchedOff) {
    const { manager } = await rpc.solana(SCOPE, chainId);
    return { manager, silent: false };
  }
  const route = await rpc.route(SCOPE, chainId, { includeSwitchedOff: true });
  return openChecked(
    route,
    (endpoints) =>
      new SolanaProviderManager({
        config: {
          ...endpoints,
          chainName: route.chain.name,
          maxRetries: 1,
          timeoutMs: TIMEOUT_MS,
        },
      }),
    async (manager) =>
      (await manager.getConnection().getGenesisHash()) ===
      SOLANA_GENESIS_HASHES[chainId]
  );
}
