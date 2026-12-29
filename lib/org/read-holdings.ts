import "server-only";

import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { eq, isNull, or } from "drizzle-orm";
import { type ethers, isError } from "ethers";
import { db } from "@/lib/db";
import {
  type Chain,
  chains,
  organizationTokens,
  organizationWallets,
  safeWallets,
  supportedTokens,
} from "@/lib/db/schema";
import { ErrorCategory, logSystemWarn } from "@/lib/logging";
import type { Holding } from "@/lib/org/delete-money-rules";
import { PlatformRpcPurpose, platformScope, rpc } from "@/lib/rpc/engine";
import {
  isNativeMirror,
  isTempoChain,
} from "@/lib/wallet/build-withdrawable-assets";
import {
  encodeBalanceOfCall,
  parseHexQuantity,
  type TokenAccount,
} from "@/lib/wallet/raw-balances";
import { extraNetworkFee } from "@/lib/web3/drain-amount";
import { getGasStrategy } from "@/lib/web3/gas-strategy";

const SCOPE = platformScope(PlatformRpcPurpose.ORGANIZATION_DELETE);
const NATIVE_DECIMALS = { evm: 18, solana: 9 } as const;
const SOLANA_FEE = 0.000_005;
// What a transfer of the coin or of a token uses, roughly.
const COIN_GAS = BigInt(21_000);
const TOKEN_GAS = BigInt(65_000);
// What the main wallet is asked to cover, on the high side.
const RESERVED_GAS = { token: 90_000, safe: 150_000, deploy: 300_000 } as const;
// One slow or refused group is asked again alone, not the whole network.
const READS_PER_GROUP = 25;
const MAX_ADDED_TOKENS = 100;
const WORD_HEX_LENGTH = 66;
// What nodes say when the contract itself refuses, with or without data.
const REFUSED_BY_CONTRACT = /revert|invalid opcode|out of gas/i;
const REVERT_CODE = 3;
// Dollar coins on Solana, by mint: no list of ours has them.
const SOLANA_STABLECOINS: Readonly<Record<string, string>> = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "USDC",
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "USDT",
};

type Place = {
  address: string;
  kind: "wallet" | "inactive-wallet" | "safe";
  /** A Safe that must be deployed before anything can leave it. */
  undeployed?: boolean;
};

export type FoundHolding = Holding & {
  place: Place;
  symbol: string;
  onOurList: boolean;
  isStablecoin: boolean;
};

type Reserve = { token: number; safe: number; deploy: number };

export type NetworkHoldings = {
  chainId: number;
  name: string;
  symbol: string;
  /** Read all the same, because the organization used it. */
  switchedOff: boolean;
  /** What a withdrawal costs now, in the coin (dollars on Tempo). */
  fees: { coin: number; token: number };
  /**
   * What the main wallet must hold for one withdrawal to be sent, in the coin:
   * the highest possible fee. Null when it cannot be read.
   */
  reserve: Reserve | null;
  /** Only what is not zero. */
  holdings: FoundHolding[];
};

type Holdings = {
  networks: NetworkHoldings[];
  /** Networks where a balance could not be read. */
  unreadable: { chainId: number; name: string }[];
  /** Names of switched-off networks they show no use of; nothing was read. */
  switchedOff: string[];
  /** Networks with more added tokens than are read. */
  tooManyTokens: string[];
};

type Token = {
  tokenAddress: string;
  symbol: string;
  decimals: number;
  onOurList: boolean;
  isStablecoin: boolean;
};

const ether = (wei: bigint): number => Number(wei) / 1e18;

/** What withdrawing costs now. */
async function evmFees(
  provider: ethers.JsonRpcProvider,
  chainId: number
): Promise<NetworkHoldings["fees"]> {
  const { maxFeePerGas, gasPrice } = await provider.getFeeData();
  const price = maxFeePerGas ?? gasPrice ?? BigInt(0);
  const [coinExtra, tokenExtra] = await Promise.all([
    extraNetworkFee(provider, chainId, COIN_GAS),
    extraNetworkFee(provider, chainId, TOKEN_GAS),
  ]);
  return {
    coin: ether(COIN_GAS * price + coinExtra),
    token: ether(TOKEN_GAS * price + tokenExtra),
  };
}

