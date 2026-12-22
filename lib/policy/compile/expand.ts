import {
  type Capability,
  expandCapabilityPattern,
  isCapability,
} from "../capabilities";
import type { Ctx } from "./context";
import { fail } from "./context";

/** Expand a capability pattern, reporting one that matches nothing. */
export function expandCapabilities(
  ctx: Ctx,
  patterns: readonly string[],
  sid: string
): Capability[] {
  const out = new Set<Capability>();
  for (const pattern of patterns) {
    if (isCapability(pattern)) {
      out.add(pattern);
      continue;
    }
    const expanded = expandCapabilityPattern(pattern);
    if (expanded.length === 0) {
      fail(
        ctx,
        `Capability pattern "${pattern}" matches no known capability. A pattern that matches nothing silently never applies.`,
        sid
      );
      continue;
    }
    for (const c of expanded) {
      out.add(c);
    }
  }
  return [...out];
}
