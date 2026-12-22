import "server-only";

import { ethers } from "ethers";
import { checkGasCredits } from "@/lib/billing/gas-credits";
import ERC20_ABI from "@/lib/contracts/abis/erc20.json";
import { getNativeSymbol } from "@/lib/execute/native-balance";
import { ErrorCategory, logSystemWarn } from "@/lib/logging";
import type { RpcScope } from "@/lib/rpc/engine";
import type { RpcProviderManager } from "@/lib/rpc/providers";
import { readRpcFor } from "@/lib/rpc/read-provider";
import {
  isTempoChain,
  NATIVE_MIRROR_TOKEN_ADDRESS,
} from "@/lib/wallet/build-withdrawable-assets";
import { maxFeeForTips } from "@/lib/web3/bundles/plan";
import { fixedGasLimit, MAX_FEE_WEI } from "@/lib/web3/gas-defaults";
import { getGasStrategy } from "@/lib/web3/gas-strategy";
import { checkDeadline, readWei, readWithin } from "@/lib/web3/newer-block";
import { closeShortfalls, recordShortfall } from "./alerts";
import { readableShortfall } from "./amount";
import { SPEND_ASSET, SPEND_REFUSAL, WALLET_SOURCE } from "./constants";
import { walletNamed } from "./detail-line";
import { addRunFallbackChain, findActiveWalletRow } from "./repository";
import { isWorkflowRun, type StepWalletContext } from "./run-wallet";
import { noteStepWallet } from "./step-wallet-record";
import type {
  CoveredAmount,
  ShortfallFound,
  SigningWallet,
  SpendCover,
  SpendGasSettings,
  SpendNeed,
} from "./types";

// The cheapest send there is: a wallet short of this cannot send at all.
const TRANSFER_GAS = BigInt(21_000);

type GasCost =
  | { cost: bigint }
  | { estimateFailed: true; floor: bigint | null };

/** The most a send may cost in gas, as the send itself will work it out. */
async function gasCost(
  rpcManager: RpcProviderManager,
  chainId: number,
  holder: string,
  need: SpendNeed,
  deadline: number
): Promise<GasCost | null> {
  const gas = need.gas ?? {};
  // A fixed Gas Limit is sent as set, with no estimate.
  const fixed = fixedGasLimit(gas.gasLimitOverride);
  const units =
    fixed ??
    (await readWithin(
      readWei(() =>
        rpcManager.executeWithFailover(
          (p) =>
            p.estimateGas({
              from: holder,
              to: need.to,
              data: need.dataFor?.(holder) ?? need.data,
              value: need.valueWei,
            }),
          "preflight"
        )
      ),
      deadline
    ));
  if (units === null) {
    const fees = await readWithin(
      rpcManager.executeWithFailover((p) => p.getFeeData(), "preflight"),
      deadline
    );
    const price = fees?.maxFeePerGas ?? fees?.gasPrice ?? null;
    return {
      estimateFailed: true,
      floor: price === null ? null : TRANSFER_GAS * price,
    };
  }
  const config = await readWithin(
    getGasStrategy().getGasConfig(
      rpcManager.getProvider(),
      units,
      chainId,
      gas.multiplierOverride,
      gas.gasLimitOverride,
      rpcManager,
      gas.priorityFeeOverride,
      gas.maxFeeOverride
    ),
    deadline
  );
  if (config === null) {
    return null;
  }
  if (!gas.bundle) {
    return { cost: config.gasLimit * config.maxFeePerGas };
  }
  const [tipLimit, latest] = await Promise.all([
    readWithin(getGasStrategy().priorityFeeLimit(chainId), deadline),
    readWithin(
      rpcManager.executeWithFailover((p) => p.getBlock("latest"), "preflight"),
      deadline
    ),
  ]);
  return {
    cost:
      config.gasLimit * bundleMaxFee(config, gas.bundle, gas, tipLimit, latest),
  };
}

type LatestBlock = {
  number: number;
  baseFeePerGas?: bigint | null;
  gasUsed: bigint;
  gasLimit: bigint;
} | null;

/**
 * A bundle's fee cap once its tips rise, as the send plans it: tips held to
 * the chain's limit, room for the base fee projected from the latest block
 * (either unread: left out), and the whole held to Max Fee.
 */
