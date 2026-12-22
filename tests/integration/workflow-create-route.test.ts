import { beforeEach, describe, expect, it, vi } from "vitest";

// The route records a workflow snapshot, pulling in history -> version-diff ->
// step-registry, which `import "server-only"`. Stub the guard for vitest.
vi.mock("server-only", () => ({}));
// The RPC coverage refusal has its own tests; these cover the other save rules.
vi.mock("@/lib/rpc/engine/org/service", () => ({
  workflowCoverageRefusal: () => Promise.resolve(null),
}));

const {
  mockGetDualAuthContext,
  mockInsert,
  mockValidateWorkflowIntegrations,
  mockSyncPersistedSchedule,
} = vi.hoisted(() => ({
  mockGetDualAuthContext: vi.fn(),
  mockInsert: vi.fn(),
  mockValidateWorkflowIntegrations: vi.fn(),
  mockSyncPersistedSchedule: vi.fn(),
}));

vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: mockGetDualAuthContext,
}));

vi.mock("@/lib/db", () => ({
  db: {
    insert: mockInsert,
  },
}));

vi.mock("@/lib/db/schema", () => ({
  projects: { id: "id", organizationId: "organization_id" },
  tags: { id: "id", organizationId: "organization_id" },
  workflows: {},
}));

vi.mock("@/lib/db/integrations", () => ({
  validateWorkflowIntegrations: mockValidateWorkflowIntegrations,
}));

vi.mock("@/lib/features/route-guard", () => ({
  enforceWorkflowFeatures: vi.fn().mockResolvedValue({ blocked: false }),
  FEATURE_UPGRADE_REQUIRED_ERROR:
    "This workflow uses features that require a paid plan.",
}));

vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "DATABASE" },
  logSystemError: vi.fn(),
}));

// Idempotency wraps the route but is covered by its own unit tests. Stub it to
// a pass-through so this suite stays focused on create logic and does not pull
// in lib/idempotency's `server-only` import at collection time.
vi.mock("@/lib/idempotency", () => ({
  beginIdempotentFromRequest: vi.fn().mockResolvedValue(null),
  idempotencyEarlyResponse: vi.fn().mockReturnValue(null),
  recordIdempotentResponse: vi.fn((_idem, response) => response),
}));

// extractScheduleConfig runs for real so the interval pre-check exercises the
// actual cron-utils guard; only the write side effect is stubbed.
vi.mock("@/lib/schedule-service", async () => {
  const actual = await vi.importActual<typeof import("@/lib/schedule-service")>(
    "@/lib/schedule-service"
  );
  return {
    ...actual,
    syncPersistedWorkflowSchedule: mockSyncPersistedSchedule,
  };
});

vi.mock("@/lib/metrics/collectors/prometheus", () => ({
  recordWorkflowCreatedFromSource: vi.fn(),
}));

vi.mock("@/lib/workflow/history", () => ({
  recordWorkflowSnapshot: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/security/audit-log", () => ({
  buildAuditMetadata: vi.fn().mockReturnValue({}),
  recordAuditEvent: vi.fn().mockResolvedValue(undefined),
}));

import { NextResponse } from "next/server";
import { POST } from "@/app/api/workflows/create/route";
import { enforceWorkflowFeatures } from "@/lib/features/route-guard";
import { recordIdempotentResponse } from "@/lib/idempotency";
import { recordAuditEvent } from "@/lib/security/audit-log";
import { sanitizeWorkflowData } from "@/lib/workflow/editor/sanitize-nodes";
import {
  formatActionConfigValidationResponse,
  type WorkflowNodeForValidation,
} from "@/lib/workflow/validation/action-config";
import { validateWorkflowNodesForSave } from "@/lib/workflow/validation/save";
import {
  bundleStep,
  NESTED_LOOP,
  NOT_TURNED_ON,
  nestedBundleWorkflow,
} from "@/tests/utils/bundle-save-fixtures";

