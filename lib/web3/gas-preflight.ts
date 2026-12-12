import "server-only";

import { type ethers, formatEther, formatUnits } from "ethers";
import {
  describeNativeShortfall,
  getNativeSymbol,
} from "@/lib/execute/native-balance";
import { cachedRead } from "@/lib/redis-cache";
import { gasPriceKey, nativeBalanceKey } from "@/lib/redis-keys";
import type { getRpcProvider } from "@/lib/rpc/provider-factory";
import { SIGNER_MODE, type SignerMode } from "@/lib/safe/signer-resolver";
import {
  blockMadeAfter,
  checkDeadline,
  readWei,
  readWithin,
} from "@/lib/web3/newer-block";

/**
 * Affordability preflight for the direct-signing write paths, run *before* the
 * per-wallet nonce lock is acquired.
 *
 * A wallet that cannot pay must not join the lock queue. It would hold the lock
 * through a full RPC failover round and then fail at broadcast, while every
 * other execution for the same wallet and chain waits behind it. Answering the
 * question first turns that into an immediate, actionable user error.
 *
 * Distinct from the value-only check in `lib/execute/native-balance`: this one
 * asks whether the holder can cover gas at all, which is the case a
 * `write-contract` call with no payable value never otherwise checks.
 */

type RpcManager = Awaited<ReturnType<typeof getRpcProvider>>;

/**
 * Cheapest possible EVM transaction. No call can cost less, so a holder below
 * `value + this floor` provably cannot pay and rejecting it is never a false
 * positive. Deliberately not the call's real gas estimate: that needs a built
 * transaction, and over-estimating here would reject affordable work.
 */
const MIN_TX_GAS_UNITS = BigInt(21_000);

/**
 * Long enough to collapse a burst on one wallet into a few chain reads, short
 * enough that funding the wallet takes effect promptly.
 */
const CACHE_TTL_SECONDS = 10;

export type GasPreflightResult =
  | { affordable: true }
  | { affordable: false; message: string };

/** The address gas is actually drawn from: the Safe in safe modes, else the EOA. */
export function resolveFundingHolder(
  signerMode: SignerMode,
  walletAddress: string
): string {
  return signerMode.kind === SIGNER_MODE.SAFE_ROLE ||
    signerMode.kind === SIGNER_MODE.SAFE
    ? signerMode.safeAddress
    : walletAddress;
}

/** Read-through cache for a wei-denominated chain value. */
function cachedWeiValue(
  key: string,
  read: () => Promise<bigint>
): Promise<bigint> {
  return cachedRead({
    key,
    ttlSeconds: CACHE_TTL_SECONDS,
    decode: BigInt,
    encode: String,
    read,
  });
}

/** The holder's native balance, cached briefly. */
function readNativeBalance(
  rpcManager: RpcManager,
  chainId: number,
  holderAddress: string
): Promise<bigint> {
  return cachedWeiValue(nativeBalanceKey(chainId, holderAddress), () =>
    rpcManager.executeWithFailover(
      (p) => p.getBalance(holderAddress),
      "preflight"
    )
  );
}

/**
 * Whether `holderAddress` can cover `valueWei` plus the minimum gas any
 * transaction costs on `chainId`.
 *
 * Fails open on any RPC or lookup error: this is an optimisation ahead of the
 * real send, not an authorisation gate, so a provider blip must not become a
 * user-facing rejection.
 */
export async function preflightGasBalance(input: {
  rpcManager: RpcManager;
  chainId: number;
  holderAddress: string;
  valueWei?: bigint;
}): Promise<GasPreflightResult> {
  const { rpcManager, chainId, holderAddress } = input;
  const valueWei = input.valueWei ?? BigInt(0);

  let balance: bigint;
  let gasPrice: bigint;
  try {
    balance = await readNativeBalance(rpcManager, chainId, holderAddress);
    gasPrice = await cachedWeiValue(gasPriceKey(chainId), async () => {
      const fees: ethers.FeeData = await rpcManager.executeWithFailover(
        (p) => p.getFeeData(),
        "preflight"
      );
      return fees.maxFeePerGas ?? fees.gasPrice ?? BigInt(0);
    });
  } catch {
    return { affordable: true };
  }

  const required = valueWei + MIN_TX_GAS_UNITS * gasPrice;
  if (balance >= required) {
    return { affordable: true };
  }

  const shortfall = describeNativeShortfall({
    symbol: await getNativeSymbol(chainId),
    balance,
    required,
    holder: holderAddress,
  });

  return { affordable: false, message: shortfall.message };
}

