import "server-only";

import { and, eq } from "drizzle-orm";
import { asHexAddress } from "@/lib/address-utils";
import { db } from "@/lib/db";
import { safeRoles, safeWallets } from "@/lib/db/schema-extensions";
import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { ErrorCategory, logSystemError } from "@/lib/logging";

type OwnSafeRefusal = {
  error: string;
  errorClass: ExecutionErrorType;
  /** Position in `targets` of the call refused; absent when no call is at fault. */
  index?: number;
};

/**
 * Refuses a contract call aimed at the organization's own Safe or that Safe's
 * Roles modifier. The wallet owns the Safe, so such a call moves its funds or
 * changes its owners with no native value and no token target, which the daily
 * cap, the stablecoin limit and the role cannot see. A Safe the organization
 * only co-signs is not in `safe_wallets` and stays callable. Fails closed.
 */
export async function ownSafeTargetRefusal(params: {
  organizationId: string;
  chainId: number;
  targets: readonly string[];
}): Promise<OwnSafeRefusal | undefined> {
  const { organizationId, chainId, targets } = params;
  let rows: { safeAddress: string; rolesModifierAddress: string | null }[];
  try {
    rows = await db
      .select({
        safeAddress: safeWallets.safeAddress,
        rolesModifierAddress: safeRoles.rolesModifierAddress,
      })
      .from(safeWallets)
      .leftJoin(safeRoles, eq(safeRoles.safeWalletId, safeWallets.id))
      .where(
        and(
          eq(safeWallets.organizationId, organizationId),
          eq(safeWallets.chainId, chainId)
        )
      );
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[Safe] Could not read the organization's Safes before a contract call",
      error,
      { chain_id: String(chainId) }
    );
    return {
      error:
        "Could not check the contract address. Nothing was sent; try again.",
      errorClass: ExecutionErrorType.SYSTEM,
    };
  }

  const own = new Set<string>();
  for (const row of rows) {
    own.add(row.safeAddress.toLowerCase());
    if (row.rolesModifierAddress) {
      own.add(row.rolesModifierAddress.toLowerCase());
    }
  }
  // A target that is no address is refused too: ethers would look it up.
  const index = targets.findIndex((target) => {
    const address = asHexAddress(target);
    return !address || own.has(address.toLowerCase());
  });
  if (index === -1) {
    return;
  }
  if (!asHexAddress(targets[index])) {
    return {
      error: `Nothing was sent. "${targets[index]}" is not a contract address.`,
      errorClass: ExecutionErrorType.USER,
      index,
    };
  }
  return {
    error: `Nothing was sent. ${targets[index]} is your organization's own Safe or its role contract, and a contract call cannot target it. To withdraw or change its policies, open the wallet page.`,
    errorClass: ExecutionErrorType.USER,
    index,
  };
}
