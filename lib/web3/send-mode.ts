// "Send as", stored as `sendMode`; the old `usePrivateMempool` flag is still read.
// Shared by the editor, save checks and the step cores.

import { BUNDLE_STEP_ACTION_TYPES } from "@/lib/workflow/executor/run-outcome-keys";

export const SEND_MODE = {
  TRANSACTION: "transaction",
  PRIVATE_RELAY: "private-relay",
  BUNDLE: "bundle",
  BUNDLE_AND_PUBLIC: "bundle-and-public",
} as const;

export type SendMode = (typeof SEND_MODE)[keyof typeof SEND_MODE];

/** The Send as modes that send a bundle to block builders. */
export const BUNDLE_SEND_MODES = [
  SEND_MODE.BUNDLE,
  SEND_MODE.BUNDLE_AND_PUBLIC,
] as const;

export type BundleSendMode = (typeof BUNDLE_SEND_MODES)[number];

/** Whether `mode` sends a bundle; use this, never a compare with "bundle". */
export function isBundleMode(mode: unknown): mode is BundleSendMode {
  return (BUNDLE_SEND_MODES as readonly unknown[]).includes(mode);
}

/**
 * What a chain offers, as /api/chains reports it, plus whether the caller's
 * organization may send bundles (unknown while it loads in the editor).
 */
export type SendModeChain = {
  usePrivateMempoolRpc?: boolean | null;
  bundleBuilders?: readonly string[] | null;
  bundlesEnabled?: boolean;
};

/** The chain lists block builders to send bundles to. */
export function chainHasBuilders(chain: SendModeChain | undefined): boolean {
  return (chain?.bundleBuilders?.length ?? 0) > 0;
}

/** A chain row has a relay only with the flag on and a relay URL set. */
export function chainHasPrivateRelay(row: {
  usePrivateMempoolRpc?: boolean | null;
  defaultPrivateRpcUrl?: string | null;
}): boolean {
  return row.usePrivateMempoolRpc === true && Boolean(row.defaultPrivateRpcUrl);
}

/** How to switch a step to Normal, in the editor's words and the API's. */
export const USE_NORMAL_HINT =
  'Set Send as to Normal transaction (sendMode: "transaction").';

/** The run-time refusal of Private relay on a chain without one. */
export function noPrivateRelayMessage(chainName: string): string {
  return `This step is set to Send as: Private relay, but ${chainName} has no private relay. ${USE_NORMAL_HINT}`;
}

type SendModeOption = {
  value: SendMode;
  label: string;
  /** For the closed field and hints; the menu shows `label`. */
  shortLabel: string;
  description: string;
  /** The line under the closed field; `description` when unset. */
  hint?: string;
  /** Short name for the canvas badge; none for Normal. */
  badge?: string;
  /** Whether the chain can send this way. */
  availableOn: (chain: SendModeChain | undefined) => boolean;
  /** Notice shown when picking this mode turns Sponsor gas off. */
  sponsorOffNotice?: string;
  /** Why a step set to this mode will not send so on a chain without it. */
  unavailableNotice?: (
    chainName: string,
    fallsBack: boolean,
    chain: SendModeChain | undefined
  ) => string;
};

// Where both bundle modes are offered, and what the editor says about them.
const BUNDLE_OPTION_FIELDS: Pick<
  SendModeOption,
  "availableOn" | "sponsorOffNotice" | "unavailableNotice"
> = {
  // Also needs the organization in the rollout; unknown counts as no.
  availableOn: (chain) =>
    chain?.bundlesEnabled === true && chainHasBuilders(chain),
  sponsorOffNotice:
    "Sponsor gas turned off: bundles are paid from your wallet.",
  unavailableNotice: (chainName, _fallsBack, chain) =>
    chain?.bundlesEnabled === false
      ? "Bundles are not turned on for this organization, so this step fails before sending."
      : `${chainName} has no block builders that take bundles, so this step fails before sending.`,
};

