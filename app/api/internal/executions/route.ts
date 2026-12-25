import { eq, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

import { checkDispatchAdmission } from "@/lib/billing/dispatch-admission";
import type { DispatchRefusal } from "@/lib/billing/dispatch-refusal";
import { enforceExecutionLimit } from "@/lib/billing/execution-guard";
import { db } from "@/lib/db";
import { organization, workflowExecutions, workflows } from "@/lib/db/schema";
import { extractActionTypeNodes } from "@/lib/features";
import { enforceWorkflowFeatures } from "@/lib/features/route-guard";
import { authenticateInternalService } from "@/lib/internal-service-auth";
import { ErrorCategory, logWarn } from "@/lib/logging";
import { recordWorkflowExecutionSkipped } from "@/lib/metrics/collectors/prometheus";
import { resolveOrgSlugForCounter } from "@/lib/metrics/org-slug.server";
import { isSwitchedOff } from "@/lib/platform-switches";
import { withBackstopCapture } from "@/lib/security/backstop-capture";
import {
  buildAttribution,
  type TriggerSource,
} from "@/lib/security/request-attribution";
import { hashWorkflowDefinition } from "@/lib/workflow/content-hash";
import { getWorkflowExecutability } from "@/lib/workflow/executable";
import { recordRefusedRun } from "@/lib/workflow/refused-runs";
import {
  lowLatencySettingFor,
  newRunSourceAt,
  recordsRunTimes,
  scheduleSourceTime,
  sourceTimeFromIso,
} from "@/lib/workflow/run-times";
import { insertPhantomUnlessRunning } from "@/lib/workflow/skip-if-running";

const VALID_TRIGGER_SOURCES: readonly TriggerSource[] = [
  "manual",
  "webhook",
  "scheduled",
  "schedule",
  "mcp",
  "internal",
  "block",
  "event",
];

/**
 * Resolve a caller-supplied trigger source to a known value, defaulting to
 * "internal" for unknown/absent input. Schedulers pass "schedule" | "block" |
 * "event" when pre-creating a phantom so the audit column reflects the real
 * entry point rather than the generic internal-API path.
 */
function resolveTriggerSource(value: unknown): TriggerSource {
  if (typeof value === "string") {
    const match = VALID_TRIGGER_SOURCES.find((source) => source === value);
    if (match) {
      return match;
    }
  }
  return "internal";
}

/**
 * Record a refused dispatch in its hourly row so the author sees why the
 * trigger stopped firing. Best-effort: a failed write must not fail the
 * response, which the dispatcher would read as a transport error and fall
 * through to the id-less enqueue.
 */
async function recordRefusedDispatch(params: {
  request: Request;
  workflowId: string;
  organizationId: string;
  userId: string;
  source: TriggerSource;
  refusal: DispatchRefusal;
}): Promise<void> {
  const recorded = await recordRefusedRun(
    {
      workflowId: params.workflowId,
      organizationId: params.organizationId,
      userId: params.userId,
      reason: params.refusal.message,
      reasonCode: params.refusal.reason,
      category: ErrorCategory.BILLING,
      triggerSource: params.source,
      at: new Date(),
      request: params.request,
    },
    db
  );
  if (!recorded) {
    return;
  }

  // Counted per refusal, not per row, so the hour bucket does not hide volume.
  try {
    recordWorkflowExecutionSkipped({
      orgSlug: await resolveOrgSlugForCounter(params.workflowId),
      reason: params.refusal.reason,
    });
  } catch (error) {
    logWarn("[Admission] Failed to count refused dispatch", {
      workflowId: params.workflowId,
      reason: params.refusal.reason,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

const INACTIVE_MESSAGES = {
  deactivated: "This workflow is deactivated, so it may not run",
  org_deactivated:
    "This workflow's organization is deactivated (or its owner), so it may not run",
} as const;

/**
 * Why the database would refuse a run of this live workflow (deactivated, or
 * its organization or that organization's owner deactivated), checked before
 * the insert so its trigger is not the answer. Deletion is checked by the caller.
 */
function inactiveMessage(workflow: {
  deactivatedAt: Date | null;
  orgDeactivatedAt: string | Date | null;
}): string | undefined {
  const executability = getWorkflowExecutability({
    enabled: true,
    deactivatedAt: workflow.deactivatedAt,
    orgDeactivatedAt: workflow.orgDeactivatedAt
      ? new Date(workflow.orgDeactivatedAt)
      : null,
  });
  if (executability.executable) {
    return;
  }
  return executability.reason === "deactivated" ||
    executability.reason === "org_deactivated"
    ? INACTIVE_MESSAGES[executability.reason]
    : undefined;
}

export async function POST(request: Request): Promise<NextResponse> {
  const rawBody = await request.text();
  const auth = await authenticateInternalService(request, rawBody);
  if (!auth.authenticated) {
    return NextResponse.json(
      { error: auth.error ?? "Unauthorized" },
      { status: auth.status }
    );
  }

  const body = JSON.parse(rawBody);
  const { workflowId, userId, input, status, triggerSource, dispatchKey } =
    body;

  // Optional dispatch-idempotency key. When two dispatcher replicas
  // overlap (failover / rolling restart) or a catch-up window re-runs an
  // occurrence, both compute the same key; the unique index turns the second
  // insert into a no-op so only one phantom row (and one SQS message) exists.
  const dispatchKeyValue: string | null =
    typeof dispatchKey === "string" && dispatchKey.length > 0
      ? dispatchKey
      : null;

  // A phantom row represents an expected-but-unstarted trigger that the
  // scheduler/event-tracker pre-creates; the executor later upgrades it to
  // running. Any other status keeps the existing direct-execution behaviour of
  // creating a row already marked running.
  const isPhantom = status === "phantom";

  // An operator paused missed-slot runs: refused as an answer, so nothing is enqueued.
  if (
    isPhantom &&
    body.missedSlot === true &&
    (await isSwitchedOff("missed_slot_runs"))
  ) {
    return NextResponse.json(
      {
        refused: true,
        reason: "platform_paused",
        error: "Missed-slot runs are paused on the platform",
      },
      { status: 200 }
    );
  }

  if (!workflowId) {
    return NextResponse.json(
      { error: "workflowId is required" },
      { status: 400 }
    );
  }

  const workflow = await db.query.workflows.findFirst({
    where: eq(workflows.id, workflowId),
    columns: {
      organizationId: true,
      deletedAt: true,
      deactivatedAt: true,
      nodes: true,
      edges: true,
      userId: true,
    },
    // For the skip check below, in the same query (a raw timestamp string).
    // Plain names inside: the query rewrites every column object to the workflows alias.
    extras: {
      orgDeactivatedAt: sql<
        string | Date | null
      >`(SELECT org.deactivated_at FROM ${organization} org WHERE org.id = "workflows"."organization_id")`.as(
        "org_deactivated_at"
      ),
    },
  });

  // KEEP-440: never create an execution for a soft-deleted workflow.
  if (!workflow || workflow.deletedAt) {
    return NextResponse.json(
      { error: "Workflow not found", code: "WORKFLOW_NOT_FOUND" },
      { status: 404 }
    );
  }

  // KEEP-693: the cron scheduler does not know the workflow owner, so userId is
  // optional in the request and falls back to the workflow's owner. The
  // workflow's userId FK is non-null, so ownerId is always resolved here.
  const ownerId: string = userId ?? workflow.userId;

  const source = resolveTriggerSource(triggerSource);
  const skipAsked =
    isPhantom && body.skipIfRunning === true && dispatchKeyValue !== null;
  // Paused by an operator: every block dispatches as if the option were off.
  const skipIfRunning = skipAsked && !(await isSwitchedOff("skip_if_running"));
  // Such a run that only skips in flight or finds the wallet busy is not billed (lib/workflow/switch-off-billing.ts).
  const letThroughBySwitch = skipAsked && !skipIfRunning;

  // The skip check is an answer the dispatcher counts: refuse an inactive
  // workflow here, so a raw 42501 from the insert stays a failure (500).
  if (skipAsked) {
    const inactive = inactiveMessage(workflow);
    if (inactive) {
      return NextResponse.json(
        { error: inactive, code: "WORKFLOW_INACTIVE" },
        { status: 403 }
      );
    }
  }

  // A phantom is created by a dispatcher on every occurrence of its trigger, so
  // admission runs here rather than one hop later on the executor: a refused
  // occurrence then costs an hour-bucketed row at most, instead of a row plus an
  // SQS message plus an executor round-trip every time. The refusal is reported
  // as a 200 so it can never be read as a transport failure, which the
  // dispatchers deliberately fall through to the id-less enqueue.
  if (isPhantom) {
    const refusal = await checkDispatchAdmission({
      organizationId: workflow.organizationId,
      nodes: workflow.nodes as unknown[],
    });
    if (refusal) {
      await recordRefusedDispatch({
        request,
        workflowId,
        organizationId: workflow.organizationId,
        userId: ownerId,
        source,
        refusal,
      });
      return NextResponse.json(
        { refused: true, reason: refusal.reason, error: refusal.message },
        { status: 200 }
      );
    }
  } else {
    const featureGuard = await enforceWorkflowFeatures(
      extractActionTypeNodes(workflow.nodes as unknown[]),
      workflow.organizationId
    );
    if (featureGuard.blocked) {
      return featureGuard.response;
    }

    const executionGuard = await enforceExecutionLimit(workflow.organizationId);
    if (executionGuard.blocked) {
      return executionGuard.response;
    }
  }

  const attribution = buildAttribution({ request, source });
  const sourceAt = (await recordsRunTimes())
    ? newRunSourceAt(
        source === "schedule"
          ? scheduleSourceTime(body.sourceAt, "source_at")
          : sourceTimeFromIso(body.sourceAt, "source_at")
      )
    : null;

  const values = {
    workflowId,
    organizationId: workflow.organizationId,
    userId: ownerId,
    status: isPhantom ? ("phantom" as const) : ("running" as const),
    // KEEP-693: a phantom has not run yet, so it must not count toward the
    // org's billable executions -- the executor flips it to billable when
    // it upgrades the row to running. Non-phantom (direct) rows stay
    // billable as before.
    billable: !isPhantom,
    input: input || {},
    dispatchKey: dispatchKeyValue,
    sourceAt,
    lowLatencySetting: lowLatencySettingFor(
      workflow.nodes as unknown[],
      source
    ),
    ...(letThroughBySwitch && { skipSwitchOff: true }),
    ...attribution,
    // Tie the run to the workflow version that fired it. For phantoms the
    // executor restamps this with the definition it actually loads at run
    // time; this value links the row even if that restamp never lands.
    executedWorkflowHash: hashWorkflowDefinition(
      workflow.nodes,
      workflow.edges
    ),
  };

  // Block Trigger "Skip if the previous run is still running": the dispatcher asks.
  if (skipIfRunning && dispatchKeyValue) {
    const result = await withBackstopCapture(
      { workflowId, userId: ownerId, source },
      () =>
        insertPhantomUnlessRunning(db, {
          ...values,
          dispatchKey: dispatchKeyValue,
        })
    );
    return NextResponse.json(
      {
        executionId: result.id,
        alreadyExisted: result.alreadyExisted,
        ...(result.skipped ? { skipped: true } : {}),
      },
      { status: result.alreadyExisted ? 200 : 201 }
    );
  }

  const inserted = await withBackstopCapture(
    { workflowId, userId: ownerId, source },
    () =>
      db
        .insert(workflowExecutions)
        .values(values)
        // No-op if another dispatcher already created a row for this dispatch
        // key. NULL keys never conflict (Postgres treats them as distinct).
        .onConflictDoNothing({ target: workflowExecutions.dispatchKey })
        .returning({ id: workflowExecutions.id })
  );

  const created = inserted[0];
  if (created) {
    return NextResponse.json(
      { executionId: created.id, alreadyExisted: false },
      { status: 201 }
    );
  }

  // Conflict: a row already exists for this dispatch key. Return its id and
  // flag it so the caller skips the duplicate SQS send. Only reachable with a
  // non-null key, so the lookup is well-defined.
  const [existing] = await db
    .select({ id: workflowExecutions.id, status: workflowExecutions.status })
    .from(workflowExecutions)
    .where(eq(workflowExecutions.dispatchKey, dispatchKeyValue as string))
    .limit(1);

  if (existing) {
    return NextResponse.json(
      {
        executionId: existing.id,
        alreadyExisted: true,
        ...(existing.status === "skipped" ? { skipped: true } : {}),
      },
      { status: 200 }
    );
  }

  // Conflict reported but the row is gone (deleted between insert and lookup).
  // Fail loudly rather than silently dropping the trigger.
  return NextResponse.json(
    { error: "Failed to create execution" },
    { status: 500 }
  );
}