function bundleMaxFee(
  config: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
  bundle: NonNullable<SpendGasSettings["bundle"]>,
  gas: SpendGasSettings,
  tipLimit: bigint | null,
  latest: LatestBlock
): bigint {
  const latestNumber = latest?.number ?? 0;
  const baseFee = latest?.baseFeePerGas;
  // With Send ahead, the latest window it may wait for: the most base-fee growth.
  const firstTarget = latestNumber + (bundle.aheadBlocks ?? 0) + 1;
  const raised = maxFeeForTips({
    estimatedMaxFee: config.maxFeePerGas,
    firstTip: config.maxPriorityFeePerGas,
    increasePercent: bundle.tipIncreasePercent,
    latest: latestNumber,
    firstTarget,
    blocks: Array.from(
      { length: bundle.blocks },
      (_, index) => firstTarget + index
    ),
    tipLimit: tipLimit ?? undefined,
    parent:
      latest && baseFee !== null && baseFee !== undefined
        ? { baseFee, gasUsed: latest.gasUsed, gasLimit: latest.gasLimit }
        : null,
  });
  const ceiling = gas.maxFeeOverride ?? MAX_FEE_WEI;
  return raised < ceiling ? raised : ceiling;
}

function nativeBalance(
  rpcManager: RpcProviderManager,
  holder: string,
  deadline: number
): Promise<bigint | null> {
  return readWithin(
    readWei(() =>
      rpcManager.executeWithFailover((p) => p.getBalance(holder), "preflight")
    ),
    deadline
  );
}

function tokenBalanceOf(
  rpcManager: RpcProviderManager,
  token: string,
  holder: string,
  deadline: number
): Promise<bigint | null> {
  return readWithin(
    readWei(() =>
      rpcManager.executeWithFailover(
        (p) => new ethers.Contract(token, ERC20_ABI, p).balanceOf(holder),
        "preflight"
      )
    ),
    deadline
  );
}

function nativeShort(neededWei: bigint, balanceWei: bigint): ShortfallFound {
  return {
    state: "short",
    asset: SPEND_ASSET.NATIVE,
    assetKey: SPEND_ASSET.NATIVE,
    neededWei,
    balanceWei,
  };
}

/** Native value plus gas when the wallet pays it; null when it cannot be told. */
async function nativeCover(
  rpcManager: RpcProviderManager,
  chainId: number,
  holder: string,
  need: SpendNeed,
  deadline: number
): Promise<ShortfallFound | CoveredAmount | null> {
  const balance = await nativeBalance(rpcManager, holder, deadline);
  if (balance === null) {
    return null;
  }
  let needed = need.valueWei + (need.mirroredWei ?? BigInt(0));
  if (need.gasPaidByWallet) {
    const gas = await gasCost(rpcManager, chainId, holder, need, deadline);
    if (gas === null) {
      return balance < needed ? nativeShort(needed, balance) : null;
    }
    if ("estimateFailed" in gas) {
      // Some nodes refuse to estimate for a wallet that cannot pay the fee.
      const floor = needed + (gas.floor ?? BigInt(0));
      return balance < floor ? nativeShort(floor, balance) : null;
    }
    needed += gas.cost;
  }
  return balance < needed
    ? nativeShort(needed, balance)
    : { assetKey: SPEND_ASSET.NATIVE, amount: needed };
}

/**
 * Whether `holder` can pay this send. Unknown when a read fails or is late, or
 * when gas cannot be estimated while the wallet holds enough for the cheapest
 * send (a revert for another reason is the step's own to report).
 */
export async function spendCover(
  rpcManager: RpcProviderManager,
  chainId: number,
  holder: string,
  need: SpendNeed,
  deadline: number = checkDeadline()
): Promise<SpendCover> {
  const covered: CoveredAmount[] = [];
  if (need.token) {
    const assetKey = need.token.address.toLowerCase();
    const balance = await tokenBalanceOf(
      rpcManager,
      need.token.address,
      holder,
      deadline
    );
    if (balance === null) {
      return { state: "unknown" };
    }
    if (balance < need.token.amount) {
      return {
        state: "short",
        asset: SPEND_ASSET.TOKEN,
        assetKey,
        neededWei: need.token.amount,
        balanceWei: balance,
      };
    }
    const shown = need.token.shown ?? ((raw: bigint) => raw);
    covered.push({ assetKey, amount: shown(need.token.amount) });
  }
  const native = await nativeCover(rpcManager, chainId, holder, need, deadline);
  if (native === null) {
    return { state: "unknown" };
  }
  if ("state" in native) {
    return native;
  }
  covered.push(native);
  return { state: "covered", covered };
}

type FallbackInput = {
  context: StepWalletContext;
  organizationId: string;
  chainId: number;
  rpcManager: RpcProviderManager;
  /** The step's RPC scope, for the balance reads a private relay refuses. */
  rpcScope: RpcScope;
  /** For balance reads; worked out from rpcManager when absent. */
  readRpc?: RpcProviderManager;
  /** The wallet the step would sign with, from resolveStepSigner. */
  chosen: SigningWallet;
  /** Built only when the run has a fallback; null when it cannot be. */
  need: () => Promise<SpendNeed | null>;
};

