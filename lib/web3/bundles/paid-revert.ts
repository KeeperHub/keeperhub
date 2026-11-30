import { logWarn } from "@/lib/logging";
import { recordBundlePaidRevert } from "@/lib/metrics/bundle-metrics";
import type { MinedHash } from "./bundle-history";
import { beforeDeadline } from "./inclusion";

// The block read for the warning's miner; a slow or failed one only weakens the log.
const PAID_REVERT_BLOCK_READ_MS = 5000;

type BlockSigns = { miner?: string; extraData?: string } | null;

/** Where the revert and its block were read: the platform's endpoints, or only the user's own RPC. */
export type PaidRevertSource = "platform" | "user-rpc";

/**
 * A bundle transaction (not the public copy) was mined although it reverts: count it, and log its block's miner
 * and extra data so the builder can be found and removed from builderRpcUrls. Read only on the user's RPC, it is
 * logged with that source and not counted: that RPC could make it up.
 */
export async function reportPaidRevert(
  chainId: number,
  mined: MinedHash,
  readBlock?: (block: number) => Promise<BlockSigns>,
  source: PaidRevertSource = "platform"
): Promise<void> {
  if (source === "platform") {
    recordBundlePaidRevert(chainId);
  }
  let block: BlockSigns = null;
  if (mined.blockNumber !== null && readBlock) {
    try {
      block = await beforeDeadline(
        readBlock(mined.blockNumber),
        Date.now() + PAID_REVERT_BLOCK_READ_MS
      );
    } catch {
      // The warning still names the block.
    }
  }
  logWarn("[Bundle] A bundle transaction was mined although it reverts", {
    chain_id: String(chainId),
    tx_hash: mined.hash,
    block_number: String(mined.blockNumber ?? "unknown"),
    miner: block?.miner ?? "unknown",
    extra_data: block?.extraData ?? "unknown",
    source,
  });
}
