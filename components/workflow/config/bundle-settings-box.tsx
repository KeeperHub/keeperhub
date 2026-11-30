"use client";

import { useId } from "react";
import {
  type MultiSelectChoice,
  MultiSelectPicker,
} from "@/components/workflow/config/multi-select-field";
import { UnixTimeField } from "@/components/workflow/config/unix-time-field";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  type BuilderShares,
  builderShareDetails,
  sharesCaption,
  usableShares,
} from "@/lib/web3/bundles/builder-shares";
import { bundleTipsText } from "@/lib/web3/bundles/editor-text";
import {
  WAITING_RUN_COUNTS_TEXT,
  WAITING_RUN_FEWER_TEXT,
} from "@/lib/workflow/waiting-run-groups";
import {
  BUNDLE_FALLBACK,
  BUNDLE_SETTING_KEYS,
  builderDisplayName,
  DEFAULT_BUNDLE_BLOCKS,
  DEFAULT_SEND_AHEAD_BLOCKS,
  isUnset,
  MAX_BUNDLE_BLOCKS,
  readInteger,
} from "@/lib/web3/bundles/settings";
import { bundleSettingsFields } from "@/plugins/field-fragments";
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

function rangeOf(field: ActionConfigFieldBase): { min: number; max: number } {
  return { min: field.min ?? 0, max: field.max ?? Number.MAX_SAFE_INTEGER };
}

/** The setting's value read as a step reads it; undefined when unset or out of range. */
function readSetting(field: ActionConfigFieldBase, value: unknown) {
  return readInteger(value, rangeOf(field));
}

// An error two settings share: each is marked invalid and shows its own line with this id.
type SharedError = { id: string; text: string };

type NumberSettingProps = {
  field: ActionConfigFieldBase;
  value: unknown;
  help: string;
  // A second line under the help.
  note?: string;
  shared?: SharedError;
  disabled?: boolean;
  onChange: (value: string) => void;
};

/** One whole-number setting, with its range and what it does under it. */
function NumberSetting({
  field,
  value,
  help,
  note,
  shared,
  disabled,
  onChange,
}: NumberSettingProps) {
  const id = useId();
  const helpId = `${id}-help`;
  const noteId = `${id}-note`;
  const errorId = `${id}-error`;
  const { min, max } = rangeOf(field);
  const outOfRange =
    !isUnset(value) && readSetting(field, value) === undefined;
  const invalid = outOfRange || shared !== undefined;
  const describedBy = [
    outOfRange ? errorId : undefined,
    shared?.id,
    helpId,
    note ? noteId : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className="space-y-2">
      <Label className="ml-1" htmlFor={id}>
        {field.label}
      </Label>
      <Input
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
        data-setting={field.key}
        disabled={disabled}
        id={id}
        inputMode="numeric"
        max={max}
        min={min}
        onChange={(event) => onChange(event.target.value)}
        placeholder={field.placeholder}
        step={1}
        type="number"
        value={isUnset(value) ? "" : String(value)}
      />
      {outOfRange && (
        <p className="ml-1 text-destructive text-xs" id={errorId}>
          Use a whole number from {min} to {max}.
        </p>
      )}
      {shared && (
        <p
          className="ml-1 text-destructive text-xs"
          data-testid={`${field.key}-shared-error`}
          id={shared.id}
        >
          {shared.text}
        </p>
      )}
      <p className="ml-1 text-muted-foreground text-xs" id={helpId}>
        {help}
      </p>
      {note && (
        <p className="ml-1 text-muted-foreground text-xs" id={noteId}>
          {note}
        </p>
      )}
    </div>
  );
}

const FALLBACK_HELP: Readonly<Record<string, string>> = {
  [BUNDLE_FALLBACK.STOP]:
    "When no builder includes the bundle, the step ends Not landed.",
  [BUNDLE_FALLBACK.PUBLIC]:
    "When no builder includes the bundle and the call still works, the first target block's transaction (the lowest tip) goes to the public mempool.",
};

const FALLBACK_RISK_HINT =
  "The public copy is visible in the mempool: anyone can read its calldata and trade around it before it is mined. Once mined it pays gas, up to Gas Limit x Max Fee, even if it reverts.";

type FallbackSettingProps = {
  field: ActionConfigFieldBase;
  value: unknown;
  disabled?: boolean;
  onChange: (value: string) => void;
};

