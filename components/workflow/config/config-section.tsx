import { Info, type LucideIcon } from "lucide-react";
import { type ReactNode, useId } from "react";
import { TapTooltip } from "@/components/ui/explained-text";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import type { ConfigSection } from "@/plugins/registry";

/** The start of a new part of a step's form: a thick line, then its heading, if any. */
export function ConfigSectionStart({
  section,
}: {
  section: ConfigSection;
}): ReactNode {
  return (
    <div className="space-y-4 pt-2" data-testid="config-section">
      <hr className="border-foreground/40 border-t-3" />
      {section !== "line" && (
        <div className="ml-1 space-y-0.5">
          <h3 className="font-semibold text-base">{section.title}</h3>
          <p className="text-foreground/70 text-xs">{section.description}</p>
        </div>
      )}
    </div>
  );
}

/** The small i beside a field's name; opens on hover, focus and tap. */
export function FieldHelp({
  name,
  text,
}: {
  name: string;
  text: ReactNode;
}): ReactNode {
  return (
    <TapTooltip side="bottom" text={text}>
      <button
        aria-label={`About ${name}`}
        className="touch-ui:-m-2.5 inline-flex size-6 touch-ui:size-11 cursor-help items-center justify-center text-foreground/70 hover:text-foreground"
        type="button"
      >
        <Info aria-hidden="true" className="size-3.5" />
      </button>
    </TapTooltip>
  );
}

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
  note?: string;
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
        <h5
          className="flex items-center gap-2 font-medium text-sm"
          id={titleId}
        >
          <Icon aria-hidden="true" className="size-4 text-foreground/70" />
          {title}
        </h5>
        {note && <span className="text-foreground/70 text-xs">{note}</span>}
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
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 touch-ui:gap-y-2.5">
        <div className="flex items-center gap-0.5">
          <Label
            htmlFor={htmlFor}
            id={nameId}
            // A label does not focus an editable box by itself.
            onClick={() => {
              const target = htmlFor && document.getElementById(htmlFor);
              if (target && target.getAttribute("contenteditable") === "true") {
                target.focus();
              }
            }}
          >
            {name}
          </Label>
          <FieldHelp name={name} text={help} />
        </div>
        <div
          className={cn("relative min-w-0", wide ? "w-full" : "ml-auto w-40")}
        >
          {control}
        </div>
      </div>
      {children}
    </div>
  );
}