type EvmManager = Awaited<ReturnType<typeof rpc.evm>>["manager"];

/** The same limits as a real withdrawal: a node refuses a wallet with less. */
async function evmReserve(
  manager: EvmManager,
  chainId: number
): Promise<Reserve> {
  const strategy = getGasStrategy();
  const reserveFor = async (gas: number): Promise<number> => {
    const { gasLimit, maxFeePerGas } = await strategy.getGasConfig(
      manager.getProvider(),
      BigInt(gas),
      chainId,
      undefined,
      undefined,
      manager
    );
    const extra = await manager.executeWithFailover((provider) =>
      extraNetworkFee(provider, chainId, gasLimit)
    );
    return ether(gasLimit * maxFeePerGas + extra);
  };
  const [token, safe, deploy] = await Promise.all([
    reserveFor(RESERVED_GAS.token),
    reserveFor(RESERVED_GAS.safe),
    reserveFor(RESERVED_GAS.deploy),
  ]);
  return { token, safe, deploy };
}

function logUnread(what: string, chainId: number, error: unknown): void {
  logSystemWarn(
    ErrorCategory.NETWORK_RPC,
    `[Delete organization] Could not read ${what}`,
    error,
    { chain_id: String(chainId) }
  );
}

/**
 * Whether the contract refused, not the node. Any error answer to a call
 * becomes a CALL_EXCEPTION, also "too many requests".
 */
function refusedByContract(error: unknown): boolean {
  if (!isError(error, "CALL_EXCEPTION")) {
    return false;
  }
  const answer = error.info?.error as
    | { code?: number; message?: string }
    | undefined;
  return (
    Boolean(error.data) ||
    answer?.code === REVERT_CODE ||
    REFUSED_BY_CONTRACT.test(answer?.message ?? "")
  );
}

function balanceOf(value: unknown): bigint {
  const amount = parseHexQuantity(value);
  if (amount === undefined) {
    throw new Error("Unreadable balance");
  }
  return amount;
}

async function tokenBalance(
  provider: ethers.JsonRpcProvider,
  token: Token,
  owner: string
): Promise<bigint> {
  try {
    const answer = await provider.call({
      to: token.tokenAddress,
      data: encodeBalanceOfCall(owner),
    });
    // One number; anything after it is not part of the balance.
    return balanceOf(answer.slice(0, WORD_HEX_LENGTH));
  } catch (error) {
    // They added a contract that is no token: nothing of it can be moved.
    if (!token.onOurList && refusedByContract(error)) {
      return BigInt(0);
    }
    throw error;
  }
}

async function readEvm(
  chain: Chain,
  places: Place[],
  tokens: Token[]
): Promise<NetworkHoldings> {
  const { chainId } = chain;
  const { manager } = await rpc.evm(SCOPE, chainId, {
    includeSwitchedOff: true,
  });
  const readsCoin = !isTempoChain(chainId);
  const jobs = places.flatMap(
    (
      place
    ): ((provider: ethers.JsonRpcProvider) => Promise<FoundHolding>)[] => [
      ...(readsCoin
        ? [
            async (provider: ethers.JsonRpcProvider) => ({
              chainId,
              place,
              raw: await provider.getBalance(place.address),
              decimals: NATIVE_DECIMALS.evm,
              symbol: chain.symbol,
              onOurList: true,
              isStablecoin: false,
            }),
          ]
        : []),
      ...tokens.map((token) => async (provider: ethers.JsonRpcProvider) => ({
        chainId,
        place,
        ...token,
        raw: await tokenBalance(provider, token, place.address),
      })),
    ]
  );
  const holdings: FoundHolding[] = [];
  for (let start = 0; start < jobs.length; start += READS_PER_GROUP) {
    const group = jobs.slice(start, start + READS_PER_GROUP);
    const read = await manager.executeWithFailover((provider) =>
      Promise.all(group.map((job) => job(provider)))
    );
    holdings.push(...read.filter(({ raw }) => raw > BigInt(0)));
  }
  const base = {
    chainId,
    name: chain.name,
    symbol: chain.symbol,
    switchedOff: !chain.isEnabled,
    holdings,
  };
  if (holdings.length === 0) {
    return { ...base, fees: { coin: 0, token: 0 }, reserve: null };
  }
  const [fees, reserve] = await Promise.all([
    // Unknown counts as 0, so more blocks.
    manager
      .executeWithFailover((provider) => evmFees(provider, chainId))
      .catch((error) => {
        logUnread("fees", chainId, error);
        return { coin: 0, token: 0 };
      }),
    evmReserve(manager, chainId).catch((error) => {
      logUnread("the highest fee", chainId, error);
      return null;
    }),
  ]);
  return { ...base, fees, reserve };
}

