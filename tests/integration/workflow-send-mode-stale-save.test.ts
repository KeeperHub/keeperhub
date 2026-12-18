// An editor does not read saved nodes back, so it keeps sending the Send as keys
// it opened with. Saves of a stored key conflict must leave it as stored, or the
// next save sees only the flag as changed and flips the mode.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// The draft save asks for the caller's role before it writes. Stubbed because
// this file's schema mock carries only the workflow tables.
vi.mock("@/lib/security/org-role", () => ({
  getOrgRole: () => Promise.resolve("owner"),
}));

// Policy has its own suites, including one against a real database. Here it
// must not stand between the request and the behaviour under test.
vi.mock("@/lib/policy/control-plane", () => ({
  enforceControlPlane: () => Promise.resolve(null),
  decideControlPlane: () =>
    Promise.resolve({ blocked: false, reason: "unmanaged" }),
}));

const store = vi.hoisted(() => ({
  nodes: [] as unknown[],
  edges: [] as unknown[],
  writes: 0,
  draftLookups: 0,
  relayOn: true,
}));

const schema = vi.hoisted(() => ({
  organization: { id: "id", deactivatedAt: "deactivated_at" },
  workflows: { id: "id", name: "name", userId: "user_id" },
  chains: {
    chainId: "chain_id",
    usePrivateMempoolRpc: "use_private_mempool_rpc",
    defaultPrivateRpcUrl: "default_private_rpc_url",
  },
  workflowPublicTags: { workflowId: "workflow_id" },
  publicTags: { id: "id" },
  member: { id: "id", organizationId: "organization_id", userId: "user_id" },
  users: { id: "id" },
  projects: { id: "id" },
  tags: { id: "id" },
  workflowExecutions: { workflowId: "workflow_id" },
  workflowSchedules: { workflowId: "workflow_id" },
  workflowFailureIncidents: { workflowId: "workflow_id" },
}));

function storedRow(): Record<string, unknown> {
  return {
    id: "wf-1",
    userId: "user-1",
    organizationId: "org-1",
    name: "wf",
    description: "",
    nodes: structuredClone(store.nodes),
    edges: structuredClone(store.edges),
    visibility: "private",
    isAnonymous: false,
    enabled: false,
    projectId: null,
    tagId: null,
    isListed: false,
    listedSlug: null,
    listedAt: null,
    inputSchema: null,
    outputMapping: null,
    priceUsdcPerCall: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  };
}

// One chain with a relay; workflows, members and the rest answer with stored rows.
function fromTable(table: unknown): Record<string, unknown> {
  if (table === schema.workflows) {
    store.draftLookups += 1;
  }
  const rows =
    table === schema.chains
      ? [
          {
            chainId: 1,
            usePrivateMempoolRpc: store.relayOn,
            defaultPrivateRpcUrl: "https://relay.example",
          },
        ]
      : [];
  const limited = table === schema.workflows ? [storedRow()] : [{ id: "m-1" }];
  const query = {
    innerJoin: () => query,
    where: () =>
      Object.assign(Promise.resolve(rows), {
        limit: () => Promise.resolve(limited),
      }),
  };
  return query;
}

vi.mock("@/lib/db", () => ({
  db: {
    query: {
      workflows: { findFirst: vi.fn(() => Promise.resolve(storedRow())) },
    },
    select: vi.fn(() => ({ from: fromTable })),
    update: vi.fn(() => ({
      set: vi.fn((data: { nodes?: unknown[] }) => {
        if (data.nodes) {
          store.nodes = structuredClone(data.nodes);
          store.writes += 1;
        }
        return {
          where: vi.fn(() => ({
            returning: vi.fn(() => Promise.resolve([storedRow()])),
          })),
        };
      }),
    })),
    delete: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
  },
}));

vi.mock("@/lib/db/schema", () => schema);

vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: vi.fn().mockResolvedValue({
    userId: "user-1",
    organizationId: "org-1",
    authMethod: "session",
  }),
}));

vi.mock("@/lib/auth", () => ({
  auth: {
    api: {
      getSession: vi.fn().mockResolvedValue({ user: { id: "user-1" } }),
    },
  },
}));

