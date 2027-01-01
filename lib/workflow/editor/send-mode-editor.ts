import { isToggleValue } from "@/lib/utils";
import {
  BUNDLE_SETTING_KEYS,
  BUNDLE_SETTING_LABELS,
} from "@/lib/web3/bundles/settings";
import { simulatesNextBlock } from "@/lib/web3/next-block-limits";
import {
  availableSendModes,
  bundleSafeRefusal,
  chainHasBuilders,
  isBundleMode,
  isLegacyPrivateRelayConfig,
  LEGACY_PRIVATE_MEMPOOL_KEY,
  resolveSendMode,
  SEND_MODE,
  SEND_MODE_KEY,
  type SendMode,
  sendModeConflict,
  sendModeOption,
  sendModeUpdates,
  unknownSendModeIssue,
  unsupportedSendMode,
} from "@/lib/web3/send-mode";
import { resolveSponsorGas } from "@/lib/web3/sponsorship-feature-flag";
import {
  isConfigValueSet,
  UNSPONSORED_ONLY_FIELD_KEYS,
} from "@/lib/web3/unsponsored-only-fields";
import {
  type EditorChain,
  editorChainOf,
  editorSendModeOn,
  getEditorBundlesEnabled,
} from "@/lib/workflow/editor/send-mode-chains";
import { wouldBeSponsored } from "@/lib/workflow/editor/show-when";
import { valueContainsTemplate } from "@/lib/workflow/template-ref";
import { FEE_LABELS } from "@/plugins/field-fragments";
import {
  type ActionConfigFieldBase,
  findActionById,
  flattenConfigFields,
  isFieldShown,
} from "@/plugins/registry";

/** Config writes, applied in order in one tick. */
export type ConfigWrites = [string, unknown][];

/** What one editor choice writes, how to take it back, and what to tell the user. */
export type SendModeChange = {
  writes: ConfigWrites;
  undo: ConfigWrites;
  /** Values that must still hold for the notice to show; `writes` when unset. */
  wrote?: ConfigWrites;
  /** Fees to put back on Undo when the change made the node clear them. */
  restoreIfCleared?: ConfigWrites;
  notice?: string;
};

const SPONSOR_GAS_KEY = "sponsorGas";

const SPONSOR_ON_NOTICE =
  "Send as changed to Normal transaction (public mempool): only normal sends can be sponsored.";

/** Why Sponsor gas shows off while Send as is `mode`. */
export function sponsorOffHint(mode: SendMode): string {
  return `Off because Send as is ${sendModeOption(mode).shortLabel}. Turning it on sets Send as to Normal transaction.`;
}

const LEGACY_UNRESOLVED_NOTICE =
  "This step uses the private relay where its network has one, otherwise the public mempool.";

function networkChangeNotice(mode: SendMode, chain: EditorChain): string {
  const prefix = "Send as changed to Normal transaction (public mempool):";
  if (isBundleMode(mode) && chainHasBuilders(chain)) {
    return `${prefix} bundles are not turned on for this organization.`;
  }
  const lacks = isBundleMode(mode)
    ? "no block builders that take bundles"
    : "no private relay";
  return `${prefix} ${chain.name ?? "this network"} has ${lacks}.`;
}

function actionLabel(config: Record<string, unknown>): string {
  return typeof config.actionType === "string"
    ? (findActionById(config.actionType)?.label ?? "This action")
    : "This action";
}

/**
 * How an old flag's eth_call check meets a relay that refuses it: `fails` by
 * default and at Next block; with `strict: false` at Latest it runs on the regular RPC.
 * `unknown`: a template decides strict or Simulate at only at run time.
 */
type LegacyCheck = "fails" | "next-block" | "public-check" | "unknown";

function legacyCheckOf(config: Record<string, unknown>): LegacyCheck {
  const strictKnown = !valueContainsTemplate(config.strict);
  if (strictKnown && config.strict !== false) {
    return "fails";
  }
  if (valueContainsTemplate(config.simulateAt)) {
    return "unknown";
  }
  if (simulatesNextBlock(config)) {
    return "next-block";
  }
  return strictKnown ? "public-check" : "unknown";
}

