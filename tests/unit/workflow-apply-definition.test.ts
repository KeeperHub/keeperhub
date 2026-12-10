import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  validateIntegrations: vi.fn(),
  enforceFeatures: vi.fn(),
  validateActionConfigs: vi.fn(),
  validateSendMode: vi.fn(),
  syncSchedule: vi.fn(),
  recordAudit: vi.fn(),
  recordSnapshot: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ db: { select: mocks.select } }));

vi.mock("@/lib/db/schema", () => ({
  projects: { id: "id", organizationId: "organization_id" },
  tags: { id: "id", organizationId: "organization_id" },
  workflows: {},
}));

vi.mock("@/lib/db/integrations", () => ({
  validateWorkflowIntegrations: mocks.validateIntegrations,
}));

vi.mock("@/lib/features/route-guard", () => ({
  enforceWorkflowFeatures: mocks.enforceFeatures,
}));

vi.mock("@/lib/workflow/validation/save", () => ({
  validateWorkflowNodesForSave: mocks.validateActionConfigs,
}));

vi.mock("@/lib/workflow/validation/send-mode", () => ({
  validateSendModeForSave: mocks.validateSendMode,
}));

vi.mock("@/lib/workflow/validation/action-config", () => ({
  formatActionConfigValidationResponse: (validation: {
    issues: unknown[];
  }) => ({
    error: "INVALID_ACTION_CONFIG",
    issues: validation.issues,
  }),
}));

vi.mock("@/lib/schedule-service", async () => {
  const actual = await vi.importActual<typeof import("@/lib/schedule-service")>(
    "@/lib/schedule-service"
  );
  return { ...actual, syncPersistedWorkflowSchedule: mocks.syncSchedule };
});

vi.mock("@/lib/security/audit-log", () => ({
  recordAuditEvent: mocks.recordAudit,
}));

vi.mock("@/lib/workflow/history", () => ({
  recordWorkflowSnapshot: mocks.recordSnapshot,
}));

import { NextResponse } from "next/server";
import {
  applyWorkflowDefinition,
  recordWorkflowSaved,
} from "@/lib/workflow/apply-definition";
import {
  createGates,
  draftGates,
  importGates,
  updateEdgesGates,
  updateNodesGates,
  updateProjectTagGates,
  updatePythGates,
  updateSaveGates,
  validateWorkflowDefinition,
} from "@/lib/workflow/definition-gates";

type DefinitionGate = ReturnType<typeof createGates>[number];

const ACTOR = {
  userId: "user-1",
  organizationId: "org-1",
  authMethod: "session",
  apiKeyId: null,
};

function triggerNode(config: Record<string, unknown>) {
  return { id: "t", data: { type: "trigger", config } };
}

function selectReturning(rows: unknown[]) {
  return {
    from: () => ({ where: () => Promise.resolve(rows) }),
  };
}

async function failureOf(
  gates: DefinitionGate[]
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const response = await validateWorkflowDefinition(gates);
  if (!response) {
    return null;
  }
  return { status: response.status, body: await response.json() };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  mocks.validateIntegrations.mockResolvedValue({ valid: true });
  mocks.enforceFeatures.mockResolvedValue({ blocked: false });
  mocks.validateActionConfigs.mockResolvedValue({ valid: true, issues: [] });
  mocks.validateSendMode.mockResolvedValue({ valid: true, issues: [] });
  mocks.syncSchedule.mockResolvedValue(undefined);
  mocks.recordAudit.mockResolvedValue(undefined);
  mocks.recordSnapshot.mockResolvedValue(undefined);
});

