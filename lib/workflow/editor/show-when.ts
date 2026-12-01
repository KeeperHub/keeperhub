/**
 * Evaluates a `showWhen` field predicate against the current config.
 *
 * Supports five variants:
 *   1. { field, equals }       - simple equality against a stored field
 *   2. { field, oneOf }        - membership against a stored field
 *   3. { field, notEquals }    - any stored value but this one, absent included
 *   4. { computed, ... }       - live-derived value (no persistence)
 *   5. { all: [...] }          - every listed predicate holds
 *
 * `all` exists because a hidden field keeps its stored value: a field that
 * depends on `format` alone would still render after the operation that owns
 * `format` is switched away. Gating on the operation as well closes that.
 *
 * The computed variant is how we express "render this field only when
 * another field's derived property matches" without persisting the
 * derived value in the workflow config. Add new kinds by extending the
 * ShowWhen union below and the switch in `evaluateComputed`.
 *
 * Every computed kind must be total: this runs on each render of a node's
 * config form and while assembling the AI prompt's example configs, where a
 * field holds placeholder text rather than a real value.
 */
import { deriveStateMutability } from "@/lib/abi/mutability";
import { getChainIdFromNetwork } from "@/lib/rpc/network-utils";
import { simulatesNextBlock } from "@/lib/web3/next-block-limits";
import { SEND_MODE } from "@/lib/web3/send-mode";
import { isSponsorshipSupported } from "@/lib/web3/sponsorship-chains-meta";
import {
  isGasSponsorshipEnabled,
  resolveSponsorGas,
} from "@/lib/web3/sponsorship-feature-flag";
import { editorSendModeOn } from "@/lib/workflow/editor/send-mode-chains";
import {
  actionTakesWeb3Connection,
  isSafeWeb3Connection,
} from "@/lib/workflow/web3-connection";

export type ShowWhen =
  | { field: string; equals: string }
  | { field: string; oneOf: string[] }
  | { field: string; notEquals: string }
  | {
      computed: "abiFunctionMutability";
      abiField: string;
      functionField: string;
      equals: string;
    }
  | { computed: "sponsorshipSupported"; networkField: string }
  | { computed: "notSponsored"; networkField: string }
  | { computed: "simulatesNextBlock" }
  | { all: ShowWhen[] };

function evaluateComputed(
  showWhen: Extract<ShowWhen, { computed: string }>,
  config: Record<string, unknown>
): boolean {
  if (showWhen.computed === "abiFunctionMutability") {
    const abi = (config[showWhen.abiField] as string | undefined) || "";
    const funcName =
      (config[showWhen.functionField] as string | undefined) || "";
    if (!(abi && funcName)) {
      return false;
    }
    return deriveStateMutability(abi, funcName) === showWhen.equals;
  }
  if (showWhen.computed === "sponsorshipSupported") {
    return isNetworkSponsorable(config[showWhen.networkField]);
  }
  if (showWhen.computed === "simulatesNextBlock") {
    return simulatesNextBlock(config);
  }
  if (showWhen.computed === "notSponsored") {
    return !wouldBeSponsored(config, showWhen.networkField);
  }
  return false;
}

function isNetworkSponsorable(network: unknown): boolean {
  if (typeof network !== "string" && typeof network !== "number") {
    return false;
  }
  try {
    return isSponsorshipSupported(getChainIdFromNetwork(network));
  } catch {
    // An unset or unrecognised network cannot be sponsored, and
    // getChainIdFromNetwork throws rather than returning a sentinel.
    return false;
  }
}

/**
 * Whether a write node would take the gas-sponsored route, as far as the
 * editor can tell: the deployment flag, a covered network, the Sponsor gas
 * toggle, Send as left at Normal, and no explicit Safe sender. A "default"
 * connection that org policy resolves to a Safe is not visible here.
 */
export function wouldBeSponsored(
  config: Record<string, unknown>,
  networkField: string
): boolean {
  const privateMempool =
    editorSendModeOn(config, networkField) !== SEND_MODE.TRANSACTION;
  // A stale value on a step that ignores it changes nothing at run time.
  const viaSafe =
    actionTakesWeb3Connection(config.actionType) &&
    isSafeWeb3Connection(config.web3Connection);
  return (
    isGasSponsorshipEnabled() &&
    resolveSponsorGas(config.sponsorGas) &&
    !privateMempool &&
    !viaSafe &&
    !simulatesNextBlock(config) &&
    isNetworkSponsorable(config[networkField])
  );
}

export function evaluateShowWhen(
  showWhen: ShowWhen | undefined,
  config: Record<string, unknown>
): boolean {
  if (!showWhen) {
    return true;
  }
  if ("all" in showWhen) {
    return showWhen.all.every((predicate) =>
      evaluateShowWhen(predicate, config)
    );
  }
  if ("computed" in showWhen) {
    return evaluateComputed(showWhen, config);
  }
  const dependentValue = config[showWhen.field];
  if ("oneOf" in showWhen) {
    return showWhen.oneOf.includes(dependentValue as string);
  }
  if ("notEquals" in showWhen) {
    return dependentValue !== showWhen.notEquals;
  }
  return dependentValue === showWhen.equals;
}
