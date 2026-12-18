export type CatalogLookup = {
  chainId: number;
  address: string;
  /** Network slug the ABI resolver keys on. */
  network: string;
  protocolSlug?: string;
};