/** "If not included" on Bundle: Stop (the default, also when unset) or Send publicly. */
function FallbackSetting({
  field,
  value,
  disabled,
  onChange,
}: FallbackSettingProps) {
  const id = useId();
  const helpId = `${id}-help`;
  const riskId = `${id}-risk`;
  const errorId = `${id}-error`;
  const options = field.options ?? [];
  const known = isUnset(value)
    ? BUNDLE_FALLBACK.STOP
    : options.find((option) => option.value === value)?.value;
  // A value saved through the API that is neither choice: shown so it can be fixed.
  const invalid = known === undefined;
  const risk = known === BUNDLE_FALLBACK.PUBLIC;
  const describedBy = [
    invalid ? errorId : undefined,
    known ? helpId : undefined,
    risk ? riskId : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className="space-y-2">
      <Label className="ml-1" htmlFor={id}>
        {field.label}
      </Label>
      <Select disabled={disabled} onValueChange={onChange} value={known ?? ""}>
        <SelectTrigger
          aria-describedby={describedBy || undefined}
          aria-invalid={invalid || undefined}
          // Wraps on a narrow panel, as the Builders picker does.
          className="min-h-9 w-full whitespace-normal text-left data-[size=default]:h-auto *:data-[slot=select-value]:line-clamp-none"
          data-setting={field.key}
          id={id}
        >
          <SelectValue placeholder={String(value)} />
        </SelectTrigger>
        <SelectContent className="w-(--radix-select-trigger-width)">
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {invalid && (
        <p className="ml-1 text-destructive text-xs" id={errorId}>
          Pick {options.map((option) => option.label).join(" or ")}.
        </p>
      )}
      {known && (
        <p className="ml-1 text-muted-foreground text-xs" id={helpId}>
          {FALLBACK_HELP[known]}
        </p>
      )}
      {risk && (
        <p
          className="ml-1 text-muted-foreground text-xs"
          data-testid="bundle-fallback-risk"
          id={riskId}
        >
          {FALLBACK_RISK_HINT}
        </p>
      )}
    </div>
  );
}

// The Schedule advice sits in the Send ahead with Not before section.
const SCHEDULE_ADVICE_URL =
  "https://docs.keeperhub.com/plugins/web3#send-ahead-with-not-before";
const BUILDER_TRUST_URL =
  "https://docs.keeperhub.com/plugins/web3#what-builders-can-do";

const NOT_BEFORE_HINTS = [
  "Optional. The earliest time for the bundle's block; when timing matters, also check block.timestamp in the contract. Unix seconds, such as 1796126400, or a date with a time zone, such as 2026-12-01T12:00:00Z. Can be a template, such as {{Read Contract.result}}. Empty: sends for the next blocks.",
  <>
    {`A run that is too early sends nothing and ends Skipped (Waiting). ${WAITING_RUN_COUNTS_TEXT} ${WAITING_RUN_FEWER_TEXT} See `}
    <a
      className="underline hover:text-primary"
      href={SCHEDULE_ADVICE_URL}
      rel="noopener noreferrer"
      target="_blank"
    >
      Schedule advice
    </a>
    .
  </>,
] as const;

function sendAheadHelp(ahead: number | undefined, range: string): string {
  if (ahead === undefined) {
    return range;
  }
  if (ahead === 0) {
    return `${range} Sends nothing until the first allowed block is the next one, so no builder holds it earlier.`;
  }
  return `${range} Sends up to ${ahead} ${ahead === 1 ? "block" : "blocks"} before the first allowed block, so the builders already hold the bundle when it starts.`;
}

/** The Builders rows in config order, each with its block share when measured. */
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

