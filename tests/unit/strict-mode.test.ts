import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockLogWarn } = vi.hoisted(() => ({ mockLogWarn: vi.fn() }));

vi.mock("@/lib/logging", () => ({ logWarn: mockLogWarn }));

import { sanitizeWorkflowData } from "@/lib/workflow/editor/sanitize-nodes";
import {
  enforceStrictDefinition,
  findSanitizerRewrites,
  findStrictIssues,
  isStrictRequest,
  STRICT_HEADER,
} from "@/lib/workflow/strict-mode";
import {
  type FixtureInput,
  fixtureNames,
  readFixtureFile,
  readFixtureInput,
} from "../fixtures/workflow-canonical/build";

type Definition = FixtureInput;

function conditionNode(rule: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "c1",
    type: "action",
    data: {
      label: "Check",
      type: "action",
      config: {
        actionType: "Condition",
        conditionConfig: {
          group: { id: "c1-g0", logic: "AND", rules: [rule] },
        },
      },
    },
  };
}

const CANONICAL_RULE = {
  id: "c1-g0-r0",
  leftOperand: "a",
  operator: "===",
  rightOperand: "1",
};

function definition(nodes: Record<string, unknown>[]): Definition {
  return { nodes, edges: [] };
}

function issuesFor(sent: Definition) {
  return findStrictIssues(sent, sanitizeWorkflowData(sent.nodes, sent.edges));
}

