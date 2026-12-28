import { ethers } from "ethers";
import {
  isTempoChain,
  NATIVE_MIRROR_TOKEN_ADDRESS,
} from "@/lib/wallet/build-withdrawable-assets";

/**
 * What must stay behind when a wallet sends everything it has. A node refuses
 * a transaction whose sender cannot cover the highest possible fee next to the
 * amount, so "Max" is the balance minus that fee.
 */

// Chains on the OP Stack also take a fee for posting to Ethereum. It is not
// part of gasLimit * maxFeePerGas.
const OP_STACK_CHAIN_IDS: ReadonlySet<number> = new Set([
  10, // Optimism
  130, // Unichain
  1301, // Unichain Sepolia
  8453, // Base
  84_532, // Base Sepolia
  11_155_420, // Optimism Sepolia
]);

const GAS_PRICE_ORACLE = "0x420000000000000000000000000000000000000F";
const GAS_PRICE_ORACLE_ABI = [
  "function getL1FeeUpperBound(uint256 unsignedTxSize) view returns (uint256)",
  "function getOperatorFee(uint256 gasUsed) view returns (uint256)",
];
// Larger than a coin or token transfer without its signature.
const TRANSFER_TX_BYTES = 200;
// The fee follows Ethereum's and can rise before the transaction is checked.
const L1_FEE_MARGIN = BigInt(2);

// Fees are counted with 18 decimals, dollar tokens that pay them have 6.
const FEE_UNITS_PER_TOKEN_UNIT = BigInt(10) ** BigInt(12);

/** The fee next to gasLimit * maxFeePerGas; 0 where there is none. */
export async function extraNetworkFee(
  provider: ethers.ContractRunner,
  chainId: number,
  gasLimit: bigint
): Promise<bigint> {
  if (!OP_STACK_CHAIN_IDS.has(chainId)) {
    return BigInt(0);
  }
  const oracle = new ethers.Contract(
    GAS_PRICE_ORACLE,
    GAS_PRICE_ORACLE_ABI,
    provider
  );
  const [l1Fee, operatorFee] = (await Promise.all([
    oracle.getL1FeeUpperBound(TRANSFER_TX_BYTES),
    oracle.getOperatorFee(gasLimit),
  ])) as [bigint, bigint];
  return l1Fee * L1_FEE_MARGIN + operatorFee;
}

/** Whether sending this token also pays the network fee out of it. */
export function paysFeeInToken(chainId: number, tokenAddress: string): boolean {
  return (
    isTempoChain(chainId) ||
    NATIVE_MIRROR_TOKEN_ADDRESS.get(chainId)?.toLowerCase() ===
      tokenAddress.toLowerCase()
  );
}

/** Everything the sender holds, minus what must stay for the fee. */
export function drainAmount(balance: bigint, reserved: bigint): bigint {
  if (balance === BigInt(0)) {
    throw new Error("Nothing to withdraw");
  }
  if (balance <= reserved) {
    throw new Error("Balance is too low to cover network fee");
  }
  return balance - reserved;
}

/** drainAmount for a token, in the token's own units. */
export function drainTokenAmount(
  balance: bigint,
  fee: bigint,
  chainId: number,
  tokenAddress: string
): bigint {
  const reserved = paysFeeInToken(chainId, tokenAddress)
    ? (fee + FEE_UNITS_PER_TOKEN_UNIT - BigInt(1)) / FEE_UNITS_PER_TOKEN_UNIT
    : BigInt(0);
  return drainAmount(balance, reserved);
}
