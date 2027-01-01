"use client";

import { type ReactNode, useId, useState } from "react";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TemplateBadgeInput } from "@/components/ui/template-badge-input";
import { SettingRow } from "@/components/workflow/config/config-section";
import { checkUnixTime } from "@/components/workflow/config/unix-time-field";
import { cn } from "@/lib/utils";
import {
  BUNDLE_FALLBACK,
  isUnset,
  readInteger,
} from "@/lib/web3/bundles/settings";
import {
  dateInBrowserZone,
  readUnixTime,
  UNIX_TIME_FORMAT_REASON,
} from "@/lib/web3/unix-time";
import {
  browserTimeZone,
  formatDateTimeWithZone,
} from "@/lib/web3/unix-time-display";
import type { ActionConfigFieldBase } from "@/plugins/registry";

// Part of the field's description, so "3" is also read out with its unit.
function Unit({ id, text }: { id: string; text: string }): ReactNode {
  return (
    <span
      className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-foreground/70 text-sm"
      id={id}
    >
      {text}
    </span>
  );
}

// An error two settings share: each is marked invalid and shows its own line with this id.
export type SharedError = { id: string; text: string };

type NumberSettingProps = {
  field: ActionConfigFieldBase;
  /** The label without its unit, which the field shows. */
  name: string;
  value: unknown;
  help: string;
  unit: string;
  /** What the current value does. */
  text?: string;
  shared?: SharedError;
  disabled?: boolean;
  onChange: (value: string) => void;
};

/** One whole-number setting, with its unit and what it does under it. */
export function NumberSetting({
  field,
  name,
  value,
  help,
  unit,
  text,
  shared,
  disabled,
  onChange,
}: NumberSettingProps): ReactNode {
  const id = useId();
  const textId = `${id}-text`;
  const errorId = `${id}-error`;
  const unitId = `${id}-unit`;
  const min = field.min ?? 0;
  const max = field.max ?? Number.MAX_SAFE_INTEGER;
  const outOfRange =
    !isUnset(value) && readInteger(value, { min, max }) === undefined;
  const invalid = outOfRange || shared !== undefined;
  const describedBy = [
    unitId,
    outOfRange ? errorId : undefined,
    shared?.id,
    text ? textId : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <SettingRow
      control={
        <>
          <Input
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            className="pr-16 placeholder:text-foreground/70"
            data-setting={field.key}
            disabled={disabled}
            id={id}
            inputMode="numeric"
            onChange={(event) => onChange(event.target.value)}
            placeholder={field.placeholder}
            type="text"
            value={isUnset(value) ? "" : String(value)}
          />
          <Unit id={unitId} text={unit} />
        </>
      }
      help={help}
      htmlFor={id}
      name={name}
    >
      {outOfRange && (
        <p className="text-red-400 text-xs" id={errorId}>
          Use a whole number from {min} to {max}.
        </p>
      )}
      {shared && (
        <p
          className="text-red-400 text-xs"
          data-testid={`${field.key}-shared-error`}
          id={shared.id}
        >
          {shared.text}
        </p>
      )}
      {text && (
        <p className="text-foreground/70 text-xs" id={textId}>
          {text}
        </p>
      )}
    </SettingRow>
  );
}

const TEMPLATE_MARK = "{{";

/** Priority Fee or Max Fee, in gwei; takes a template. */
export function FeeSetting({
  field,
  name,
  help,
  value,
  error,
  disabled,
  onChange,
}: {
  field: ActionConfigFieldBase;
  name: string;
  help: string;
  value: unknown;
  /** Why the step would refuse the value. */
  error?: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}): ReactNode {
  const nameId = useId();
  const unitId = useId();
  const errorId = useId();
  // "0" on the way to "0.5" is not wrong yet, so it is judged once it is left.
  const [typing, setTyping] = useState(false);
  const shownError = typing ? undefined : error;
  const shown = isUnset(value) ? "" : String(value);
  return (
    <SettingRow
      control={
        <div
          onBlur={(event) => {
            if (document.activeElement !== event.target) {
              setTyping(false);
            }
          }}
        >
          <TemplateBadgeInput
            ariaDescribedBy={shownError ? `${unitId} ${errorId}` : unitId}
            ariaInvalid={shownError !== undefined}
            ariaLabelledBy={nameId}
            className={cn(
              "pr-14",
              shownError !== undefined && "border-destructive"
            )}
            disabled={disabled}
            id={field.key}
            onChange={(next) => {
              setTyping(true);
              onChange(next);
            }}
            placeholder={field.placeholder}
            placeholderClassName="text-foreground/70"
            value={shown}
          />
          <Unit id={unitId} text="gwei" />
        </div>
      }
      help={help}
      htmlFor={field.key}
      name={name}
      nameId={nameId}
      wide={shown.includes(TEMPLATE_MARK)}
    >
      {shownError && (
        <p
          className="text-red-400 text-xs"
          data-testid={`${field.key}-error`}
          id={errorId}
        >
          {shownError}
        </p>
      )}
    </SettingRow>
  );
}

const SCHEDULE_ADVICE_URL =
  "https://docs.keeperhub.com/plugins/web3#send-ahead-with-not-before";
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Why a typed time is refused, asking for the easiest form that is taken here. */
function notBeforeError(text: string, reason: string): string {
  // A date that is not real has no zone added, so it is read as one here.
  const asUtc = readUnixTime(`${text.trim()}Z`, { strict: true });
  if (!asUtc.ok && asUtc.reason !== UNIX_TIME_FORMAT_REASON) {
    return asUtc.reason;
  }
  return reason === UNIX_TIME_FORMAT_REASON || DATE_ONLY_RE.test(text.trim())
    ? "Type a date and a time, such as 2027-12-01 14:00 (your time zone) or 2027-12-01 14:00Z (UTC), with an offset such as +01:00, or unix seconds."
    : reason;
}

