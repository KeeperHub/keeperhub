import { resolveAbi } from "@/lib/abi/cache";
import { deriveContractCatalog } from "../derive";
import { type DeclaredContract, declaredContract } from "../protocol-abi";
import { CatalogEntrySource, type ContractCatalog } from "../types";
import { parseAbi } from "./abi";
import { upsert } from "./rows";
import type { CatalogLookup } from "./types";

/**
 * Re-derive from a stored ABI without touching the network.
 *
 * Used when only the derivation rules changed, which is the common case after
 * a deploy and must not cost an explorer round trip per contract.
 */
export async function rederive(
  lookup: CatalogLookup,
  abi: string,
  implementationAddress: string | null
): Promise<ContractCatalog> {
  const catalog = deriveContractCatalog({
    chainId: lookup.chainId,
    address: lookup.address,
    abi: parseAbi(abi),
    implementationAddress,
    protocolSlug: lookup.protocolSlug,
  });
  await upsert({
    lookup,
    catalog,
    abi,
    source: CatalogEntrySource.DERIVED,
  });
  return catalog;
}

/**
 * Build from the ABI this platform ships, without asking an explorer.
 *
 * A registry contract is described here in full, so going to the network for
 * it would be slower, rate limited, and would fail for a contract that is
 * simply unverified rather than unknown.
 */
export async function fromRegistry(
  lookup: CatalogLookup,
  declared: DeclaredContract
): Promise<ContractCatalog> {
  const catalog = deriveContractCatalog({
    chainId: lookup.chainId,
    address: lookup.address,
    abi: parseAbi(declared.abi),
    implementationAddress: null,
    protocolSlug: declared.protocolSlug,
  });
  await upsert({
    lookup: { ...lookup, protocolSlug: declared.protocolSlug },
    catalog,
    abi: declared.abi,
    source: CatalogEntrySource.DERIVED,
  });
  return catalog;
}

export async function rebuild(lookup: CatalogLookup): Promise<ContractCatalog> {
  const declared = declaredContract(lookup.chainId, lookup.address);
  if (declared) {
    return await fromRegistry(lookup, declared);
  }

  const resolved = await resolveAbi({
    contractAddress: lookup.address,
    network: lookup.network,
  });
  const catalog = deriveContractCatalog({
    chainId: lookup.chainId,
    address: lookup.address,
    abi: parseAbi(resolved.abi),
    implementationAddress: resolved.implementationAddress ?? null,
    protocolSlug: lookup.protocolSlug,
  });
  await upsert({
    lookup,
    catalog,
    abi: resolved.abi,
    source: CatalogEntrySource.DERIVED,
  });
  return catalog;
}
