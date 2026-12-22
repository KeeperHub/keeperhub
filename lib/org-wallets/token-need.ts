import "server-only";

import { ethers } from "ethers";
import ERC20_ABI from "@/lib/contracts/abis/erc20.json";
import type { RpcProviderManager } from "@/lib/rpc/providers";
import {
  convertAmountForWrite,
  rawToUi,
  resolveForWrite,
} from "@/lib/web3/ui-multiplier";
import type { SpendGasSettings, SpendNeed } from "./types";

/** A token transfer's need in raw units; null when the token cannot be read. */
export async function tokenSpendNeed(input: {
  readRpc: RpcProviderManager;
  chainId: number;
  tokenAddress: string;
  recipientAddress: string;
  amount: string;
  gasPaidByWallet: boolean;
  gas?: SpendGasSettings;
}): Promise<SpendNeed | null> {
  try {
    const [decimals, symbol] = await input.readRpc.executeWithFailover((p) => {
      const token = new ethers.Contract(input.tokenAddress, ERC20_ABI, p);
      return Promise.all([
        token.decimals() as Promise<bigint>,
        token.symbol() as Promise<string>,
      ]);
    });
    const multiplier = await resolveForWrite(
      (op) => input.readRpc.executeWithFailover(op),
      input.chainId,
      input.tokenAddress,
      input.readRpc.cacheKey
    );
    if (!multiplier.ok) {
      return null;
    }
    const converted = convertAmountForWrite(
      ethers.parseUnits(input.amount, Number(decimals)),
      multiplier.multiplier
    );
    if (!converted.ok) {
      return null;
    }
    return {
      to: input.tokenAddress,
      data: new ethers.Interface(ERC20_ABI).encodeFunctionData("transfer", [
        input.recipientAddress,
        converted.raw,
      ]),
      valueWei: BigInt(0),
      // Balances compare in raw units; the alert shows the units the step took.
      token: {
        address: input.tokenAddress,
        amount: converted.raw,
        symbol,
        decimals: Number(decimals),
        shown: (raw) => rawToUi(raw, multiplier.multiplier),
      },
      gasPaidByWallet: input.gasPaidByWallet,
      gas: input.gas,
    };
  } catch {
    return null;
  }
}
