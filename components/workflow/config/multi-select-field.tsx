"use client";

import { ChevronDown } from "lucide-react";
import { useId, useState } from "react";
import { SettingRow } from "@/components/workflow/config/config-section";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { isUnset, readNameList } from "@/lib/web3/bundles/settings";

export type MultiSelectChoice = {
  value: string;
  label: string;
  /** Shown after the label: visible text (muted if asked), and its copy for screen readers. */
  detail?: { text: string; srText: string; muted?: boolean };
  /** Rows sort by this, highest first; rows without one follow in their order. */
  rank?: number;
};

/** The rows as shown: ranked first, highest first; ties and the rest keep their order. */
function sortedRows(rows: readonly MultiSelectChoice[]): MultiSelectChoice[] {
  return rows
    .map((row, index) => ({ row, index }))
    .sort(
      (a, b) =>
        (b.row.rank ?? Number.NEGATIVE_INFINITY) -
          (a.row.rank ?? Number.NEGATIVE_INFINITY) || a.index - b.index
    )
    .map(({ row }) => row);
}

type MultiSelectPickerProps = {
  label: string;
  value: unknown;
  /** The choices; undefined while they are not known (they are checked later). */
  choices: readonly MultiSelectChoice[] | undefined;
  /** What the choices are, plural ("builders"). */
  noun: string;
  /** The "all" row: stores nothing, so later choices are included too. */
  allLabel: string;
  allHint: string;
  /** Why a stored value is not among the choices, shown beside it. */
  missingNote: (names: string[]) => string;
  /** Shown after a stored value the choices do not list. */
  missingSuffix: string;
  unknownNote: string;
  /** What the setting is for, behind the small i. */
  help: string;
  /** A line at the end of the list. */
  note?: string;
  max?: number;
  disabled?: boolean;
  /** Prefix of the list's and the unchecked note's test ids. */
  testId?: string;
  onChange: (value: string[] | undefined) => void;
};

/**
 * A multi-select picker: all by default (nothing stored), or a list of picked
 * values, at least one. The Block builders setting.
 */