/** Which templated setting may make the check fail, and when. */
function templatedCheckNote(
  config: Record<string, unknown>,
  outcome: string
): string {
  const parts: [string, string][] = [];
  if (valueContainsTemplate(config.strict)) {
    parts.push(["strict", "strict resolves to anything but false"]);
  }
  if (valueContainsTemplate(config.simulateAt)) {
    parts.push(["Simulate at", "Simulate at resolves to Next block"]);
  }
  const fields = parts.map(([field]) => field).join(" and ");
  const risks = parts.map(([, risk]) => risk).join(" or ");
  return `A template sets this step's ${fields}: when ${risks}, ${outcome}.`;
}

/** An old flag on an action without the relay option: it runs as before, on the relay where there is one. */
function legacyUnsupportedNotice(
  config: Record<string, unknown>,
  chainName: string | undefined,
  check: LegacyCheck
): string {
  const saved = `This step was saved with the old "(Flashbots)" network, so it still sends through`;
  const label = actionLabel(config);
  const fix =
    "Set Send as to Normal transaction to send publicly, or split the calls into Write Contract steps to keep them private.";
  if (chainName !== undefined) {
    const sent = `${saved} ${chainName}'s private relay.`;
    if (check === "unknown") {
      return `${sent} The relay refuses ${label}'s eth_call check. With strict: false at Latest block that check runs on ${chainName}'s regular RPC (your calls are public there) and the transaction still goes through the private relay. ${templatedCheckNote(config, "every run fails before sending")} ${fix}`;
    }
    if (check === "public-check") {
      return `${sent} The relay refuses ${label}'s eth_call check, so with strict: false that check runs on ${chainName}'s regular RPC (your calls are public there), and the transaction still goes through the private relay.`;
    }
    const why =
      check === "next-block"
        ? "checks its calls as of the next block first, which the private relay refuses, and strict: false does not move that check elsewhere"
        : "checks its calls with eth_call first, which the private relay refuses";
    return `${sent} ${label} ${why}, so every run fails before sending. ${fix}`;
  }
  const sent = `${saved} the private relay where its network has one, otherwise the public mempool.`;
  if (check === "unknown") {
    return `${sent} On a relay that refuses ${label}'s eth_call check (such as Flashbots Protect), strict: false at Latest block runs that check on the network's regular RPC (your calls are public there). ${templatedCheckNote(config, "it fails there before sending")} ${fix}`;
  }
  if (check === "public-check") {
    return `${sent} On a relay that refuses ${label}'s eth_call check (such as Flashbots Protect), strict: false runs that check on the network's regular RPC (your calls are public there), and the transaction still goes through the relay.`;
  }
  const why =
    check === "next-block"
      ? "checks its calls as of the next block first; on a relay that refuses that (such as Flashbots Protect) it fails before sending, strict: false included."
      : "checks its calls with eth_call first; on a relay that refuses it (such as Flashbots Protect) it fails before sending.";
  return `${sent} ${label} ${why} ${fix}`;
}

function actionFields(config: Record<string, unknown>) {
  const action =
    typeof config.actionType === "string"
      ? findActionById(config.actionType)
      : undefined;
  return action ? flattenConfigFields(action.configFields) : [];
}

function sendModeFieldOf(
  config: Record<string, unknown>
): ActionConfigFieldBase | undefined {
  return actionFields(config).find((field) => field.key === SEND_MODE_KEY);
}

export function hasSendModeField(config: Record<string, unknown>): boolean {
  return sendModeFieldOf(config) !== undefined;
}

/** The network field a Send as field follows. */
export function networkKeyOf(
  field: Pick<ActionConfigFieldBase, "networkField">
): string {
  return field.networkField ?? "network";
}

/** The network field Send as follows, when the node has Send as. */
export function sendModeNetworkField(
  config: Record<string, unknown>
): string | undefined {
  const field = sendModeFieldOf(config);
  return field ? networkKeyOf(field) : undefined;
}

/** The chain the node's Send as network names, once the chain list is known. */
function sendModeChainOf(
  config: Record<string, unknown>
): EditorChain | undefined {
  const networkField = sendModeNetworkField(config);
  return networkField ? editorChainOf(config[networkField]) : undefined;
}