// Listed in menu order. A new mode is one more entry here.
export const SEND_MODE_OPTIONS: readonly SendModeOption[] = [
  {
    value: SEND_MODE.TRANSACTION,
    label: "Normal transaction",
    shortLabel: "Normal transaction",
    description:
      "Sent to the public mempool. Can be sponsored. A reverted send still pays gas.",
    availableOn: () => true,
  },
  {
    value: SEND_MODE.PRIVATE_RELAY,
    label: "Private relay (Flashbots Protect)",
    shortLabel: "Private relay",
    description:
      "Hidden from the public mempool until it lands and not included if it would revert, so a failed send costs no gas. Builders include it when they choose; there is no target block.",
    hint: "Hidden from the public mempool until it lands and not included if it would revert, so a failed send costs no gas.",
    badge: "PRIVATE",
    availableOn: (chain) => chain?.usePrivateMempoolRpc === true,
    sponsorOffNotice:
      "Sponsor gas turned off: private relay sends are paid from your wallet.",
    unavailableNotice: (chainName, fallsBack) =>
      fallsBack
        ? `${chainName} has no private relay, so this step sends to the public mempool.`
        : `${chainName} has no private relay, so this step fails before sending.`,
  },
  {
    value: SEND_MODE.BUNDLE,
    label: "Bundle to block builders",
    shortLabel: "Bundle",
    description:
      "Sent only to block builders, for the next few blocks. Failing or missing those blocks normally costs no gas.",
    hint: "The block builders you pick, companies that build the network's blocks, get your transaction privately for the next few blocks. They take the best offer. If your call would fail, for example because somebody else was first, you normally pay nothing. Rarely, a missed offer still lands later and costs gas. Builders can read your call. If it must not run late, put a deadline in it.",
    badge: "BUNDLE",
    ...BUNDLE_OPTION_FIELDS,
  },
  {
    value: SEND_MODE.BUNDLE_AND_PUBLIC,
    label: "Bundle and public",
    shortLabel: "Bundle and public",
    description:
      "Sent to block builders and the public mempool. Only one copy is mined; a public copy that reverts pays gas.",
    hint: "Sent to the block builders and to the public mempool too, from the first target block (or Not before, when set). Only one copy can be mined. If the public copy is mined and reverts, your wallet pays its gas. Anyone can see the public copy, and it stays valid until the wallet's next transaction. Each builder sees the calldata and gets valid signed transactions.",
    badge: "BUNDLE + PUBLIC",
    ...BUNDLE_OPTION_FIELDS,
  },
];

const SEND_MODE_VALUES: ReadonlySet<string> = new Set(Object.values(SEND_MODE));

/**
 * Choices a write action cannot send with yet, and why. Not offered there;
 * a config already saved with one keeps it and the editor says why.
 */
const UNSUPPORTED_SEND_MODES: Readonly<
  Record<string, Partial<Record<SendMode, string>>>
> = {
  "web3/batch-write-contract": {
    "private-relay": `Batch Write Contract can't send through the private relay yet, so this step fails before sending. Set Send as to Normal transaction (sendMode: "transaction"), or split the calls into Write Contract steps to keep them private.`,
  },
};

/** A bundle mode as messages name it: its label and its API value. */
export function bundleModeName(mode: BundleSendMode): string {
  return `${sendModeOption(mode).shortLabel} (sendMode: "${mode}")`;
}

/** A refusal's subject: "Send as: <mode>". */
export function sendAsSubject(mode: BundleSendMode): string {
  return `Send as: ${bundleModeName(mode)}`;
}

/** A config's bundle mode; Bundle when it resolves to no bundle mode. */
export function bundleModeOf(config: SendModeConfig): BundleSendMode {
  const mode = resolveSendMode(config);
  return isBundleMode(mode) ? mode : SEND_MODE.BUNDLE;
}