vi.mock("@/lib/middleware/org-context", () => ({
  getOrgContext: vi.fn().mockResolvedValue({ organization: { id: "org-1" } }),
}));

vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "DATABASE" },
  logSystemError: vi.fn(),
  logSystemWarn: vi.fn(),
}));

vi.mock("@/lib/db/integrations", () => ({
  validateWorkflowIntegrations: vi.fn().mockResolvedValue({ valid: true }),
}));

vi.mock("@/lib/features/route-guard", () => ({
  enforceWorkflowFeatures: vi.fn().mockResolvedValue({ blocked: false }),
  FEATURE_UPGRADE_REQUIRED_ERROR:
    "This workflow uses features that require a paid plan.",
}));

vi.mock("@/lib/schedule-service", async () => {
  const actual = await vi.importActual<typeof import("@/lib/schedule-service")>(
    "@/lib/schedule-service"
  );
  return {
    ...actual,
    syncPersistedWorkflowSchedule: vi.fn().mockResolvedValue({ synced: true }),
  };
});

vi.mock("@/lib/sanitize-description", () => ({
  sanitizeDescription: vi.fn((raw: string) => raw),
}));

vi.mock("next/cache", () => ({ revalidateTag: vi.fn() }));

import { PATCH } from "@/app/api/workflows/[workflowId]/route";
import { POST as saveDraft } from "@/app/api/workflows/current/route";
import { sanitizeWorkflowData } from "@/lib/workflow/editor/sanitize-nodes";
import {
  formatActionConfigValidationResponse,
  type WorkflowNodeForValidation,
} from "@/lib/workflow/validation/action-config";
import { validateWorkflowNodesForSave } from "@/lib/workflow/validation/save";
import { validateSendModeForSave } from "@/lib/workflow/validation/send-mode";
import {
  bundleStep,
  NESTED_LOOP,
  NOT_TURNED_ON,
  nestedBundleWorkflow,
} from "@/tests/utils/bundle-save-fixtures";

function writeNode(
  keys: Record<string, unknown>,
  abiFunction = "run"
): Record<string, unknown> {
  return {
    id: "w-1",
    type: "action",
    position: { x: 0, y: 0 },
    data: {
      type: "action",
      label: "Write",
      config: {
        actionType: "web3/write-contract",
        network: "1",
        contractAddress: "0x000000000000000000000000000000000000dEaD",
        abi: `[{"type":"function","name":"${abiFunction}","inputs":[],"outputs":[],"stateMutability":"nonpayable"}]`,
        abiFunction,
        ...keys,
      },
    },
  };
}

type Save = (node: Record<string, unknown>) => Promise<Response>;

const routes: [string, Save][] = [
  [
    "PATCH /api/workflows/[workflowId]",
    (node) =>
      PATCH(
        new Request("http://localhost:3000/api/workflows/wf-1", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ nodes: [node] }),
        }),
        { params: Promise.resolve({ workflowId: "wf-1" }) }
      ),
  ],
  [
    "POST /api/workflows/current",
    (node) =>
      saveDraft(
        new Request("http://localhost:3000/api/workflows/current", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ nodes: [node], edges: [] }),
        })
      ),
  ],
];

function storedKeys(): Record<string, unknown> {
  const config = (
    store.nodes[0] as { data: { config: Record<string, unknown> } }
  ).data.config;
  return {
    sendMode: config.sendMode,
    usePrivateMempool: config.usePrivateMempool,
  };
}

