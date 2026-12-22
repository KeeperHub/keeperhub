import { toChecksumAddress } from "@/lib/address-utils";

/** "Ops (0xAbC...)": how a step-up line names a wallet, checksummed. */
export function walletNamed(label: string, address: string): string {
  return `${label} (${toChecksumAddress(address)})`;
}