const EOA_NEEDS_EDITOR_MESSAGE =
  "Only someone in the editor can set or change a step that sends from the EOA; API and MCP callers can send a stored EOA step back exactly as stored, or use default or a Safe.";

function request(body: Record<string, unknown>): Request {
  return new Request("http://localhost:3000/api/workflows/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function workflowBody(nodes: unknown[]) {
  return {
    name: "Invalid workflow",
    nodes,
    edges: [],
  };
}

function baseActionNode(config: Record<string, unknown>) {
  return {
    id: "node-1",
    type: "action",
    data: {
      type: "action",
      config,
    },
  };
}

describe("POST /api/workflows/create action config validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetDualAuthContext.mockResolvedValue({
      userId: "user-123",
      organizationId: "org-123",
      authMethod: "session",
    });
    mockValidateWorkflowIntegrations.mockResolvedValue({ valid: true });
  });

  it("rejects invalid action config before inserting workflow", async () => {
    const response = await POST(
      request(
        workflowBody([
          baseActionNode({
            actionType: "discord/send-message",
            Message: "hello",
          }),
        ])
      )
    );

    const body = await response.json();

    expect(response.status).toBe(422);
    expect(body.error).toBe("INVALID_ACTION_CONFIG");
    expect(body.invalidFields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "UNKNOWN_FIELD", field: "Message" }),
        expect.objectContaining({
          code: "MISSING_REQUIRED_FIELD",
          field: "discordMessage",
        }),
      ])
    );
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("rejects unknown action types before inserting workflow", async () => {
    const response = await POST(
      request(
        workflowBody([
          baseActionNode({
            actionType: "webhook/send",
            webhookUrl: "https://example.com",
          }),
        ])
      )
    );

    const body = await response.json();

    expect(response.status).toBe(422);
    expect(body.invalidFields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "UNKNOWN_ACTION_TYPE" }),
      ])
    );
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("rejects invalid typed protocol fields before inserting workflow", async () => {
    const response = await POST(
      request(
        workflowBody([
          baseActionNode({
            actionType: "aave-v3/supply",
            network: "1",
            asset: "not-an-address",
            amount: "1000000000000000000",
            onBehalfOf: "0x0000000000000000000000000000000000000001",
          }),
        ])
      )
    );

    const body = await response.json();

    expect(response.status).toBe(422);
    expect(body.invalidFields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "INVALID_FIELD_TYPE",
          field: "asset",
        }),
      ])
    );
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("validates integration ownership after sanitizer moves misplaced config fields", async () => {
    mockValidateWorkflowIntegrations.mockResolvedValue({
      valid: false,
      invalidIds: ["foreign-integration"],
    });

    const response = await POST(
      request(
        workflowBody([
          {
            id: "node-1",
            type: "action",
            data: {
              type: "action",
              actionType: "discord/send-message",
              integrationId: "foreign-integration",
              discordMessage: "hello",
            },
          },
        ])
      )
    );

    expect(response.status).toBe(403);
    expect(mockValidateWorkflowIntegrations).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          data: expect.objectContaining({
            config: expect.objectContaining({
              integrationId: "foreign-integration",
            }),
          }),
        }),
      ],
      "org-123"
    );
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("accepts a Hub draft payload (actionType + _protocolMeta only) and proceeds to insert", async () => {
    const mockReturning = vi.fn().mockResolvedValue([
      {
        id: "wf-1",
        name: "Untitled Workflow",
        enabled: false,
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
      },
    ]);
    mockInsert.mockReturnValue({
      values: vi.fn().mockReturnValue({ returning: mockReturning }),
    });

    const protocolMeta = JSON.stringify({
      protocolSlug: "aave-v3",
      contractKey: "pool",
      functionName: "supply",
      actionType: "write",
    });

    const response = await POST(
      request(
        workflowBody([
          baseActionNode({
            actionType: "aave-v3/supply",
            _protocolMeta: protocolMeta,
          }),
        ])
      )
    );

    expect(response.status).not.toBe(422);
    expect(mockInsert).toHaveBeenCalled();
  });
});