/** Send as as the editor shows it (see editorSendModeOn); Normal without the field. */
export function editorSendMode(config: Record<string, unknown>): SendMode {
  const networkField = sendModeNetworkField(config);
  return networkField
    ? editorSendModeOn(config, networkField)
    : SEND_MODE.TRANSACTION;
}

/** Whether the form shows the bundle settings under Send as. */
export function hasBundleSettings(config: Record<string, unknown>): boolean {
  const mode = editorSendMode(config);
  return isBundleMode(mode) && !unsupportedSendMode(config.actionType, mode);
}

function notNormal(config: Record<string, unknown>): boolean {
  return editorSendMode(config) !== SEND_MODE.TRANSACTION;
}

/**
 * Sponsor gas as the form shows it: off whenever Send as is not Normal. A
 * value that is neither on nor off shows as stored, so it can be reset.
 */
export function shownSponsorGas(
  config: Record<string, unknown>,
  key = SPONSOR_GAS_KEY
): unknown {
  return notNormal(config) && isToggleValue(config[key]) ? false : config[key];
}

function sponsorGasField(
  config: Record<string, unknown>
): ActionConfigFieldBase | undefined {
  return actionFields(config).find((field) => field.key === SPONSOR_GAS_KEY);
}

/** Sponsor gas is shown on this node and on. */
function sponsorGasOn(config: Record<string, unknown>): boolean {
  const field = sponsorGasField(config);
  return (
    field !== undefined &&
    isFieldShown(field, config) &&
    resolveSponsorGas(config[SPONSOR_GAS_KEY])
  );
}

/**
 * A stored value as Undo can write it back: the editor's adapter turns null and
 * numbers into strings ("null", "0"), so those are cleared or read as booleans.
 */
function undoValue(key: string, value: unknown): unknown {
  if (value === null) {
    return;
  }
  if (typeof value === "number" && key === LEGACY_PRIVATE_MEMPOOL_KEY) {
    return Boolean(value);
  }
  return typeof value === "number" && key === SPONSOR_GAS_KEY
    ? undefined
    : value;
}

/** The change, with Undo taking back every written key and any cleared fee. */
function changeOf(
  config: Record<string, unknown>,
  writes: ConfigWrites,
  notice?: string
): SendModeChange {
  return {
    writes,
    undo: writes.map(([key]) => [key, undoValue(key, config[key])]),
    restoreIfCleared: UNSPONSORED_ONLY_FIELD_KEYS.filter((fee) =>
      isConfigValueSet(config[fee])
    ).map((fee) => [fee, config[fee]]),
    notice,
  };
}

// Bundle-only keys a save refuses under any other Send as, with their editor names.
const BUNDLE_ONLY_KEYS: Readonly<Record<string, string>> = {
  [BUNDLE_SETTING_KEYS.notBefore]: BUNDLE_SETTING_LABELS.notBefore,
  [BUNDLE_SETTING_KEYS.sendAheadBlocks]: "Send ahead",
  [BUNDLE_SETTING_KEYS.fallback]: BUNDLE_SETTING_LABELS.fallback,
};