/** Why a bundle step with a Safe connection will not send: the editor, save and run time say it alike. */
export function bundleSafeRefusal(mode: BundleSendMode): string {
  return `${sendAsSubject(mode)} cannot send through a Safe or Roles connection yet. Use your wallet (EOA) connection, or set Send as to Normal transaction (sendMode: "transaction").`;
}

function bundleWriteContractOnly(mode: BundleSendMode): string {
  return `${bundleModeName(mode)} is only available on Write Contract steps. Set Send as to Normal transaction (sendMode: "transaction").`;
}

/** Why `actionType` cannot send as `mode`, or nothing when it can. */
export function unsupportedSendMode(
  actionType: unknown,
  mode: SendMode
): string | undefined {
  if (isBundleMode(mode)) {
    return typeof actionType === "string" &&
      BUNDLE_STEP_ACTION_TYPES.includes(actionType)
      ? undefined
      : bundleWriteContractOnly(mode);
  }
  return typeof actionType === "string"
    ? UNSUPPORTED_SEND_MODES[actionType]?.[mode]
    : undefined;
}

export const SEND_MODE_KEY = "sendMode";
export const LEGACY_PRIVATE_MEMPOOL_KEY = "usePrivateMempool";

export function isSendMode(value: unknown): value is SendMode {
  return typeof value === "string" && SEND_MODE_VALUES.has(value);
}

