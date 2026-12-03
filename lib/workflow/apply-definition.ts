import type { NextResponse } from "next/server";
import type { workflows } from "@/lib/db/schema";
import { syncPersistedWorkflowSchedule } from "@/lib/schedule-service";
import { recordAuditEvent } from "@/lib/security/audit-log";
import {
  collectDefinitionFailures,
  type DefinitionGate,
  validateWorkflowDefinition,
} from "@/lib/workflow/definition-gates";
import {
  recordWorkflowSnapshot,
  type WorkflowSnapshotActor,
} from "@/lib/workflow/history";
import {
  isWorkflowKeyConflict,
  workflowKeyConflictResponse,
} from "@/lib/workflow/key";
import type { DefinitionIssue } from "@/lib/workflow/strict-mode";

type SavedWorkflow = typeof workflows.$inferSelect;

type WorkflowSavedAudit = {
  action: string;
  before?: unknown;
  after: unknown;
  metadata?: Record<string, unknown> | null;
};

type WorkflowSavedArgs = {
  before: SavedWorkflow | null;
  after: SavedWorkflow;
  actor: WorkflowSnapshotActor;
  source: "create" | "update";
  audit?: WorkflowSavedAudit;
};

// Records the audit event (when given) and the history snapshot.
export async function recordWorkflowSaved(
  args: WorkflowSavedArgs
): Promise<void> {
  const { before, after, actor, source, audit } = args;
  if (audit) {
    await recordAuditEvent({
      actor,
      action: audit.action,
      resourceType: "workflow",
      resourceId: after.id,
      ...(audit.before === undefined ? {} : { before: audit.before }),
      after: audit.after,
      ...(audit.metadata === undefined ? {} : { metadata: audit.metadata }),
    });
  }
  await recordWorkflowSnapshot({
    workflowId: after.id,
    before,
    after,
    actor,
    source,
  });
}

type ApplyWorkflowDefinitionInput = {
  gates: readonly DefinitionGate[];
  persist: () => Promise<SavedWorkflow>;
  schedule: { nodes: unknown; endpoint: string };
  actor: WorkflowSnapshotActor;
  source: "create" | "update";
  before: SavedWorkflow | null;
  audit?: (workflow: SavedWorkflow) => WorkflowSavedAudit;
};

type ApplyWorkflowDefinitionResult =
  | { ok: true; workflow: SavedWorkflow }
  | { ok: false; response: NextResponse };

// Validates, persists, syncs the schedule, then records the save.
export async function applyWorkflowDefinition(
  input: ApplyWorkflowDefinitionInput
): Promise<ApplyWorkflowDefinitionResult> {
  const failure = await validateWorkflowDefinition(input.gates);
  if (failure) {
    return { ok: false, response: failure };
  }

  let workflow: SavedWorkflow;
  try {
    workflow = await input.persist();
  } catch (error) {
    if (isWorkflowKeyConflict(error)) {
      return { ok: false, response: workflowKeyConflictResponse() };
    }
    throw error;
  }

  await syncPersistedWorkflowSchedule(
    workflow.id,
    input.schedule.nodes as Parameters<typeof syncPersistedWorkflowSchedule>[1],
    input.schedule.endpoint
  );

  await recordWorkflowSaved({
    before: input.before,
    after: workflow,
    actor: input.actor,
    source: input.source,
    audit: input.audit?.(workflow),
  });

  return { ok: true, workflow };
}

const ERROR_CODE = /^[A-Z][A-Z0-9_]*$/;

type GateFailureBody = {
  error?: unknown;
  message?: unknown;
  invalidFields?: unknown;
};

function issuesFromGateFailure(body: GateFailureBody): DefinitionIssue[] {
  if (Array.isArray(body.invalidFields) && body.invalidFields.length > 0) {
    return (body.invalidFields as Record<string, unknown>[]).map((field) => ({
      path: String(field.path ?? ""),
      code: String(field.code ?? "INVALID_ACTION_CONFIG"),
      message: String(field.message ?? ""),
    }));
  }
  const error = typeof body.error === "string" ? body.error : "";
  return [
    {
      path: "",
      code: ERROR_CODE.test(error) ? error : "SAVE_REJECTED",
      message: typeof body.message === "string" ? body.message : error,
    },
  ];
}

// Runs the same gates as a save, all of them, and stops before anything is written.
export async function dryRunWorkflowDefinition(
  gates: readonly DefinitionGate[]
): Promise<DefinitionIssue[]> {
  const issues: DefinitionIssue[] = [];
  for (const failure of await collectDefinitionFailures(gates)) {
    issues.push(
      ...issuesFromGateFailure((await failure.json()) as GateFailureBody)
    );
  }
  return issues;
}
