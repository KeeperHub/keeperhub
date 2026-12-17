import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { IntervalTooSmallError } from "@/lib/cron-utils";
import { db } from "@/lib/db";
import { validateWorkflowIntegrations } from "@/lib/db/integrations";
import { projects, tags } from "@/lib/db/schema";
import { extractActionTypeNodes } from "@/lib/features";
import { enforceWorkflowFeatures } from "@/lib/features/route-guard";
import {
  hasPythPriceTrigger,
  isPythPriceTriggerEnabled,
} from "@/lib/pyth/feature-flag";
import { findPythConfig } from "@/lib/pyth/trigger-config";
import { workflowCoverageRefusal } from "@/lib/rpc/engine/org/service";
import { extractScheduleConfig } from "@/lib/schedule-service";
import {
  isValidWorkflowKey,
  WORKFLOW_KEY_ERROR_MESSAGE,
} from "@/lib/workflow/key-format";
import type { DefinitionIssue } from "@/lib/workflow/strict-mode";
import {
  formatActionConfigValidationResponse,
  type WorkflowNodeForValidation,
} from "@/lib/workflow/validation/action-config";
import { validateWorkflowNodesForSave } from "@/lib/workflow/validation/save";
import { validateSendModeForSave } from "@/lib/workflow/validation/send-mode";
import { findInvalidTemplateTokens } from "@/lib/workflow/validation/template-syntax";

type ScheduleNodes = Parameters<typeof extractScheduleConfig>[0];

type SaveValidationOptions = NonNullable<
  Parameters<typeof validateWorkflowNodesForSave>[1]
>;

type ActionConfigOptionsSource =
  | SaveValidationOptions
  | (() => Promise<SaveValidationOptions>);

// One definition-level save gate.
export type DefinitionGate =
  | {
      gate: "pyth";
      nodes: unknown;
      // Also reject a Pyth trigger whose config the listener cannot register.
      validateConfig: boolean;
    }
  | { gate: "templateSyntax"; nodes: unknown }
  | { gate: "scheduleInterval"; nodes: unknown }
  | {
      gate: "integrations";
      nodes: WorkflowNodeForValidation[];
      organizationId: string | null;
    }
  | {
      gate: "planGate";
      nodes: unknown;
      organizationId: string | null;
    }
  | {
      gate: "actionConfigs";
      nodes: WorkflowNodeForValidation[];
      options: ActionConfigOptionsSource;
    }
  | { gate: "key"; key: unknown }
  | {
      // Edges alone changed: the stored nodes pass as saved, the new edges are checked.
      gate: "edgesSendMode";
      savedNodes: WorkflowNodeForValidation[];
      organizationId: string | undefined;
      edges: readonly unknown[];
    }
  | {
      gate: "projectTag";
      projectId: unknown;
      tagId: unknown;
      organizationId: string | null;
    }
  | {
      // Every step keeps an RPC route under the organization's RPC settings.
      gate: "rpcCoverage";
      nodes: unknown;
      organizationId: string | null;
      workflowId?: string;
      workflowName?: unknown;
      // The stored version: its own gaps are not blamed on this save.
      previousNodes?: unknown;
    };

/**
 * A rejected gate: the status and JSON body a save answers with, and the same
 * rejection as issues for a dry run. Routes build the response from it.
 */
export type GateFailure = {
  status: number;
  body: Record<string, unknown>;
  issues: DefinitionIssue[];
};

type GateResponse = GateFailure | null;

function failure(
  status: number,
  body: Record<string, unknown>,
  issues: DefinitionIssue[]
): GateFailure {
  return { status, body, issues };
}

// A `{ error, message }` rejection whose error is a stable code.
function codedFailure(
  status: number,
  code: string,
  message: string
): GateFailure {
  return failure(status, { error: code, message }, [
    { path: "", code, message },
  ]);
}

// A `{ error }` rejection that carries only a sentence.
function plainFailure(
  status: number,
  code: string,
  message: string,
  path = ""
): GateFailure {
  return failure(status, { error: message }, [{ path, code, message }]);
}

function nodeIndexById(nodes: unknown, id: string): number {
  return Array.isArray(nodes)
    ? nodes.findIndex((node) => (node as { id?: unknown } | null)?.id === id)
    : -1;
}