/** The bundle settings, indented under Send as while it is Bundle or Bundle and public. */
export function BundleSettingsBox({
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
  const blocksValue = config[blocksField.key];
  const tipValue = config[tipField.key];
  const notBeforeValue = config[notBeforeField.key];
  const aheadValue = config[aheadField.key];
  const blocksRead = isUnset(blocksValue)
    ? DEFAULT_BUNDLE_BLOCKS
    : readSetting(blocksField, blocksValue);
  const increaseRead = isUnset(tipValue) ? 0 : readSetting(tipField, tipValue);
  const aheadRead = isUnset(aheadValue)
    ? DEFAULT_SEND_AHEAD_BLOCKS
    : readSetting(aheadField, aheadValue);
  const blocksRange = rangeOf(blocksField);
  const tipRange = rangeOf(tipField);
  const aheadRange = rangeOf(aheadField);
  const notBeforeSet = !isUnset(notBeforeValue);
  // Hidden without Not before, unless it holds a value a save would refuse.
  const showAhead =
    notBeforeSet || (!isUnset(aheadValue) && aheadRead === undefined);
  const overSum =
    notBeforeSet &&
    blocksRead !== undefined &&
    aheadRead !== undefined &&
    blocksRead + aheadRead > MAX_BUNDLE_BLOCKS;
  const sumText = overSum
    ? `Send ahead (${aheadRead}) + Target blocks (${blocksRead}) is ${aheadRead + blocksRead}. Together they can be at most ${MAX_BUNDLE_BLOCKS}, so lower one of them.`
    : "";
  // The short line under Target blocks; the full one is under Send ahead.
  const blocksSumText = overSum
    ? `With Send ahead, at most ${MAX_BUNDLE_BLOCKS} (now ${aheadRead + blocksRead}).`
    : "";
  const sumNote =
    overSum || blocksRead === undefined || aheadRead === undefined
      ? `Send ahead + Target blocks: at most ${MAX_BUNDLE_BLOCKS}.`
      : `Send ahead + Target blocks: at most ${MAX_BUNDLE_BLOCKS} (now ${aheadRead} + ${blocksRead}).`;

  let blocksHelp = `${blocksRange.min} to ${blocksRange.max}.`;
  if (blocksRead !== undefined) {
    let tries =
      blocksRead === 1
        ? "the next block"
        : `${blocksRead} blocks in a row, starting with the next one`;
    if (notBeforeSet) {
      tries =
        blocksRead === 1
          ? "the first block allowed by Not before"
          : `${blocksRead} blocks in a row, starting with the first block allowed by Not before`;
    }
    blocksHelp = `${blocksHelp} Tries ${tries}, then the step ends. ${blocksField.helpText ?? ""}`;
  }
  // The tips line follows both numbers, so it waits until both are in range.
  let tipHelp = `${tipRange.min} to ${tipRange.max}.`;
  if (blocksRead !== undefined && increaseRead !== undefined) {
    tipHelp = `${tipHelp} ${bundleTipsText({
      blocks: blocksRead,
      increasePercent: increaseRead,
      priorityFeeGwei: config.priorityFeeGwei,
      maxFeeGwei: config.maxFeeGwei,
      tipLimitGwei,
      fromFirstAllowed: notBeforeSet,
    })}`;
  }

  return (
    <div
      aria-labelledby={headingId}
      className="ml-1 space-y-4 border-primary/50 border-l-2 py-1 pl-3"
      data-testid="bundle-settings"
      role="group"
    >
      <span className="sr-only" id={headingId}>
        Bundle settings
      </span>
      <NumberSetting
        disabled={disabled}
        field={blocksField}
        help={blocksHelp.trim()}
        onChange={(next) => onUpdateConfig(blocksField.key, next)}
        shared={
          overSum ? { id: blocksSumErrorId, text: blocksSumText } : undefined
        }
        value={blocksValue}
      />
      <UnixTimeField
        disabled={disabled}
        fieldKey={notBeforeField.key}
        hints={NOT_BEFORE_HINTS}
        label={notBeforeField.label}
        onChange={(next) => onUpdateConfig(notBeforeField.key, next)}
        placeholder={notBeforeField.placeholder}
        value={notBeforeValue}
      />
      {showAhead && (
        <NumberSetting
          disabled={disabled}
          field={aheadField}
          help={sendAheadHelp(
            aheadRead,
            `${aheadRange.min} to ${aheadRange.max}.`
          )}
          note={sumNote}
          onChange={(next) => onUpdateConfig(aheadField.key, next)}
          shared={overSum ? { id: sumErrorId, text: sumText } : undefined}
          value={aheadValue}
        />
      )}
      <MultiSelectPicker
        allHint={buildersField.helpText ?? ""}
        allLabel="All builders"
        choices={builderChoices(builders, shares)}
        disabled={disabled}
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
      <NumberSetting
        disabled={disabled}
        field={tipField}
        help={tipHelp}
        onChange={(next) => onUpdateConfig(tipField.key, next)}
        value={tipValue}
      />
      {/* After the tips: it acts once every target block has been tried. Bundle only. */}
      {isFieldShown(fallbackField, config) && (
        <FallbackSetting
          disabled={disabled}
          field={fallbackField}
          onChange={(next) => onUpdateConfig(fallbackField.key, next)}
          value={config[fallbackField.key]}
        />
      )}
      <p
        className="ml-1 text-muted-foreground text-xs"
        data-testid="bundle-settings-note"
      >
        Gas Limit in Advanced caps the simulation run for each target block.
        Each builder gets valid signed transactions and sees the calldata; the
        bundle rules (no reverts, no early blocks) hold only if it follows them.
        See{" "}
        <a
          className="underline hover:text-primary"
          href={BUILDER_TRUST_URL}
          rel="noopener noreferrer"
          target="_blank"
        >
          What builders can do
        </a>
        . A missed bundle's signed transactions stay valid until something else
        is mined at that nonce, so put a deadline in the calldata for calls that
        must not run late.
      </p>
    </div>
  );
}