// A symbol comes from the token contract: keep it short and plain.
const SYMBOL_UNSAFE = /[^A-Za-z0-9.$_-]/g;
const SYMBOL_MAX = 16;

async function alertUnits(
  chainId: number,
  need: SpendNeed,
  shortfall: ShortfallFound
): Promise<{ symbol: string; decimals: number; shortfall: ShortfallFound }> {
  if (shortfall.asset !== SPEND_ASSET.TOKEN || !need.token) {
    return {
      symbol: await getNativeSymbol(chainId),
      decimals: NATIVE_DECIMALS,
      shortfall,
    };
  }
  const shown = need.token.shown ?? ((raw: bigint) => raw);
  const symbol = need.token.symbol
    .replace(SYMBOL_UNSAFE, "")
    .slice(0, SYMBOL_MAX);
  return {
    symbol: symbol || "tokens",
    decimals: need.token.decimals,
    shortfall: {
      ...shortfall,
      neededWei: shown(shortfall.neededWei),
      balanceWei: shown(shortfall.balanceWei),
    },
  };
}

async function noteFunded(
  organizationId: string,
  walletId: string,
  chainId: number,
  covered: CoveredAmount[]
): Promise<void> {
  try {
    await closeShortfalls(organizationId, walletId, chainId, covered);
  } catch (error) {
    logSystemWarn(
      ErrorCategory.DATABASE,
      "[OrgWallets] Could not close a wallet shortfall",
      error,
      { chain_id: String(chainId) }
    );
  }
}

type MoveRecord = {
  organizationId: string;
  chainId: number;
  executionId: string;
  workflowId: string;
  walletId: string;
  fallbackWalletId: string;
};

/** Marks the run as on the fallback on this chain; false when that failed. */
async function markRunMoved(move: MoveRecord): Promise<boolean> {
  try {
    await addRunFallbackChain(move.executionId, move.chainId);
    return true;
  } catch (error) {
    // Unmarked, a retry would not find this send under the fallback: stay.
    logSystemWarn(
      ErrorCategory.DATABASE,
      "[OrgWallets] Could not mark a run as on its fallback; staying on its wallet",
      error,
      { execution_id: move.executionId, chain_id: String(move.chainId) }
    );
    return false;
  }
}

async function noteFallback(
  move: MoveRecord,
  need: SpendNeed,
  shortfall: ShortfallFound
): Promise<void> {
  try {
    const units = await alertUnits(move.chainId, need, shortfall);
    await recordShortfall({
      organizationId: move.organizationId,
      walletId: move.walletId,
      fallbackWalletId: move.fallbackWalletId,
      chainId: move.chainId,
      workflowId: move.workflowId,
      ...units,
    });
  } catch (error) {
    logSystemWarn(
      ErrorCategory.DATABASE,
      "[OrgWallets] Could not record a wallet shortfall",
      error,
      { execution_id: move.executionId, chain_id: String(move.chainId) }
    );
  }
}

/** The manager for balance reads; null when it cannot be had (the step stays). */
async function readManager(
  rpcManager: RpcProviderManager,
  chainId: number,
  scope: RpcScope
): Promise<RpcProviderManager | null> {
  try {
    return await readRpcFor(rpcManager, { chainId, scope });
  } catch (error) {
    logSystemWarn(
      ErrorCategory.NETWORK_RPC,
      "[OrgWallets] No RPC for the fallback balance check; staying on the workflow's wallet",
      error,
      { chain_id: String(chainId) }
    );
    return null;
  }
}

/** A send left to sponsorship pays its own gas once the org's credits are out. */
async function withUnsponsoredGas(
  organizationId: string,
  need: SpendNeed
): Promise<SpendNeed> {
  if (need.gasPaidByWallet) {
    return need;
  }
  try {
    const credits = await checkGasCredits(organizationId);
    return credits.allowed ? need : { ...need, gasPaidByWallet: true };
  } catch {
    return need;
  }
}

/** On Arc the native gas balance and the USDC token are one balance. */
function mirrorAsNative(chainId: number, need: SpendNeed): SpendNeed {
  const mirror = NATIVE_MIRROR_TOKEN_ADDRESS.get(chainId);
  const token = need.token;
  if (
    !(mirror && token) ||
    token.address.toLowerCase() !== mirror.toLowerCase() ||
    token.decimals > NATIVE_DECIMALS
  ) {
    return need;
  }
  const scale = BigInt(10) ** BigInt(NATIVE_DECIMALS - token.decimals);
  // The estimate still sends the step's own value; only the balance counts it.
  return { ...need, mirroredWei: token.amount * scale, token: null };
}

