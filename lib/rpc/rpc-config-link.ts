/** The settings query parameter that opens one RPC config. */
export const RPC_CONFIG_PARAM = "config";

/** Where an organization's RPC config is shown in settings. */
export function rpcConfigHref(
  organizationId: string,
  configId: string
): string {
  return `/settings/${encodeURIComponent(organizationId)}/rpc-endpoints?${RPC_CONFIG_PARAM}=${encodeURIComponent(configId)}`;
}