describe("strict mode", () => {
  it("accepts a canonical definition", () => {
    expect(issuesFor(definition([conditionNode(CANONICAL_RULE)]))).toEqual([]);
  });

  it("accepts keys the sanitizer only adds (ids, status, position)", () => {
    const node = conditionNode({
      leftOperand: "a",
      operator: "===",
      rightOperand: "1",
    });
    expect(issuesFor(definition([node]))).toEqual([]);
  });

  it("rejects an operator alias with the path and the canonical value", () => {
    const sent = definition([
      conditionNode({ ...CANONICAL_RULE, operator: "equals" }),
    ]);
    expect(issuesFor(sent)).toEqual([
      expect.objectContaining({
        path: "nodes[0].data.config.conditionConfig.group.rules[0].operator",
        code: "NON_CANONICAL_VALUE",
        expected: "===",
      }),
    ]);
  });

  it("rejects an unknown operator with a hint", () => {
    const sent = definition([
      conditionNode({ ...CANONICAL_RULE, operator: "approximately" }),
    ]);
    const [issue] = issuesFor(sent);
    expect(issue.code).toBe("UNKNOWN_OPERATOR");
    expect(issue.path).toBe(
      "nodes[0].data.config.conditionConfig.group.rules[0].operator"
    );
    expect(issue.message).toContain("Use one of the operators");
  });

  it("rejects a field alias that would be dropped", () => {
    const sent = definition([
      conditionNode({
        id: "c1-g0-r0",
        field: "a",
        operator: "===",
        rightOperand: "1",
        leftOperand: "a",
      }),
    ]);
    const paths = issuesFor(sent).map((issue) => issue.path);
    expect(paths).toContain(
      "nodes[0].data.config.conditionConfig.group.rules[0].field"
    );
  });

  it("rejects a config field placed at the data root", () => {
    const sent = definition([
      {
        id: "t1",
        type: "trigger",
        data: {
          type: "trigger",
          label: "",
          triggerType: "Manual",
          config: { triggerType: "Manual" },
        },
      },
    ]);
    // The same key already sits in config, so the root copy is dropped
    expect(issuesFor(sent).map((issue) => issue.path)).toEqual([
      "nodes[0].data.triggerType",
    ]);
  });

  it("rejects a step type used as the node type", () => {
    const sent = definition([
      {
        id: "a1",
        type: "web3/read-contract",
        data: { type: "action", label: "", config: {} },
      },
    ]);
    const paths = issuesFor(sent).map((issue) => issue.path);
    expect(paths).toContain("nodes[0].type");
  });

  it("rejects an unsafe integer with a hint", () => {
    const sent = definition([
      {
        id: "a1",
        type: "action",
        data: {
          type: "action",
          label: "",
          config: { amount: 2 ** 60 },
        },
      },
    ]);
    const [issue] = issuesFor(sent);
    expect(issue).toMatchObject({
      path: "nodes[0].data.config.amount",
      code: "UNSAFE_INTEGER",
    });
    expect(issue.message).toContain("Send it as a string");
  });

  it("ignores rendering state", () => {
    const sent = definition([
      {
        ...conditionNode(CANONICAL_RULE),
        position: { x: 5, y: 6 },
        selected: true,
        dragging: false,
      },
    ]);
    expect(issuesFor(sent)).toEqual([]);
  });

  // The sanitizer keeps every compared edge field as it is, so no real input rewrites an edge;
  // these feed the diff a stored edge that lost a field to show edges are compared.
  it("detects an edge field the stored form dropped", () => {
    const issues = findSanitizerRewrites(
      {
        edges: [{ id: "e1", source: "a", target: "b", sourceHandle: "out" }],
      },
      { edges: [{ id: "e1", source: "a", target: "b" }] }
    );
    expect(issues).toEqual([
      expect.objectContaining({ path: "edges[0].sourceHandle" }),
    ]);
  });

  it("accepts an unchanged edge", () => {
    const edges = [{ id: "e1", source: "a", target: "b", sourceHandle: null }];
    expect(issuesFor({ nodes: [], edges })).toEqual([]);
  });

  it("rejects an unsafe integer on an edge", () => {
    const sent: Definition = {
      nodes: [],
      edges: [{ id: "e1", source: "a", target: "b", data: { n: 2 ** 60 } }],
    };
    expect(issuesFor(sent)).toEqual([
      expect.objectContaining({
        path: "edges[0].data.n",
        code: "UNSAFE_INTEGER",
      }),
    ]);
  });

  it("finds an unsafe integer at a later array index", () => {
    const sent: Definition = {
      nodes: [],
      edges: [
        { id: "e1", source: "a", target: "b", data: { list: [1, 2, 2 ** 60] } },
      ],
    };
    expect(issuesFor(sent)).toEqual([
      expect.objectContaining({
        path: "edges[0].data.list[2]",
        code: "UNSAFE_INTEGER",
      }),
    ]);
  });

  it("flags items the stored form dropped", () => {
    const issues = findSanitizerRewrites(
      { nodes: [{ id: "a" }, { id: "b" }] },
      { nodes: [{ id: "a" }] }
    );
    expect(issues).toEqual([
      expect.objectContaining({
        path: "nodes[1]",
        message: "The sanitizer drops this item.",
      }),
    ]);
  });

  it("flags a dropped key named like an Object.prototype member", () => {
    for (const key of ["constructor", "toString"]) {
      const sent = definition([
        conditionNode({ ...CANONICAL_RULE, [key]: "x" }),
      ]);
      const [issue] = issuesFor(sent);
      expect(issue.path).toBe(
        `nodes[0].data.config.conditionConfig.group.rules[0].${key}`
      );
      expect(issue.message).toContain("drops this key");
    }
  });

  it("reports a definition nested too deeply instead of overflowing", () => {
    let deep: unknown = "leaf";
    for (let i = 0; i < 200_000; i++) {
      deep = [deep];
    }
    const sent = definition([
      {
        id: "a1",
        type: "action",
        data: { type: "action", label: "", config: { deep } },
      },
    ]);
    expect(issuesFor(sent)).toEqual([
      expect.objectContaining({ code: "DEFINITION_TOO_DEEP" }),
    ]);
  });

  describe.each(fixtureNames())("fixture %s", (name) => {
    it("canonical form is accepted and unchanged by the sanitizer", () => {
      const canonical = JSON.parse(
        readFixtureFile(name, "canonical.json")
      ) as Definition;
      expect(issuesFor(canonical)).toEqual([]);
    });

    it("what the sanitizer stores is always accepted when sent back", () => {
      const input = readFixtureInput(name);
      const stored = sanitizeWorkflowData(input.nodes, input.edges);
      expect(issuesFor(stored)).toEqual([]);
    });
  });
});

