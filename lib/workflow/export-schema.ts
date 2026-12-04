import { z } from "zod";
import { isSavedNodeStatus } from "@/lib/workflow/saved-node-status";
import type { WorkflowEdge, WorkflowNode } from "@/lib/workflow/store";
import { withOnlySafeWeb3Connections } from "@/lib/workflow/web3-connection";
import { findActionById, flattenConfigFields } from "@/plugins/registry";

// SEC: Webhook URLs must use https only. Rejects http://, file://, javascript:, etc.
const HTTPS_URL_REGEX = /^https:\/\//;

export const WORKFLOW_EXPORT_VERSION = 1;

/** Value of `connectionIds` on a file exported with its connection ids kept. */
export const CONNECTION_IDS_KEPT = "kept";

const positionSchema = z.object({
  x: z.number(),
  y: z.number(),
});

const nodeDataSchema = z
  .object({
    label: z.string().max(500),
    description: z.string().max(2000).optional(),
    // "add" is a UI placeholder node and must not appear in exports.
    type: z.enum(["trigger", "action"]),
    // CRITICAL: data.config keeps z.record(z.string(), z.unknown()) — plugin-specific keys must remain free.
    // .strict() lives ONLY on the outer envelope, not on config.
    config: z.record(z.string(), z.unknown()).optional(),
    // Run state only: a known one is kept as before, any other (a run view's
    // own, such as "not-included") is dropped so older exports still import.
    status: z
      .string()
      .max(32)
      .optional()
      .transform((status) => (isSavedNodeStatus(status) ? status : undefined)),
    enabled: z.boolean().optional(),
  })
  .strict();

const exportNodeSchema = z
  .object({
    id: z.string().min(1),
    type: z.string(),
    position: positionSchema,
    data: nodeDataSchema,
  })
  .strict();

const exportEdgeSchema = z
  .object({
    id: z.string().min(1),
    source: z.string(),
    target: z.string(),
    type: z.string().optional(),
    sourceHandle: z.string().nullable().optional(),
    targetHandle: z.string().nullable().optional(),
    label: z.string().optional(),
    data: z.unknown().optional(),
  })
  .passthrough();

const integrationBindingSchema = z.object({
  nodeId: z.string().min(1),
  integrationType: z.string().min(1),
});

export const workflowExportV1Schema = z
  .object({
    version: z.literal(WORKFLOW_EXPORT_VERSION),
    exportedAt: z.string().datetime(),
    workflow: z.object({
      name: z.string().min(1).max(200),
      description: z.string().max(2000).optional(),
    }),
    nodes: z.array(exportNodeSchema).max(200),
    edges: z.array(exportEdgeSchema).max(500),
    integrationBindings: z.array(integrationBindingSchema),
    // Only the exact value "kept" means kept; any other marker imports as stripped.
    connectionIds: z.unknown().optional(),
  })
  .superRefine((value, ctx) => {
    const nodesById = new Map(value.nodes.map((n) => [n.id, n]));
    for (const [index, binding] of value.integrationBindings.entries()) {
      const node = nodesById.get(binding.nodeId);
      if (!node) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["integrationBindings", index, "nodeId"],
          message: `integrationBindings[${index}].nodeId "${binding.nodeId}" does not match any node in nodes[]`,
        });
        continue;
      }
      // If the bound node carries its own integrationType (it usually does
      // post-export), require the binding to agree. A divergence means the
      // file was hand-edited or built by a non-canonical exporter.
      const nodeConfig = node.data.config as
        | Record<string, unknown>
        | undefined;
      const nodeIntegrationType = nodeConfig?.integrationType;
      if (
        typeof nodeIntegrationType === "string" &&
        nodeIntegrationType !== binding.integrationType
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["integrationBindings", index, "integrationType"],
          message: `integrationBindings[${index}].integrationType "${binding.integrationType}" disagrees with node "${binding.nodeId}".data.config.integrationType "${nodeIntegrationType}"`,
        });
      }
    }
    // SEC: https-only webhook URL gate. Rejects http://, file://, javascript:, etc.
    for (const [index, node] of value.nodes.entries()) {
      const cfg = node.data.config as Record<string, unknown> | undefined;
      if (!cfg) {
        continue;
      }
      const webhookUrl = cfg.webhookUrl;
      if (typeof webhookUrl === "string" && !HTTPS_URL_REGEX.test(webhookUrl)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["nodes", index, "data", "config", "webhookUrl"],
          message: `Webhook URL must use https:// (received: ${webhookUrl.slice(0, 64)}...)`,
        });
      }
    }
  });