describe("POST /api/workflows/create Web3 Connection", () => {
  const TARGET = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
  const mockValues = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetDualAuthContext.mockResolvedValue({
      userId: "user-123",
      organizationId: "org-123",
      authMethod: "session",
    });
    mockValidateWorkflowIntegrations.mockResolvedValue({ valid: true });
    mockValues.mockReturnValue({
      returning: vi.fn().mockResolvedValue([
        {
          id: "wf-1",
          name: "wf",
          enabled: false,
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
        },
      ]),
    });
    mockInsert.mockReturnValue({ values: mockValues });
  });

  function storedConfig(): Record<string, unknown> {
    const { nodes } = mockValues.mock.calls[0][0] as {
      nodes: { data: { config: Record<string, unknown> } }[];
    };
    return nodes[0].data.config;
  }

  it("saves a Safe picked on a Write Contract step", async () => {
    const response = await POST(
      request(
        workflowBody([
          baseActionNode({
            actionType: "web3/write-contract",
            network: "1",
            contractAddress: TARGET,
            abi: JSON.stringify([
              {
                inputs: [],
                name: "run",
                outputs: [],
                stateMutability: "nonpayable",
                type: "function",
              },
            ]),
            abiFunction: "run",
            web3Connection: "safe:safe-1",
          }),
        ])
      )
    );
    expect(response.status).toBe(200);
    expect(storedConfig().web3Connection).toBe("safe:safe-1");
  });

  const AAVE = {
    actionType: "aave-v3/supply",
    network: "1",
    asset: TARGET,
    amount: "1",
    onBehalfOf: TARGET,
  };
  const WRITE = {
    actionType: "web3/write-contract",
    network: "1",
    contractAddress: TARGET,
    abi: JSON.stringify([
      {
        inputs: [],
        name: "run",
        outputs: [],
        stateMutability: "nonpayable",
        type: "function",
      },
    ]),
    abiFunction: "run",
  };

  it("refuses one on an Aave step from an API key, and drops it from the editor", async () => {
    mockGetDualAuthContext.mockResolvedValue({
      userId: "user-123",
      organizationId: "org-123",
      authMethod: "api-key",
      apiKeyId: "key-1",
    });
    const response = await POST(
      request(
        workflowBody([
          baseActionNode({ ...AAVE, web3Connection: "safe:safe-1" }),
        ])
      )
    );
    expect(response.status).toBe(422);
    const body = (await response.json()) as { invalidFields: unknown[] };
    expect(body.invalidFields).toEqual([
      expect.objectContaining({
        code: "INVALID_FIELD_VALUE",
        field: "web3Connection",
      }),
    ]);
    expect(mockValues).not.toHaveBeenCalled();

    mockGetDualAuthContext.mockResolvedValue({
      userId: "user-123",
      organizationId: "org-123",
      authMethod: "session",
    });
    const saved = await POST(
      request(
        workflowBody([
          baseActionNode({ ...AAVE, web3Connection: "safe:safe-1" }),
        ])
      )
    );
    expect(saved.status).toBe(200);
    expect(storedConfig()).not.toHaveProperty("web3Connection");
  });

  it("saves an Aave step with default, without the key", async () => {
    const response = await POST(
      request(
        workflowBody([baseActionNode({ ...AAVE, web3Connection: "default" })])
      )
    );
    expect(response.status).toBe(200);
    expect(storedConfig()).not.toHaveProperty("web3Connection");
  });

  it("refuses needs-sender, which only a copy or an import writes, from every caller", async () => {
    for (const caller of [
      { authMethod: "session" },
      { authMethod: "api-key", apiKeyId: "key-1" },
      { authMethod: "oauth", scope: "mcp:write" },
    ]) {
      mockGetDualAuthContext.mockResolvedValue({
        userId: "user-123",
        organizationId: "org-123",
        ...caller,
      });
      const response = await POST(
        request(
          workflowBody([
            baseActionNode({ ...WRITE, web3Connection: "needs-sender" }),
          ])
        )
      );
      expect(response.status).toBe(422);
      const body = (await response.json()) as { invalidFields: unknown[] };
      expect(body.invalidFields).toEqual([
        expect.objectContaining({
          code: "INVALID_FIELD_VALUE",
          field: "web3Connection",
          received: "needs-sender",
        }),
      ]);
    }
    expect(mockValues).not.toHaveBeenCalled();
  });

  it("refuses eoa from an API key, and saves it from the editor", async () => {
    mockGetDualAuthContext.mockResolvedValue({
      userId: "user-123",
      organizationId: "org-123",
      authMethod: "api-key",
      apiKeyId: "key-1",
    });
    const refused = await POST(
      request(
        workflowBody([baseActionNode({ ...WRITE, web3Connection: "eoa" })])
      )
    );
    expect(refused.status).toBe(422);
    const body = (await refused.json()) as { invalidFields: unknown[] };
    expect(body.invalidFields).toEqual([
      expect.objectContaining({
        code: "INVALID_FIELD_VALUE",
        field: "web3Connection",
        message: EOA_NEEDS_EDITOR_MESSAGE,
      }),
    ]);
    expect(mockValues).not.toHaveBeenCalled();

    mockGetDualAuthContext.mockResolvedValue({
      userId: "user-123",
      organizationId: "org-123",
      authMethod: "session",
    });
    const saved = await POST(
      request(
        workflowBody([baseActionNode({ ...WRITE, web3Connection: "eoa" })])
      )
    );
    expect(saved.status).toBe(200);
    expect(storedConfig().web3Connection).toBe("eoa");
  });
});

