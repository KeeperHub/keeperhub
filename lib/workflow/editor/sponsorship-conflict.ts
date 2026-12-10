import { resolveGasLimitOverrides } from "@/lib/web3/gas-defaults";
import {
  isConfigValueSet,
  isUnsponsoredOnlyField,
} from "@/lib/web3/unsponsored-only-fields";
import type { ActionConfigFieldBase } from "@/plugins/registry";
import { evaluateShowWhen, wouldBeSponsored } from "./show-when";

function hasValue(field: ActionConfigFieldBase, value: unknown): boolean {
  if (!isConfigValueSet(value)) {
    return false;
  }
  if (field.type === "gas-limit-multiplier") {
    return Object.keys(resolveGasLimitOverrides(String(value))).length > 0;
  }
  return true;
}

/**
 * Whether to warn that a set field is not applied because the node would be
 * sponsored. A locked fee does not take the node off sponsorship, so it does
 * not silence this.
 */
export function isIgnoredWhileSponsored(
  field: ActionConfigFieldBase,
  config: Record<string, unknown>
): boolean {
  return (
    field.ignoredWhenSponsored === true &&
    hasValue(field, config[field.key]) &&
    wouldBeSponsored(config, "network")
  );
}

/**
 * Whether a fee field holds a value while the form locks it (saved through
 * the API, or before the lock existed). The run ignores it, so the form warns.
 */
export function isIgnoredFee(
  field: ActionConfigFieldBase,
  config: Record<string, unknown>
): boolean {
  return (
    isUnsponsoredOnlyField(field) &&
    isConfigValueSet(config[field.key]) &&
    !evaluateShowWhen(field.enabledWhen?.when, config)
  );
}
