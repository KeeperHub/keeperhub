"use client";

import { Boxes, Coins, Send } from "lucide-react";
import { useId } from "react";
import {
  FallbackSetting,
  FeeSetting,
  NotBeforeSetting,
  NumberSetting,
} from "@/components/workflow/config/bundle-setting-rows";
import { SettingsGroup } from "@/components/workflow/config/config-section";
import { checkUnixTime } from "@/components/workflow/config/unix-time-field";
import {
  type MultiSelectChoice,
  MultiSelectPicker,
} from "@/components/workflow/config/multi-select-field";
import {
  type BuilderShares,
  builderShareDetails,
  sharesCaption,
  usableShares,
} from "@/lib/web3/bundles/builder-shares";
import { bundleTipsText } from "@/lib/web3/bundles/editor-text";
import {
  BUNDLE_FALLBACK,
  BUNDLE_SETTING_KEYS,
  BUNDLE_SETTING_LABELS,
  builderDisplayName,
  DEFAULT_BUNDLE_BLOCKS,
  DEFAULT_SEND_AHEAD_BLOCKS,
  isUnset,
  MAX_BUNDLE_BLOCKS,
  readInteger,
} from "@/lib/web3/bundles/settings";
import {
  type BundleSendMode,
  SEND_MODE,
  sendModeOption,
} from "@/lib/web3/send-mode";
import {
  bundleSettingsFields,
  FEE_LABELS,
  maxFeeConfigField,
  priorityFeeConfigField,
} from "@/plugins/field-fragments";
import { type ActionConfigFieldBase, isFieldShown } from "@/plugins/registry";

type Update = (key: string, value: unknown) => void;

/** The bundle settings as the registry defines them: label, range, placeholder. */
const FIELDS = new Map(
  bundleSettingsFields().map((field) => [field.key, field])
);

function fieldOf(key: string): ActionConfigFieldBase {
  const field = FIELDS.get(key);
  if (!field) {
    throw new Error(`No bundle setting field ${key}`);
  }
  return field;
}

/** The setting's value read as a step reads it; undefined when out of range. */
function readSetting(
  field: ActionConfigFieldBase,
  value: unknown,
  unset: number
): number | undefined {
  return isUnset(value)
    ? unset
    : readInteger(value, {
        min: field.min ?? 0,
        max: field.max ?? Number.MAX_SAFE_INTEGER,
      });
}

// "Network default" does not fit beside the unit.
const PRIORITY_FEE_FIELD = {
  ...priorityFeeConfigField(),
  placeholder: "Default",
};
const MAX_FEE_FIELD = maxFeeConfigField();

const BUILDER_TRUST_URL =
  "https://docs.keeperhub.com/plugins/web3#what-builders-can-do";

const SECONDS_PER_BLOCK = 12;
// A miss is known four blocks after the last one tried.
const SECONDS_AFTER_LAST_BLOCK = 50;

const HELP = {
  priorityFee:
    "The tip for the builder, in gwei. Empty: the standard of the network.",
  tipIncrease:
    "How much more the next block offers. Example: 20 makes 3 gwei into 3.6 and then 4.32. Higher offers need more ETH in your wallet. Empty: every block gets the same offer.",
  maxFee:
    "The highest gas price you accept, in gwei: network fee and tip together. If the network fee alone is higher, nothing is sent. Empty: no cap of your own. Your wallet must hold the Gas Limit times the highest price the step may pay, plus any ETH your call sends.",
  tryFor: `From 1 to ${MAX_BUNDLE_BLOCKS} blocks. One block takes about ${SECONDS_PER_BLOCK} seconds. More blocks give more chances, but your wallet is busy for longer. Empty: ${DEFAULT_BUNDLE_BLOCKS} blocks.`,
  notBefore:
    "Only for a job that opens at a known time. Example: an auction that starts at 14:00. Type a date and a time, such as 2027-12-01 14:00, unix seconds, or a template such as {{Read Contract.result}}. A date without a time zone is read in yours. If the call must not run earlier, also check block.timestamp in the contract. Left empty: every run starts at once.",
  sendAhead: `How many blocks earlier the offer goes to the builders, so that they have it in time. Example: 1 means about ${SECONDS_PER_BLOCK} seconds earlier. A builder that breaks the bundle rules could then include it too early. Empty: ${DEFAULT_SEND_AHEAD_BLOCKS}.`,
  builders:
    "Builders are the companies that build Ethereum blocks. The more of them get your offer, the more chances you have. Each one can see your call and your fee. All: also the builders that are added later.",
  fallback:
    "What happens when your offer is in none of these blocks. Stop: the run ends Not landed. Send publicly: if the call still works, one more try that everybody can see. Anyone can read the call and trade around it, and it can cost gas even if you lose, up to Gas Limit x Max Fee. If every builder refuses the offer, the step fails and nothing is sent publicly.",
} as const;

