import "server-only";

import {
  type EvmRpcClient,
  PlatformRpcPurpose,
  platformScope,
  type RouteRequest,
  rpc,
  type SolanaRpcClient,
} from "@/lib/rpc/engine";
import { SOLANA_GENESIS_HASHES } from "@/lib/rpc/solana-chains";
import { withTimeout } from "@/lib/utils/with-timeout";

const SCOPE = platformScope(PlatformRpcPurpose.ORGANIZATION_DELETE);
// Nobody watches the connection of a switched-off network, so do not wait long.
const TIMEOUT_MS = 10_000;
const SWITCHED_OFF: RouteRequest = {
  includeSwitchedOff: true,
  tuning: { maxRetries: 1, timeoutMs: TIMEOUT_MS },
};

export type EvmManager = EvmRpcClient["manager"];

type Network = { chainId: number; switchedOff: boolean };

/**
 * Its address may be dead or serve another network by now, which would look
 * empty. Asked directly, so that it is not reported as an outage of ours.
 */
async function checkIdentity(
  answers: Promise<unknown>[],
  isRight: (answer: unknown) => boolean
): Promise<void> {
  const results = await Promise.allSettled(
    answers.map((answer) => withTimeout(answer, TIMEOUT_MS))
  );
  const given = results.filter((result) => result.status === "fulfilled");
  if (given.length === 0 || !given.every(({ value }) => isRight(value))) {
    throw new Error("The saved connection does not serve this network");
  }
}

/** KeeperHub's own connection, also to a network that is switched off. */
export async function openEvm({
  chainId,
  switchedOff,
}: Network): Promise<EvmManager> {
  if (!switchedOff) {
    return (await rpc.evm(SCOPE, chainId)).manager;
  }
  const { manager } = await rpc.evm(SCOPE, chainId, SWITCHED_OFF);
  const providers = new Set([
    manager.getProvider(),
    manager.getFallbackProvider(),
  ]);
  await checkIdentity(
    [...providers].flatMap((one) => (one ? [one.send("eth_chainId", [])] : [])),
    (answer) => Number(answer) === chainId
  );
  return manager;
}

export async function openSolana({
  chainId,
  switchedOff,
}: Network): Promise<SolanaRpcClient["manager"]> {
  if (!switchedOff) {
    return (await rpc.solana(SCOPE, chainId)).manager;
  }
  const { manager } = await rpc.solana(SCOPE, chainId, SWITCHED_OFF);
  const connections = new Set([
    manager.getConnection(),
    manager.getFallbackConnection(),
  ]);
  await checkIdentity(
    [...connections].flatMap((one) => (one ? [one.getGenesisHash()] : [])),
    (answer) => answer === SOLANA_GENESIS_HASHES[chainId]
  );
  return manager;
}