describe("POST /api/workflows/create plan-gating precedence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetDualAuthContext.mockResolvedValue({
      userId: "user-123",
      organizationId: "org-123",
      authMethod: "session",
    });
    mockValidateWorkflowIntegrations.mockResolvedValue({ valid: true });
  });

  it("returns the plan-gate 402 (not the generic 422) when a plan-gated action is also missing required config", async () => {
    // The node is a plan-gated action whose config is ALSO invalid (required
    // `code` missing; `timeout` present so it is not a skipped draft). Action-
    // config validation would reject it with INVALID_ACTION_CONFIG/422, so a
    // 402 here proves the plan-gate now runs first.
    const blockedBody = {
      error: "This workflow uses features that require a paid plan.",
      code: "upgrade_required" as const,
      violations: [
        {
          featureId: "action.code",
          featureName: "Code action",
          requiredPlan: "pro",
          actionType: "code/run-code",
          nodeIds: ["node-1"],
        },
      ],
    };
    vi.mocked(enforceWorkflowFeatures).mockResolvedValueOnce({
      blocked: true,
      response: NextResponse.json(blockedBody, { status: 402 }),
      body: blockedBody,
      violations: [],
    });

    const response = await POST(
      request(
        workflowBody([
          baseActionNode({
            actionType: "code/run-code",
            timeout: "30",
          }),
        ])
      )
    );

    const body = await response.json();

    expect(response.status).toBe(402);
    expect(body.code).toBe("upgrade_required");
    expect(body.violations[0].requiredPlan).toBe("pro");
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("still returns INVALID_ACTION_CONFIG/422 for a permitted action with invalid config", async () => {
    // Guard is not blocked (permitted action / paid plan); the generic config
    // validation must still fire for a genuinely malformed non-gated action.
    const response = await POST(
      request(
        workflowBody([
          baseActionNode({
            actionType: "discord/send-message",
            Message: "hello",
          }),
        ])
      )
    );

    const body = await response.json();

    expect(response.status).toBe(422);
    expect(body.error).toBe("INVALID_ACTION_CONFIG");
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("saves a permitted action with valid config", async () => {
    const mockReturning = vi.fn().mockResolvedValue([
      {
        id: "wf-ok",
        name: "Untitled Workflow",
        enabled: false,
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
      },
    ]);
    mockInsert.mockReturnValue({
      values: vi.fn().mockReturnValue({ returning: mockReturning }),
    });

    const response = await POST(
      request(
        workflowBody([
          baseActionNode({
            actionType: "discord/send-message",
            discordMessage: "hello",
          }),
        ])
      )
    );

    expect(response.status).not.toBe(422);
    expect(response.status).not.toBe(402);
    expect(mockInsert).toHaveBeenCalled();
  });
});

describe("POST /api/workflows/create schedule registration", () => {
  function scheduleTrigger(
    config: Record<string, unknown>
  ): Record<string, unknown> {
    return {
      id: "trigger-1",
      type: "trigger",
      data: {
        type: "trigger",
        label: "Schedule",
        config: { triggerType: "Schedule", ...config },
      },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetDualAuthContext.mockResolvedValue({
      userId: "user-123",
      organizationId: "org-123",
      authMethod: "session",
    });
    mockValidateWorkflowIntegrations.mockResolvedValue({ valid: true });
    mockSyncPersistedSchedule.mockResolvedValue(undefined);
    mockInsert.mockReturnValue({
      values: vi.fn((row: Record<string, unknown>) => ({
        returning: vi
          .fn()
          .mockResolvedValue([
            { ...row, createdAt: new Date(), updatedAt: new Date() },
          ]),
      })),
    });
  });

  it("registers the schedule so the dispatcher sees the new workflow", async () => {
    const response = await POST(
      request({
        name: "Hourly check",
        nodes: [
          scheduleTrigger({
            scheduleCron: "0 * * * *",
            scheduleTimezone: "UTC",
          }),
        ],
        edges: [],
        enabled: true,
      })
    );

    expect(response.status).toBe(200);
    expect(mockSyncPersistedSchedule).toHaveBeenCalledTimes(1);
    const [workflowId, nodes] = mockSyncPersistedSchedule.mock.calls[0];
    const created = await response.json();
    expect(workflowId).toBe(created.id);
    expect(nodes[0].data.config.scheduleCron).toBe("0 * * * *");
  });

  it("rejects a sub-minimum interval before inserting the workflow", async () => {
    const response = await POST(
      request({
        name: "Too fast",
        nodes: [scheduleTrigger({ scheduleIntervalSeconds: 30 })],
        edges: [],
      })
    );

    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toBe("SCHEDULE_INTERVAL_TOO_SMALL");
    expect(mockInsert).not.toHaveBeenCalled();
    expect(mockSyncPersistedSchedule).not.toHaveBeenCalled();
  });

  it("audits the creation", async () => {
    const response = await POST(
      request({
        name: "Audited",
        nodes: [scheduleTrigger({ scheduleCron: "0 * * * *" })],
        edges: [],
      })
    );
    const created = await response.json();

    expect(recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "workflow.created",
        resourceType: "workflow",
        resourceId: created.id,
        after: { name: "Audited", enabled: created.enabled },
      })
    );
  });

  it("reports the integration error before the schedule interval error", async () => {
    mockValidateWorkflowIntegrations.mockResolvedValue({ valid: false });
    const response = await POST(
      request({
        name: "Both bad",
        nodes: [scheduleTrigger({ scheduleIntervalSeconds: 30 })],
        edges: [],
      })
    );

    expect(response.status).toBe(403);
  });

  it("checks project ownership only after the action configs pass", async () => {
    const response = await POST(
      request({
        name: "Bad config with project",
        nodes: [
          baseActionNode({
            actionType: "discord/send-message",
            Message: "hello",
          }),
        ],
        edges: [],
        projectId: "project-1",
      })
    );

    expect(response.status).toBe(422);
  });
});