function tryForText(
  blocks: number | undefined,
  publicCopy: boolean
): string | undefined {
  if (blocks === undefined) {
    return;
  }
  const end = publicCopy
    ? "With a public copy out, the step can take about 2 minutes."
    : `After a miss, the step ends about ${SECONDS_AFTER_LAST_BLOCK} seconds later.`;
  return `Tries for about ${blocks * SECONDS_PER_BLOCK} seconds. ${end}`;
}

function sendAheadText(ahead: number | undefined): string | undefined {
  if (ahead === undefined) {
    return;
  }
  return ahead === 0
    ? "Starts in the first block after the time above."
    : `The builders get the offer up to ${ahead} ${ahead === 1 ? "block" : "blocks"} earlier.`;
}

/** The Block builders rows in config order, each with its block share when measured. */
function builderChoices(
  builders: readonly string[] | undefined,
  shares: BuilderShares | undefined
): MultiSelectChoice[] | undefined {
  if (!builders) {
    return;
  }
  const details = builderShareDetails(builders, shares?.shares);
  return builders.map((name) => {
    const choice = { value: name, label: builderDisplayName(name) };
    const found = details.get(name);
    if (!found) {
      return choice;
    }
    const { rank, ...detail } = found;
    return { ...choice, detail, rank };
  });
}

type BundleSettingsBoxProps = {
  mode: BundleSendMode;
  config: Record<string, unknown>;
  onUpdateConfig: Update;
  disabled?: boolean;
  /** The network's builder names; undefined while the network is not known. */
  builders: readonly string[] | undefined;
  /** Each builder's share of recent blocks, for information only. */
  builderShares?: BuilderShares | null;
  /** The network's tip limit in gwei; undefined while not known. */
  tipLimitGwei?: number;
};

