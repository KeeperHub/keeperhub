"use client";

import { FILTER_ROW_CLASS } from "@/components/analytics/filter-popover";
import { Checkbox } from "@/components/ui/checkbox";
import { ERROR_KINDS, STATUS_DISPLAY } from "@/lib/analytics/status-display";
import { cn } from "@/lib/utils";

/** Which failed runs count toward an alert; User errors always do. */
export type FailureKindsValue = {
  countExternal: boolean;
  countSystem: boolean;
};

type Kind = {
  key: "user" | "external" | "system";
  /** Its setting; none for User, which always counts. */
  field: keyof FailureKindsValue | null;
  label: string;
  dot: string;
  hint: string;
};

const [userKind, externalKind, systemKind] = ERROR_KINDS;

// Named and coloured as the Analytics status filter shows them.
const KINDS: Kind[] = [
  {
    key: "user",
    field: null,
    label: userKind.label,
    dot: STATUS_DISPLAY[userKind.value].dot,
    hint: "the workflow's own",
  },
  {
    key: "external",
    field: "countExternal",
    label: externalKind.label,
    dot: STATUS_DISPLAY[externalKind.value].dot,
    hint: "a service the workflow calls",
  },
  {
    key: "system",
    field: "countSystem",
    label: systemKind.label,
    dot: STATUS_DISPLAY[systemKind.value].dot,
    hint: "KeeperHub's side",
  },
];

const isOn = (kind: Kind, value: FailureKindsValue): boolean =>
  kind.field ? value[kind.field] : true;

/** Three checkboxes in the Analytics filter style; User is always on. */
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
        {KINDS.map((kind) => {
          const id = `${idPrefix}-count-${kind.key}`;
          const { field } = kind;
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
                className={cn("size-2 shrink-0 rounded-full", kind.dot)}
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
  const names = KINDS.filter((k) => isOn(k, value)).map((k) => k.label);
  return names.length === 1
    ? names[0]
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