describe("enforceStrictDefinition", () => {
  beforeEach(() => {
    mockLogWarn.mockClear();
  });

  function request(strict: boolean): Request {
    return new Request("http://localhost/api/workflows/create", {
      method: "POST",
      headers: strict ? { [STRICT_HEADER]: "1" } : {},
    });
  }

  const unknownOperator = definition([
    conditionNode({ ...CANONICAL_RULE, operator: "approximately" }),
  ]);

  function enforce(strict: boolean) {
    return enforceStrictDefinition({
      request: request(strict),
      sent: unknownOperator,
      stored: sanitizeWorkflowData(
        unknownOperator.nodes,
        unknownOperator.edges
      ),
      endpoint: "/api/workflows/create",
    });
  }

  it("reads the header", () => {
    expect(isStrictRequest(request(true))).toBe(true);
    expect(isStrictRequest(request(false))).toBe(false);
  });

  it.each(["0", "true", "", "2"])(
    "does not enable strict mode for the value %j",
    (value) => {
      const lenient = new Request("http://localhost/api/workflows/create", {
        method: "POST",
        headers: { [STRICT_HEADER]: value },
      });
      expect(isStrictRequest(lenient)).toBe(false);
    }
  );

  it("never fails a lenient request on a deeply nested definition", () => {
    let deep: unknown = "leaf";
    for (let i = 0; i < 200_000; i++) {
      deep = [deep];
    }
    const sent = definition([
      {
        id: "a1",
        type: "action",
        data: { type: "action", label: "", config: { deep } },
      },
    ]);
    const response = enforceStrictDefinition({
      request: request(false),
      sent,
      stored: sent,
      endpoint: "/api/workflows/create",
    });
    expect(response).toBeNull();
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  it("answers 422 DEFINITION_TOO_DEEP in strict mode", async () => {
    let deep: unknown = "leaf";
    for (let i = 0; i < 200_000; i++) {
      deep = [deep];
    }
    const sent = definition([
      {
        id: "a1",
        type: "action",
        data: { type: "action", label: "", config: { deep } },
      },
    ]);
    const response = enforceStrictDefinition({
      request: request(true),
      sent,
      stored: sent,
      endpoint: "/api/workflows/create",
    });
    expect(response?.status).toBe(422);
    const body = (await response?.json()) as { issues: { code: string }[] };
    expect(body.issues[0].code).toBe("DEFINITION_TOO_DEEP");
  });

  it("returns 422 NON_CANONICAL_DEFINITION in strict mode", async () => {
    const response = enforce(true);
    expect(response?.status).toBe(422);
    const body = await response?.json();
    expect(body.error).toBe("NON_CANONICAL_DEFINITION");
    expect(body.issues[0].code).toBe("UNKNOWN_OPERATOR");
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  it("only logs a warning without the header", () => {
    expect(enforce(false)).toBeNull();
    expect(mockLogWarn).toHaveBeenCalledTimes(1);
    expect(mockLogWarn.mock.calls[0][0]).toContain(
      "Unknown condition operator"
    );
  });

  it("does not log for a plain alias", () => {
    const sent = definition([
      conditionNode({ ...CANONICAL_RULE, operator: "equals" }),
    ]);
    const response = enforceStrictDefinition({
      request: request(false),
      sent,
      stored: sanitizeWorkflowData(sent.nodes, sent.edges),
      endpoint: "/api/workflows/create",
    });
    expect(response).toBeNull();
    expect(mockLogWarn).not.toHaveBeenCalled();
  });
});
