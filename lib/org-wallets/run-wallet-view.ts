import { toChecksumAddress } from "@/lib/address-utils";

/** A run's wallet, its fallback, and the chains where it moved to the fallback. */
export type RunWallet = {
  walletId: string;
  address: string;
  fallbackWalletId: string | null;
  fallbackAddress: string | null;
  fallbackChainIds: number[];
};

type RunWalletColumns = {
  walletId: string | null;
  walletAddress: string | null;
  fallbackWalletId: string | null;
  fallbackWalletAddress: string | null;
  walletFallbackChainIds: number[] | null;
};

/** The run's wallets, once its first signing step fixed them. */
export function runWalletOf(row: RunWalletColumns): RunWallet | null {
  if (!(row.walletId && row.walletAddress)) {
    return null;
  }
  return {
    walletId: row.walletId,
    address: toChecksumAddress(row.walletAddress),
    fallbackWalletId: row.fallbackWalletId,
    fallbackAddress: row.fallbackWalletAddress
      ? toChecksumAddress(row.fallbackWalletAddress)
      : null,
    fallbackChainIds: row.walletFallbackChainIds ?? [],
  };
}

/** A run's wallets as a public viewer sees them: addresses only. */
export type PublicRunWallet = Omit<
  RunWallet,
  "walletId" | "fallbackWalletId"
> & {
  walletId: null;
  fallbackWalletId: null;
};

/** For public viewers: the run's addresses, and the fallback's once it moved to it. */
export function publicRunWallet(
  wallet: RunWallet | PublicRunWallet | null
): PublicRunWallet | null {
  if (!wallet) {
    return null;
  }
  const moved = wallet.fallbackChainIds.length > 0;
  return {
    walletId: null,
    address: wallet.address,
    fallbackWalletId: null,
    fallbackAddress: moved ? wallet.fallbackAddress : null,
    fallbackChainIds: moved ? wallet.fallbackChainIds : [],
  };
}