function checkPyth(
  gate: Extract<DefinitionGate, { gate: "pyth" }>
): GateResponse {
  if (!isPythPriceTriggerEnabled() && hasPythPriceTrigger(gate.nodes)) {
    return codedFailure(
      400,
      "PYTH_TRIGGER_DISABLED",
      "Pyth Price triggers are not enabled on this deployment."
    );
  }
  if (!gate.validateConfig) {
    return null;
  }
  try {
    findPythConfig(gate.nodes);
  } catch (error) {
    return codedFailure(
      400,
      "INVALID_PYTH_TRIGGER",
      error instanceof Error ? error.message : "Invalid Pyth trigger"
    );
  }
  return null;
}

function checkTemplateSyntax(nodes: unknown): GateResponse {
  const invalidTemplates = findInvalidTemplateTokens(nodes);
  if (invalidTemplates.length === 0) {
    return null;
  }
  const message =
    "Workflow contains template tokens that do not parse. Fix the listed references and save again.";
  return failure(
    400,
    { error: "INVALID_TEMPLATE_SYNTAX", message, invalidTemplates },
    invalidTemplates.map((template) => {
      const index = template.nodeId
        ? nodeIndexById(nodes, template.nodeId)
        : -1;
      return {
        path: index >= 0 ? `nodes[${index}]` : "",
        code: "INVALID_TEMPLATE_SYNTAX",
        message: `${template.token}: ${template.detail}`,
      };
    })
  );
}

function checkScheduleInterval(nodes: unknown): GateResponse {
  try {
    extractScheduleConfig(nodes as ScheduleNodes);
  } catch (error) {
    if (error instanceof IntervalTooSmallError) {
      return codedFailure(400, "SCHEDULE_INTERVAL_TOO_SMALL", error.message);
    }
    throw error;
  }
  return null;
}

async function checkIntegrations(
  gate: Extract<DefinitionGate, { gate: "integrations" }>
): Promise<GateResponse> {
  const validation = await validateWorkflowIntegrations(
    gate.nodes,
    gate.organizationId
  );
  if (validation.valid) {
    return null;
  }
  return plainFailure(
    403,
    "INVALID_INTEGRATION_REFERENCE",
    "Invalid integration references in workflow"
  );
}

async function checkPlanGate(
  gate: Extract<DefinitionGate, { gate: "planGate" }>
): Promise<GateResponse> {
  const featureGuard = await enforceWorkflowFeatures(
    extractActionTypeNodes(gate.nodes),
    gate.organizationId
  );
  if (!featureGuard.blocked) {
    return null;
  }
  const { body } = featureGuard;
  const issues: DefinitionIssue[] = [];
  for (const violation of body.violations) {
    for (const nodeId of violation.nodeIds) {
      const index = nodeIndexById(gate.nodes, nodeId);
      issues.push({
        path: index >= 0 ? `nodes[${index}].data.config.actionType` : "nodes",
        code: "UPGRADE_REQUIRED",
        message: `The ${violation.actionType} action (${violation.featureName}) requires the ${violation.requiredPlan} plan.`,
      });
    }
  }
  return failure(402, body, issues);
}

// An invalid action-config or send-mode result as its 422 rejection.
function validationFailure(
  validation: Parameters<typeof formatActionConfigValidationResponse>[0]
): GateFailure {
  return failure(
    422,
    formatActionConfigValidationResponse(validation),
    validation.issues.map((issue) => ({
      path: issue.path,
      code: issue.code,
      message: issue.message,
    }))
  );
}

// undefined leaves the key as is, null clears it, a string sets it.
function checkKey(
  gate: Extract<DefinitionGate, { gate: "key" }>
): GateResponse {
  if (
    gate.key === undefined ||
    gate.key === null ||
    isValidWorkflowKey(gate.key)
  ) {
    return null;
  }
  return failure(
    400,
    { error: "INVALID_KEY", message: WORKFLOW_KEY_ERROR_MESSAGE },
    [{ path: "key", code: "INVALID_KEY", message: WORKFLOW_KEY_ERROR_MESSAGE }]
  );
}

async function checkActionConfigs(
  gate: Extract<DefinitionGate, { gate: "actionConfigs" }>
): Promise<GateResponse> {
  const options =
    typeof gate.options === "function" ? await gate.options() : gate.options;
  const validation = await validateWorkflowNodesForSave(gate.nodes, options);
  if (validation.valid) {
    return null;
  }
  return validationFailure(validation);
}