/** What the chain checks before it runs a send: gas at the max fee, plus value. */
type GasCover = {
  chainId: number;
  holder: string;
  gasLimit: bigint;
  maxFeePerGas: bigint;
  valueWei: bigint;
  /** Fields worth lowering, so the message suggests only those. */
  authorSet: { gasLimit: boolean; maxFee: boolean; priorityFee: boolean };
};

type GasCoverCheck = { ok: true } | { ok: false; message: string };

const COVERED = { ok: true } as const;

function lowerHint(authorSet: GasCover["authorSet"]): string {
  const fields: string[] = [];
  if (authorSet.maxFee) {
    fields.push("Max Fee");
  }
  if (authorSet.priorityFee) {
    fields.push("Priority Fee");
  }
  if (authorSet.gasLimit) {
    fields.push("Gas Limit");
  }
  return fields.length > 0 ? `, or lower ${fields.join(" or ")}` : "";
}

function gasCoverMessage(
  cover: GasCover,
  balance: bigint,
  symbol: string
): string {
  const { gasLimit, maxFeePerGas, valueWei, holder } = cover;
  const required = gasLimit * maxFeePerGas + valueWei;
  const sent =
    valueWei > BigInt(0)
      ? `, plus ${formatEther(valueWei)} ${symbol} sent`
      : "";
  // No fee field helps when the value alone is more than the wallet holds.
  const hint = valueWei < balance ? lowerHint(cover.authorSet) : "";
  // Starts as the node's own refusal does, so it classifies and alerts as one.
  return (
    "Insufficient funds for gas: the network accepts this send only from a " +
    `wallet that can cover its maximum cost, ${formatEther(required)} ${symbol} ` +
    `(gas limit ${gasLimit} at max fee ${formatUnits(maxFeePerGas, "gwei")} gwei${sent}), ` +
    `and the wallet holds ${formatEther(balance)} ${symbol}. ` +
    `Fund ${holder} with at least ${formatEther(required - balance)} ${symbol} on this chain (more if fees rise)` +
    `${hint}, and retry.`
  );
}

/** The holder's balance at `blockTag`, uncached, or null when unread. */
function liveBalance(
  rpcManager: RpcManager,
  holder: string,
  deadline: number,
  blockTag?: number
): Promise<bigint | null> {
  return readWithin(
    readWei(() =>
      rpcManager.executeWithFailover(
        (p) => p.getBalance(holder, blockTag),
        "preflight"
      )
    ),
    deadline
  );
}

/**
 * Before a self-paid send is signed: the chain refuses a wallet holding less
 * than gas limit x max fee + value. A short balance is read live, then again
 * on a block made after the check began, as the RPC may not yet see a
 * previous step's send. Within 30 s; any failure or timeout passes.
 */
export async function checkGasCover(
  rpcManager: RpcManager,
  cover: GasCover
): Promise<GasCoverCheck> {
  const startedAt = Date.now();
  const deadline = checkDeadline();
  try {
    const { chainId, holder } = cover;
    const required = cover.gasLimit * cover.maxFeePerGas + cover.valueWei;
    const cached = await readWithin(
      readWei(() => readNativeBalance(rpcManager, chainId, holder)),
      deadline
    );
    if (cached === null || cached >= required) {
      return COVERED;
    }
    const live = await liveBalance(rpcManager, holder, deadline);
    if (live === null || live >= required) {
      return COVERED;
    }
    const block = await blockMadeAfter(rpcManager, startedAt, deadline);
    if (block === null) {
      return COVERED;
    }
    const balance = await liveBalance(rpcManager, holder, deadline, block);
    if (balance === null || balance >= required) {
      return COVERED;
    }
    // A late symbol keeps the refusal, worded as getNativeSymbol's own fallback.
    const symbol =
      (await readWithin(getNativeSymbol(chainId), deadline)) ?? "native";
    return { ok: false, message: gasCoverMessage(cover, balance, symbol) };
  } catch {
    return COVERED;
  }
}