describe("POST /api/workflows/create Pyth availability", () => {
  function pythTrigger(
    config: Record<string, unknown>
  ): Record<string, unknown> {
    return {
      id: "trigger-1",
      type: "trigger",
      data: {
        type: "trigger",
        label: "Pyth Price",
        config: { triggerType: "Pyth Price", ...config },
      },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetDualAuthContext.mockResolvedValue({
      userId: "user-123",
      organizationId: "org-123",
      authMethod: "session",
    });
    mockValidateWorkflowIntegrations.mockResolvedValue({ valid: true });
    mockInsert.mockReturnValue({
      values: vi.fn((row: Record<string, unknown>) => ({
        returning: vi
          .fn()
          .mockResolvedValue([
            { ...row, createdAt: new Date(), updatedAt: new Date() },
          ]),
      })),
    });
  });

  async function withPythKey(run: () => Promise<void>): Promise<void> {
    const originalPythApiKey = process.env.PYTH_API_KEY;
    process.env.PYTH_API_KEY = "test-pyth-api-key";
    try {
      await run();
    } finally {
      if (originalPythApiKey === undefined) {
        delete process.env.PYTH_API_KEY;
      } else {
        process.env.PYTH_API_KEY = originalPythApiKey;
      }
    }
  }

  it("rejects creating an enabled workflow with an invalid Pyth config", async () => {
    await withPythKey(async () => {
      const response = await POST(
        request({
          name: "Rearm on the wrong side",
          nodes: [
            pythTrigger({
              feedId: "a".repeat(64),
              direction: "above",
              threshold: "100",
              rearmThreshold: "105",
            }),
          ],
          edges: [],
          enabled: true,
        })
      );

      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("INVALID_PYTH_TRIGGER");
      expect(mockInsert).not.toHaveBeenCalled();
    });
  });

  it("saves an incomplete Pyth draft that is not enabled", async () => {
    await withPythKey(async () => {
      const response = await POST(
        request({ name: "Draft", nodes: [pythTrigger({})], edges: [] })
      );

      expect(response.status).toBe(200);
      expect(mockInsert).toHaveBeenCalled();
    });
  });

  it("refuses a Pyth trigger when PYTH_API_KEY is unset", async () => {
    const originalPythApiKey = process.env.PYTH_API_KEY;
    delete process.env.PYTH_API_KEY;
    try {
      const response = await POST(
        request(
          workflowBody([
            {
              id: "trigger-1",
              type: "trigger",
              data: {
                type: "trigger",
                label: "Pyth Price",
                config: {
                  triggerType: "Pyth Price",
                  feedId: "a".repeat(64),
                  direction: "above",
                  threshold: "100",
                  rearmThreshold: "95",
                },
              },
            },
          ])
        )
      );

      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("PYTH_TRIGGER_DISABLED");
      expect(mockInsert).not.toHaveBeenCalled();
    } finally {
      if (originalPythApiKey !== undefined) {
        process.env.PYTH_API_KEY = originalPythApiKey;
      }
    }
  });
});

