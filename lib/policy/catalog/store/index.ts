import "server-only";

import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { contractCatalog } from "@/lib/db/schema";
import { ErrorCategory, logSystemWarn, logWarn } from "@/lib/logging";
import { CATALOG_SCHEMA_VERSION } from "../constants";
import { declaredContract } from "../protocol-abi";
import { CatalogEntrySource, type ContractCatalog } from "../types";
import { rebuild, rederive } from "./build";
import { isFresh } from "./freshness";
import { findProxyFronting, readRow, recordUnverified } from "./rows";
import type { CatalogLookup } from "./types";

export type { CatalogLookup } from "./types";

/**
 * The catalog for one contract, rebuilt when stale.
 *
 * An unverified contract is a normal outcome, not an error: it yields an
 * entry-less catalog, which the builder renders as a plain selector field and
 * the engine reads as `signal.contractUnknown`. Nothing here throws, because a
 * contract we cannot describe must not stop a policy being authored.
 */
export async function getContractCatalog(
  lookup: CatalogLookup
): Promise<ContractCatalog> {
  const address = lookup.address.toLowerCase();
  const normalized = { ...lookup, address };

  const row = await readRow(normalized.chainId, address);

  // A contract the registry now describes must not keep serving a row that
  // recorded not knowing it. That row was written when nothing could answer,
  // and it would go on saying so for hours after a protocol is added, which
  // reads as a contract with no functions rather than a stale answer.
  const supersededByRegistry =
    row?.source === CatalogEntrySource.UNVERIFIED &&
    declaredContract(normalized.chainId, address) !== null;

  const current =
    !supersededByRegistry &&
    row?.catalogVersion === CATALOG_SCHEMA_VERSION &&
    isFresh(row.fetchedAt, row.source);

  if (row && current) {
    return {
      chainId: row.chainId,
      address: row.address,
      implementationAddress: row.implementationAddress,
      proxiedBy: await findProxyFronting(normalized.chainId, address),
      entries: row.entries,
      collisions: row.collisions,
    };
  }

  if (row?.abi && row.catalogVersion !== CATALOG_SCHEMA_VERSION) {
    try {
      return await rederive(normalized, row.abi, row.implementationAddress);
    } catch (error) {
      logSystemWarn(
        ErrorCategory.CONFIGURATION,
        "[PolicyCatalog] Stored ABI could not be re-derived",
        error,
        { chainId: String(normalized.chainId), address }
      );
    }
  }

  try {
    const built = await rebuild(normalized);
    return {
      ...built,
      proxiedBy: await findProxyFronting(normalized.chainId, address),
    };
  } catch (error) {
    logWarn("[PolicyCatalog] No ABI available for contract", {
      chainId: String(normalized.chainId),
      address,
      reason: error instanceof Error ? error.message : "unknown",
    });
    return await recordUnverified(normalized);
  }
}

/** Drops a catalog row so the next read rebuilds it. */
export async function invalidateContractCatalog(
  chainId: number,
  address: string
): Promise<void> {
  await db
    .delete(contractCatalog)
    .where(
      and(
        eq(contractCatalog.chainId, chainId),
        eq(contractCatalog.address, address.toLowerCase())
      )
    );
}