/** "A", "A and B", "A, B and C". */
function listNames(names: string[]): string {
  return names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** "Not before was cleared: it only applies to ...", or "A and B were cleared: they only apply to ...". */
function clearedSentence(names: string[], modes: string): string | undefined {
  if (names.length === 0) {
    return;
  }
  return names.length === 1
    ? `${names[0]} was cleared: it only applies to ${modes}.`
    : `${listNames(names)} were cleared: they only apply to ${modes}.`;
}

/** Names the keys cleared: Not before and Send ahead serve both bundle modes, If not won Bundle alone. */
function bundleOnlyClearedNotice(cleared: ConfigWrites): string | undefined {
  const keys = cleared.map(([key]) => key);
  const bundleOnly = keys.filter((key) => key === BUNDLE_SETTING_KEYS.fallback);
  const bothModes = keys.filter((key) => key !== BUNDLE_SETTING_KEYS.fallback);
  const sentences = [
    clearedSentence(
      bothModes.map((key) => BUNDLE_ONLY_KEYS[key]),
      "Send as Bundle or Bundle and public"
    ),
    clearedSentence(
      bundleOnly.map((key) => BUNDLE_ONLY_KEYS[key]),
      "Send as Bundle"
    ),
  ].filter((text): text is string => text !== undefined);
  return sentences.length > 0 ? sentences.join(" ") : undefined;
}

/** The notices of one change, in order, as one text. */
function joinNotices(...notices: (string | undefined)[]): string | undefined {
  const text = notices.filter(Boolean).join(" ");
  return text === "" ? undefined : text;
}

/** Clears Not before, Send ahead and If not won when set, for a Send as that is not a bundle. */
function bundleOnlyClears(config: Record<string, unknown>): ConfigWrites {
  return Object.keys(BUNDLE_ONLY_KEYS)
    .filter((key) => isConfigValueSet(config[key]))
    .map((key) => [key, undefined]);
}

/**
 * Back to Normal from another mode. Sponsor gas that was never set showed off,
 * so it stays off rather than turning sponsorship on unseen.
 */
function toNormalWrites(config: Record<string, unknown>): ConfigWrites {
  const writes = [
    ...sendModeUpdates(SEND_MODE.TRANSACTION),
    ...bundleOnlyClears(config),
  ];
  if (
    notNormal(config) &&
    sponsorGasField(config) !== undefined &&
    (config[SPONSOR_GAS_KEY] === undefined || config[SPONSOR_GAS_KEY] === null)
  ) {
    writes.push([SPONSOR_GAS_KEY, false]);
  }
  return writes;
}

/**
 * The bundle's Priority Fee and Max Fee also count for the other choices, so
 * leaving a bundle says that they stay. A sponsored send ignores them.
 */
function keptFeesNotice(
  config: Record<string, unknown>,
  writes: ConfigWrites
): string | undefined {
  const names = [
    ["priorityFeeGwei", FEE_LABELS.priorityFee],
    ["maxFeeGwei", FEE_LABELS.maxFee],
  ]
    .filter(([key]) => isConfigValueSet(config[key]))
    .map(([, name]) => name);
  const networkKey = sendModeNetworkField(config);
  const after = { ...config, ...Object.fromEntries(writes) };
  if (
    !isBundleMode(editorSendMode(config)) ||
    names.length === 0 ||
    (networkKey !== undefined && wouldBeSponsored(after, networkKey))
  ) {
    return;
  }
  return names.length === 1
    ? `${names[0]} was kept, because it also counts for this choice. It is under Advanced.`
    : `${listNames(names)} were kept, because they also count for this choice. They are under Advanced.`;
}

/** Picking a Send as choice. Anything but Normal turns Sponsor gas off. */
export function pickSendMode(
  config: Record<string, unknown>,
  mode: SendMode
): SendModeChange {
  // Between the bundle modes nothing is cleared; Bundle and public ignores If not won.
  const cleared = isBundleMode(mode) ? [] : bundleOnlyClears(config);
  const clearNotice = bundleOnlyClearedNotice(cleared);
  if (mode === SEND_MODE.TRANSACTION) {
    const normal = toNormalWrites(config);
    return changeOf(
      config,
      normal,
      joinNotices(clearNotice, keptFeesNotice(config, normal))
    );
  }
  const writes = [...sendModeUpdates(mode), ...cleared];
  let sponsorNotice: string | undefined;
  if (sponsorGasOn(config)) {
    writes.push([SPONSOR_GAS_KEY, false]);
    sponsorNotice = sendModeOption(mode).sponsorOffNotice;
  }
  return changeOf(
    config,
    writes,
    joinNotices(
      sponsorNotice,
      clearNotice,
      isBundleMode(mode) ? undefined : keptFeesNotice(config, writes)
    )
  );
}

/**
 * Turning Sponsor gas on sets Send as back to Normal; other settings stay.
 * Reset (`undefined`) only clears the key: it shows off while Send as is not Normal.
 */
export function switchSponsorGas(
  config: Record<string, unknown>,
  next: boolean | undefined,
  key = SPONSOR_GAS_KEY
): SendModeChange {
  const writes: ConfigWrites = [[key, next]];
  if (next !== true || !notNormal(config)) {
    return changeOf(config, writes);
  }
  const cleared = bundleOnlyClears(config);
  writes.push(...sendModeUpdates(SEND_MODE.TRANSACTION), ...cleared);
  return changeOf(
    config,
    writes,
    joinNotices(SPONSOR_ON_NOTICE, bundleOnlyClearedNotice(cleared))
  );
}

/** A network pick: Send as the new chain lacks falls back to Normal, with a notice. */
export function chooseNetwork(
  config: Record<string, unknown>,
  chain: EditorChain,
  networkKey: string
): SendModeChange {
  const network: ConfigWrites = [[networkKey, String(chain.chainId)]];
  const none: SendModeChange = { writes: [], undo: [], wrote: network };
  if (sendModeNetworkField(config) !== networkKey) {
    return none;
  }
  const shown = editorSendMode(config);
  // The picker's row has no rollout flag; a rollout not known yet keeps Bundle.
  const target = { ...chain, bundlesEnabled: getEditorBundlesEnabled() };
  const kept =
    shown === SEND_MODE.TRANSACTION ||
    availableSendModes(target).some((option) => option.value === shown) ||
    bundleRolloutUnknown(shown, target);
  // The old flag alone uses a relay only where there is one: it stays as saved.
  if (kept || isLegacyPrivateRelayConfig(config)) {
    return none;
  }
  const writes = toNormalWrites(config);
  const change = changeOf(
    config,
    writes,
    joinNotices(
      networkChangeNotice(shown, target),
      bundleOnlyClearedNotice(bundleOnlyClears(config)),
      keptFeesNotice(config, [...network, ...writes])
    )
  );
  return {
    ...change,
    // Undo puts the network back too; the notice goes once it changes again.
    undo: [[networkKey, config[networkKey]], ...change.undo],
    wrote: [...network, ...writes],
  };
}

type SendModeWarning = {
  text: string;
  unsupported: boolean;
  /** The step stops before sending (not a public send). */
  fails: boolean;
  /** The keys disagree or name no mode: fixed by the warning's buttons. */
  keys?: boolean;
  /** A note only: the step still sends through the relay. */
  sendsPrivately?: boolean;
};

/** "Keep <mode>" is offered on a keys warning: the step and chain offer the shown mode. */
export function keepsShownMode(config: Record<string, unknown>): boolean {
  const mode = editorSendMode(config);
  return (
    mode !== SEND_MODE.TRANSACTION &&
    sendModeOption(mode).availableOn(sendModeChainOf(config)) &&
    !unsupportedSendMode(config.actionType, mode)
  );
}

/** Names the buttons under a keys warning: the Send as select does not fire for its shown value. */
function keysFixHint(config: Record<string, unknown>): string {
  return keepsShownMode(config)
    ? `Pick Use Normal transaction or Keep ${sendModeOption(editorSendMode(config)).shortLabel} to fix it.`
    : "Pick Use Normal transaction to fix it.";
}

const CONFLICT_PREFIX = "This step's saved Send as settings disagree.";

/** A stored conflict runs as `sendMode` and a save keeps it; the rest is checked on aligned keys. */
function conflictWarning(config: Record<string, unknown>): SendModeWarning {
  const mode = resolveSendMode(config);
  const aligned = sendModeWarning({
    ...config,
    [LEGACY_PRIVATE_MEMPOOL_KEY]: mode === SEND_MODE.PRIVATE_RELAY,
  });
  if (aligned) {
    // The unsupported text already names Normal transaction.
    const hint = aligned.unsupported ? "" : ` ${keysFixHint(config)}`;
    return {
      ...aligned,
      text: `${CONFLICT_PREFIX} ${aligned.text}${hint}`,
      keys: true,
    };
  }
  return {
    text: `${CONFLICT_PREFIX} It runs as ${sendModeOption(mode).shortLabel}; saving keeps them as they are, but a new network or action needs the fix first. ${keysFixHint(config)}`,
    unsupported: false,
    fails: false,
    keys: true,
  };
}

/** Keys to fix: an unknown `sendMode`, or both keys set and in conflict. */
function keysIssue(config: Record<string, unknown>): string | undefined {
  return (
    unknownSendModeIssue(config[SEND_MODE_KEY]) ?? sendModeConflict(config)
  );
}

/** The chain has builders but the organization's rollout is not known yet. */
function bundleRolloutUnknown(mode: SendMode, chain: EditorChain): boolean {
  return (
    isBundleMode(mode) &&
    chain.bundlesEnabled === undefined &&
    chainHasBuilders(chain)
  );
}

/** A bundle step that signs through a Safe, which cannot bundle yet. */
function bundleWarning(
  config: Record<string, unknown>,
  mode: SendMode
): SendModeWarning | undefined {
  if (unsupportedSendMode(config.actionType, mode)) {
    return;
  }
  if (
    isBundleMode(mode) &&
    String(config.web3Connection ?? "").startsWith("safe:")
  ) {
    return {
      text: bundleSafeRefusal(mode),
      unsupported: true,
      fails: true,
    };
  }
  return;
}

/**
 * Why the node will not send as its Send as says (the step or chain lacks it),
 * or why its keys need fixing. A step that sends publicly instead does not fail.
 */
export function sendModeWarning(
  config: Record<string, unknown>
): SendModeWarning | undefined {
  if (unknownSendModeIssue(config[SEND_MODE_KEY])) {
    // Refused when the step runs.
    return {
      text: `This step's saved Send as value is not a known choice, so the step fails before sending. ${keysFixHint(config)}`,
      unsupported: false,
      fails: true,
      keys: true,
    };
  }
  if (sendModeConflict(config)) {
    return conflictWarning(config);
  }
  const mode = editorSendMode(config);
  const chain = sendModeChainOf(config);
  const option = sendModeOption(mode);
  const bundleIssue = isBundleMode(mode)
    ? bundleWarning(config, mode)
    : undefined;
  if (bundleIssue) {
    return bundleIssue;
  }
  const noRelay =
    chain !== undefined &&
    !option.availableOn(chain) &&
    !bundleRolloutUnknown(mode, chain);
  // The old flag alone uses a relay only where there is one: elsewhere it sends
  // publicly, on any action, as it always did.
  const legacy = isLegacyPrivateRelayConfig(config);
  const unsupported = unsupportedSendMode(config.actionType, mode);
  if (unsupported && !legacy) {
    return { text: unsupported, unsupported: true, fails: true };
  }
  // The old flag runs its eth_call check on the relay. A refusal over HTTP is
  // retried on the strict: false fallback, except at Next block (unsupported).
  if (unsupported && !noRelay) {
    const check = legacyCheckOf(config);
    return {
      text: legacyUnsupportedNotice(
        config,
        chain && (chain.name ?? "this network"),
        check
      ),
      unsupported: true,
      fails: check !== "public-check",
      // A templated network may have no relay: no PRIVATE badge there.
      ...(check === "public-check" &&
        chain !== undefined && { sendsPrivately: true }),
    };
  }
  if (!noRelay) {
    // Shown once the list loaded (or failed) and the network still does not resolve.
    return legacy && chain === undefined && mode !== SEND_MODE.TRANSACTION
      ? { text: LEGACY_UNRESOLVED_NOTICE, unsupported: false, fails: false }
      : undefined;
  }
  // Only the private relay can fall back to a public send.
  const fallsBack =
    mode === SEND_MODE.PRIVATE_RELAY && (config.strict === false || legacy);
  const text = option.unavailableNotice?.(
    chain?.name ?? "This network",
    fallsBack,
    chain
  );
  return text ? { text, unsupported: false, fails: !fallsBack } : undefined;
}

/** Whether picking `mode` changes anything: another mode, or keys to fix. */
export function pickChanges(
  config: Record<string, unknown>,
  mode: SendMode
): boolean {
  return mode !== editorSendMode(config) || keysIssue(config) !== undefined;
}

/**
 * Every value the new action's form holds, so the notice (and its Undo of the
 * whole switch) goes once the user changes any of them. The integration is picked later.
 */
function untouchedAfterSwitch(after: Record<string, unknown>): ConfigWrites {
  const keys = new Set([
    ...Object.keys(after),
    ...actionFields(after).map((field) => field.key),
  ]);
  keys.delete("integrationId");
  return [...keys].map((key) => [key, after[key]]);
}

/** A form's own fill: no text typed or picked (empty rows, off flags, empty lists). */
function holdsNoInput(value: unknown, nested = false): boolean {
  if (value === undefined || value === null || value === "") {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every((item) => holdsNoInput(item, true));
  }
  if (typeof value === "object") {
    return Object.values(value).every((item) => holdsNoInput(item, true));
  }
  if (typeof value !== "string") {
    return nested && value === false;
  }
  if (nested && value === "false") {
    return true;
  }
  const text = value.trim();
  if (!(text.startsWith("[") || text.startsWith("{"))) {
    return text === "";
  }
  try {
    return holdsNoInput(JSON.parse(text), true);
  } catch {
    return false;
  }
}

/**
 * Whether the step is as the action switch left it, so its Undo loses nothing
 * the user did. Send as, the action and the network must match exactly; a key
 * the switch left unset may since hold a field's mount fill or default.
 */
export function untouchedSinceSwitch(
  config: Record<string, unknown>,
  wrote: ConfigWrites
): boolean {
  const exact = new Set([
    "actionType",
    SEND_MODE_KEY,
    LEGACY_PRIVATE_MEMPOOL_KEY,
    sendModeNetworkField(config) ?? "network",
  ]);
  const defaults = new Map(
    actionFields(config).map((field) => [field.key, field.defaultValue])
  );
  return wrote.every(([key, recorded]) => {
    const value = config[key];
    if (Object.is(value, recorded)) {
      return true;
    }
    if (exact.has(key) || isConfigValueSet(recorded)) {
      return false;
    }
    const fallback = defaults.get(key);
    return (
      holdsNoInput(value) ||
      (fallback !== undefined && String(fallback) === String(value))
    );
  });
}

/**
 * The notice when an action switch set Send as back to Normal because the new
 * action cannot send privately. The caller's Undo puts back the whole config.
 */
export function actionSwitchNotice(
  before: Record<string, unknown>,
  after: Record<string, unknown>
): SendModeChange | undefined {
  // The stored mode: the editor shows an old flag as Normal while chains load.
  const was = hasSendModeField(before)
    ? resolveSendMode(before)
    : SEND_MODE.TRANSACTION;
  if (
    was === SEND_MODE.TRANSACTION ||
    editorSendMode(after) !== SEND_MODE.TRANSACTION ||
    !unsupportedSendMode(after.actionType, was)
  ) {
    return;
  }
  const label = actionLabel(after);
  const chain = sendModeChainOf(before);
  const legacy = isLegacyPrivateRelayConfig(before);
  let notice = `Send as changed to Normal transaction (public mempool): ${label} can't send through the private relay yet.`;
  if (isBundleMode(was)) {
    notice =
      "Send as changed to Normal transaction (public mempool): only Write Contract can send as a bundle.";
  } else if (legacy && chain === undefined) {
    // Network not known yet: the old flag may have sent publicly already.
    notice = `Send as changed to Normal transaction: this step now sends to the public mempool on every network (${label} has no private relay option yet).`;
  } else if (legacy && chain && !sendModeOption(was).availableOn(chain)) {
    notice = `Send as changed to Normal transaction: ${chain.name ?? "this network"} has no private relay, so this step already sent to the public mempool.`;
  }
  return { writes: [], undo: [], wrote: untouchedAfterSwitch(after), notice };
}

/** A node that will run privately: Send as is not Normal and nothing stops it. */
export function sendsPrivately(config: Record<string, unknown>): boolean {
  if (editorSendMode(config) === SEND_MODE.TRANSACTION) {
    return false;
  }
  const warning = sendModeWarning(config);
  if (warning === undefined || warning.sendsPrivately) {
    return true;
  }
  if (!(warning.keys && sendModeConflict(config))) {
    return false;
  }
  // A stored conflict runs as `sendMode`: judge it on the aligned keys.
  return (
    sendModeWarning({
      ...config,
      [LEGACY_PRIVATE_MEMPOOL_KEY]:
        resolveSendMode(config) === SEND_MODE.PRIVATE_RELAY,
    }) === undefined
  );
}