/** Not before: a date, unix seconds or a template. A date without a zone is saved with the browser's. */
export function NotBeforeSetting({
  field,
  help,
  value,
  disabled,
  onChange,
}: {
  field: ActionConfigFieldBase;
  help: string;
  value: unknown;
  disabled?: boolean;
  onChange: (value: string) => void;
}): ReactNode {
  const nameId = useId();
  const messageId = useId();
  const startId = useId();
  // The text while it is edited; the saved one, with its zone, shows after.
  const [typed, setTyped] = useState<string>();
  const saved = isUnset(value) ? "" : String(value);
  const editing =
    typed !== undefined && (dateInBrowserZone(typed) ?? typed) === saved;
  const check = checkUnixTime(saved);
  // A date is wrong until it is complete, so it is judged once it is left.
  const error =
    check.kind === "error" && !editing
      ? notBeforeError(saved, check.reason)
      : undefined;
  const readsAs = check.kind === "time" ? check.seconds : undefined;
  const passed = readsAs !== undefined && readsAs * 1000 <= Date.now();
  const showsStart = saved !== "" && check.kind !== "error";
  const describedBy = [
    error !== undefined || readsAs !== undefined ? messageId : undefined,
    showsStart ? startId : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <SettingRow
      control={
        <div
          onBlur={(event) => {
            // Another window can take the focus and give it back mid-date.
            if (document.activeElement !== event.target) {
              setTyped(undefined);
            }
          }}
        >
          <TemplateBadgeInput
            ariaDescribedBy={describedBy || undefined}
            ariaInvalid={error !== undefined}
            ariaLabelledBy={nameId}
            className={cn(error !== undefined && "border-destructive")}
            disabled={disabled}
            id={field.key}
            onChange={(next) => {
              setTyped(next);
              onChange(dateInBrowserZone(next) ?? next);
            }}
            placeholder="Starts at once"
            placeholderClassName="text-foreground/70"
            value={editing ? typed : saved}
          />
        </div>
      }
      help={help}
      htmlFor={field.key}
      name={field.label}
      nameId={nameId}
      wide={saved !== ""}
    >
      {error !== undefined && (
        <p
          className="text-red-400 text-xs"
          data-testid="time-field-notBefore-error"
          id={messageId}
        >
          {error}
        </p>
      )}
      {readsAs !== undefined && (
        <p
          className="text-foreground text-xs"
          data-testid="time-field-notBefore-reads-as"
          id={messageId}
        >
          {formatDateTimeWithZone(readsAs)}, your time zone ({browserTimeZone()}
          ).
        </p>
      )}
      {showsStart && (
        <p
          className="text-foreground/70 text-xs"
          data-testid="not-before-start"
          id={startId}
        >
          {passed ? (
            "This time has passed, so every run starts at once."
          ) : (
            <>
              The step does not wait for this time. Use a Block trigger: runs
              that start too early send nothing and end Skipped, but count
              toward your plan. For a one-time event, turn the workflow off
              after you have won. See{" "}
              <a
                className="underline hover:text-primary"
                href={SCHEDULE_ADVICE_URL}
                rel="noopener noreferrer"
                target="_blank"
              >
                Schedule advice
              </a>
              .
            </>
          )}
        </p>
      )}
    </SettingRow>
  );
}

const FALLBACK_TEXT =
  "Your first offer, the lowest, goes out publicly. Everybody can see it and trade around it. It can land later, and it can cost gas even if you lose.";

/** "If not won" on Bundle: Stop (the default, also when unset) or Send publicly. */
export function FallbackSetting({
  field,
  help,
  value,
  disabled,
  onChange,
}: {
  field: ActionConfigFieldBase;
  help: string;
  value: unknown;
  disabled?: boolean;
  onChange: (value: string) => void;
}): ReactNode {
  const id = useId();
  const textId = `${id}-text`;
  const errorId = `${id}-error`;
  const options = field.options ?? [];
  const known = isUnset(value)
    ? BUNDLE_FALLBACK.STOP
    : options.find((option) => option.value === value)?.value;
  // A value saved through the API that is neither choice: shown so it can be fixed.
  const invalid = known === undefined;
  const isPublic = known === BUNDLE_FALLBACK.PUBLIC;
  let describedBy: string | undefined;
  if (invalid) {
    describedBy = errorId;
  } else if (isPublic) {
    describedBy = textId;
  }
  return (
    <SettingRow
      control={
        <Select
          disabled={disabled}
          onValueChange={onChange}
          value={known ?? ""}
        >
          <SelectTrigger
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            className="w-full"
            data-setting={field.key}
            id={id}
          >
            <SelectValue placeholder={String(value)} />
          </SelectTrigger>
          <SelectContent>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
      help={help}
      htmlFor={id}
      name={field.label}
    >
      {invalid && (
        <p className="text-red-400 text-xs" id={errorId}>
          Pick {options.map((option) => option.label).join(" or ")}.
        </p>
      )}
      {isPublic && (
        <p
          className="text-foreground/70 text-xs"
          data-testid="bundle-fallback-risk"
          id={textId}
        >
          {FALLBACK_TEXT}
        </p>
      )}
    </SettingRow>
  );
}