describe.each(routes)("%s with Send as keys", (_name, save) => {
  beforeEach(() => {
    store.writes = 0;
    store.relayOn = true;
  });

  it.each([
    { sendMode: "private-relay", usePrivateMempool: false },
    { sendMode: "transaction", usePrivateMempool: true },
  ])(
    "keeps a stored conflict %j as stored over two saves from an editor still holding it",
    async (conflict) => {
      store.nodes = [writeNode(conflict)];
      // Another field edited twice; the editor still sends the keys it opened with.
      for (const abiFunction of ["first", "second"]) {
        const response = await save(writeNode(conflict, abiFunction));
        expect(response.status).toBe(200);
        expect(storedKeys()).toEqual(conflict);
      }
      expect(store.writes).toBe(2);
    }
  );

  it("still lets a flag-only change from an API client win when the keys agreed", async () => {
    store.nodes = [
      writeNode({ sendMode: "private-relay", usePrivateMempool: true }),
    ];
    const off = await save(
      writeNode({ sendMode: "private-relay", usePrivateMempool: false })
    );
    expect(off.status).toBe(200);
    expect(storedKeys()).toEqual({
      sendMode: "transaction",
      usePrivateMempool: false,
    });

    const on = await save(
      writeNode({ sendMode: "transaction", usePrivateMempool: true })
    );
    expect(on.status).toBe(200);
    expect(storedKeys()).toEqual({
      sendMode: "private-relay",
      usePrivateMempool: true,
    });
  });

  it("fills a missing flag, and a stale client sending sendMode alone keeps it", async () => {
    store.nodes = [
      writeNode({ sendMode: "transaction", usePrivateMempool: false }),
    ];
    for (const label of ["first save", "second save"]) {
      const response = await save(writeNode({ sendMode: "private-relay" }));
      expect(response.status, label).toBe(200);
      expect(storedKeys(), label).toEqual({
        sendMode: "private-relay",
        usePrivateMempool: true,
      });
    }
  });

  it("lets a step saved with sendMode alone through unchanged after its chain loses the relay", async () => {
    store.nodes = [];
    const created = await save(writeNode({ sendMode: "private-relay" }));
    expect(created.status).toBe(200);
    expect(storedKeys()).toEqual({
      sendMode: "private-relay",
      usePrivateMempool: true,
    });
    // An admin turns the relay off; the client resends its own copy, without the filled flag.
    store.relayOn = false;
    const resent = await save(
      writeNode({ sendMode: "private-relay" }, "other")
    );
    expect(resent.status).toBe(200);
    expect(storedKeys()).toEqual({
      sendMode: "private-relay",
      usePrivateMempool: true,
    });
  });
});

function patch(body: Record<string, unknown>): Promise<Response> {
  return PATCH(
    new Request("http://localhost:3000/api/workflows/wf-1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ workflowId: "wf-1" }) }
  );
}

function draft(body: Record<string, unknown>): Promise<Response> {
  return saveDraft(
    new Request("http://localhost:3000/api/workflows/current", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

describe("Send as Bundle checks get the organization and the edges", () => {
  beforeEach(() => {
    store.nodes = [];
    store.edges = [];
    vi.unstubAllEnvs();
    // Bundles are offered only with a usable searcher key.
    vi.stubEnv("BUNDLE_SEARCHER_PRIVATE_KEY", `0x${"33".repeat(32)}`);
  });

  it.each([
    ["PATCH", patch],
    ["autosave (current)", draft],
  ])(
    "%s checks the rollout for the workflow's organization",
    async (_name, save) => {
      vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:org-1");
      const inRollout = await save({ nodes: [bundleStep()], edges: [] });
      expect(inRollout.status).toBe(200);

      store.nodes = [];
      vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:someone-else");
      const outside = await save({ nodes: [bundleStep()], edges: [] });
      expect(outside.status).toBe(422);
      expect(JSON.stringify(await outside.json())).toContain(NOT_TURNED_ON);
    }
  );

  it.each([
    ["PATCH", patch],
    ["autosave (current)", draft],
  ])(
    "%s refuses a bundle step wired into a nested For Each",
    async (_name, save) => {
      vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:org-1");
      const response = await save(nestedBundleWorkflow());
      expect(response.status).toBe(422);
      expect(JSON.stringify(await response.json())).toContain(NESTED_LOOP);
    }
  );

  it("PATCH with edges alone (as MCP update_workflow sends) runs the loop rule on the saved nodes", async () => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:org-1");
    const { nodes, edges } = nestedBundleWorkflow();
    store.nodes = nodes;
    const nested = await patch({ edges });
    expect(nested.status).toBe(422);
    expect(JSON.stringify(await nested.json())).toContain(NESTED_LOOP);

    const single = await patch({
      edges: [
        { id: "e1", source: "outer", target: "write-1", sourceHandle: "loop" },
      ],
    });
    expect(single.status).toBe(200);
  });
});

describe("a refused bundle save answers with the validator's own body", () => {
  beforeEach(() => {
    store.nodes = [];
    store.edges = [];
    vi.unstubAllEnvs();
    vi.stubEnv("BUNDLE_SEARCHER_PRIVATE_KEY", `0x${"33".repeat(32)}`);
  });

  async function expectedBody(
    saved: Record<string, unknown>[],
    sent: { nodes: Record<string, unknown>[]; edges: Record<string, unknown>[] }
  ): Promise<unknown> {
    const savedNodes = sanitizeWorkflowData(saved, []).nodes;
    const sanitized = sanitizeWorkflowData(sent.nodes, sent.edges);
    const validation = await validateWorkflowNodesForSave(
      sanitized.nodes as WorkflowNodeForValidation[],
      { savedNodes, organizationId: "org-1", edges: sanitized.edges }
    );
    return formatActionConfigValidationResponse(validation);
  }

  it.each([
    ["PATCH", patch],
    ["autosave (current)", draft],
  ])("%s, outside the rollout", async (_name, save) => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:someone-else");
    const sent = { nodes: [bundleStep()], edges: [] };
    const body = await (await save(sent)).json();
    expect(body).toEqual(await expectedBody([], sent));
    expect(JSON.stringify(body)).toContain(NOT_TURNED_ON);
  });

  it.each([
    ["PATCH", patch],
    ["autosave (current)", draft],
  ])("%s, in a nested For Each", async (_name, save) => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:org-1");
    const sent = nestedBundleWorkflow();
    const body = await (await save(sent)).json();
    expect(body).toEqual(await expectedBody([], sent));
    expect(JSON.stringify(body)).toContain(NESTED_LOOP);
  });

  it("PATCH with edges alone", async () => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:org-1");
    const { nodes, edges } = nestedBundleWorkflow();
    store.nodes = nodes;
    const saved = sanitizeWorkflowData(nodes, []).nodes;
    const expected = formatActionConfigValidationResponse(
      await validateSendModeForSave(saved as WorkflowNodeForValidation[], {
        savedNodes: saved as WorkflowNodeForValidation[],
        organizationId: "org-1",
        edges,
      })
    );
    const response = await patch({ edges });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual(expected);
  });
});

