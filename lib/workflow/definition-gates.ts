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
import { extractScheduleConfig } from "@/lib/schedule-service";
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
    };

type GateResponse = NextResponse | null;

function checkPyth(
  gate: Extract<DefinitionGate, { gate: "pyth" }>
): GateResponse {
  if (!isPythPriceTriggerEnabled() && hasPythPriceTrigger(gate.nodes)) {
    return NextResponse.json(
      {
        error: "PYTH_TRIGGER_DISABLED",
        message: "Pyth Price triggers are not enabled on this deployment.",
      },
      { status: 400 }
    );
  }
  if (!gate.validateConfig) {
    return null;
  }
  try {
    findPythConfig(gate.nodes);
  } catch (error) {
    return NextResponse.json(
      {
        error: "INVALID_PYTH_TRIGGER",
        message:
          error instanceof Error ? error.message : "Invalid Pyth trigger",
      },
      { status: 400 }
    );
  }
  return null;
}

function checkTemplateSyntax(nodes: unknown): GateResponse {
  const invalidTemplates = findInvalidTemplateTokens(nodes);
  if (invalidTemplates.length === 0) {
    return null;
  }
  return NextResponse.json(
    {
      error: "INVALID_TEMPLATE_SYNTAX",
      message:
        "Workflow contains template tokens that do not parse. Fix the listed references and save again.",
      invalidTemplates,
    },
    { status: 400 }
  );
}

function checkScheduleInterval(nodes: unknown): GateResponse {
  try {
    extractScheduleConfig(nodes as ScheduleNodes);
  } catch (error) {
    if (error instanceof IntervalTooSmallError) {
      return NextResponse.json(
        { error: "SCHEDULE_INTERVAL_TOO_SMALL", message: error.message },
        { status: 400 }
      );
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
  return NextResponse.json(
    { error: "Invalid integration references in workflow" },
    { status: 403 }
  );
}

async function checkPlanGate(
  gate: Extract<DefinitionGate, { gate: "planGate" }>
): Promise<GateResponse> {
  const featureGuard = await enforceWorkflowFeatures(
    extractActionTypeNodes(gate.nodes),
    gate.organizationId
  );
  return featureGuard.blocked ? featureGuard.response : null;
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
  return NextResponse.json(formatActionConfigValidationResponse(validation), {
    status: 422,
  });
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
  return NextResponse.json(formatActionConfigValidationResponse(validation), {
    status: 422,
  });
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
      return NextResponse.json(
        { error: "Cannot assign project or tag without an organization" },
        { status: 400 }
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
      return NextResponse.json(
        { error: "Project not found in this organization" },
        { status: 404 }
      );
    }
  }
  if (tagId) {
    const rows = await db
      .select({ orgId: tags.organizationId })
      .from(tags)
      .where(eq(tags.id, tagId as string));
    if (!(rows[0] && rows[0].orgId === organizationId)) {
      return NextResponse.json(
        { error: "Tag not found in this organization" },
        { status: 404 }
      );
    }
  }
  return null;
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
    case "edgesSendMode":
      return checkEdgesSendMode(gate);
    case "projectTag":
      return checkProjectTag(gate);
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
  editorSession: boolean;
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
  ];
}

export function importGates(ctx: {
  nodes: Nodes;
  edges: readonly unknown[];
  organizationId: string;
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

export function updateSaveGates(ctx: {
  nodes: Nodes;
  organizationId: string | null;
  actionConfigOptions: ActionConfigOptionsSource;
}): DefinitionGate[] {
  const { nodes, organizationId } = ctx;
  return [
    { gate: "integrations", nodes, organizationId },
    { gate: "planGate", nodes, organizationId },
    { gate: "actionConfigs", nodes, options: ctx.actionConfigOptions },
  ];
}

// Returns the first failing gate response, or null. Writes nothing.
export async function validateWorkflowDefinition(
  gates: readonly DefinitionGate[]
): Promise<NextResponse | null> {
  for (const gate of gates) {
    const response = await runGate(gate);
    if (response) {
      return response;
    }
  }
  return null;
}
