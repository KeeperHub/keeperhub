import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { contractCatalog } from "@/lib/db/schema";
import { CATALOG_SCHEMA_VERSION } from "../constants";
import { CatalogEntrySource, type ContractCatalog } from "../types";
import { hashAbi } from "./abi";
import { unverifiedCatalog } from "./freshness";
import type { CatalogLookup } from "./types";

/**
 * A proxy that names this address as its implementation.
 *
 * Answers the question a rule author cannot: "is this the address calls are
 * actually sent to, or the one behind it". Only contracts already in the
 * catalog are known, so a null answer means "no proxy on record" rather than
 * "definitely not an implementation".
 */
export async function findProxyFronting(
  chainId: number,
  address: string
): Promise<string | null> {
  const [row] = await db
    .select({ address: contractCatalog.address })
    .from(contractCatalog)
    .where(
      and(
        eq(contractCatalog.chainId, chainId),
        eq(contractCatalog.implementationAddress, address)
      )
    )
    .limit(1);
  return row?.address ?? null;
}

export async function readRow(chainId: number, address: string) {
  const [row] = await db
    .select()
    .from(contractCatalog)
    .where(
      and(
        eq(contractCatalog.chainId, chainId),
        eq(contractCatalog.address, address)
      )
    )
    .limit(1);
  return row ?? null;
}

type UpsertInput = {
  lookup: CatalogLookup;
  catalog: ContractCatalog;
  abi: string | null;
  source: CatalogEntrySource;
};

export async function upsert(input: UpsertInput): Promise<void> {
  const now = new Date();
  const values = {
    chainId: input.lookup.chainId,
    address: input.catalog.address,
    implementationAddress: input.catalog.implementationAddress,
    protocolSlug: input.lookup.protocolSlug ?? null,
    abi: input.abi,
    abiHash: input.abi ? hashAbi(input.abi) : null,
    entries: [...input.catalog.entries],
    collisions: [...input.catalog.collisions],
    source: input.source,
    catalogVersion: CATALOG_SCHEMA_VERSION,
    fetchedAt: now,
    updatedAt: now,
  };

  await db
    .insert(contractCatalog)
    .values(values)
    .onConflictDoUpdate({
      target: [contractCatalog.chainId, contractCatalog.address],
      set: values,
    });
}

export async function recordUnverified(
  lookup: CatalogLookup
): Promise<ContractCatalog> {
  const catalog = unverifiedCatalog(lookup);
  await upsert({
    lookup,
    catalog,
    abi: null,
    source: CatalogEntrySource.UNVERIFIED,
  });
  return catalog;
}