export type WorkflowExportV1 = z.infer<typeof workflowExportV1Schema>;
export type WorkflowExportIntegrationBinding = z.infer<
  typeof integrationBindingSchema
>;

/**
 * Config keys on this action that hold a connection id of their own.
 *
 * `integrationId` is the one every action has and is stripped by name above.
 * A field can hold a second one: the PagerDuty trigger names the Discord,
 * Slack or Telegram connection to fall back to when a page cannot be
 * delivered. That is an id belonging to the exporting organisation, and an
 * export is a file people pass around - so it goes the same way as the first,
 * leaving the importer to pick their own rather than inheriting a reference
 * that resolves to nothing in their organisation.
 *
 * Derived from the field type rather than named here, so the next plugin with
 * a second connection is covered without touching this file.
 */
function connectionConfigKeys(actionType: unknown): string[] {
  if (typeof actionType !== "string") {
    return [];
  }
  const action = findActionById(actionType);
  if (!action?.configFields) {
    return [];
  }
  return flattenConfigFields(action.configFields)
    .filter((field) => field.type?.endsWith("-connection-select"))
    .map((field) => field.key);
}

/**
 * What happens to a node's connection ids: removed, left as they are, or
 * kept only when the id is in the set (an import keeps its own organization's).
 */
type ConnectionHandling = "strip" | "keep" | ReadonlySet<string>;

function keepsConnectionId(
  handling: ConnectionHandling,
  value: unknown
): boolean {
  if (handling === "keep") {
    return true;
  }
  if (handling === "strip") {
    return false;
  }
  return typeof value === "string" && handling.has(value);
}

function stripIntegrationFromConfig(
  config: Record<string, unknown> | undefined,
  handling: ConnectionHandling = "strip"
): {
  config: Record<string, unknown> | undefined;
  integrationType: string | undefined;
  droppedConnection: boolean;
} {
  if (!config) {
    return { config, integrationType: undefined, droppedConnection: false };
  }

  const integrationType =
    typeof config.integrationType === "string"
      ? config.integrationType
      : undefined;

  const connectionKeys = connectionConfigKeys(config.actionType);
  const stripped: Record<string, unknown> = {};
  let droppedConnection = false;
  for (const [key, value] of Object.entries(config)) {
    if (key === "integrationConfig") {
      continue;
    }
    const isConnectionKey =
      key === "integrationId" || connectionKeys.includes(key);
    if (isConnectionKey && !keepsConnectionId(handling, value)) {
      droppedConnection = droppedConnection || Boolean(value);
      continue;
    }
    stripped[key] = value;
  }

  return { config: stripped, integrationType, droppedConnection };
}

/**
 * Build a v1 export payload from a stored workflow record. Strips
 * `integrationId`/`integrationConfig` from action node configs and records
 * the integration type per node so an importer can re-bind credentials. With
 * `keepConnectionIds` the connection ids stay and the file says so.
 */
