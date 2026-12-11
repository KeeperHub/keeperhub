import "server-only";

import { ethers } from "ethers";
import ERC20_ABI from "@/lib/contracts/abis/erc20.json";
import {
  describeNativeShortfall,
  getNativeSymbol,
} from "@/lib/execute/native-balance";
import { ErrorCategory, logUserError } from "@/lib/logging";
import type { RpcProviderManager } from "@/lib/rpc/providers";
import { stripControlChars } from "@/lib/utils/control-chars";
import { cutText } from "@/lib/utils/cut-text";
import {
  classifyRevert,
  formatContractError,
  type RevertKind,
} from "@/lib/web3/decode-revert-error";
import { isOutOfGasAnswer, isRevertAnswer } from "@/lib/web3/gas-limit-error";
import {
  blockMadeAfter,
  checkDeadline,
  readWei,
  readWithin,
} from "@/lib/web3/newer-block";
import { SPEND_ASSET, SPEND_REFUSAL } from "./constants";
import type {
  SpendCheck,
  SpendRefusalContext,
  SpendRefusalReport,
  SponsoredRefusal,
  SponsoredSpend,
  TokenSpend,
} from "./types";

// Pre-sign checks. Only a definite answer refuses: any failed read passes, so
// a provider blip never stops a send that would have worked.

const PASSED = { ok: true } as const;
/** Longest refusal text a step carries; the rest is cut. */
const MAX_REFUSAL_CHARS = 1000;
const MAX_SYMBOL_CHARS = 32;

/** A read pinned to `blockTag`, or the latest block when it is undefined. */
type PinnedBlock = number | undefined;

/**
 * The node's answer when it says the call reverts; null for anything else.
 * A sponsored send runs this call from the wallet (EIP-7702), so the target
 * sees the same sender and value; tx.origin is the sponsor's.
 */
async function revertOf(
  rpcManager: RpcProviderManager,
  spend: SponsoredSpend,
  blockTag: PinnedBlock
): Promise<unknown> {
  try {
    await rpcManager.executeWithFailover(
      (p) =>
        p.call({
          from: spend.from,
          to: spend.to,
          data: spend.data,
          value: spend.valueWei,
          blockTag,
        }),
      "preflight"
    );
    return null;
  } catch (error) {
    // No gas is set, so an RPC's own call cap can run out first: not definite.
    return isRevertAnswer(error) && !isOutOfGasAnswer(error) ? error : null;
  }
}

/**
 * Whether the wallet runs code (an EIP-7702 delegation); null when unread.
 * Before its first sponsored send it has none, so a target calling back into
 * it reverts here though the real send, which delegates first, may not.
 */
async function walletHasCode(
  rpcManager: RpcProviderManager,
  wallet: string,
  blockTag: PinnedBlock
): Promise<boolean | null> {
  try {
    const code = await rpcManager.executeWithFailover(
      (p) => p.getCode(wallet, blockTag),
      "preflight"
    );
    return code !== "0x";
  } catch {
    return null;
  }
}

function tokenBalance(
  rpcManager: RpcProviderManager,
  token: TokenSpend,
  holder: string,
  blockTag: PinnedBlock
): Promise<bigint | null> {
  return readWei(() =>
    rpcManager.executeWithFailover(
      (p) =>
        new ethers.Contract(token.address, ERC20_ABI, p).balanceOf(holder, {
          blockTag,
        }),
      "preflight"
    )
  );
}

/**
 * Before a sponsored send: the wallet holds the value (the sponsor pays gas)
 * and the call does not revert. A short token balance is reported only as the
 * cause of a revert: alone it can be rounding, and the call is the test.
 */
export async function checkSponsoredSpend(
  rpcManager: RpcProviderManager,
  spend: SponsoredSpend,
  blockTag?: number
): Promise<SpendCheck> {
  const { from, token, valueWei } = spend;
  const [revert, tokenHeld, nativeHeld] = await Promise.all([
    revertOf(rpcManager, spend, blockTag),
    token ? tokenBalance(rpcManager, token, from, blockTag) : null,
    valueWei > BigInt(0)
      ? readWei(() =>
          rpcManager.executeWithFailover(
            (p) => p.getBalance(from, blockTag),
            "preflight"
          )
        )
      : null,
  ]);
  if (nativeHeld !== null && nativeHeld < valueWei) {
    return {
      ok: false,
      code: SPEND_REFUSAL.INSUFFICIENT_BALANCE,
      asset: SPEND_ASSET.NATIVE,
      balance: nativeHeld,
      required: valueWei,
    };
  }
  if (revert === null) {
    return PASSED;
  }
  // A short token balance fails the send whatever code the wallet runs.
  if (token && tokenHeld !== null && tokenHeld < token.amount) {
    return {
      ok: false,
      code: SPEND_REFUSAL.INSUFFICIENT_BALANCE,
      asset: SPEND_ASSET.TOKEN,
      balance: tokenHeld,
      required: token.amount,
    };
  }
  // A wallet not yet delegated cannot be simulated as the send runs.
  if ((await walletHasCode(rpcManager, from, blockTag)) !== true) {
    return PASSED;
  }
  return { ok: false, code: SPEND_REFUSAL.SIMULATION_REVERTED, error: revert };
}