describe("validateWorkflowDefinition gates", () => {
  it("passes with no gates", async () => {
    expect(await validateWorkflowDefinition([])).toBeNull();
  });

  describe("pyth", () => {
    const pythNodes = [triggerNode({ triggerType: "Pyth Price" })];

    it("rejects a Pyth trigger when the feature is off", async () => {
      vi.stubEnv("PYTH_API_KEY", "");
      const result = await failureOf([
        { gate: "pyth", nodes: pythNodes, validateConfig: false },
      ]);
      expect(result?.status).toBe(400);
      expect(result?.body.error).toBe("PYTH_TRIGGER_DISABLED");
    });

    it("skips the config check when validateConfig is false", async () => {
      vi.stubEnv("PYTH_API_KEY", "key");
      const result = await failureOf([
        { gate: "pyth", nodes: pythNodes, validateConfig: false },
      ]);
      expect(result).toBeNull();
    });

    it("rejects an unusable Pyth config when validateConfig is true", async () => {
      vi.stubEnv("PYTH_API_KEY", "key");
      const result = await failureOf([
        { gate: "pyth", nodes: pythNodes, validateConfig: true },
      ]);
      expect(result?.status).toBe(400);
      expect(result?.body.error).toBe("INVALID_PYTH_TRIGGER");
      expect(typeof result?.body.message).toBe("string");
    });

    it("passes workflows without a Pyth trigger", async () => {
      vi.stubEnv("PYTH_API_KEY", "");
      const result = await failureOf([
        {
          gate: "pyth",
          nodes: [triggerNode({ triggerType: "Manual" })],
          validateConfig: true,
        },
      ]);
      expect(result).toBeNull();
    });
  });

  describe("templateSyntax", () => {
    it("rejects a token that does not parse", async () => {
      const nodes = [
        {
          id: "a",
          data: {
            type: "action",
            config: { Message: "{{@trigger.input.ts}}" },
          },
        },
      ];
      const result = await failureOf([{ gate: "templateSyntax", nodes }]);
      expect(result?.status).toBe(400);
      expect(result?.body.error).toBe("INVALID_TEMPLATE_SYNTAX");
      expect(Array.isArray(result?.body.invalidTemplates)).toBe(true);
    });

    it("passes plain text", async () => {
      const nodes = [
        { id: "a", data: { type: "action", config: { Message: "hello" } } },
      ];
      expect(await failureOf([{ gate: "templateSyntax", nodes }])).toBeNull();
    });
  });

  describe("scheduleInterval", () => {
    it("rejects an interval below the minimum", async () => {
      const nodes = [
        triggerNode({ triggerType: "Schedule", scheduleIntervalSeconds: 5 }),
      ];
      const result = await failureOf([{ gate: "scheduleInterval", nodes }]);
      expect(result?.status).toBe(400);
      expect(result?.body.error).toBe("SCHEDULE_INTERVAL_TOO_SMALL");
    });

    it("passes a valid interval", async () => {
      const nodes = [
        triggerNode({ triggerType: "Schedule", scheduleIntervalSeconds: 300 }),
      ];
      expect(await failureOf([{ gate: "scheduleInterval", nodes }])).toBeNull();
    });

    it("rethrows an unexpected error", async () => {
      const nodes = [{ data: null }];
      await expect(
        validateWorkflowDefinition([{ gate: "scheduleInterval", nodes }])
      ).rejects.toBeInstanceOf(TypeError);
    });
  });

  describe("integrations", () => {
    it("rejects unauthorized integration references with 403", async () => {
      mocks.validateIntegrations.mockResolvedValue({ valid: false });
      const result = await failureOf([
        { gate: "integrations", nodes: [], organizationId: "org-1" },
      ]);
      expect(result).toEqual({
        status: 403,
        body: { error: "Invalid integration references in workflow" },
      });
      expect(mocks.validateIntegrations).toHaveBeenCalledWith([], "org-1");
    });

    it("passes when references are authorized", async () => {
      expect(
        await failureOf([
          { gate: "integrations", nodes: [], organizationId: null },
        ])
      ).toBeNull();
    });
  });

  describe("planGate", () => {
    it("returns the guard response when blocked", async () => {
      mocks.enforceFeatures.mockResolvedValue({
        blocked: true,
        response: NextResponse.json({ error: "upgrade" }, { status: 402 }),
        body: { error: "upgrade", violations: [] },
      });
      const result = await failureOf([
        { gate: "planGate", nodes: [], organizationId: "org-1" },
      ]);
      expect(result).toEqual({
        status: 402,
        body: { error: "upgrade", violations: [] },
      });
      expect(mocks.enforceFeatures).toHaveBeenCalledWith([], "org-1");
    });

    it("passes when not blocked", async () => {
      expect(
        await failureOf([
          { gate: "planGate", nodes: [], organizationId: "org-1" },
        ])
      ).toBeNull();
    });
  });

  describe("actionConfigs", () => {
    it("responds 422 with the formatted validation", async () => {
      mocks.validateActionConfigs.mockResolvedValue({
        valid: false,
        issues: [{ path: "x" }],
      });
      const result = await failureOf([
        { gate: "actionConfigs", nodes: [], options: { fromImport: true } },
      ]);
      expect(result?.status).toBe(422);
      expect(result?.body.error).toBe("INVALID_ACTION_CONFIG");
      expect(mocks.validateActionConfigs).toHaveBeenCalledWith([], {
        fromImport: true,
      });
    });

    it("resolves lazy options only when the gate is reached", async () => {
      const options = vi.fn().mockResolvedValue({ savedNodes: [] });
      mocks.enforceFeatures.mockResolvedValue({
        blocked: true,
        response: NextResponse.json({}, { status: 402 }),
        body: { violations: [] },
      });
      await validateWorkflowDefinition([
        { gate: "planGate", nodes: [], organizationId: null },
        { gate: "actionConfigs", nodes: [], options },
      ]);
      expect(options).not.toHaveBeenCalled();

      mocks.enforceFeatures.mockResolvedValue({ blocked: false });
      await validateWorkflowDefinition([
        { gate: "actionConfigs", nodes: [], options },
      ]);
      expect(options).toHaveBeenCalledTimes(1);
      expect(mocks.validateActionConfigs).toHaveBeenCalledWith([], {
        savedNodes: [],
      });
    });
  });

  describe("edgesSendMode", () => {
    const savedNodes = [{ id: "stored" }] as never;
    const gate = {
      gate: "edgesSendMode",
      savedNodes,
      organizationId: "org-1",
      edges: [{ id: "e" }],
    } as const;

    it("checks the saved nodes as saved against the new edges", async () => {
      expect(await failureOf([gate])).toBeNull();
      expect(mocks.validateSendMode).toHaveBeenCalledWith(savedNodes, {
        savedNodes,
        organizationId: "org-1",
        edges: [{ id: "e" }],
      });
    });

    it("responds 422 with the formatted validation", async () => {
      mocks.validateSendMode.mockResolvedValue({
        valid: false,
        issues: [{ path: "x" }],
      });
      const result = await failureOf([gate]);
      expect(result?.status).toBe(422);
      expect(result?.body).toEqual({
        error: "INVALID_ACTION_CONFIG",
        issues: [{ path: "x" }],
      });
    });
  });

  describe("projectTag", () => {
    it("skips when neither id is provided", async () => {
      const result = await failureOf([
        {
          gate: "projectTag",
          projectId: undefined,
          tagId: undefined,
          organizationId: "org-1",
        },
      ]);
      expect(result).toBeNull();
      expect(mocks.select).not.toHaveBeenCalled();
    });

    it("rejects assigning without an organization", async () => {
      const result = await failureOf([
        {
          gate: "projectTag",
          projectId: "p1",
          tagId: undefined,
          organizationId: null,
        },
      ]);
      expect(result).toEqual({
        status: 400,
        body: { error: "Cannot assign project or tag without an organization" },
      });
    });

    it("allows clearing without an organization", async () => {
      const result = await failureOf([
        {
          gate: "projectTag",
          projectId: null,
          tagId: null,
          organizationId: null,
        },
      ]);
      expect(result).toBeNull();
    });

    it("rejects a project in another organization", async () => {
      mocks.select.mockReturnValueOnce(selectReturning([{ orgId: "other" }]));
      const result = await failureOf([
        {
          gate: "projectTag",
          projectId: "p1",
          tagId: undefined,
          organizationId: "org-1",
        },
      ]);
      expect(result).toEqual({
        status: 404,
        body: { error: "Project not found in this organization" },
      });
    });

    it("rejects a missing project", async () => {
      mocks.select.mockReturnValueOnce(selectReturning([]));
      const result = await failureOf([
        {
          gate: "projectTag",
          projectId: "p1",
          tagId: undefined,
          organizationId: "org-1",
        },
      ]);
      expect(result?.status).toBe(404);
    });

    it("rejects a tag in another organization", async () => {
      mocks.select.mockReturnValueOnce(selectReturning([{ orgId: "other" }]));
      const result = await failureOf([
        {
          gate: "projectTag",
          projectId: undefined,
          tagId: "t1",
          organizationId: "org-1",
        },
      ]);
      expect(result).toEqual({
        status: 404,
        body: { error: "Tag not found in this organization" },
      });
    });

    it("passes owned project and tag", async () => {
      mocks.select
        .mockReturnValueOnce(selectReturning([{ orgId: "org-1" }]))
        .mockReturnValueOnce(selectReturning([{ orgId: "org-1" }]));
      const result = await failureOf([
        {
          gate: "projectTag",
          projectId: "p1",
          tagId: "t1",
          organizationId: "org-1",
        },
      ]);
      expect(result).toBeNull();
    });
  });

  it("returns the first failure in the order the gates are listed", async () => {
    mocks.validateIntegrations.mockResolvedValue({ valid: false });
    const slowSchedule = [
      triggerNode({ triggerType: "Schedule", scheduleIntervalSeconds: 5 }),
    ];
    const integrations: DefinitionGate = {
      gate: "integrations",
      nodes: slowSchedule,
      organizationId: "org-1",
    };
    const schedule: DefinitionGate = {
      gate: "scheduleInterval",
      nodes: slowSchedule,
    };

    expect((await failureOf([integrations, schedule]))?.status).toBe(403);
    expect((await failureOf([schedule, integrations]))?.body.error).toBe(
      "SCHEDULE_INTERVAL_TOO_SMALL"
    );
  });
});

