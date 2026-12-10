"use client";

import { useEffect, useId, useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, ApiError } from "@/lib/api-client";
import {
  isValidWorkflowKey,
  WORKFLOW_KEY_ERROR_MESSAGE,
} from "@/lib/workflow/key-format";

const KEY_CONFLICT_MESSAGE =
  "Another workflow in this organization already uses this key.";
const KEY_SAVE_FALLBACK_MESSAGE = "Failed to update workflow key.";

type WorkflowKeyFieldProps = {
  workflowId: string | null;
  savedKey: string | null;
  disabled: boolean;
  onSaved: (key: string | null) => void;
};

function saveErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.message === "KEY_CONFLICT") {
      return KEY_CONFLICT_MESSAGE;
    }
    if (error.message === "INVALID_KEY") {
      return error.detail ?? WORKFLOW_KEY_ERROR_MESSAGE;
    }
  }
  return KEY_SAVE_FALLBACK_MESSAGE;
}

export function WorkflowKeyField({
  workflowId,
  savedKey,
  disabled,
  onSaved,
}: WorkflowKeyFieldProps): React.ReactElement {
  const inputId = useId();
  const helpId = `${inputId}-help`;
  const errorId = `${inputId}-error`;
  const [draft, setDraft] = useState(savedKey ?? "");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(savedKey ?? "");
    setError(null);
  }, [savedKey]);

  const commit = async (): Promise<void> => {
    const next = draft.trim();
    if (next === (savedKey ?? "")) {
      setDraft(next);
      return;
    }
    if (next !== "" && !isValidWorkflowKey(next)) {
      setError(WORKFLOW_KEY_ERROR_MESSAGE);
      return;
    }
    if (!workflowId) {
      return;
    }
    const nextKey = next === "" ? null : next;
    try {
      await api.workflow.update(workflowId, { key: nextKey });
      setDraft(next);
      setError(null);
      onSaved(nextKey);
    } catch (saveError) {
      setError(saveErrorMessage(saveError));
    }
  };

  return (
    <div className="space-y-2">
      <Label className="ml-1" htmlFor={inputId}>
        Key
      </Label>
      <p className="ml-1 text-muted-foreground text-xs" id={helpId}>
        Optional. A stable name other tools use to find this workflow, such as
        payments/rebalance.
      </p>
      <Input
        aria-describedby={error ? `${helpId} ${errorId}` : helpId}
        aria-invalid={error ? true : undefined}
        data-testid="workflow-key-input"
        disabled={disabled}
        id={inputId}
        onBlur={commit}
        onChange={(e) => {
          setDraft(e.target.value);
          setError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.currentTarget.blur();
          }
        }}
        placeholder="payments/rebalance"
        value={draft}
      />
      <div aria-live="polite">
        {error && (
          <p
            className="ml-1 text-destructive text-xs"
            data-testid="workflow-key-error"
            id={errorId}
          >
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
