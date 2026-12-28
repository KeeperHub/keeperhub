/**
 * Proves the route actually threads resolveExecutionInput's
 * output through to executeWorkflowInBackground, and that the 400 conflict
 * response happens before any billing/db side effects. The pure resolution
 * logic itself is unit-tested in tests/unit/resolve-execution-input.test.ts;
 * this file only proves the wiring.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parsePythTriggerConfig } from "@/lib/pyth/price-trigger";
import { hashPythConfig } from "@/lib/pyth/trigger-config";

vi.mock("server-only", () => ({}));
vi.mock("workflow/api", () => ({ start: vi.fn() }));

const mockAuthenticateInternalService = vi.fn();
const mockGetDualAuthContext = vi.fn();
const mockGetWorkflowAccess = vi.fn();
const mockValidateWorkflowIntegrations = vi.fn();
const mockEnforceWorkflowFeatures = vi.fn();
const mockEnforceExecutionLimit = vi.fn();
const mockCheckConcurrencyLimit = vi.fn();
const mockChargePaygIfBillable = vi.fn();
const mockExecuteWorkflowInBackground = vi.fn();
const mockBeginIdempotentFromRequest = vi.fn();
const mockIdempotencyEarlyResponse = vi.fn();
const mockRecordIdempotentResponse = vi.fn(
  (_idem: unknown, response: Response) => response
);
const mockDbInsertValues = vi.fn();

vi.mock("@/lib/internal-service-auth", () => ({
  authenticateInternalService: mockAuthenticateInternalService,
}));
vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: mockGetDualAuthContext,
}));
vi.mock("@/lib/workflow/access", () => ({
  getWorkflowAccess: mockGetWorkflowAccess,
}));
vi.mock("@/lib/db/integrations", () => ({
  validateWorkflowIntegrations: mockValidateWorkflowIntegrations,
}));
vi.mock("@/lib/features/route-guard", () => ({
  enforceWorkflowFeatures: mockEnforceWorkflowFeatures,
}));
vi.mock("@/lib/billing/execution-guard", () => ({
  enforceExecutionLimit: mockEnforceExecutionLimit,
}));
vi.mock("@/app/api/execute/_lib/concurrency-limit", () => ({
  checkConcurrencyLimit: mockCheckConcurrencyLimit,
}));
vi.mock("@/lib/billing/payg/charge", () => ({
  chargePaygIfBillable: mockChargePaygIfBillable,
}));
const mockMarkRunRefused = vi.hoisted(() => vi.fn());
vi.mock("@/lib/workflow/refused-runs", () => ({
  markRunRefused: mockMarkRunRefused,
}));
vi.mock("@/lib/workflow/execute-in-background", () => ({
  executeWorkflowInBackground: mockExecuteWorkflowInBackground,
}));
vi.mock("@/lib/db/org-helpers", () => ({
  resolveExecutionOrgMetadata: vi.fn().mockResolvedValue({}),
}));
vi.mock("@/lib/idempotency", () => ({
  beginIdempotentFromRequest: mockBeginIdempotentFromRequest,
  idempotencyEarlyResponse: mockIdempotencyEarlyResponse,
  recordIdempotentResponse: mockRecordIdempotentResponse,
}));
vi.mock("@/lib/security/backstop-capture", () => ({
  withBackstopCapture: vi.fn((_ctx, fn: () => unknown) => fn()),
}));
vi.mock("@/lib/security/request-attribution", () => ({
  buildAttribution: vi.fn().mockReturnValue({}),
  resolveTriggerLabels: vi
    .fn()
    .mockReturnValue({ triggerType: "manual", triggerSource: "api" }),
}));
vi.mock("@/lib/workflow/content-hash", () => ({
  hashWorkflowDefinition: vi.fn().mockReturnValue("hash_1"),
}));
vi.mock("@/lib/metrics", () => ({
  getMetricsCollector: vi.fn().mockReturnValue({ incrementCounter: vi.fn() }),
}));
vi.mock("@/lib/metrics/types", () => ({
  MetricNames: { WORKFLOW_EXECUTIONS_STARTED_TOTAL: "workflow_executions" },
  LabelKeys: { TRIGGER_TYPE: "trigger_type" },
}));
const mockOwnerLimit = vi.fn().mockResolvedValue([{ orgDeactivatedAt: null }]);
// The whole point of two of the tests below is that the execution lookup is
// scoped by workflowId. A findFirst mock that ignores its `where` cannot show
// that -- it answers the same whichever predicate the route built. So `and` /
// `eq` are replaced with a tiny term representation, and findFirst evaluates
// the term against an in-memory table. Everything else in drizzle-orm passes
// through untouched.
type Term =
  | { op: "eq"; column: string; value: unknown }
  | { op: "and"; parts: Term[] };

vi.mock("drizzle-orm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("drizzle-orm")>();
  return {
    ...actual,
    and: (...parts: Term[]): Term => ({ op: "and", parts }),
    eq: (column: string, value: unknown): Term => ({ op: "eq", column, value }),
  };
});

type ExecutionRow = {
  id: string;
  workflowId: string;
  organizationId: string | null;
  status: string;
};

const executionRows: ExecutionRow[] = [];

function matches(row: ExecutionRow, term: Term): boolean {
  if (term.op === "and") {
    return term.parts.every((part) => matches(row, part));
  }
  return (
    (row as unknown as Record<string, unknown>)[term.column] === term.value
  );
}

const mockExecutionsFindFirst = vi.fn(({ where }: { where: Term }) =>
  Promise.resolve(executionRows.find((row) => matches(row, where)))
);

vi.mock("@/lib/db", () => ({
  db: {
    query: {
      workflows: { findFirst: vi.fn() },
      workflowExecutions: { findFirst: mockExecutionsFindFirst },
    },
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        leftJoin: vi.fn(() => ({
          leftJoin: vi.fn(() => ({
            where: vi.fn(() => ({ limit: mockOwnerLimit })),
          })),
          where: vi.fn(() => ({ limit: mockOwnerLimit })),
        })),
      })),
    })),
    insert: vi.fn(() => ({
      values: mockDbInsertValues,
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({ where: vi.fn() })),
    })),
  },
}));
vi.mock("@/lib/db/schema", () => ({
  users: { id: "id", deactivatedAt: "deactivated_at" },
  workflows: { id: "id", userId: "user_id", organizationId: "organization_id" },
  organization: { id: "id", deactivatedAt: "deactivated_at" },
  workflowExecutions: { id: "id", workflowId: "workflowId" },
}));
const mockLogSecurityEvent = vi.fn();

vi.mock("@/lib/logging", () => ({
  ErrorCategory: {
    WORKFLOW_ENGINE: "workflow_engine",
    VALIDATION: "validation",
    BILLING: "billing",
  },
  logSecurityEvent: mockLogSecurityEvent,
  logSystemError: vi.fn(),
  logUserError: vi.fn(),
}));

const workflow = {
  id: "wf_1",
  userId: "owner_a",
  organizationId: "org_1",
  enabled: true,
  nodes: [],
  edges: [],
  deletedAt: null,
  isAnonymous: false,
};

async function callExecute(
  body: string,
  headers?: HeadersInit
): Promise<Response> {
  const { POST } = await import(
    "@/app/api/workflow/[workflowId]/execute/route"
  );
  const request = new Request("http://localhost/api/workflow/wf_1/execute", {
    method: "POST",
    headers,
    body,
  });
  return POST(request, { params: Promise.resolve({ workflowId: "wf_1" }) });
}

// Every test here imports the execute route, which pulls in the DevKit
// executor, Drizzle and the billing stack. On a cold runner that transform
// alone can outlast vitest's 10s default, and the whole file then fails with
// "Test timed out" -- a message that points at the test rather than at the
// clock, and that looks identical to a real regression. The work each test
// does once loaded is milliseconds; this budget is for the import, so a slow
// runner reads as slow instead of as broken.
const COLD_IMPORT_TIMEOUT_MS = 60_000;

describe("execute route - input binding", {
  timeout: COLD_IMPORT_TIMEOUT_MS,
}, () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthenticateInternalService.mockResolvedValue({
      authenticated: false,
      error: "Unauthorized",
      status: 401,
    });
    mockOwnerLimit.mockResolvedValue([
      { workflow, orgDeactivatedAt: null, organizationName: null },
    ]);
    mockGetWorkflowAccess.mockResolvedValue({
      isCreatorWithCurrentAccess: false,
      isSameOrg: true,
      hasFullAccess: true,
      canEdit: true,
      isDeleted: false,
    });
    mockGetDualAuthContext.mockResolvedValue({
      userId: "owner_a",
      organizationId: "org_1",
      authMethod: "session",
      apiKeyId: null,
    });
    mockValidateWorkflowIntegrations.mockResolvedValue({ valid: true });
    mockEnforceWorkflowFeatures.mockResolvedValue({ blocked: false });
    mockEnforceExecutionLimit.mockResolvedValue({
      blocked: false,
      limitResult: null,
    });
    mockCheckConcurrencyLimit.mockResolvedValue({
      allowed: true,
      running: 0,
      limit: 100,
    });
    mockChargePaygIfBillable.mockResolvedValue({ applicable: false });
    mockBeginIdempotentFromRequest.mockResolvedValue(null);
    mockIdempotencyEarlyResponse.mockReturnValue(null);
    mockRecordIdempotentResponse.mockImplementation(
      (_idem: unknown, response: Response) => response
    );
    executionRows.length = 0;
    mockDbInsertValues.mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: "exec_1" }]),
    });
  });

  it.each([
    { envelope: true, expired: false },
    { envelope: false, expired: false },
    { envelope: true, expired: true },
    { envelope: false, expired: true },
  ])(
    "validates resolved upstream input (envelope=$envelope, expired=$expired)",
    async ({ envelope, expired }) => {
      const config = parsePythTriggerConfig({
        feedId: "a".repeat(64),
        direction: "above",
        threshold: "100",
        rearmThreshold: "95",
        maxAgeSeconds: 30,
      });
      const nodes = [
        {
          data: {
            type: "trigger",
            config: { ...config, triggerType: "Pyth Price" },
          },
        },
      ];
      mockOwnerLimit.mockResolvedValue([
        {
          workflow: { ...workflow, nodes },
          orgDeactivatedAt: null,
          organizationName: null,
        },
      ]);
      mockAuthenticateInternalService.mockResolvedValue({
        authenticated: true,
        caller: "events",
      });
      const input = {
        source: "pyth-hermes",
        speculative: true,
        feedId: config.feedId,
        configHash: hashPythConfig(config),
        expiresAt: Date.now() + (expired ? -1000 : 30_000),
      };
      const response = await callExecute(
        JSON.stringify(envelope ? { input } : input),
        { "x-trigger-type": "upstream" }
      );
      expect(response.status).toBe(expired ? 409 : 200);
      expect(Boolean(response.headers.get("Deprecation"))).toBe(!envelope);
      if (expired) {
        expect(await response.json()).toEqual({
          error: "Pyth signal expired before execution started.",
        });
        expect(mockDbInsertValues).not.toHaveBeenCalled();
        expect(mockExecuteWorkflowInBackground).not.toHaveBeenCalled();
      } else {
        expect(mockExecuteWorkflowInBackground).toHaveBeenCalledWith(
          "exec_1",
          "wf_1",
          nodes,
          workflow.edges,
          input,
          expect.anything(),
          workflow.organizationId,
          workflow.userId,
          undefined,
          undefined
        );
      }
    }
  );

  it("binds a bare top-level field as input, with a deprecation warning header", async () => {
    const response = await callExecute(JSON.stringify({ amount: "1" }));

    expect(response.status).toBe(200);
    expect(response.headers.get("Deprecation")).toBeTruthy();
    expect(mockExecuteWorkflowInBackground).toHaveBeenCalledWith(
      "exec_1",
      "wf_1",
      workflow.nodes,
      workflow.edges,
      { amount: "1" },
      expect.anything(),
      workflow.organizationId,
      workflow.userId,
      undefined,
      undefined
    );
    // The stored run check refuses a run whose row and message differ.
    expect(mockDbInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowId: workflow.id,
        organizationId: workflow.organizationId,
        status: "pending",
      })
    );
  });

  it("still binds the legacy nested input shape unchanged, with no deprecation warning", async () => {
    const response = await callExecute(
      JSON.stringify({ input: { amount: "1" } })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Deprecation")).toBeNull();
    expect(mockExecuteWorkflowInBackground).toHaveBeenCalledWith(
      "exec_1",
      "wf_1",
      workflow.nodes,
      workflow.edges,
      { amount: "1" },
      expect.anything(),
      workflow.organizationId,
      workflow.userId,
      undefined,
      undefined
    );
  });

  // The caller who lands on this 400 is half-migrated by definition, so it is
  // the response most likely to be read -- and the only rejection that carries
  // the migration link.
  it("carries the migration notice on the mixed-shape 400", async () => {
    const response = await callExecute(
      JSON.stringify({ input: { amount: "1" }, amount: "2" })
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("Deprecation")).toMatch(/^@\d+$/);
    expect(response.headers.get("Sunset")).toBeTruthy();
    expect(response.headers.get("Link")).toContain('rel="deprecation"');
  });

  it("rejects a body mixing a nested input with stray top-level fields, and never starts an execution", async () => {
    const response = await callExecute(
      JSON.stringify({ input: { amount: "1" }, amount: "2" })
    );

    expect(response.status).toBe(400);
    const data = await response.json();
    expect(data.field).toBe("input");
    expect(mockDbInsertValues).not.toHaveBeenCalled();
    expect(mockExecuteWorkflowInBackground).not.toHaveBeenCalled();
  });

  it("treats a null input as absent and starts an execution with empty input", async () => {
    const response = await callExecute(JSON.stringify({ input: null }));

    expect(response.status).toBe(200);
    expect(response.headers.get("Deprecation")).toBeNull();
    expect(mockExecuteWorkflowInBackground).toHaveBeenCalledWith(
      "exec_1",
      "wf_1",
      workflow.nodes,
      workflow.edges,
      {},
      expect.anything(),
      workflow.organizationId,
      workflow.userId,
      undefined,
      undefined
    );
  });

  it("rejects a non-object input value and never starts an execution", async () => {
    const response = await callExecute(JSON.stringify({ input: "oops" }));

    expect(response.status).toBe(400);
    const data = await response.json();
    expect(data.field).toBe("input");
    expect(mockExecuteWorkflowInBackground).not.toHaveBeenCalled();
  });

  // The notice has to survive the paths a caller actually hits on a retry or a
  // billing failure, not just the happy path -- a caller who only ever sees
  // replays would otherwise never learn the shape is going away.
  //
  // Five of the eight wrapped return sites are unreachable with a deprecated
  // body and so are not covered here. All five sit behind the route's
  // envelope `executionId` -- the external-caller 400, the workflow-mismatch
  // 409, the terminal-409, the running-200 and the executionId-conflict 409
  // -- and that id comes only from `resolved.executionId`, which the
  // resolver sets only for the nested shape. `deprecated` is set only for
  // the bare shape, which carries no envelope id, so the two are mutually
  // exclusive by construction.
  // Wrapping them anyway keeps "every post-resolution response carries the
  // notice" true by construction rather than by case analysis, which is why
  // they stay wrapped: it survives a later change that lets a bare body
  // reach that branch.
  describe("deprecation headers on non-success responses", () => {
    it("carries the notice on an idempotent replay", async () => {
      mockBeginIdempotentFromRequest.mockResolvedValue({ key: "idem_1" });
      mockIdempotencyEarlyResponse.mockReturnValue({
        body: { executionId: "exec_1", status: "running" },
        status: 200,
      });

      const response = await callExecute(JSON.stringify({ amount: "1" }));

      expect(response.status).toBe(200);
      expect(response.headers.get("Deprecation")).toMatch(/^@\d+$/);
      expect(response.headers.get("Sunset")).toBeTruthy();
      expect(response.headers.get("Link")).toContain('rel="deprecation"');
      expect(mockExecuteWorkflowInBackground).not.toHaveBeenCalled();
    });

    it("carries the notice on a 402 from a failed PAYG charge", async () => {
      mockChargePaygIfBillable.mockResolvedValue({
        applicable: true,
        ok: false,
        message: "Payment required",
      });

      const response = await callExecute(JSON.stringify({ amount: "1" }));

      expect(response.status).toBe(402);
      expect(response.headers.get("Deprecation")).toMatch(/^@\d+$/);
      expect(response.headers.get("Sunset")).toBeTruthy();
      expect(response.headers.get("Link")).toContain('rel="deprecation"');
      // Recorded as a refused run, like every other refusal.
      expect(mockMarkRunRefused).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "Payment required",
          category: "billing",
          fromStatuses: ["phantom", "pending", "running"],
        }),
        expect.anything()
      );
    });

    it("sends no notice on the nested shape's 402", async () => {
      mockChargePaygIfBillable.mockResolvedValue({
        applicable: true,
        ok: false,
        message: "Payment required",
      });

      const response = await callExecute(
        JSON.stringify({ input: { amount: "1" } })
      );

      expect(response.status).toBe(402);
      expect(response.headers.get("Deprecation")).toBeNull();
    });
  });

  // A caller-supplied executionId addresses a row. Scoping the lookup to the
  // workflow in the path is what stops it addressing someone else's -- and
  // these go through a findFirst that actually evaluates the predicate, so an
  // unscoped `where` fails them rather than passing on a stubbed answer.
  // `staging` reserves a caller-supplied executionId for internal dispatch
  // (execution_id_not_allowed) and refuses a row belonging to another workflow
  // by an explicit check after the lookup (execution_id_mismatch). These tests
  // are written against that design, not the workflow-scoped `where` this
  // branch previously carried -- see the merge note on the pull request.
  describe("caller-supplied executionId", () => {
    const uniqueViolation = (): Error =>
      Object.assign(new Error("insert failed"), {
        cause: Object.assign(new Error("duplicate key value"), {
          code: "23505",
        }),
      });

    /** Authenticate as internal dispatch, the only caller allowed to name a row. */
    function asInternalDispatch(): void {
      mockAuthenticateInternalService.mockResolvedValue({
        authenticated: true,
        caller: "scheduler",
      });
    }

    it("refuses an envelope executionId from an external caller", async () => {
      const response = await callExecute(
        JSON.stringify({ executionId: "exec_pre", input: { amount: "1" } })
      );

      expect(response.status).toBe(400);
      expect((await response.json()).code).toBe("execution_id_not_allowed");
      expect(mockExecutionsFindFirst).not.toHaveBeenCalled();
    });

    // The gate is on the key being present, not on its value being usable.
    // Typing it would answer 200 to `{"executionId": 12345}` and take the
    // probe-detection signal with it -- and a caller sending a number is
    // reaching for the reserved field just as much as one sending a string.
    it("refuses and reports a non-string envelope executionId from an external caller", async () => {
      for (const executionId of [12_345, true, ["exec_pre"]]) {
        vi.clearAllMocks();
        const response = await callExecute(
          JSON.stringify({ executionId, input: { amount: "1" } })
        );

        expect(response.status).toBe(400);
        expect((await response.json()).code).toBe("execution_id_not_allowed");
        expect(mockLogSecurityEvent).toHaveBeenCalledWith(
          "execution_id_supplied_by_external_caller",
          expect.objectContaining({ workflowId: "wf_1" })
        );
        expect(mockExecutionsFindFirst).not.toHaveBeenCalled();
        expect(mockExecuteWorkflowInBackground).not.toHaveBeenCalled();
      }
    });

    it("runs a null envelope executionId as no id at all", async () => {
      // `null` is a caller serialising "no id", the same reading `input: null`
      // gets. Refusing it would newly 400 a body that runs today.
      const response = await callExecute(
        JSON.stringify({ executionId: null, input: { amount: "1" } })
      );

      expect(response.status).toBe(200);
      expect(mockLogSecurityEvent).not.toHaveBeenCalled();
      expect(mockExecutionsFindFirst).not.toHaveBeenCalled();
    });

    it("adopts a pre-created row belonging to this workflow", async () => {
      asInternalDispatch();
      executionRows.push({
        id: "exec_pre",
        workflowId: "wf_1",
        organizationId: "org_1",
        status: "running",
      });

      const response = await callExecute(
        JSON.stringify({ executionId: "exec_pre", input: { amount: "1" } })
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        executionId: "exec_pre",
        status: "running",
      });
      expect(mockDbInsertValues).not.toHaveBeenCalled();
    });

    it("refuses an executionId owned by another workflow, without disclosing its state", async () => {
      asInternalDispatch();
      executionRows.push({
        id: "exec_other",
        workflowId: "wf_2",
        organizationId: "org_2",
        status: "success",
      });

      const response = await callExecute(
        JSON.stringify({ executionId: "exec_other", input: { amount: "1" } })
      );

      expect(response.status).toBe(409);
      const data = await response.json();
      expect(data.code).toBe("execution_id_mismatch");
      // Not "execution_already_terminal": the row is on another workflow, so
      // its state is not this caller's to read.
      expect(data.status).toBeUndefined();
      expect(mockDbInsertValues).not.toHaveBeenCalled();
      expect(mockExecuteWorkflowInBackground).not.toHaveBeenCalled();
    });

    // The lookup above answers "free" from a read that has already gone stale
    // by the time the insert runs. Two dispatches naming the same id both
    // reach the insert and one loses on the primary key; without this branch
    // the loser gets a 500 carrying the driver's constraint text.
    //
    // The three that follow are the same re-dispatch arriving at three points
    // around the winner's commit, and the first two have to answer alike: a
    // pre-created executionId cannot be re-issued under a different id, and
    // executeViaApi throws on any non-2xx, so a 409 decided by scheduling
    // jitter is a hard executor failure for a legitimate retry.
    it("adopts the winner's row when the insert loses a race for the id", async () => {
      asInternalDispatch();
      // The winner commits between our lookup and our insert.
      mockDbInsertValues.mockImplementationOnce(() => {
        executionRows.push({
          id: "exec_raced",
          workflowId: "wf_1",
          organizationId: "org_1",
          status: "running",
        });
        return Promise.reject(uniqueViolation());
      });

      const response = await callExecute(
        JSON.stringify({ executionId: "exec_raced", input: { amount: "1" } })
      );

      // Identical to the answer a re-dispatch arriving one instant later gets
      // from the lookup, rather than a 409 that depends on the timing.
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        executionId: "exec_raced",
        status: "running",
      });
      expect(mockExecuteWorkflowInBackground).not.toHaveBeenCalled();
    });

    it("adopts and starts a pending row the race left behind", async () => {
      asInternalDispatch();
      mockDbInsertValues.mockImplementationOnce(() => {
        executionRows.push({
          id: "exec_raced_pending",
          workflowId: "wf_1",
          organizationId: "org_1",
          status: "pending",
        });
        return Promise.reject(uniqueViolation());
      });

      const response = await callExecute(
        JSON.stringify({
          executionId: "exec_raced_pending",
          input: { amount: "1" },
        })
      );

      expect(response.status).toBe(200);
      expect(mockExecuteWorkflowInBackground).toHaveBeenCalledWith(
        "exec_raced_pending",
        "wf_1",
        workflow.nodes,
        workflow.edges,
        { amount: "1" },
        expect.anything(),
        workflow.organizationId,
        workflow.userId,
        undefined,
        undefined
      );
    });

    it("answers 409 rather than 500 when the racing dispatch rolled back", async () => {
      asInternalDispatch();
      // The insert says the id was taken; nothing holds it by the time we
      // re-read, so there is no row to adopt.
      mockDbInsertValues.mockImplementationOnce(() =>
        Promise.reject(uniqueViolation())
      );

      const response = await callExecute(
        JSON.stringify({ executionId: "exec_raced", input: { amount: "1" } })
      );

      expect(response.status).toBe(409);
      const data = await response.json();
      expect(data.code).toBe("execution_id_conflict");
      expect(data.executionId).toBe("exec_raced");
      expect(JSON.stringify(data)).not.toContain("duplicate key");
      // The id is the scheduler's to reuse, so the message must not send it
      // looking for a different one.
      expect(data.error).not.toContain("different id");
      expect(mockExecuteWorkflowInBackground).not.toHaveBeenCalled();
    });

    it("refuses a row the race left on another workflow", async () => {
      asInternalDispatch();
      mockDbInsertValues.mockImplementationOnce(() => {
        executionRows.push({
          id: "exec_raced_foreign",
          workflowId: "wf_2",
          organizationId: "org_2",
          status: "running",
        });
        return Promise.reject(uniqueViolation());
      });

      const response = await callExecute(
        JSON.stringify({
          executionId: "exec_raced_foreign",
          input: { amount: "1" },
        })
      );

      expect(response.status).toBe(409);
      const data = await response.json();
      expect(data.code).toBe("execution_id_mismatch");
      expect(data.status).toBeUndefined();
      expect(mockExecuteWorkflowInBackground).not.toHaveBeenCalled();
    });

    it("creates the row when the supplied executionId is free", async () => {
      asInternalDispatch();

      const response = await callExecute(
        JSON.stringify({ executionId: "exec_free", input: { amount: "1" } })
      );

      expect(response.status).toBe(200);
      expect(mockDbInsertValues).toHaveBeenCalledWith(
        expect.objectContaining({ id: "exec_free", workflowId: "wf_1" })
      );
    });

    // The one that matters most under the gate above: an external caller
    // sending the bare shape with a field of its own called executionId must
    // still run. If that key were read as an envelope field it would now be
    // refused outright -- a hard regression for the kh CLI, which sends
    // exactly this shape.
    it("does not treat a bare top-level executionId as an envelope field", async () => {
      executionRows.push({
        id: "exec_other",
        workflowId: "wf_2",
        organizationId: "org_2",
        status: "success",
      });

      const response = await callExecute(
        JSON.stringify({ executionId: "exec_other", amount: "1" })
      );

      expect(response.status).toBe(200);
      // Never looked up, and never refused by the gate: in the bare shape that
      // key is the caller's data.
      expect(mockExecutionsFindFirst).not.toHaveBeenCalled();
      expect(mockExecuteWorkflowInBackground).toHaveBeenCalledWith(
        "exec_1",
        "wf_1",
        workflow.nodes,
        workflow.edges,
        { executionId: "exec_other", amount: "1" },
        expect.anything(),
        workflow.organizationId,
        workflow.userId,
        undefined,
        undefined
      );
    });
  });
});