describe("recordWorkflowSaved", () => {
  const after = { id: "wf-1", name: "n", enabled: false };

  it("records audit then snapshot when audit is given", async () => {
    const order: string[] = [];
    mocks.recordAudit.mockImplementation(() => {
      order.push("audit");
      return Promise.resolve();
    });
    mocks.recordSnapshot.mockImplementation(() => {
      order.push("snapshot");
      return Promise.resolve();
    });

    await recordWorkflowSaved({
      before: null,
      after: after as never,
      actor: ACTOR,
      source: "create",
      audit: { action: "workflow.created", after: { name: "n" }, metadata: {} },
    });

    expect(order).toEqual(["audit", "snapshot"]);
    expect(mocks.recordAudit).toHaveBeenCalledWith({
      actor: ACTOR,
      action: "workflow.created",
      resourceType: "workflow",
      resourceId: "wf-1",
      after: { name: "n" },
      metadata: {},
    });
    expect(mocks.recordSnapshot).toHaveBeenCalledWith({
      workflowId: "wf-1",
      before: null,
      after,
      actor: ACTOR,
      source: "create",
    });
  });

  it("includes the prior state in the audit event for an update", async () => {
    await recordWorkflowSaved({
      before: { id: "wf-1" } as never,
      after: after as never,
      actor: ACTOR,
      source: "update",
      audit: {
        action: "workflow.updated",
        before: { name: "old" },
        after: { name: "n" },
      },
    });
    expect(mocks.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({ before: { name: "old" } })
    );
  });

  it("records only the snapshot without audit", async () => {
    await recordWorkflowSaved({
      before: null,
      after: after as never,
      actor: ACTOR,
      source: "create",
    });
    expect(mocks.recordAudit).not.toHaveBeenCalled();
    expect(mocks.recordSnapshot).toHaveBeenCalledTimes(1);
  });
});

