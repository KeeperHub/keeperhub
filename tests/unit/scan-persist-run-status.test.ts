import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/api-client", () => ({
  api: { workflow: { execute: vi.fn() } },
}));

import { persistSuggestion } from "@/lib/scan/persist-suggestion";
import { buildBaselineSuggestions } from "@/lib/scan/suggestions/baseline";

const ADDRESS = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";

type Body = { nodes: Array<{ data: Record<string, unknown> }> };

function bodyOf(call: unknown[]): Body {
  return JSON.parse((call[1] as { body: string }).body) as Body;
}

describe("persistSuggestion run status", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends no status in the create and the schedule PATCH bodies", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValue({ ok: true, json: async () => ({ id: "wf_1" }) });
    vi.stubGlobal("fetch", mockFetch);

    await persistSuggestion(buildBaselineSuggestions(ADDRESS)[0], "schedule");

    expect(mockFetch).toHaveBeenCalledTimes(2);
    for (const call of mockFetch.mock.calls) {
      const { nodes } = bodyOf(call);
      expect(nodes.length).toBeGreaterThan(0);
      for (const node of nodes) {
        expect("status" in node.data).toBe(false);
      }
    }
  });
});
