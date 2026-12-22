import { CatalogEntrySource, type ContractCatalog } from "../types";
import type { CatalogLookup } from "./types";

/** How long a catalog row is served before the ABI is checked again. */
export const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

/** Unverified contracts are retried less often, to spare explorer quota. */
export const UNVERIFIED_RETRY_MS = 6 * 60 * 60 * 1000;

/** An entry-less catalog, used when no ABI could be read. */
export function unverifiedCatalog(lookup: CatalogLookup): ContractCatalog {
  return {
    chainId: lookup.chainId,
    address: lookup.address.toLowerCase(),
    implementationAddress: null,
    entries: [],
    collisions: [],
  };
}

export function isFresh(fetchedAt: Date, source: string): boolean {
  const ttl =
    source === CatalogEntrySource.UNVERIFIED
      ? UNVERIFIED_RETRY_MS
      : CATALOG_TTL_MS;
  return Date.now() - fetchedAt.getTime() < ttl;
}