describe("POST /api/workflows/create key failures and idempotency", () => {
  const idem = { kind: "proceed" };

  beforeEach(async () => {
    vi.clearAllMocks();
    const idempotency = await import("@/lib/idempotency");
    vi.mocked(idempotency.beginIdempotentFromRequest).mockResolvedValue(
      idem as never
    );
    mockGetDualAuthContext.mockResolvedValue({
      userId: "user-123",
      organizationId: "org-123",
      authMethod: "session",
    });
    mockValidateWorkflowIntegrations.mockResolvedValue({ valid: true });
    mockSyncPersistedSchedule.mockResolvedValue(undefined);
  });

  it("settles the reservation when the key is invalid", async () => {
    const response = await POST(
      request({ name: "Keyed", nodes: [], edges: [], key: "Bad Key" })
    );

    expect(response.status).toBe(400);
    expect(recordIdempotentResponse).toHaveBeenCalledWith(idem, response);
  });

  it("settles the reservation when the key conflicts", async () => {
    mockInsert.mockReturnValue({
      values: vi.fn(() => ({
        returning: vi.fn().mockRejectedValue({
          code: "23505",
          constraint_name: "idx_workflows_org_key",
        }),
      })),
    });
    const response = await POST(
      request({ name: "Keyed", nodes: [], edges: [], key: "acme/sweep" })
    );

    expect(response.status).toBe(409);
    expect((await response.clone().json()).error).toBe("KEY_CONFLICT");
    expect(recordIdempotentResponse).toHaveBeenCalledWith(idem, response);
  });

  it("leaves other gate failures to the existing behaviour", async () => {
    const response = await POST(
      request({
        name: "Bad config",
        nodes: [
          baseActionNode({
            actionType: "discord/send-message",
            Message: "hello",
          }),
        ],
        edges: [],
      })
    );

    expect(response.status).toBe(422);
    expect(recordIdempotentResponse).not.toHaveBeenCalled();
  });

  it("puts the stored ETag on a replayed create", async () => {
    const idempotency = await import("@/lib/idempotency");
    vi.mocked(idempotency.idempotencyEarlyResponse).mockReturnValueOnce({
      status: 200,
      body: { id: "wf-1", idempotentReplay: true, meta: { etag: '"abc-1"' } },
    });
    const response = await POST(
      request({ name: "Again", nodes: [], edges: [] })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("ETag")).toBe('"abc-1"');
    expect((await response.json()).meta.etag).toBe('"abc-1"');
  });

  it("sends no ETag on a replayed failure", async () => {
    const idempotency = await import("@/lib/idempotency");
    vi.mocked(idempotency.idempotencyEarlyResponse).mockReturnValueOnce({
      status: 409,
      body: {
        error: "Idempotency-Key was reused",
        code: "idempotency_conflict",
      },
    });
    const response = await POST(
      request({ name: "Again", nodes: [], edges: [] })
    );

    expect(response.status).toBe(409);
    expect(response.headers.get("ETag")).toBeNull();
  });
});

