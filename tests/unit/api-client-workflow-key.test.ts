import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workflowApi } from "@/lib/api-client";

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(Response.json({ id: "wf_1" }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function sentBody(): Record<string, unknown> {
  return JSON.parse(fetchMock.mock.calls[0][1].body as string);
}

describe("workflowApi.update key", () => {
  it("sends the key when it is set", async () => {
    await workflowApi.update("wf_1", { key: "payments/rebalance" });
    expect(sentBody()).toEqual({ key: "payments/rebalance" });
  });

  it("sends null to clear it", async () => {
    await workflowApi.update("wf_1", { key: null });
    expect(sentBody()).toEqual({ key: null });
  });

  it("leaves the key out of saves that do not change it", async () => {
    await workflowApi.update("wf_1", { name: "Renamed" });
    expect(sentBody()).not.toHaveProperty("key");
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(Response.json({ id: "wf_1" }));
    await workflowApi.update("wf_1", { nodes: [], edges: [] });
    expect(sentBody()).not.toHaveProperty("key");
  });
});