describe("applyWorkflowDefinition", () => {
  const created = { id: "wf-1", name: "n", enabled: false };
  const nodes = [triggerNode({ triggerType: "Manual" })];

  it("returns the failure response and writes nothing", async () => {
    mocks.validateIntegrations.mockResolvedValue({ valid: false });
    const persist = vi.fn();

    const result = await applyWorkflowDefinition({
      gates: [{ gate: "integrations", nodes: [], organizationId: "org-1" }],
      persist,
      schedule: { nodes, endpoint: "/e" },
      actor: ACTOR,
      source: "create",
      before: null,
    });

    expect(result.ok).toBe(false);
    expect(persist).not.toHaveBeenCalled();
    expect(mocks.syncSchedule).not.toHaveBeenCalled();
    expect(mocks.recordSnapshot).not.toHaveBeenCalled();
  });

  it("persists, syncs the schedule and records the first version", async () => {
    const persist = vi.fn().mockResolvedValue(created);
    const audit = vi.fn().mockReturnValue({
      action: "workflow.created",
      after: { name: "n", enabled: false },
    });

    const result = await applyWorkflowDefinition({
      gates: [],
      persist,
      schedule: { nodes, endpoint: "/api/workflows/create" },
      actor: ACTOR,
      source: "create",
      before: null,
      audit,
    });

    expect(result).toEqual({ ok: true, workflow: created });
    expect(mocks.syncSchedule).toHaveBeenCalledWith(
      "wf-1",
      nodes,
      "/api/workflows/create"
    );
    expect(audit).toHaveBeenCalledWith(created);
    expect(mocks.recordAudit).toHaveBeenCalledTimes(1);
    expect(mocks.recordSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ before: null, source: "create" })
    );
  });

  it("skips the audit event when no audit builder is given", async () => {
    const result = await applyWorkflowDefinition({
      gates: [],
      persist: () => Promise.resolve(created as never),
      schedule: { nodes, endpoint: "/api/workflows/import" },
      actor: ACTOR,
      source: "create",
      before: null,
    });
    expect(result.ok).toBe(true);
    expect(mocks.recordAudit).not.toHaveBeenCalled();
    expect(mocks.recordSnapshot).toHaveBeenCalledTimes(1);
  });

  it("propagates a persist failure without side effects", async () => {
    await expect(
      applyWorkflowDefinition({
        gates: [],
        persist: () => Promise.reject(new Error("db down")),
        schedule: { nodes, endpoint: "/e" },
        actor: ACTOR,
        source: "create",
        before: null,
      })
    ).rejects.toThrow("db down");
    expect(mocks.syncSchedule).not.toHaveBeenCalled();
    expect(mocks.recordSnapshot).not.toHaveBeenCalled();
  });
});

