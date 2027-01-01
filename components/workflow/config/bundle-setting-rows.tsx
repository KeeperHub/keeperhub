"use client";

import type { LucideIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TemplateBadgeInput } from "@/components/ui/template-badge-input";
import { FieldHelp } from "@/components/workflow/config/config-section";
import { checkUnixTime } from "@/components/workflow/config/unix-time-field";
import { cn } from "@/lib/utils";
import {
  BUNDLE_FALLBACK,
  isUnset,
  readInteger,
} from "@/lib/web3/bundles/settings";
import { dateInBrowserZone } from "@/lib/web3/unix-time";
import {
  browserTimeZone,
  formatDateTime,
} from "@/lib/web3/unix-time-display";
import type { ActionConfigFieldBase } from "@/plugins/registry";

/** A titled box of settings with a thin line between them. */
export function SettingsGroup({
  icon: Icon,
  title,
  note,
  children,
}: {
  icon: LucideIcon;
  title: string;
  /** Muted text at the end of the title's line. */
  note: string;
  children: ReactNode;
}): ReactNode {
  const titleId = useId();
  return (
    <div
      aria-labelledby={titleId}
      className="divide-y rounded-lg border bg-card"
      role="group"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2.5">
        <h4
          className="flex items-center gap-2 font-medium text-sm"
          id={titleId}
        >
          <Icon aria-hidden="true" className="size-4 text-foreground/70" />
          {title}
        </h4>
        <span className="text-foreground/70 text-xs">{note}</span>
      </div>
      {children}
    </div>
  );
}

/** One setting: its name and help at the left, the control at the right, texts below. */
export function SettingRow({
  name,
  nameId,
  htmlFor,
  help,
  control,
  wide,
  children,
}: {
  name: string;
  nameId?: string;
  htmlFor?: string;
  help: string;
  control: ReactNode;
  /** Gives the control a line of its own, for a long value. */
  wide?: boolean;
  children?: ReactNode;
}): ReactNode {
  return (
    <div className="space-y-1.5 px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <div className="flex items-center gap-0.5">
          <Label htmlFor={htmlFor} id={nameId}>
            {name}
          </Label>
          <FieldHelp name={name} text={help} />
        </div>
        <div className={cn("relative min-w-0", wide ? "w-full" : "w-40")}>
          {control}
        </div>
      </div>
      {children}
    </div>
  );
}

function Unit({ text }: { text: string }): ReactNode {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-foreground/70 text-sm"
    >
      {text}
    </span>
  );
}

// An error two settings share: each is marked invalid and shows its own line with this id.
export type SharedError = { id: string; text: string };

type NumberSettingProps = {
  field: ActionConfigFieldBase;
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
  const min = field.min ?? 0;
  const max = field.max ?? Number.MAX_SAFE_INTEGER;
  const outOfRange =
    !isUnset(value) && readInteger(value, { min, max }) === undefined;
  const invalid = outOfRange || shared !== undefined;
  const describedBy = [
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
            aria-describedby={describedBy || undefined}
            aria-invalid={invalid || undefined}
            className="pr-16"
            data-setting={field.key}
            disabled={disabled}
            id={id}
            inputMode="numeric"
            onChange={(event) => onChange(event.target.value)}
            placeholder={field.placeholder}
            type="text"
            value={isUnset(value) ? "" : String(value)}
          />
          <Unit text={unit} />
        </>
      }
      help={help}
      htmlFor={id}
      name={field.label}
    >
      {outOfRange && (
        <p className="text-destructive text-xs" id={errorId}>
          Use a whole number from {min} to {max}.
        </p>
      )}
      {shared && (
        <p
          className="text-destructive text-xs"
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
  disabled,
  onChange,
}: {
  field: ActionConfigFieldBase;
  name: string;
  help: string;
  value: unknown;
  disabled?: boolean;
  onChange: (value: string) => void;
}): ReactNode {
  const nameId = useId();
  const shown = isUnset(value) ? "" : String(value);
  return (
    <SettingRow
      control={
        <>
          <TemplateBadgeInput
            ariaLabelledBy={nameId}
            className="pr-14"
            disabled={disabled}
            id={field.key}
            onChange={onChange}
            placeholder={field.placeholder}
            value={shown}
          />
          <Unit text="gwei" />
        </>
      }
      help={help}
      htmlFor={field.key}
      name={name}
      nameId={nameId}
      wide={shown.includes(TEMPLATE_MARK)}
    />
  );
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
  // The typed date while it is edited; the saved one, with its zone, shows after.
  const [typed, setTyped] = useState<string>();
  const saved = isUnset(value) ? "" : String(value);
  const shown =
    typed !== undefined && dateInBrowserZone(typed) === saved ? typed : saved;
  const check = checkUnixTime(saved);
  const error = check.kind === "error" ? check.reason : undefined;
  const readsAs = check.kind === "time" ? check.seconds : undefined;
  return (
    <SettingRow
      control={
        // Focus leaving the box shows the date as it was saved.
        <div onBlur={() => setTyped(undefined)}>
          <TemplateBadgeInput
            ariaDescribedBy={
              error !== undefined || readsAs !== undefined
                ? messageId
                : undefined
            }
            ariaInvalid={error !== undefined}
            ariaLabelledBy={nameId}
            className={cn(error !== undefined && "border-destructive")}
            disabled={disabled}
            id={field.key}
            onChange={(next) => {
              const withZone = dateInBrowserZone(next);
              setTyped(withZone === undefined ? undefined : next);
              onChange(withZone ?? next);
            }}
            placeholder="Starts at once"
            value={shown}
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
          className="text-destructive text-xs"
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
          {formatDateTime(readsAs)} in your time zone, {browserTimeZone()}.
        </p>
      )}
    </SettingRow>
  );
}

const FALLBACK_TEXT =
  "One more try that everybody can see. It can cost gas even if you lose.";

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
        <Select disabled={disabled} onValueChange={onChange} value={known ?? ""}>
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
        <p className="text-destructive text-xs" id={errorId}>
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