async function checkEdgesSendMode(
  gate: Extract<DefinitionGate, { gate: "edgesSendMode" }>
): Promise<GateResponse> {
  const validation = await validateSendModeForSave(gate.savedNodes, {
    savedNodes: gate.savedNodes,
    organizationId: gate.organizationId,
    edges: gate.edges,
  });
  if (validation.valid) {
    return null;
  }
  return validationFailure(validation);
}

async function checkProjectTag(
  gate: Extract<DefinitionGate, { gate: "projectTag" }>
): Promise<GateResponse> {
  const { projectId, tagId, organizationId } = gate;
  if (projectId === undefined && tagId === undefined) {
    return null;
  }
  if (!organizationId) {
    if (projectId || tagId) {
      return plainFailure(
        400,
        "ORGANIZATION_REQUIRED",
        "Cannot assign project or tag without an organization",
        projectId ? "projectId" : "tagId"
      );
    }
    return null;
  }
  if (projectId) {
    const rows = await db
      .select({ orgId: projects.organizationId })
      .from(projects)
      .where(eq(projects.id, projectId as string));
    if (!(rows[0] && rows[0].orgId === organizationId)) {
      return plainFailure(
        404,
        "PROJECT_NOT_FOUND",
        "Project not found in this organization",
        "projectId"
      );
    }
  }
  if (tagId) {
    const rows = await db
      .select({ orgId: tags.organizationId })
      .from(tags)
      .where(eq(tags.id, tagId as string));
    if (!(rows[0] && rows[0].orgId === organizationId)) {
      return plainFailure(
        404,
        "TAG_NOT_FOUND",
        "Tag not found in this organization",
        "tagId"
      );
    }
  }
  return null;
}

async function checkRpcCoverage(
  gate: Extract<DefinitionGate, { gate: "rpcCoverage" }>
): Promise<GateResponse> {
  if (!gate.organizationId) {
    return null;
  }
  const refusal = await workflowCoverageRefusal(
    gate.organizationId,
    {
      id: gate.workflowId ?? "",
      name: typeof gate.workflowName === "string" ? gate.workflowName : "",
      nodes: gate.nodes,
    },
    gate.previousNodes
  );
  if (!refusal) {
    return null;
  }
  return failure(
    refusal.status,
    { error: refusal.message, code: refusal.code, gaps: refusal.gaps },
    (refusal.gaps ?? []).map((gap) => ({
      path: `nodes.${gap.nodeId}`,
      code: gap.code,
      message: gap.message,
    }))
  );
}

function runGate(gate: DefinitionGate): GateResponse | Promise<GateResponse> {
  switch (gate.gate) {
    case "pyth":
      return checkPyth(gate);
    case "templateSyntax":
      return checkTemplateSyntax(gate.nodes);
    case "scheduleInterval":
      return checkScheduleInterval(gate.nodes);
    case "integrations":
      return checkIntegrations(gate);
    case "planGate":
      return checkPlanGate(gate);
    case "actionConfigs":
      return checkActionConfigs(gate);
    case "key":
      return checkKey(gate);
    case "edgesSendMode":
      return checkEdgesSendMode(gate);
    case "projectTag":
      return checkProjectTag(gate);
    case "rpcCoverage":
      return checkRpcCoverage(gate);
    default: {
      const unknownGate: never = gate;
      throw new Error(
        `Unknown workflow definition gate: ${String(unknownGate)}`
      );
    }
  }
}

type Nodes = WorkflowNodeForValidation[];

type CreateGatesContext = {
  nodes: Nodes;
  sentNodes: readonly unknown[];
  edges: readonly unknown[];
  organizationId: string;
  enabled: unknown;
  projectId: unknown;
  tagId: unknown;
  key?: unknown;
  editorSession: boolean;
  name?: unknown;
};