// A stored step as an older client wrote it: the Send as key beside the label, not in the config.
function oldShapeBundleStep(): Record<string, unknown> {
  const { data, ...rest } = bundleStep() as {
    data: { config: Record<string, unknown> };
  };
  const { sendMode, ...config } = data.config;
  return { ...rest, data: { ...data, config, sendMode } };
}

describe("saves read the stored edges, nodes and organization", () => {
  beforeEach(() => {
    store.nodes = [];
    store.edges = [];
    store.draftLookups = 0;
    vi.unstubAllEnvs();
    vi.stubEnv("BUNDLE_SEARCHER_PRIVATE_KEY", `0x${"33".repeat(32)}`);
  });

  it("PATCH with nodes alone checks them against the stored edges", async () => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:org-1");
    const { nodes, edges } = nestedBundleWorkflow();
    store.nodes = nodes;
    store.edges = edges;
    const response = await patch({ nodes });
    expect(response.status).toBe(422);
    expect(JSON.stringify(await response.json())).toContain(NESTED_LOOP);

    const unwired = await patch({ nodes, edges: [] });
    expect(unwired.status).toBe(200);
  });

  it("PATCH with edges alone reads stored steps in the old shape", async () => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:org-1");
    const { nodes, edges } = nestedBundleWorkflow();
    store.nodes = nodes.map((node) => {
      const data = node.data as { config: Record<string, unknown> };
      const { config, ...rest } = data;
      return { ...node, data: { ...rest, ...config } };
    });
    const response = await patch({ edges });
    expect(response.status).toBe(422);
    expect(JSON.stringify(await response.json())).toContain(NESTED_LOOP);
  });

  it("autosave reads the stored draft once", async () => {
    store.nodes = [];
    const response = await draft({ nodes: [bundleStep()], edges: [] });
    expect(response.status).toBeLessThan(500);
    expect(store.draftLookups).toBe(1);
  });

  it("autosave reads a stored draft step in the old shape as saved", async () => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:someone-else");
    store.nodes = [oldShapeBundleStep()];
    const response = await draft({ nodes: [bundleStep()], edges: [] });
    expect(response.status).toBe(200);
  });
});
