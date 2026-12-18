import {
  ARN_WILDCARD_DEEP,
  ARN_WILDCARD_SEGMENT,
  ArnSegment,
  buildArn,
} from "@/lib/policy";

/** Every contract on one chain, with the function segment left open. */
export function chainWideArn(chainId: number): string {
  return buildArn([
    { type: ArnSegment.CHAIN, id: String(chainId) },
    { type: ArnSegment.CONTRACT, id: ARN_WILDCARD_SEGMENT },
    { type: ArnSegment.FUNCTION, id: ARN_WILDCARD_SEGMENT },
  ]);
}

/** One contract, with the function segment left open. */
export function contractWideArn(chainId: number, address: string): string {
  return buildArn([
    { type: ArnSegment.CHAIN, id: String(chainId) },
    { type: ArnSegment.CONTRACT, id: address },
    { type: ArnSegment.FUNCTION, id: ARN_WILDCARD_SEGMENT },
  ]);
}

/**
 * The scopes below use the deep wildcard, which the grammar only accepts as a
 * trailing segment of its own. Writing it as a function id (".../fn/**")
 * produces an identifier that does not parse, and a managed scope that does not
 * parse is neither a resource nor a capability, so the whole policy is refused
 * at compile time.
 */
export function deepChainScope(chainId: number): string {
  return `${buildArn([{ type: ArnSegment.CHAIN, id: String(chainId) }])}/${ARN_WILDCARD_DEEP}`;
}

export function deepContractScope(chainId: number, address: string): string {
  return `${buildArn([
    { type: ArnSegment.CHAIN, id: String(chainId) },
    { type: ArnSegment.CONTRACT, id: address },
  ])}/${ARN_WILDCARD_DEEP}`;
}
