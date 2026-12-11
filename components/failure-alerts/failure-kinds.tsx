"use client";

import { Checkbox } from "@/components/ui/checkbox";
import { STATUS_DISPLAY } from "@/lib/analytics/status-display";
import { cn } from "@/lib/utils";

/** Which failed runs count toward an alert; User errors always do. */
export type FailureKindsValue = {
  countExternal: boolean;
  countSystem: boolean;
};

type KindKey = "user" | "external" | "system";

// Named and coloured as the Analytics status filter names them.
const KINDS: { key: KindKey; label: string; dot: string; hint: string }[] = [
  {
    key: "user",
    label: "User",
    dot: STATUS_DISPLAY.error.dot,
    hint: "always counted",
  },
  {
    key: "external",
    label: "External",
    dot: STATUS_DISPLAY.external_error.dot,
    hint: "a service it calls failed",
  },
  {
    key: "system",
    label: "System",
    dot: STATUS_DISPLAY.system_error.dot,
    hint: "KeeperHub's side",
  },
];

function isOn(key: KindKey, value: FailureKindsValue): boolean {
  if (key === "external") {
    return value.countExternal;
  }
  return key === "system" ? value.countSystem : true;
}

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
  const toggle = (key: KindKey, on: boolean): void => {
    if (key === "external") {
      onChange({ ...value, countExternal: on });
    } else if (key === "system") {
      onChange({ ...value, countSystem: on });
    }
  };

  return (
    <fieldset className="space-y-1" data-testid={`${idPrefix}-kinds`}>
      <legend className="mb-1 text-sm">Count these failed runs</legend>
      <div className="flex flex-col sm:max-w-xs">
        {KINDS.map((kind) => {
          const id = `${idPrefix}-count-${kind.key}`;
          const locked = kind.key === "user";
          return (
            <label
              className={cn(
                "flex min-h-11 items-center gap-2 rounded-sm px-2 py-1.5 text-xs sm:min-h-0",
                locked || disabled
                  ? "cursor-not-allowed"
                  : "cursor-pointer hover:bg-accent"
              )}
              data-testid={id}
              htmlFor={id}
              key={kind.key}
            >
              <Checkbox
                aria-describedby={`${id}-hint`}
                checked={isOn(kind.key, value)}
                disabled={locked || disabled}
                id={id}
                onCheckedChange={(checked) =>
                  toggle(kind.key, checked === true)
                }
              />
              <span
                aria-hidden="true"
                className={cn("size-2 shrink-0 rounded-full", kind.dot)}
              />
              <span className="flex-1 font-medium">{kind.label}</span>
              <span
                className="text-right text-muted-foreground"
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
  const names = KINDS.filter((k) => isOn(k.key, value)).map((k) => k.label);
  return names.length === 1
    ? names[0]
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
