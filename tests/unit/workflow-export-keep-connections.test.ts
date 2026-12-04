import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildWorkflowExportV1,
  CONNECTION_IDS_KEPT,
  collectConnectionIds,
  keepUsableConnectionsInImportNodes,
  stripIntegrationsFromImportNodes,
  workflowExportV1Schema,
} from "@/lib/workflow/export-schema";
import type { WorkflowEdge, WorkflowNode } from "@/lib/workflow/store";

const FIXED_NOW = new Date("2026-01-01T00:00:00.000Z");

const nodes: WorkflowNode[] = [
  {
    id: "trigger-1",
    type: "trigger",
    position: { x: 0, y: 0 },
    data: {
      label: "Manual",
      type: "trigger",
      config: { triggerType: "Manual" },
    },
  },
  {
    id: "page",
    type: "action",
    position: { x: 0, y: 100 },
    data: {
      label: "Page",
      type: "action",
      config: {
        actionType: "pagerduty/trigger-incident",
        integrationId: "int-pagerduty",
        integrationType: "pagerduty",
        integrationConfig: { secret: "x" },
        backupIntegrationId: "int-discord",
        summary: "hi",
      },
    },
  },
  {
    id: "send",
    type: "action",
    position: { x: 0, y: 200 },
    data: {
      label: "Send",
      type: "action",
      config: {
        actionType: "send-discord-message",
        integrationId: "int-foreign",
        integrationType: "discord",
        message: "hi",
      },
    },
  },
];
const edges: WorkflowEdge[] = [
  { id: "e1", source: "trigger-1", target: "page" },
  { id: "e2", source: "page", target: "send" },
];
const workflow = { name: "wf", description: null, nodes, edges };

function configOf(
  payload: ReturnType<typeof buildWorkflowExportV1>,
  id: string
): Record<string, unknown> {
  const node = payload.nodes.find((n) => n.id === id);
  return (node?.data.config ?? {}) as Record<string, unknown>;
}

describe("buildWorkflowExportV1 connection ids", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("leaves the default export unchanged: ids stripped, no marker", () => {
    const base = buildWorkflowExportV1(workflow);
    const explicit = buildWorkflowExportV1(workflow, {
      keepConnectionIds: false,
    });
    expect(JSON.stringify(explicit)).toBe(JSON.stringify(base));
    expect("connectionIds" in base).toBe(false);
    expect(configOf(base, "page").integrationId).toBeUndefined();
    expect(configOf(base, "page").backupIntegrationId).toBeUndefined();
    expect(configOf(base, "send").integrationId).toBeUndefined();
  });

  it("keeps integrationId and connection fields and marks the file", () => {
    const kept = buildWorkflowExportV1(workflow, { keepConnectionIds: true });
    expect(kept.connectionIds).toBe(CONNECTION_IDS_KEPT);
    expect(configOf(kept, "page").integrationId).toBe("int-pagerduty");
    expect(configOf(kept, "page").backupIntegrationId).toBe("int-discord");
    expect(configOf(kept, "send").integrationId).toBe("int-foreign");
    expect(kept.integrationBindings).toEqual([
      { nodeId: "page", integrationType: "pagerduty" },
      { nodeId: "send", integrationType: "discord" },
    ]);
  });

  it("never exports integrationConfig, even when ids are kept", () => {
    const kept = buildWorkflowExportV1(workflow, { keepConnectionIds: true });
    expect(configOf(kept, "page").integrationConfig).toBeUndefined();
  });

  it("round-trips the marker through the schema and accepts other values", () => {
    const kept = buildWorkflowExportV1(workflow, { keepConnectionIds: true });
    expect(workflowExportV1Schema.parse(kept).connectionIds).toBe("kept");
    for (const marker of ["all", null, 3]) {
      const parsed = workflowExportV1Schema.safeParse({
        ...kept,
        connectionIds: marker,
      });
      expect(parsed.success).toBe(true);
      expect(parsed.data?.connectionIds).not.toBe(CONNECTION_IDS_KEPT);
    }
    const stripped = workflowExportV1Schema.parse(
      buildWorkflowExportV1(workflow)
    );
    expect(stripped.connectionIds).toBeUndefined();
  });
});

describe("import of a file with kept connection ids", () => {
  const kept = workflowExportV1Schema.parse(
    buildWorkflowExportV1(workflow, { keepConnectionIds: true })
  );

  it("collects every connection id, connection fields included", () => {
    expect(collectConnectionIds(kept.nodes).sort()).toEqual([
      "int-discord",
      "int-foreign",
      "int-pagerduty",
    ]);
  });

  it("keeps usable ids, drops the rest and counts the steps that lost one", () => {
    const result = keepUsableConnectionsInImportNodes(
      kept.nodes,
      new Set(["int-pagerduty"])
    );
    const byId = (id: string) =>
      (
        result.nodes.find((n) => n.id === id) as {
          data: { config: Record<string, unknown> };
        }
      ).data.config;
    expect(byId("page").integrationId).toBe("int-pagerduty");
    expect(byId("page").backupIntegrationId).toBeUndefined();
    expect(byId("send").integrationId).toBeUndefined();
    expect(result.stepsNeedingConnection).toBe(2);
  });

  it("counts nothing when every id is usable", () => {
    const result = keepUsableConnectionsInImportNodes(
      kept.nodes,
      new Set(["int-pagerduty", "int-discord", "int-foreign"])
    );
    expect(result.stepsNeedingConnection).toBe(0);
  });

  it("matches the stripped form when no id is usable", () => {
    const none = keepUsableConnectionsInImportNodes(kept.nodes, new Set());
    expect(none.nodes).toEqual(stripIntegrationsFromImportNodes(kept.nodes));
  });
});