const NATIVE_DECIMALS = 18;

async function shortLine(
  label: string,
  address: string,
  chainId: number,
  need: SpendNeed,
  short: ShortfallFound
): Promise<string> {
  const units = await alertUnits(chainId, need, short);
  const { held, needed } = readableShortfall(
    units.shortfall.balanceWei,
    units.shortfall.neededWei,
    units.decimals
  );
  return `${walletNamed(label, address)} holds ${held} ${units.symbol} of the ${needed} ${units.symbol} needed`;
}

async function bothShortRefusal(
  input: FallbackInput,
  ownRow: { label: string } | null,
  fallbackRow: { label: string; walletAddress: string },
  need: SpendNeed,
  own: ShortfallFound,
  other: ShortfallFound
): Promise<SpendChoice> {
  const { chosen, chainId } = input;
  const lines = await Promise.all([
    shortLine(
      ownRow?.label ?? "The workflow's wallet",
      chosen.address,
      chainId,
      need,
      own
    ),
    shortLine(
      fallbackRow.label,
      fallbackRow.walletAddress,
      chainId,
      need,
      other
    ),
  ]);
  return {
    ok: false,
    code: SPEND_REFUSAL.INSUFFICIENT_BALANCE,
    // Starts like the other balance refusals, so it is counted as one.
    message: `Insufficient wallet balance: neither the workflow's wallet nor its fallback can pay this send, so nothing was signed. ${lines[0]}; its fallback ${lines[1]}. Add funds to either wallet.`,
  };
}

/** The wallet a send signs with, or a refusal when both wallets are short. */
export type SpendChoice =
  | { ok: true; wallet: SigningWallet }
  | {
      ok: false;
      code: typeof SPEND_REFUSAL.INSUFFICIENT_BALANCE;
      message: string;
    };

/**
 * The wallet a send signs with: the workflow's own unless its balance is
 * known to be short and the fallback's known to cover it. Both known short
 * refuses the send, naming both wallets; any unreadable balance stays.
 */
export async function walletForSpend(
  input: FallbackInput
): Promise<SpendChoice> {
  const choice = await spendChoice(input);
  if (choice.ok) {
    noteStepWallet(input.context, choice.wallet);
  }
  return choice;
}

async function spendChoice(input: FallbackInput): Promise<SpendChoice> {
  const { chosen, context, organizationId, chainId } = input;
  const stay: SpendChoice = { ok: true, wallet: chosen };
  const fallbackWalletId = chosen.fallbackWalletId;
  if (
    chosen.source !== WALLET_SOURCE.WORKFLOW ||
    !isWorkflowRun(context) ||
    !fallbackWalletId
  ) {
    return stay;
  }
  const built = await input.need();
  if (!built) {
    return stay;
  }
  // Tempo pays fees in a token, so only the value counts.
  const need = mirrorAsNative(
    chainId,
    isTempoChain(chainId)
      ? { ...built, gasPaidByWallet: false }
      : await withUnsponsoredGas(organizationId, built)
  );
  const deadline = checkDeadline();
  // A private relay refuses reads, so balances come from the public RPC.
  const rpc =
    input.readRpc ??
    (await readManager(input.rpcManager, chainId, input.rpcScope));
  if (!rpc) {
    return stay;
  }
  const own = await spendCover(rpc, chainId, chosen.address, need, deadline);
  if (own.state === "covered") {
    await noteFunded(organizationId, chosen.id, chainId, own.covered);
    return stay;
  }
  if (own.state === "unknown") {
    return stay;
  }
  const fallbackRow = await findActiveWalletRow(
    organizationId,
    fallbackWalletId
  );
  if (!fallbackRow) {
    return stay;
  }
  const other = await spendCover(
    rpc,
    chainId,
    fallbackRow.walletAddress,
    need,
    deadline
  );
  if (other.state === "short") {
    const ownRow = await findActiveWalletRow(organizationId, chosen.id);
    return bothShortRefusal(input, ownRow, fallbackRow, need, own, other);
  }
  if (other.state !== "covered") {
    return stay;
  }
  const move: MoveRecord = {
    organizationId,
    chainId,
    executionId: context.executionId,
    workflowId: context.workflowId,
    walletId: chosen.id,
    fallbackWalletId: fallbackRow.id,
  };
  if (!(await markRunMoved(move))) {
    return stay;
  }
  await noteFallback(move, need, own);
  return {
    ok: true,
    wallet: {
      id: fallbackRow.id,
      address: fallbackRow.walletAddress,
      turnkeySubOrgId: fallbackRow.turnkeySubOrgId,
      isPrimary: fallbackRow.isPrimary,
      source: WALLET_SOURCE.FALLBACK,
    },
  };
}