type ParsedAmount = { mint: string; amount: string; decimals: number };

function solanaAmount(entry: TokenAccount): ParsedAmount {
  const info = entry.account?.data?.parsed?.info as
    | { mint?: string; tokenAmount?: { amount?: string; decimals?: number } }
    | undefined;
  const { amount, decimals } = info?.tokenAmount ?? {};
  if (!info?.mint || amount === undefined || decimals === undefined) {
    throw new Error("Unreadable token account");
  }
  return { mint: info.mint, amount, decimals };
}

async function readSolana(
  chain: Chain,
  places: Place[]
): Promise<NetworkHoldings> {
  const { chainId } = chain;
  const { manager } = await rpc.solana(SCOPE, chainId, {
    includeSwitchedOff: true,
  });
  const holdings = await manager.executeWithFailover(async (connection) => {
    const perPlace = await Promise.all(
      places.map(async (place): Promise<FoundHolding[]> => {
        const owner = new PublicKey(place.address);
        const [lamports, ...accounts] = await Promise.all([
          connection.getBalance(owner),
          ...[TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].map((programId) =>
            connection.getParsedTokenAccountsByOwner(owner, { programId })
          ),
        ]);
        const base = { chainId, place, onOurList: false, isStablecoin: false };
        // One token can sit in several accounts of the same wallet.
        const byMint = new Map<string, { raw: bigint; decimals: number }>();
        for (const entry of accounts.flatMap(({ value }) => value)) {
          const { mint, amount, decimals } = solanaAmount(
            entry as TokenAccount
          );
          const raw = (byMint.get(mint)?.raw ?? BigInt(0)) + BigInt(amount);
          byMint.set(mint, { raw, decimals });
        }
        return [
          {
            ...base,
            raw: BigInt(lamports),
            decimals: NATIVE_DECIMALS.solana,
            symbol: chain.symbol,
          },
          ...[...byMint].map(([mint, { raw, decimals }]) => ({
            ...base,
            raw,
            decimals,
            tokenAddress: mint,
            symbol: SOLANA_STABLECOINS[mint] ?? mint,
            onOurList: mint in SOLANA_STABLECOINS,
            isStablecoin: mint in SOLANA_STABLECOINS,
          })),
        ];
      })
    );
    return perPlace.flat();
  });
  return {
    chainId,
    name: chain.name,
    symbol: chain.symbol,
    switchedOff: !chain.isEnabled,
    fees: { coin: SOLANA_FEE, token: SOLANA_FEE },
    reserve: null,
    holdings: holdings.filter(({ raw }) => raw > BigInt(0)),
  };
}

