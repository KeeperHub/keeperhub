import "server-only";

import {
  type Chain,
  createPublicClient,
  type PublicClient,
  type Transport,
} from "viem";

/**
 * The one way the server makes a viem client. By default viem answers a revert
 * that says "ask this web address" by requesting it, so a contract could pick
 * an address for this server to call. Same rule as createProvider for ethers.
 */
export function onChainPublicClient<
  TChain extends Chain | undefined = undefined,
>(params: {
  transport: Transport;
  chain?: TChain;
}): PublicClient<Transport, TChain> {
  return createPublicClient({ ...params, ccipRead: false }) as PublicClient<
    Transport,
    TChain
  >;
}