describe("applyWorkflowDefinition for an update-style caller", () => {
  it("records the prior version and the update source", async () => {
    const previous = { id: "wf-1", name: "old", enabled: false };
    const saved = { id: "wf-1", name: "new", enabled: false };
    const nodes = [triggerNode({ triggerType: "Manual" })];

    const result = await applyWorkflowDefinition({
      gates: [],
      persist: () => Promise.resolve(saved as never),
      schedule: { nodes, endpoint: "/api/workflows/by-key" },
      actor: ACTOR,
      source: "update",
      before: previous as never,
      audit: () => ({ action: "workflow.updated", after: { name: "new" } }),
    });

    expect(result.ok).toBe(true);
    expect(mocks.syncSchedule).toHaveBeenCalledWith(
      "wf-1",
      nodes,
      "/api/workflows/by-key"
    );
    expect(mocks.recordSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ before: previous, source: "update" })
    );
  });
});

describe("unknown gate", () => {
  it("fails closed instead of passing", async () => {
    await expect(
      validateWorkflowDefinition([{ gate: "bogus" } as never])
    ).rejects.toThrow("Unknown workflow definition gate");
  });
});

describe("gate builders", () => {
  const raw = [{ id: "raw" }];
  const sanitized = [{ id: "sanitized" }];
  const sent = [{ id: "sent" }];
  const kinds = (gates: DefinitionGate[]) => gates.map((g) => g.gate);

  it("createGates lists the create gates in order", () => {
    const gates = createGates({
      nodes: sanitized as never,
      sentNodes: sent,
      edges: [{ id: "edge" }],
      organizationId: "org-1",
      enabled: true,
      projectId: "p1",
      tagId: "t1",
      editorSession: true,
    });
    expect(kinds(gates)).toEqual([
      "pyth",
      "integrations",
      "scheduleInterval",
      "planGate",
      "actionConfigs",
      "projectTag",
      "key",
      "rpcCoverage",
    ]);
    for (const gate of gates) {
      if ("nodes" in gate) {
        expect(gate.nodes).toBe(sanitized);
      }
    }
    expect(gates[0]).toMatchObject({ validateConfig: true });
    expect(gates[4]).toMatchObject({
      options: {
        organizationId: "org-1",
        edges: [{ id: "edge" }],
        web3Connections: { incomingNodes: sent, editorSession: true },
      },
    });
    expect(gates[5]).toEqual({
      gate: "projectTag",
      projectId: "p1",
      tagId: "t1",
      organizationId: "org-1",
    });
  });

  it("createGates only validates the Pyth config for an enabled create", () => {
    const base = {
      nodes: [] as never,
      sentNodes: [],
      edges: [],
      organizationId: "org-1",
      projectId: undefined,
      tagId: undefined,
      editorSession: false,
    };
    expect(createGates({ ...base, enabled: false })[0]).toMatchObject({
      validateConfig: false,
    });
    expect(createGates({ ...base, enabled: undefined })[0]).toMatchObject({
      validateConfig: false,
    });
  });

  it("importGates lists the import gates in order with no Pyth gate", () => {
    const gates = importGates({
      nodes: sanitized as never,
      edges: [{ id: "edge" }],
      organizationId: "org-1",
    });
    expect(kinds(gates)).toEqual([
      "integrations",
      "scheduleInterval",
      "planGate",
      "actionConfigs",
      "rpcCoverage",
    ]);
    expect(gates[3]).toMatchObject({
      options: {
        keepLegacy: true,
        organizationId: "org-1",
        edges: [{ id: "edge" }],
        fromImport: true,
      },
    });
    for (const gate of gates) {
      if ("nodes" in gate) {
        expect(gate.nodes).toBe(sanitized);
      }
    }
  });

  it("draftGates lists the draft gates in order", () => {
    const options = vi.fn();
    const gates = draftGates({
      nodes: sanitized as never,
      organizationId: "org-1",
      actionConfigOptions: options,
    });
    expect(kinds(gates)).toEqual(["integrations", "planGate", "actionConfigs"]);
    expect((gates[2] as { options: unknown }).options).toBe(options);
  });

  it("update builders pin the raw and sanitized node arrays", () => {
    expect(updatePythGates(raw)).toEqual([
      { gate: "pyth", nodes: raw, validateConfig: true },
    ]);

    const nodesGates = updateNodesGates({
      rawNodes: raw,
      sanitizedNodes: sanitized,
    });
    expect(kinds(nodesGates)).toEqual(["templateSyntax", "scheduleInterval"]);
    expect((nodesGates[0] as { nodes: unknown }).nodes).toBe(raw);
    expect((nodesGates[1] as { nodes: unknown }).nodes).toBe(sanitized);

    expect(
      updateProjectTagGates({
        projectId: "p1",
        tagId: undefined,
        organizationId: null,
      })
    ).toEqual([
      {
        gate: "projectTag",
        projectId: "p1",
        tagId: undefined,
        organizationId: null,
      },
    ]);

    const edgesGates = updateEdgesGates({
      savedNodes: sanitized as never,
      organizationId: null,
      edges: [{ id: "edge" }],
    });
    expect(edgesGates).toEqual([
      {
        gate: "edgesSendMode",
        savedNodes: sanitized,
        organizationId: undefined,
        edges: [{ id: "edge" }],
      },
    ]);

    const options = vi.fn();
    const saveGates = updateSaveGates({
      nodes: sanitized as never,
      organizationId: "org-1",
      actionConfigOptions: options,
    });
    expect(kinds(saveGates)).toEqual([
      "integrations",
      "planGate",
      "actionConfigs",
      "rpcCoverage",
    ]);
    expect((saveGates[0] as { nodes: unknown }).nodes).toBe(sanitized);
    expect((saveGates[2] as { options: unknown }).options).toBe(options);
  });
});