/** The tokens to look for on each network: ours, and the ones they added. */
async function tokensByChain(organizationId: string): Promise<{
  tokens: Map<number, Token[]>;
  /** Networks where they added a token themselves. */
  addedOn: Set<number>;
  overLimit: Set<number>;
}> {
  const [ours, theirs] = await Promise.all([
    db.select().from(supportedTokens),
    db
      .select()
      .from(organizationTokens)
      .where(eq(organizationTokens.organizationId, organizationId)),
  ]);
  const byChain = new Map<number, Map<string, Token>>();
  const add = (chainId: number, token: Token): void => {
    const known = byChain.get(chainId) ?? new Map<string, Token>();
    byChain.set(chainId, known);
    const address = token.tokenAddress.toLowerCase();
    // The coin under another address is counted once, as the coin.
    if (!(known.has(address) || isNativeMirror(chainId, address))) {
      known.set(address, { ...token, tokenAddress: address });
    }
  };
  for (const row of ours) {
    add(row.chainId, {
      tokenAddress: row.tokenAddress,
      symbol: row.symbol,
      decimals: row.decimals,
      onOurList: true,
      isStablecoin: row.isStablecoin,
    });
  }
  const overLimit = new Set<number>();
  const added = new Map<number, number>();
  for (const row of theirs) {
    const count = (added.get(row.chainId) ?? 0) + 1;
    added.set(row.chainId, count);
    if (count > MAX_ADDED_TOKENS) {
      overLimit.add(row.chainId);
      continue;
    }
    add(row.chainId, {
      tokenAddress: row.tokenAddress,
      symbol: row.symbol,
      decimals: row.decimals,
      onOurList: false,
      isStablecoin: false,
    });
  }
  return {
    tokens: new Map(
      [...byChain].map(([chainId, known]) => [chainId, [...known.values()]])
    ),
    addedOn: new Set(added.keys()),
    overLimit,
  };
}

/**
 * Reads what is left in every wallet and Safe of the organization, also in
 * wallets no longer used, through KeeperHub's own connections. Every wallet
 * exists on every EVM network, so a switched-off one is read only when they
 * used it: an added token, a Safe or an open payment there.
 */
export async function readHoldings(
  organizationId: string,
  options: { testNetworks?: boolean; paymentsOn?: number[] } = {}
): Promise<Holdings> {
  const [wallets, safes, networks, { tokens, addedOn, overLimit }] =
    await Promise.all([
      db
        .select()
        .from(organizationWallets)
        .where(eq(organizationWallets.organizationId, organizationId)),
      db
        .select()
        .from(safeWallets)
        .where(eq(safeWallets.organizationId, organizationId)),
      db
        .select()
        .from(chains)
        .where(
          // Not marked either way is read too: skipping would hide money.
          options.testNetworks
            ? undefined
            : or(eq(chains.isTestnet, false), isNull(chains.isTestnet))
        ),
      tokensByChain(organizationId),
    ]);

  const kindOf = (wallet: (typeof wallets)[number]): Place["kind"] =>
    wallet.isActive ? "wallet" : "inactive-wallet";

  const reads = networks.flatMap((chain) => {
    if (chain.chainType === "solana") {
      const places = wallets.flatMap((wallet): Place[] =>
        wallet.solanaAddress
          ? [{ address: wallet.solanaAddress, kind: kindOf(wallet) }]
          : []
      );
      return places.length > 0
        ? [{ chain, read: () => readSolana(chain, places) }]
        : [];
    }
    const places: Place[] = [
      ...wallets.map((wallet) => ({
        address: wallet.walletAddress,
        kind: kindOf(wallet),
      })),
      ...safes
        .filter((safe) => safe.chainId === chain.chainId)
        .map((safe) => ({
          address: safe.safeAddress,
          kind: "safe" as const,
          undeployed: safe.status !== "deployed",
        })),
    ];
    return places.length > 0
      ? [
          {
            chain,
            read: () => readEvm(chain, places, tokens.get(chain.chainId) ?? []),
          },
        ]
      : [];
  });

  const used = new Set([
    ...addedOn,
    ...safes.map(({ chainId }) => chainId),
    ...(options.paymentsOn ?? []),
  ]);
  const isRead = (chain: Chain): boolean =>
    chain.isEnabled === true || used.has(chain.chainId);
  const readable = reads.filter(({ chain }) => isRead(chain));
  const results = await Promise.allSettled(readable.map(({ read }) => read()));
  const found: Holdings = {
    networks: [],
    unreadable: [],
    switchedOff: reads
      .filter(({ chain }) => !isRead(chain))
      .map(({ chain }) => chain.name),
    tooManyTokens: readable.flatMap(({ chain }) =>
      overLimit.has(chain.chainId) ? [chain.name] : []
    ),
  };
  for (const [index, result] of results.entries()) {
    const { chain } = readable[index];
    if (result.status === "fulfilled") {
      found.networks.push(result.value);
    } else {
      logUnread("balances", chain.chainId, result.reason);
      found.unreadable.push({ chainId: chain.chainId, name: chain.name });
    }
  }
  return found;
}
