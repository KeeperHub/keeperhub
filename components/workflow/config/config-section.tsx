import { Info } from "lucide-react";
import type { ReactNode } from "react";
import { TapTooltip } from "@/components/ui/explained-text";
import type { ConfigSection } from "@/plugins/registry";

/** The start of a new part of a step's form: a thick line, then its heading, if any. */
export function ConfigSectionStart({
  section,
}: {
  section: ConfigSection;
}): ReactNode {
  return (
    <div className="space-y-4 pt-2" data-testid="config-section">
      <hr className="border-muted-foreground/60 border-t-2" />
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
    <TapTooltip text={text}>
      <button
        aria-label={`About ${name}`}
        className="inline-flex min-h-6 min-w-6 cursor-help items-center justify-center text-foreground/70 hover:text-foreground"
        type="button"
      >
        <Info aria-hidden="true" className="size-3.5" />
      </button>
    </TapTooltip>
  );
}