export function createGates(ctx: CreateGatesContext): DefinitionGate[] {
  const { nodes, organizationId } = ctx;
  return [
    { gate: "pyth", nodes, validateConfig: ctx.enabled === true },
    { gate: "integrations", nodes, organizationId },
    { gate: "scheduleInterval", nodes },
    { gate: "planGate", nodes, organizationId },
    {
      gate: "actionConfigs",
      nodes,
      options: {
        organizationId,
        edges: ctx.edges,
        web3Connections: {
          incomingNodes: ctx.sentNodes,
          editorSession: ctx.editorSession,
        },
      },
    },
    {
      gate: "projectTag",
      projectId: ctx.projectId,
      tagId: ctx.tagId,
      organizationId,
    },
    { gate: "key", key: ctx.key },
    { gate: "rpcCoverage", nodes, organizationId, workflowName: ctx.name },
  ];
}

export function importGates(ctx: {
  nodes: Nodes;
  edges: readonly unknown[];
  organizationId: string;
  name?: unknown;
}): DefinitionGate[] {
  const { nodes, organizationId } = ctx;
  return [
    { gate: "integrations", nodes, organizationId },
    { gate: "scheduleInterval", nodes },
    { gate: "planGate", nodes, organizationId },
    {
      gate: "actionConfigs",
      nodes,
      options: {
        keepLegacy: true,
        organizationId,
        edges: ctx.edges,
        fromImport: true,
      },
    },
    { gate: "rpcCoverage", nodes, organizationId, workflowName: ctx.name },
  ];
}

export function draftGates(ctx: {
  nodes: Nodes;
  organizationId: string;
  actionConfigOptions: ActionConfigOptionsSource;
}): DefinitionGate[] {
  const { nodes, organizationId } = ctx;
  return [
    { gate: "integrations", nodes, organizationId },
    { gate: "planGate", nodes, organizationId },
    { gate: "actionConfigs", nodes, options: ctx.actionConfigOptions },
  ];
}

export function updatePythGates(effectiveNodes: unknown): DefinitionGate[] {
  return [{ gate: "pyth", nodes: effectiveNodes, validateConfig: true }];
}

export function updateNodesGates(ctx: {
  rawNodes: unknown;
  sanitizedNodes: unknown;
}): DefinitionGate[] {
  return [
    { gate: "templateSyntax", nodes: ctx.rawNodes },
    { gate: "scheduleInterval", nodes: ctx.sanitizedNodes },
  ];
}

export function updateEdgesGates(ctx: {
  savedNodes: Nodes;
  organizationId: string | null;
  edges: readonly unknown[];
}): DefinitionGate[] {
  return [
    {
      gate: "edgesSendMode",
      savedNodes: ctx.savedNodes,
      organizationId: ctx.organizationId ?? undefined,
      edges: ctx.edges,
    },
  ];
}

export function updateProjectTagGates(ctx: {
  projectId: unknown;
  tagId: unknown;
  organizationId: string | null;
}): DefinitionGate[] {
  return [{ gate: "projectTag", ...ctx }];
}

export function updateKeyGates(key: unknown): DefinitionGate[] {
  return [{ gate: "key", key }];
}

export function updateSaveGates(ctx: {
  nodes: Nodes;
  organizationId: string | null;
  actionConfigOptions: ActionConfigOptionsSource;
  workflow?: { id: string; name: string; storedNodes: unknown };
}): DefinitionGate[] {
  const { nodes, organizationId } = ctx;
  return [
    { gate: "integrations", nodes, organizationId },
    { gate: "planGate", nodes, organizationId },
    { gate: "actionConfigs", nodes, options: ctx.actionConfigOptions },
    {
      gate: "rpcCoverage",
      nodes,
      organizationId,
      workflowId: ctx.workflow?.id,
      workflowName: ctx.workflow?.name,
      previousNodes: ctx.workflow?.storedNodes,
    },
  ];
}

// Returns the first failing gate's response, or null. Writes nothing.
export async function validateWorkflowDefinition(
  gates: readonly DefinitionGate[]
): Promise<NextResponse | null> {
  for (const gate of gates) {
    const rejected = await runGate(gate);
    if (rejected) {
      return NextResponse.json(rejected.body, { status: rejected.status });
    }
  }
  return null;
}

// Every failing gate, not just the first. Writes nothing.
export async function collectDefinitionFailures(
  gates: readonly DefinitionGate[]
): Promise<GateFailure[]> {
  const failures: GateFailure[] = [];
  for (const gate of gates) {
    const rejected = await runGate(gate);
    if (rejected) {
      failures.push(rejected);
    }
  }
  return failures;
}