function capped(text: string, limit = MAX_REFUSAL_CHARS): string {
  // No hidden characters from contract text reach the step error or alerts.
  const clean = stripControlChars(text, { replacement: " " });
  return clean.length > limit ? `${cutText(clean, limit - 3)}...` : clean;
}

/** The typed rejection, with a contract's own revert text cleaned and capped. */
function cleanRejection(rejection: RevertKind): RevertKind | undefined {
  if (rejection.kind === "string-revert") {
    return { ...rejection, reason: capped(rejection.reason) };
  }
  return rejection.kind === "unknown" ? undefined : rejection;
}

/** The step's error for a refused sponsored send, in its direct path's words. */
export async function describeSpendRefusal(
  check: Exclude<SpendCheck, { ok: true }>,
  spend: SponsoredSpend,
  context: SpendRefusalContext,
  nativeSymbol: (chainId: number) => Promise<string> = getNativeSymbol
): Promise<SpendRefusalReport> {
  const holder = spend.from;
  if (check.code === SPEND_REFUSAL.SIMULATION_REVERTED) {
    const rejection = classifyRevert(check.error, context.contractInterface);
    const error = formatContractError(
      check.error,
      context.wordingInterface ?? context.contractInterface,
      context.revertPrefix
    );
    return {
      error: capped(error),
      rejection: cleanRejection(rejection),
    };
  }
  if (check.asset === SPEND_ASSET.TOKEN) {
    // One word, as alerts read it: no hidden characters, spaces or <>.
    const symbol = capped(
      stripControlChars(context.token?.symbol.trim() || "token", {
        replacement: "-",
      }).replace(/[\s<>]+/g, "-"),
      MAX_SYMBOL_CHARS
    );
    const format = context.token?.format ?? String;
    const need = context.token?.typedAmount ?? format(check.required);
    const short = format(check.required - check.balance);
    return {
      error: capped(
        `Insufficient ${symbol} balance. Have: ${format(check.balance)}, Need: ${need}. Fund ${holder} with at least ${short} ${symbol} on this chain and retry.`
      ),
      rejection: undefined,
    };
  }
  const shortfall = describeNativeShortfall({
    symbol: await nativeSymbol(spend.chainId),
    balance: check.balance,
    required: check.required,
    holder,
  });
  return { error: capped(shortfall.message), rejection: undefined };
}

/**
 * The step's refusal for a sponsored send that cannot succeed, or null to go
 * ahead; nothing is then signed, sponsored or sent. Confirmed on a block made
 * after the check began, within 30 s; a timeout goes ahead. Never throws.
 */
export async function refuseSponsoredSpend(
  rpcManager: RpcProviderManager,
  spend: SponsoredSpend,
  context: SpendRefusalContext
): Promise<SponsoredRefusal | null> {
  const startedAt = Date.now();
  const deadline = checkDeadline();
  try {
    const first = await readWithin(
      checkSponsoredSpend(rpcManager, spend),
      deadline
    );
    if (first === null || first.ok) {
      return null;
    }
    const block = await blockMadeAfter(rpcManager, startedAt, deadline);
    if (block === null) {
      return null;
    }
    const check = await readWithin(
      checkSponsoredSpend(rpcManager, spend, block),
      deadline
    );
    if (check === null || check.ok) {
      return null;
    }
    // A late symbol keeps the refusal, worded as getNativeSymbol's own fallback.
    const report = await describeSpendRefusal(
      check,
      spend,
      context,
      async (chainId) =>
        (await readWithin(getNativeSymbol(chainId), deadline)) ?? "native"
    );
    logUserError(
      ErrorCategory.TRANSACTION,
      "[Sponsorship] Send refused before signing",
      undefined,
      {
        plugin_name: "web3",
        action_name: context.actionName,
        chain_id: String(spend.chainId),
        reason: check.code,
        ...("asset" in check ? { asset: check.asset } : {}),
      }
    );
    const { error, rejection } = report;
    return {
      success: false,
      error,
      ...(rejection ? { rejection } : {}),
      broadcastAttempted: false,
    };
  } catch {
    return null;
  }
}
