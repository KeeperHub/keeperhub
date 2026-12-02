import { afterEach, describe, expect, it, vi } from "vitest";
import { workflowApi } from "@/lib/api-client";
import { stripRunStatus } from "@/lib/workflow/editor/strip-run-status";
import type { WorkflowNode } from "@/lib/workflow/store";

function node(id: string, status?: "idle" | "running" | "success" | "error") {
  return {
    id,
    type: "action",
    position: { x: 1, y: 2 },
    data: { label: id, type: "action", config: { a: 1 }, status },
  } as WorkflowNode;
}

const nodes = [node("a", "running"), node("b", "success"), node("c", "error")];

function lastBody(fetchMock: ReturnType<typeof vi.fn>): {
  nodes: Array<{ data: Record<string, unknown> }>;
  edges: unknown[];
  name?: string;
} {
  const init = fetchMock.mock.calls.at(-1)?.[1] as { body: string };
  return JSON.parse(init.body);
}

function stubFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify({ id: "w1", nodes: [], edges: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("stripRunStatus", () => {
  it("removes status from every node and keeps the rest", () => {
    const out = stripRunStatus({ nodes, edges: [] });
    for (const n of out.nodes) {
      expect("status" in n.data).toBe(false);
      expect(n.position).toEqual({ x: 1, y: 2 });
      expect(n.data.config).toEqual({ a: 1 });
    }
  });

  it("does not mutate its input", () => {
    stripRunStatus({ nodes });
    expect(nodes[0].data.status).toBe("running");
  });

  it("keeps every other field of the payload", () => {
    const edges = [{ id: "e", source: "a", target: "b" }];
    const out = stripRunStatus({
      name: "n",
      description: "d",
      enabled: true,
      edges,
      nodes,
    });
    expect(out.name).toBe("n");
    expect(out.description).toBe("d");
    expect(out.enabled).toBe(true);
    expect(out.edges).toBe(edges);
  });

  it("returns payloads without nodes unchanged", () => {
    const payload = { name: "x", nodes: undefined };
    expect(stripRunStatus(payload)).toBe(payload);
  });
});

describe("save paths drop run status", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("workflowApi.update", async () => {
    const f = stubFetch();
    await workflowApi.update("w1", { nodes, edges: [] });
    for (const n of lastBody(f).nodes) {
      expect("status" in n.data).toBe(false);
    }
  });

  it("workflowApi.update keeps name and edges next to the nodes", async () => {
    const f = stubFetch();
    const edges = [{ id: "e", source: "a", target: "b" }];
    await workflowApi.update("w1", { name: "n", nodes, edges });
    const body = lastBody(f);
    expect(body.name).toBe("n");
    expect(body.edges).toEqual(edges);
    expect(body.nodes).toHaveLength(3);
  });

  it("workflowApi.update without nodes sends the body as is", async () => {
    const f = stubFetch();
    await workflowApi.update("w1", { name: "renamed" });
    expect(lastBody(f)).toEqual({ name: "renamed" });
  });

  it("workflowApi.create", async () => {
    const f = stubFetch();
    await workflowApi.create({ name: "n", nodes, edges: [] });
    for (const n of lastBody(f).nodes) {
      expect("status" in n.data).toBe(false);
    }
  });

  it("workflowApi.saveCurrent", async () => {
    const f = stubFetch();
    await workflowApi.saveCurrent(nodes, []);
    for (const n of lastBody(f).nodes) {
      expect("status" in n.data).toBe(false);
    }
  });

  it("workflowApi.autoSaveWorkflow without debounce", async () => {
    const f = stubFetch();
    await workflowApi.autoSaveWorkflow("w1", { nodes, edges: [] }, false);
    for (const n of lastBody(f).nodes) {
      expect("status" in n.data).toBe(false);
    }
  });

  it("autoSaveCurrent and debounced autoSaveWorkflow", async () => {
    vi.useFakeTimers();
    const f = stubFetch();
    workflowApi.autoSaveCurrent(nodes, []);
    await vi.advanceTimersByTimeAsync(2500);
    for (const n of lastBody(f).nodes) {
      expect("status" in n.data).toBe(false);
    }
    workflowApi.autoSaveWorkflow("w1", { nodes, edges: [] });
    await vi.advanceTimersByTimeAsync(2500);
    for (const n of lastBody(f).nodes) {
      expect("status" in n.data).toBe(false);
    }
    vi.useRealTimers();
  });
});
