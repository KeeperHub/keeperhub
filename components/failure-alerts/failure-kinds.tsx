"use client";

import { FILTER_ROW_CLASS } from "@/components/analytics/filter-popover";
import { Checkbox } from "@/components/ui/checkbox";
import {
  COUNT_SETTINGS,
  type CountSettings,
  FAILURE_KINDS,
  type FailureKindEntry,
  failureKindsText as kindsText,
  mapCountSettings,
} from "@/lib/analytics/failure-kinds";
import { STATUS_DISPLAY } from "@/lib/analytics/status-display";
import { cn } from "@/lib/utils";

/** Which failed runs count toward an alert, one setting per kind; User errors always do. */
export type FailureKindsValue = CountSettings;

/** Every kind follows the org (a workflow's override with no choice of its own). */
export const FOLLOW_ORG_KINDS: CountSettings<null> = mapCountSettings(
  () => null
);

export function followsOrgKinds(
  settings: CountSettings<boolean | null>
): boolean {
  return COUNT_SETTINGS.every((setting) => settings[setting] === null);
}

const isOn = (kind: FailureKindEntry, value: FailureKindsValue): boolean =>
  kind.setting ? value[kind.setting] : true;

/** One checkbox per kind, named and coloured as the Analytics status filter shows them; User is always on. */
export function FailureKindsField({
  value,
  onChange,
  disabled = false,
  idPrefix,
  children,
}: {
  value: FailureKindsValue;
  onChange: (next: FailureKindsValue) => void;
  disabled?: boolean;
  idPrefix: string;
  /** Shown under the list, e.g. whether it follows the org. */
  children?: React.ReactNode;
}): React.ReactElement {
  return (
    <fieldset className="space-y-1" data-testid={`${idPrefix}-kinds`}>
      <legend className="mb-1 text-sm">Count these failed runs</legend>
      {/* -mx-2: boxes line up with the checkboxes around it; the hover fill still overhangs, as in Analytics. */}
      <div className="-mx-2 flex flex-col sm:max-w-xs">
        {FAILURE_KINDS.map((kind) => {
          const id = `${idPrefix}-count-${kind.key}`;
          const field = kind.setting;
          const locked = field === null || disabled;
          return (
            <label
              className={cn(
                FILTER_ROW_CLASS,
                "min-h-11 sm:min-h-0",
                locked ? "cursor-not-allowed" : "cursor-pointer hover:bg-accent"
              )}
              data-testid={id}
              htmlFor={id}
              key={kind.key}
            >
              <Checkbox
                aria-describedby={`${id}-hint`}
                aria-labelledby={`${id}-name`}
                checked={isOn(kind, value)}
                disabled={locked}
                id={id}
                onCheckedChange={(checked) => {
                  if (field) {
                    onChange({ ...value, [field]: checked === true });
                  }
                }}
              />
              <span
                aria-hidden="true"
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  STATUS_DISPLAY[kind.status].dot
                )}
              />
              <span className="flex-1 whitespace-nowrap" id={`${id}-name`}>
                {kind.label}
              </span>
              <span
                className="min-w-0 text-right text-muted-foreground"
                id={`${id}-hint`}
              >
                {kind.hint}
              </span>
            </label>
          );
        })}
      </div>
      {children}
    </fieldset>
  );
}

/** "User, External and System", for read-only summaries. */
export function failureKindsText(value: FailureKindsValue): string {
  return kindsText(FAILURE_KINDS.filter((kind) => isOn(kind, value)));
}