export function buildWorkflowExportV1(
  workflow: {
    name: string;
    description: string | null;
    nodes: WorkflowNode[];
    edges: WorkflowEdge[];
  },
  options: { keepConnectionIds?: boolean } = {}
): WorkflowExportV1 {
  const integrationBindings: WorkflowExportIntegrationBinding[] = [];

  // "add" is a UI placeholder; never include it in the export.
  const persistedNodes = workflow.nodes.filter(
    (node) => node.data?.type !== "add"
  );

  const exportNodes = persistedNodes.map((node) => {
    const { config, integrationType } = stripIntegrationFromConfig(
      node.data?.config,
      options.keepConnectionIds ? "keep" : "strip"
    );

    if (integrationType && node.data?.type === "action") {
      integrationBindings.push({
        nodeId: node.id,
        integrationType,
      });
    }

    // A node's run state belongs to a run on screen, not to the workflow.
    const { status: _status, ...data } = node.data;
    return {
      ...node,
      data: {
        ...data,
        ...(config === undefined ? {} : { config }),
      },
    };
  });

  // Drop edges that referenced the filtered placeholder nodes.
  const persistedNodeIds = new Set(persistedNodes.map((n) => n.id));
  const persistedEdges = workflow.edges.filter(
    (edge) =>
      persistedNodeIds.has(edge.source) && persistedNodeIds.has(edge.target)
  );

  return {
    version: WORKFLOW_EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    workflow: {
      name: workflow.name,
      // Preserve empty strings; only null/undefined collapse to "no description".
      ...(workflow.description == null
        ? {}
        : { description: workflow.description }),
    },
    nodes: exportNodes as WorkflowExportV1["nodes"],
    edges: persistedEdges as WorkflowExportV1["edges"],
    integrationBindings,
    ...(options.keepConnectionIds
      ? { connectionIds: CONNECTION_IDS_KEPT }
      : {}),
  };
}

function cleanImportNodes(
  nodes: WorkflowExportV1["nodes"],
  handling: ConnectionHandling
): { nodes: Record<string, unknown>[]; stepsNeedingConnection: number } {
  let stepsNeedingConnection = 0;
  const cleaned = nodes.map((node) => {
    const data = node.data as Record<string, unknown>;
    const config = data.config as Record<string, unknown> | undefined;
    const { config: cleanedConfig, droppedConnection } =
      stripIntegrationFromConfig(config, handling);
    if (droppedConnection) {
      stepsNeedingConnection += 1;
    }

    return {
      ...node,
      data: {
        ...data,
        ...(cleanedConfig === undefined ? {} : { config: cleanedConfig }),
      },
    };
  });
  return {
    nodes: withOnlySafeWeb3Connections(cleaned),
    stepsNeedingConnection,
  };
}

/**
 * Sanitize node payload from an import: strip any `integrationId` that may
 * have leaked in, since they are not portable across instances/orgs. The
 * importing user re-binds integrations in the editor. A Web3 Connection is
 * dropped too, except a Safe or the no-sender mark; the import route then
 * leaves a step on a Safe not in the importer's wallets with no sender.
 */
export function stripIntegrationsFromImportNodes(
  nodes: WorkflowExportV1["nodes"]
): Record<string, unknown>[] {
  return cleanImportNodes(nodes, "strip").nodes;
}

/** Every connection id the nodes name, for the importer to check. */
export function collectConnectionIds(
  nodes: WorkflowExportV1["nodes"]
): string[] {
  const ids = new Set<string>();
  for (const node of nodes) {
    const config = node.data.config as Record<string, unknown> | undefined;
    if (!config) {
      continue;
    }
    const keys = ["integrationId", ...connectionConfigKeys(config.actionType)];
    for (const key of keys) {
      const value = config[key];
      if (typeof value === "string" && value !== "") {
        ids.add(value);
      }
    }
  }
  return [...ids];
}

/**
 * Sanitize an import whose file kept its connection ids: an id in
 * `usableIds` stays, any other is dropped as in a stripped file, and the
 * steps that lost one are counted so the importer can pick a connection.
 */
export function keepUsableConnectionsInImportNodes(
  nodes: WorkflowExportV1["nodes"],
  usableIds: ReadonlySet<string>
): { nodes: Record<string, unknown>[]; stepsNeedingConnection: number } {
  return cleanImportNodes(nodes, usableIds);
}