/** Everything that belongs to a bundle, right below Send as: the groups Tip and Sending. */
export function BundleSettingsBox({
  mode,
  config,
  onUpdateConfig,
  disabled,
  builders,
  builderShares,
  tipLimitGwei,
}: BundleSettingsBoxProps) {
  const headingId = useId();
  const sumErrorId = useId();
  const blocksSumErrorId = useId();
  const blocksField = fieldOf(BUNDLE_SETTING_KEYS.blocks);
  const tipField = fieldOf(BUNDLE_SETTING_KEYS.tipIncreasePercent);
  const buildersField = fieldOf(BUNDLE_SETTING_KEYS.builders);
  const notBeforeField = fieldOf(BUNDLE_SETTING_KEYS.notBefore);
  const aheadField = fieldOf(BUNDLE_SETTING_KEYS.sendAheadBlocks);
  const fallbackField = fieldOf(BUNDLE_SETTING_KEYS.fallback);
  const now = Date.now();
  const shares = usableShares(builderShares, now);
  const aheadValue = config[aheadField.key];
  const blocksRead = readSetting(
    blocksField,
    config[blocksField.key],
    DEFAULT_BUNDLE_BLOCKS
  );
  const increaseRead = readSetting(tipField, config[tipField.key], 0);
  const aheadRead = readSetting(
    aheadField,
    aheadValue,
    DEFAULT_SEND_AHEAD_BLOCKS
  );
  const notBeforeSet = !isUnset(config[notBeforeField.key]);
  // Hidden without Not before, unless it holds a value a save would refuse.
  const showAhead =
    notBeforeSet || (!isUnset(aheadValue) && aheadRead === undefined);
  const sum =
    notBeforeSet && blocksRead !== undefined && aheadRead !== undefined
      ? blocksRead + aheadRead
      : 0;
  const publicCopy =
    mode === SEND_MODE.BUNDLE_AND_PUBLIC ||
    config[fallbackField.key] === BUNDLE_FALLBACK.PUBLIC;
  const overSum = sum > MAX_BUNDLE_BLOCKS;
  const notBeforeWrong =
    checkUnixTime(config[notBeforeField.key]).kind === "error";
  const sendingIsWrong =
    overSum ||
    blocksRead === undefined ||
    (showAhead && aheadRead === undefined) ||
    notBeforeWrong;
  // The short line is under Try for; the full one is under Send ahead.
  const blocksSumText = `With Send ahead, at most ${MAX_BUNDLE_BLOCKS} (now ${sum}).`;
  const sumText = `Send ahead (${aheadRead}) + ${BUNDLE_SETTING_LABELS.blocks} (${blocksRead}) is ${sum}. Together they can be at most ${MAX_BUNDLE_BLOCKS}, so lower one of them.`;
  // The line follows both numbers, so it waits until both are in range.
  const tipText =
    blocksRead === undefined || increaseRead === undefined
      ? undefined
      : bundleTipsText({
          blocks: blocksRead,
          increasePercent: increaseRead,
          priorityFeeGwei: config.priorityFeeGwei,
          maxFeeGwei: config.maxFeeGwei,
          tipLimitGwei,
        });

  return (
    <div
      aria-labelledby={headingId}
      className="space-y-4 pt-2"
      data-testid="bundle-settings"
      role="group"
    >
      <div className="ml-1 space-y-0.5">
        <h4
          className="flex items-center gap-2 font-semibold text-base"
          id={headingId}
        >
          <Boxes aria-hidden="true" className="size-4" />
          Bundle settings
        </h4>
        <p className="text-foreground/70 text-xs">
          Only used when Send as is {sendModeOption(mode).shortLabel}.
        </p>
      </div>
      <SettingsGroup icon={Coins} title="Tip">
        <FeeSetting
          disabled={disabled}
          field={PRIORITY_FEE_FIELD}
          help={HELP.priorityFee}
          name={FEE_LABELS.priorityFee}
          onChange={(next) => onUpdateConfig(PRIORITY_FEE_FIELD.key, next)}
          value={config[PRIORITY_FEE_FIELD.key]}
        />
        <NumberSetting
          disabled={disabled}
          field={tipField}
          help={HELP.tipIncrease}
          onChange={(next) => onUpdateConfig(tipField.key, next)}
          text={tipText}
          unit="%"
          value={config[tipField.key]}
        />
        <FeeSetting
          disabled={disabled}
          field={MAX_FEE_FIELD}
          help={HELP.maxFee}
          name={FEE_LABELS.maxFee}
          onChange={(next) => onUpdateConfig(MAX_FEE_FIELD.key, next)}
          value={config[MAX_FEE_FIELD.key]}
        />
      </SettingsGroup>
      <SettingsGroup
        icon={Send}
        note={sendingIsWrong ? undefined : "Already filled in"}
        title="Sending"
      >
        <NumberSetting
          disabled={disabled}
          field={blocksField}
          help={HELP.tryFor}
          onChange={(next) => onUpdateConfig(blocksField.key, next)}
          shared={
            overSum ? { id: blocksSumErrorId, text: blocksSumText } : undefined
          }
          text={tryForText(blocksRead, publicCopy)}
          unit="blocks"
          value={config[blocksField.key]}
        />
        <NotBeforeSetting
          disabled={disabled}
          field={notBeforeField}
          help={HELP.notBefore}
          onChange={(next) => onUpdateConfig(notBeforeField.key, next)}
          value={config[notBeforeField.key]}
        />
        {showAhead && (
          <NumberSetting
            disabled={disabled}
            field={aheadField}
            help={HELP.sendAhead}
            onChange={(next) => onUpdateConfig(aheadField.key, next)}
            shared={overSum ? { id: sumErrorId, text: sumText } : undefined}
            text={notBeforeWrong ? undefined : sendAheadText(aheadRead)}
            unit="blocks"
            value={aheadValue}
          />
        )}
        <MultiSelectPicker
          allHint={buildersField.helpText ?? ""}
          allLabel="All builders"
          choices={builderChoices(builders, shares)}
          disabled={disabled}
          help={HELP.builders}
          label={buildersField.label}
          max={buildersField.max}
          missingNote={(names) =>
            `Not on this network: ${names.join(", ")}. Runs skip ${names.length === 1 ? "it" : "them"}; changing these settings is refused until ${names.length === 1 ? "it is" : "they are"} removed.`
          }
          missingSuffix="not on this network"
          note={
            builders && builders.length > 0
              ? sharesCaption(shares, now)
              : undefined
          }
          noun="builders"
          onChange={(next) => onUpdateConfig(buildersField.key, next)}
          testId="bundle-builders"
          unknownNote="The network's builders are checked when the step runs."
          value={config[buildersField.key]}
        />
        {/* Last: it acts once every block has been tried. Bundle only. */}
        {isFieldShown(fallbackField, config) && (
          <FallbackSetting
            disabled={disabled}
            field={fallbackField}
            help={HELP.fallback}
            onChange={(next) => onUpdateConfig(fallbackField.key, next)}
            value={config[fallbackField.key]}
          />
        )}
      </SettingsGroup>
      <p
        className="ml-1 text-foreground/70 text-xs"
        data-testid="bundle-settings-note"
      >
        {mode === SEND_MODE.BUNDLE_AND_PUBLIC &&
          "Everybody can see the public copy. If it fails in a block, your wallet pays the gas. "}
        Each builder can read your call and gets valid signed transactions.
        Rarely, a missed offer still lands later and costs gas. If your call
        must not run late, put a deadline in it. See{" "}
        <a
          className="underline hover:text-primary"
          href={BUILDER_TRUST_URL}
          rel="noopener noreferrer"
          target="_blank"
        >
          What builders can do
        </a>
        .
      </p>
    </div>
  );
}
