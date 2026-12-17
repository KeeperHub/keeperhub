"use client";

import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SPONSORSHIP_GAS_SETTINGS_DOC_URL } from "@/lib/web3/unsponsored-only-fields";
import { isIgnoredWhileSponsored } from "@/lib/workflow/editor/sponsorship-conflict";
import type { ActionConfigFieldBase } from "@/plugins/registry";

type SponsorshipConflictNoticeProps = {
  field: ActionConfigFieldBase;
  config: Record<string, unknown>;
};

export function SponsorshipConflictNotice({
  field,
  config,
}: SponsorshipConflictNoticeProps) {
  if (!isIgnoredWhileSponsored(field, config)) {
    return null;
  }
  return (
    <div
      className="flex items-start gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-amber-700 text-xs dark:text-amber-300"
      data-testid={`sponsorship-conflict-${field.key}`}
    >
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
      <span className="break-words">
        Not applied while Sponsor gas is on: sponsored sends set their own gas
        limit. This limit is used only when the node pays its own gas. Turn off
        Sponsor gas to always use it.{" "}
        <a
          className="break-all underline"
          href={SPONSORSHIP_GAS_SETTINGS_DOC_URL}
          rel="noopener noreferrer"
          target="_blank"
        >
          {SPONSORSHIP_GAS_SETTINGS_DOC_URL}
        </a>
      </span>
    </div>
  );
}

type IgnoredFeeNoticeProps = {
  fieldKey: string;
  // Absent for a viewer, who cannot change the node.
  onClear?: () => void;
};

/** A fee saved on a node the form locks: Sponsor gas is on, so it is not used. */
export function IgnoredFeeNotice({ fieldKey, onClear }: IgnoredFeeNoticeProps) {
  return (
    <div
      className="flex items-start gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-amber-700 text-xs dark:text-amber-300"
      data-testid={`ignored-fee-${fieldKey}`}
    >
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
      <span className="flex-1 break-words">
        Not used: Sponsor gas is on, so the sponsor sets the fees, and the
        network default applies if the node pays its own gas. Clear it, or turn
        off Sponsor gas to use it.{" "}
        <a
          className="break-all underline"
          href={SPONSORSHIP_GAS_SETTINGS_DOC_URL}
          rel="noopener noreferrer"
          target="_blank"
        >
          {SPONSORSHIP_GAS_SETTINGS_DOC_URL}
        </a>
      </span>
      {onClear && (
        <Button
          className="h-6 px-2 text-xs"
          data-testid={`ignored-fee-clear-${fieldKey}`}
          onClick={onClear}
          size="sm"
          type="button"
          variant="outline"
        >
          Clear
        </Button>
      )}
    </div>
  );
}