export function MultiSelectPicker({
  label,
  value,
  choices,
  allLabel,
  allHint,
  missingNote,
  missingSuffix,
  unknownNote,
  note,
  help,
  noun,
  max,
  disabled,
  testId = "multi-select",
  onChange,
}: MultiSelectPickerProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const listId = useId();
  const lastId = useId();
  const allHintId = useId();
  const noteId = useId();
  const nameId = useId();
  const summaryId = useId();
  const problemId = useId();
  const read = readNameList(value, max);
  const unreadable = read === null && !isUnset(value);
  const picked = read ?? undefined;
  const all = picked === undefined;
  const known = choices ?? [];
  const knownValues = known.map((choice) => choice.value);
  // Names saved earlier the choices do not list; only when the choices are known.
  const missing =
    choices === undefined
      ? []
      : (picked ?? []).filter((name) => !knownValues.includes(name));
  const unlisted = choices === undefined ? (picked ?? []) : missing;
  // Picks are stored in this order (the choices', then unlisted values), not the rows'.
  const listed: MultiSelectChoice[] = [
    ...known,
    ...unlisted.map((name) => ({ value: name, label: name })),
  ];
  const rows = [...sortedRows(known), ...listed.slice(known.length)];
  // Nothing is ticked for an unreadable list, so one tick repairs it.
  const checked = (name: string): boolean =>
    !unreadable && (all || picked.includes(name));
  const checkedCount = rows.filter((row) => checked(row.value)).length;

  let summary = unreadable ? "Not readable" : "All";
  if (!all) {
    summary =
      known.length > 0
        ? `${picked.length - missing.length} of ${known.length}`
        : `${picked.length} picked`;
  }

  const toggle = (name: string, on: boolean): void => {
    const current = all
      ? knownValues.filter((value) => checked(value))
      : [...picked];
    const next = on
      ? [...current, name]
      : current.filter((entry) => entry !== name);
    onChange(
      listed.map((row) => row.value).filter((row) => next.includes(row))
    );
  };

  return (
    <SettingRow
      control={
        <Popover onOpenChange={setOpen} open={open}>
          <PopoverTrigger asChild>
            <Button
              aria-controls={open ? listId : undefined}
              aria-describedby={
                unreadable || missing.length > 0 ? problemId : undefined
              }
              aria-expanded={open}
              // The value is part of the name, as a label replaces the content.
              aria-labelledby={`${nameId} ${summaryId}`}
              className="h-auto min-h-9 w-full justify-between whitespace-normal px-3 py-2 text-left font-normal"
              disabled={disabled || (rows.length === 0 && !unreadable)}
              id={id}
              type="button"
              variant="outline"
            >
              <span className="min-w-0 break-words" id={summaryId}>
                {summary}
              </span>
              <ChevronDown
                aria-hidden="true"
                className="size-4 shrink-0 opacity-50"
              />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            className="max-h-(--radix-popover-content-available-height) w-(--radix-popover-trigger-width) min-w-56 max-w-sm overflow-y-auto p-1"
            data-testid={`${testId}-list`}
            id={listId}
          >
            <fieldset
              aria-describedby={note ? noteId : undefined}
              className="space-y-0.5"
            >
              <legend className="sr-only">{label}</legend>
              <PickerRow
                checked={all && !unreadable}
                describedBy={allHintId}
                disabled={disabled || (choices === undefined && !unreadable)}
                label={allLabel}
                onChange={(on) => onChange(on ? undefined : [...knownValues])}
              />
              <p
                className="px-2 pb-1 text-muted-foreground text-xs"
                id={allHintId}
              >
                {allHint}
              </p>
              <div className="my-1 border-t" />
              {rows.map((row) => {
                const isChecked = checked(row.value);
                const onlyOne = isChecked && checkedCount === 1;
                return (
                  <PickerRow
                    checked={isChecked}
                    describedBy={onlyOne ? lastId : undefined}
                    detail={row.detail}
                    disabled={disabled}
                    key={row.value}
                    label={
                      missing.includes(row.value)
                        ? `${row.label} (${missingSuffix})`
                        : row.label
                    }
                    locked={onlyOne}
                    onChange={(on) => toggle(row.value, on)}
                  />
                );
              })}
            </fieldset>
            {checkedCount === 1 && (
              <p
                aria-live="polite"
                className="px-2 py-1 text-muted-foreground text-xs"
                id={lastId}
              >
                At least one of the {noun} is needed.
              </p>
            )}
            {note && (
              <p
                className="px-2 py-1 text-muted-foreground text-xs"
                data-testid={`${testId}-note`}
                id={noteId}
              >
                {note}
              </p>
            )}
          </PopoverContent>
        </Popover>
      }
      help={help}
      htmlFor={id}
      name={label}
      nameId={nameId}
    >
      {unreadable && (
        <p className="text-red-400 text-xs" id={problemId}>
          This list cannot be read, so the step would fail.{" "}
          {choices === undefined
            ? `Open it and choose ${allLabel}, or pick a network first.`
            : `Pick the ${noun} again.`}
        </p>
      )}
      {missing.length > 0 && (
        <p className="text-red-400 text-xs" id={problemId}>
          {missingNote(missing)}
        </p>
      )}
      {choices === undefined && !all && (
        <p
          className="text-foreground/70 text-xs"
          data-testid={`${testId}-unchecked`}
        >
          {unknownNote}
        </p>
      )}
    </SettingRow>
  );
}

function PickerRow({
  checked,
  disabled,
  locked,
  label,
  detail,
  describedBy,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  // Stays focusable and announced, but cannot be unticked.
  locked?: boolean;
  label: string;
  detail?: MultiSelectChoice["detail"];
  describedBy?: string;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div
      className={cn(
        "flex min-h-8 touch-ui:min-h-11 items-center gap-2 rounded-sm px-2 hover:bg-accent",
        (disabled || locked) && "hover:bg-transparent"
      )}
    >
      <Checkbox
        aria-describedby={describedBy}
        aria-disabled={locked || undefined}
        checked={checked}
        disabled={disabled}
        id={id}
        onCheckedChange={(next) => {
          if (!locked) {
            onChange(next === true);
          }
        }}
      />
      <Label
        className="min-w-0 flex-1 cursor-pointer flex-wrap justify-between gap-x-2 py-1 font-normal"
        htmlFor={id}
      >
        <span className="min-w-0 break-words">{label}</span>
        {detail && (
          <>
            <span
              aria-hidden="true"
              className={cn(
                "ml-auto text-right text-xs tabular-nums",
                detail.muted && "text-muted-foreground"
              )}
            >
              {detail.text}
            </span>
            <span className="sr-only">{detail.srText}</span>
          </>
        )}
      </Label>
    </div>
  );
}