describe("POST /api/workflows/create Send as Bundle checks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    // Bundles are offered only with a usable searcher key.
    vi.stubEnv("BUNDLE_SEARCHER_PRIVATE_KEY", `0x${"33".repeat(32)}`);
    mockGetDualAuthContext.mockResolvedValue({
      userId: "user-123",
      organizationId: "org-123",
      authMethod: "session",
    });
    mockValidateWorkflowIntegrations.mockResolvedValue({ valid: true });
    mockInsert.mockReturnValue({
      values: vi.fn((row: Record<string, unknown>) => ({
        returning: vi
          .fn()
          .mockResolvedValue([
            { ...row, createdAt: new Date(), updatedAt: new Date() },
          ]),
      })),
    });
  });

  it("checks the rollout for the saving organization", async () => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:org-123");
    const inRollout = await POST(request(workflowBody([bundleStep()])));
    expect(inRollout.status).not.toBe(422);

    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:someone-else");
    const outside = await POST(request(workflowBody([bundleStep()])));
    expect(outside.status).toBe(422);
    expect(JSON.stringify(await outside.json())).toContain(NOT_TURNED_ON);
  });

  it("checks the edges for a bundle step in a nested For Each", async () => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:org-123");
    const response = await POST(
      request({ name: "Nested", ...nestedBundleWorkflow() })
    );
    expect(response.status).toBe(422);
    expect(JSON.stringify(await response.json())).toContain(NESTED_LOOP);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("answers a refused bundle save with the validator's own body", async () => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:org-123");
    const sent = nestedBundleWorkflow();
    const sanitized = sanitizeWorkflowData(sent.nodes, sent.edges);
    const expected = formatActionConfigValidationResponse(
      await validateWorkflowNodesForSave(
        sanitized.nodes as WorkflowNodeForValidation[],
        {
          organizationId: "org-123",
          edges: sanitized.edges,
          web3Connections: {
            incomingNodes: sent.nodes,
            editorSession: true,
          },
        }
      )
    );
    const response = await POST(request({ name: "Nested", ...sent }));
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual(expected);
  });
});