/** No `sendMode` set: missing, null or empty. */
function sendModeUnset(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/** A `sendMode` that is set but names no mode (wrong case, a typo, a boolean). */
export function unknownSendModeIssue(value: unknown): string | undefined {
  if (sendModeUnset(value) || isSendMode(value)) {
    return;
  }
  const names = SEND_MODE_OPTIONS.map(
    (option) => `"${option.value}" (${option.shortLabel})`
  );
  const known = `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
  return `sendMode must be ${known}, not ${JSON.stringify(value)}.`;
}

/**
 * `usePrivateMempool` as the old runtime read it: any truthy value (the string
 * "false" included) sent through the relay, so saved configs keep sending so.
 */
function readLegacyFlag(value: unknown): boolean | undefined {
  return value === undefined || value === null ? undefined : Boolean(value);
}

type SendModeConfig = { sendMode?: unknown; usePrivateMempool?: unknown };

/** The mode a config sends with: `sendMode`, else the legacy flag, else Normal. */
export function resolveSendMode(config: SendModeConfig): SendMode {
  if (isSendMode(config.sendMode)) {
    return config.sendMode;
  }
  return readLegacyFlag(config.usePrivateMempool) === true
    ? SEND_MODE.PRIVATE_RELAY
    : SEND_MODE.TRANSACTION;
}

/** The step sends as a bundle: one reading for its value reservation key and its send route. */
export function sendsAsBundle(config: SendModeConfig): boolean {
  return isBundleMode(resolveSendMode(config));
}

/** Where a bundle step runs within its run, past its node: For Each iteration, loop-back pass. */
export type BundleStepPosition = { iterationIndex?: number; loopPass?: number };

/** The step key's position fields: the pass only above 0, so a run without a loop back keeps its keys. */
export function bundleStepPosition(step: {
  iterationIndex?: number;
  loopPass?: number;
}): BundleStepPosition {
  return {
    ...(step.iterationIndex !== undefined && {
      iterationIndex: step.iterationIndex,
    }),
    ...(step.loopPass !== undefined &&
      step.loopPass > 0 && { loopPass: step.loopPass }),
  };
}

/** One bundle step: its run, node and position in the run. */
export type BundleStepKey = {
  executionId: string;
  nodeId: string;
} & BundleStepPosition;

/** The same bundle step: run, node, For Each iteration and loop-back pass (pass 0 equals unset). */
export function sameBundleStep(a: BundleStepKey, b: BundleStepKey): boolean {
  if (a.executionId !== b.executionId || a.nodeId !== b.nodeId) {
    return false;
  }
  const left = bundleStepPosition(a);
  const right = bundleStepPosition(b);
  return (
    left.iterationIndex === right.iterationIndex &&
    left.loopPass === right.loopPass
  );
}

/** The step a recorded bundle entry names; undefined when it names no node. */
export function bundleEntryStep(entry: {
  executionId: string;
  node?: { id: string } & BundleStepPosition;
}): BundleStepKey | undefined {
  if (!entry.node) {
    return;
  }
  return {
    executionId: entry.executionId,
    nodeId: entry.node.id,
    ...bundleStepPosition(entry.node),
  };
}

/** Saved with the old "(Flashbots)" network entry and not edited since. */
export function isLegacyPrivateRelayConfig(config: SendModeConfig): boolean {
  return (
    sendModeUnset(config.sendMode) &&
    readLegacyFlag(config.usePrivateMempool) === true
  );
}

/** Any stored `usePrivateMempool` (null is unset) with no `sendMode`, kept as saved on import. */
export function hasLegacyFlagOnly(config: SendModeConfig): boolean {
  return (
    sendModeUnset(config.sendMode) &&
    config.usePrivateMempool !== undefined &&
    config.usePrivateMempool !== null
  );
}

export function sendModeOption(mode: SendMode): SendModeOption {
  return (
    SEND_MODE_OPTIONS.find((option) => option.value === mode) ??
    SEND_MODE_OPTIONS[0]
  );
}

/**
 * How a step asks for the relay at run time: not at all, required (`sendMode`;
 * refused where there is none unless `strict` is false), or only where there is
 * one (the legacy flag alone, which sends publicly elsewhere, as it always did).
 */
type RelayUse = "none" | "required" | "if-available";

export function relayUseOf(config: SendModeConfig): RelayUse {
  if (resolveSendMode(config) !== SEND_MODE.PRIVATE_RELAY) {
    return "none";
  }
  return isLegacyPrivateRelayConfig(config) ? "if-available" : "required";
}

export function availableSendModes(
  chain: SendModeChain | undefined
): SendModeOption[] {
  return SEND_MODE_OPTIONS.filter((option) => option.availableOn(chain));
}

/**
 * The keys the editor writes for a mode; the legacy key is kept in agreement
 * for older executors during a rolling deploy and for API clients that read it.
 */
export function sendModeUpdates(mode: SendMode): [string, unknown][] {
  return [
    [SEND_MODE_KEY, mode],
    [LEGACY_PRIVATE_MEMPOOL_KEY, mode === SEND_MODE.PRIVATE_RELAY],
  ];
}

/**
 * A `sendMode` and a `usePrivateMempool` that say different things. Either is
 * accepted alone; together they must agree.
 */
export function sendModeConflict(config: SendModeConfig): string | undefined {
  const legacy = readLegacyFlag(config.usePrivateMempool);
  if (!isSendMode(config.sendMode) || legacy === undefined) {
    return;
  }
  if (legacy === (config.sendMode === SEND_MODE.PRIVATE_RELAY)) {
    return;
  }
  return `sendMode "${config.sendMode}" and usePrivateMempool ${JSON.stringify(config.usePrivateMempool)} disagree. Send sendMode alone, or pair usePrivateMempool: true with "${SEND_MODE.PRIVATE_RELAY}" and usePrivateMempool: false with "${SEND_MODE.TRANSACTION}", "${SEND_MODE.BUNDLE}" or "${SEND_MODE.BUNDLE_AND_PUBLIC}".`;
}

/** New values of the legacy key must be booleans or null (unset, as for sendMode); older stored ones are read as before. */
export function legacyFlagTypeIssue(value: unknown): string | undefined {
  if (value === undefined || value === null || typeof value === "boolean") {
    return;
  }
  return `usePrivateMempool must be true or false, not ${JSON.stringify(value)}. To choose how the step sends, set sendMode to "${SEND_MODE.TRANSACTION}" or "${SEND_MODE.PRIVATE_RELAY}".`;
}
