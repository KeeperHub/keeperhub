import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  validateIntegrations: vi.fn(),
  billing: vi.fn(),
  plan: vi.fn(),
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
vi.mock("@/lib/billing/feature-flag", () => ({
  isBillingEnabled: mocks.billing,
}));
vi.mock("@/lib/billing/plans-server", () => ({ getOrgPlan: mocks.plan }));

import {
  collectDefinitionFailures,
  type DefinitionGate,
  validateWorkflowDefinition,
} from "@/lib/workflow/definition-gates";
import { formatActionConfigValidationResponse } from "@/lib/workflow/validation/action-config";
import { validateWorkflowNodesForSave } from "@/lib/workflow/validation/save";
import { validateSendModeForSave } from "@/lib/workflow/validation/send-mode";
import {
  bundleStep,
  nestedBundleWorkflow,
} from "../utils/bundle-save-fixtures";

async function wire(gates: DefinitionGate[]): Promise<string> {
  const response = await validateWorkflowDefinition(gates);
  if (!response) {
    return "passes";
  }
  return `${response.status} ${await response.text()}`;
}

function selectReturning(rows: unknown[]) {
  return { from: () => ({ where: () => Promise.resolve(rows) }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  mocks.billing.mockReturnValue(true);
  mocks.plan.mockResolvedValue("free");
  mocks.validateIntegrations.mockResolvedValue({ valid: true });
});

// The wire format of every gate failure; a save route answers with exactly these bytes.
describe("gate failure responses", () => {
  const trigger = (config: Record<string, unknown>) => ({
    id: "t",
    data: { type: "trigger", config },
  });

  it("pyth disabled", async () => {
    vi.stubEnv("PYTH_API_KEY", "");
    expect(
      await wire([
        {
          gate: "pyth",
          nodes: [trigger({ triggerType: "Pyth Price" })],
          validateConfig: false,
        },
      ])
    ).toMatchInlineSnapshot(
      `"400 {"error":"PYTH_TRIGGER_DISABLED","message":"Pyth Price triggers are not enabled on this deployment."}"`
    );
  });

  it("invalid key", async () => {
    expect(await wire([{ gate: "key", key: "Bad Key" }])).toMatchInlineSnapshot(
      `"400 {"error":"INVALID_KEY","message":"key must start with a lowercase letter or digit, contain only lowercase letters, digits, '.', '_', '/' and '-', be at most 128 characters, and have no empty, '.' or '..' segment between slashes."}"`
    );
  });

  it("pyth config unusable", async () => {
    vi.stubEnv("PYTH_API_KEY", "key");
    expect(
      await wire([
        {
          gate: "pyth",
          nodes: [trigger({ triggerType: "Pyth Price" })],
          validateConfig: true,
        },
      ])
    ).toMatchInlineSnapshot(
      `"400 {"error":"INVALID_PYTH_TRIGGER","message":"Pyth feed ID must contain 64 hexadecimal characters."}"`
    );
  });

  it("template syntax", async () => {
    const nodes = [
      {
        id: "a",
        data: { type: "action", config: { Message: "{{@trigger.input.ts}}" } },
      },
    ];
    expect(
      await wire([{ gate: "templateSyntax", nodes }])
    ).toMatchInlineSnapshot(
      `"400 {"error":"INVALID_TEMPLATE_SYNTAX","message":"Workflow contains template tokens that do not parse. Fix the listed references and save again.","invalidTemplates":[{"token":"{{@trigger.input.ts}}","reason":"malformed-stored","detail":"Stored-format reference must use \`{{@nodeId:Label}}\` with a colon between nodeId and label.","nodeId":"a"}]}"`
    );
  });

  it("schedule interval", async () => {
    const nodes = [
      trigger({ triggerType: "Schedule", scheduleIntervalSeconds: 5 }),
    ];
    expect(
      await wire([{ gate: "scheduleInterval", nodes }])
    ).toMatchInlineSnapshot(
      `"400 {"error":"SCHEDULE_INTERVAL_TOO_SMALL","message":"scheduleIntervalSeconds must be >= 60 (got 5)"}"`
    );
  });

  it("integrations", async () => {
    mocks.validateIntegrations.mockResolvedValue({ valid: false });
    expect(
      await wire([{ gate: "integrations", nodes: [], organizationId: "org-1" }])
    ).toMatchInlineSnapshot(
      `"403 {"error":"Invalid integration references in workflow"}"`
    );
  });

  it("plan gate", async () => {
    const nodes = [
      {
        id: "n0",
        data: { type: "trigger", config: { triggerType: "Manual" } },
      },
      {
        id: "n1",
        data: { type: "action", config: { actionType: "Database Query" } },
      },
    ];
    expect(
      await wire([{ gate: "planGate", nodes, organizationId: "org-1" }])
    ).toMatchInlineSnapshot(
      `"402 {"error":"This workflow uses features that require a paid plan.","code":"upgrade_required","violations":[{"featureId":"action.database-query","featureName":"Database Query action","requiredPlan":"pro","actionType":"Database Query","nodeIds":["n1"]}]}"`
    );
  });

  it("action configs", async () => {
    const nodes = [
      {
        id: "n1",
        data: {
          type: "action",
          label: "Broken",
          config: { actionType: "Nonexistent/thing" },
        },
      },
    ];
    expect(
      await wire([{ gate: "actionConfigs", nodes, options: {} }])
    ).toMatchInlineSnapshot(
      `"422 {"error":"INVALID_ACTION_CONFIG","message":"Workflow contains invalid action configuration. Invalid node(s): \\"Broken\\" (actionType). Fix the listed fields and save again.","invalidFields":[{"code":"UNKNOWN_ACTION_TYPE","path":"nodes[0].data.config.actionType","actionType":"Nonexistent/thing","nodeId":"n1","nodeLabel":"Broken","received":"Nonexistent/thing","message":"Unknown action type \\"Nonexistent/thing\\"."}]}"`
    );
  });

  it("action configs with a bundle step the organization has not turned on", async () => {
    const nodes = [bundleStep()];
    const options = { organizationId: "org-1", edges: [] };
    const wired = await wire([{ gate: "actionConfigs", nodes, options }]);
    expect(wired).toMatchInlineSnapshot(
      `"422 {"error":"INVALID_ACTION_CONFIG","message":"Workflow contains invalid action configuration. Invalid node(s): \\"Write\\": Send as: Bundle (sendMode: 'bundle') is not turned on for this organization yet. Set Send as to Normal transaction (sendMode: 'transaction'). Fix the listed fields and save again.","invalidFields":[{"code":"INVALID_FIELD_VALUE","path":"nodes[0].data.config.sendMode","actionType":"web3/write-contract","field":"sendMode","nodeId":"write-1","nodeLabel":"Write","received":"bundle","message":"Send as: Bundle (sendMode: \\"bundle\\") is not turned on for this organization yet. Set Send as to Normal transaction (sendMode: \\"transaction\\")."}]}"`
    );
    const direct = formatActionConfigValidationResponse(
      await validateWorkflowNodesForSave(nodes, options)
    );
    expect(wired).toBe(`422 ${JSON.stringify(direct)}`);
  });

  it("action configs with a bundle step in a nested For Each", async () => {
    const { nodes, edges } = nestedBundleWorkflow();
    const options = { organizationId: "org-1", edges };
    const wired = await wire([{ gate: "actionConfigs", nodes, options }]);
    expect(wired).toMatchInlineSnapshot(
      `"422 {"error":"INVALID_ACTION_CONFIG","message":"Workflow contains invalid action configuration. Invalid node(s): \\"Write\\": Send as Bundle cannot run inside a For Each that is inside another For Each yet. Move this step into a single For Each, or set Send as to Normal transaction (sendMode: 'transaction'). Fix the listed fields and save again.","invalidFields":[{"code":"INVALID_FIELD_VALUE","path":"nodes[2].data.config.sendMode","actionType":"web3/write-contract","field":"sendMode","nodeId":"write-1","nodeLabel":"Write","received":"bundle","message":"Send as Bundle cannot run inside a For Each that is inside another For Each yet. Move this step into a single For Each, or set Send as to Normal transaction (sendMode: \\"transaction\\")."}]}"`
    );
    const direct = formatActionConfigValidationResponse(
      await validateWorkflowNodesForSave(nodes, options)
    );
    expect(wired).toBe(`422 ${JSON.stringify(direct)}`);
  });

  it("action configs read their options lazily", async () => {
    const { nodes, edges } = nestedBundleWorkflow();
    const options = { organizationId: "org-1", edges };
    const eager = await wire([{ gate: "actionConfigs", nodes, options }]);
    const lazy = await wire([
      { gate: "actionConfigs", nodes, options: () => Promise.resolve(options) },
    ]);
    expect(lazy).toBe(eager);
  });

  it("edges alone wiring a saved bundle step into a nested For Each", async () => {
    const { nodes, edges } = nestedBundleWorkflow();
    const wired = await wire([
      {
        gate: "edgesSendMode",
        savedNodes: nodes as never,
        organizationId: "org-1",
        edges,
      },
    ]);
    expect(wired).toMatchInlineSnapshot(
      `"422 {"error":"INVALID_ACTION_CONFIG","message":"Workflow contains invalid action configuration. Invalid node(s): \\"Write\\": Send as Bundle cannot run inside a For Each that is inside another For Each yet. Move this step into a single For Each, or set Send as to Normal transaction (sendMode: 'transaction'). Fix the listed fields and save again.","invalidFields":[{"code":"INVALID_FIELD_VALUE","path":"nodes[2].data.config.sendMode","actionType":"web3/write-contract","field":"sendMode","nodeId":"write-1","nodeLabel":"Write","received":"bundle","message":"Send as Bundle cannot run inside a For Each that is inside another For Each yet. Move this step into a single For Each, or set Send as to Normal transaction (sendMode: \\"transaction\\")."}]}"`
    );
    const direct = formatActionConfigValidationResponse(
      await validateSendModeForSave(nodes as never, {
        savedNodes: nodes as never,
        organizationId: "org-1",
        edges,
      })
    );
    expect(wired).toBe(`422 ${JSON.stringify(direct)}`);
  });

  it("edges alone that keep every saved step valid", async () => {
    const { nodes } = nestedBundleWorkflow();
    expect(
      await wire([
        {
          gate: "edgesSendMode",
          savedNodes: nodes as never,
          organizationId: "org-1",
          edges: [],
        },
      ])
    ).toBe("passes");
  });

  it("project and tag without an organization", async () => {
    expect(
      await wire([
        {
          gate: "projectTag",
          projectId: "p1",
          tagId: undefined,
          organizationId: null,
        },
      ])
    ).toMatchInlineSnapshot(
      `"400 {"error":"Cannot assign project or tag without an organization"}"`
    );
  });

  it("project in another organization", async () => {
    mocks.select.mockReturnValueOnce(selectReturning([{ orgId: "other" }]));
    expect(
      await wire([
        {
          gate: "projectTag",
          projectId: "p1",
          tagId: undefined,
          organizationId: "org-1",
        },
      ])
    ).toMatchInlineSnapshot(
      `"404 {"error":"Project not found in this organization"}"`
    );
  });

  it("tag in another organization", async () => {
    mocks.select.mockReturnValueOnce(selectReturning([]));
    expect(
      await wire([
        {
          gate: "projectTag",
          projectId: undefined,
          tagId: "t1",
          organizationId: "org-1",
        },
      ])
    ).toMatchInlineSnapshot(
      `"404 {"error":"Tag not found in this organization"}"`
    );
  });
});

describe("gate failure issues", () => {
  async function issuesOf(gates: DefinitionGate[]) {
    return (await collectDefinitionFailures(gates)).flatMap((f) => f.issues);
  }

  it("names the node and action a plan gate rejects", async () => {
    const nodes = [
      {
        id: "n0",
        data: { type: "trigger", config: { triggerType: "Manual" } },
      },
      {
        id: "n1",
        data: { type: "action", config: { actionType: "Database Query" } },
      },
    ];
    expect(
      await issuesOf([{ gate: "planGate", nodes, organizationId: "org-1" }])
    ).toEqual([
      {
        path: "nodes[1].data.config.actionType",
        code: "UPGRADE_REQUIRED",
        message:
          "The Database Query action (Database Query action) requires the pro plan.",
      },
    ]);
  });

  it("points a template issue at its node", async () => {
    const nodes = [
      { id: "a", data: { type: "trigger", config: {} } },
      {
        id: "b",
        data: { type: "action", config: { Message: "{{@trigger.input.ts}}" } },
      },
    ];
    const issues = await issuesOf([{ gate: "templateSyntax", nodes }]);
    expect(issues).toHaveLength(1);
    expect(issues[0].path).toBe("nodes[1]");
    expect(issues[0].code).toBe("INVALID_TEMPLATE_SYNTAX");
  });

  it("gives plain-text rejections a code and the field they concern", async () => {
    mocks.validateIntegrations.mockResolvedValue({ valid: false });
    mocks.select.mockReturnValueOnce(selectReturning([]));
    expect(
      await issuesOf([
        { gate: "integrations", nodes: [], organizationId: "org-1" },
        {
          gate: "projectTag",
          projectId: "p1",
          tagId: undefined,
          organizationId: "org-1",
        },
      ])
    ).toEqual([
      {
        path: "",
        code: "INVALID_INTEGRATION_REFERENCE",
        message: "Invalid integration references in workflow",
      },
      {
        path: "projectId",
        code: "PROJECT_NOT_FOUND",
        message: "Project not found in this organization",
      },
    ]);
  });

  it("keeps the field list of an action config rejection", async () => {
    const nodes = [
      {
        id: "n1",
        data: {
          type: "action",
          label: "Broken",
          config: { actionType: "Nonexistent/thing" },
        },
      },
    ];
    expect(
      await issuesOf([{ gate: "actionConfigs", nodes, options: {} }])
    ).toEqual([
      {
        path: "nodes[0].data.config.actionType",
        code: "UNKNOWN_ACTION_TYPE",
        message: 'Unknown action type "Nonexistent/thing".',
      },
    ]);
  });

  it("names the key field for an invalid key", async () => {
    const issues = await issuesOf([{ gate: "key", key: "Bad Key" }]);
    expect(issues).toHaveLength(1);
    expect(issues[0].path).toBe("key");
    expect(issues[0].code).toBe("INVALID_KEY");
  });

  it("lets an absent, cleared or valid key through", async () => {
    for (const key of [undefined, null, "acme/one"]) {
      expect(await issuesOf([{ gate: "key", key }])).toEqual([]);
    }
  });

  it("carries the send-mode issues of an edges rejection", async () => {
    const { nodes, edges } = nestedBundleWorkflow();
    const failures = await collectDefinitionFailures([
      {
        gate: "edgesSendMode",
        savedNodes: nodes as never,
        organizationId: "org-1",
        edges,
      },
    ]);
    expect(failures).toHaveLength(1);
    expect(failures[0].status).toBe(422);
    expect(failures[0].issues).toMatchInlineSnapshot(`
      [
        {
          "code": "INVALID_FIELD_VALUE",
          "message": "Send as Bundle cannot run inside a For Each that is inside another For Each yet. Move this step into a single For Each, or set Send as to Normal transaction (sendMode: "transaction").",
          "path": "nodes[2].data.config.sendMode",
        },
      ]
    `);
  });
});
