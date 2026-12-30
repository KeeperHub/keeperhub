import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { auth, getUnifiedRuns } = vi.hoisted(() => ({
  auth: vi.fn(),
  getUnifiedRuns: vi.fn(),
}));
vi.mock("@/lib/middleware/auth-helpers", () => ({
  resolveOrganizationId: auth,
}));
vi.mock("@/lib/analytics/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics/queries")>()),
  getUnifiedRuns,
}));

import { GET as getRunTimes } from "@/app/api/analytics/run-times/route";
import { GET as listRuns } from "@/app/api/analytics/runs/route";
import { parseRunFilters } from "@/lib/analytics/parse-run-filters";
import { hasFilters } from "@/lib/analytics/queries";
import type { RunQueryFilters } from "@/lib/analytics/types";

const request = (query: string): NextRequest =>
  new NextRequest(`http://localhost/x?${query}`);

beforeEach(() => {
  auth.mockResolvedValue({ organizationId: "org", authMethod: "session" });
  getUnifiedRuns.mockReset().mockResolvedValue({ runs: [] });
});

describe("GET /api/analytics/run-times access", () => {
  it("refuses a caller without an organization and a key without the scope", async () => {
    auth.mockResolvedValue({ error: "Unauthorized", status: 401 });
    expect((await getRunTimes(request("metric=total"))).status).toBe(401);
    auth.mockResolvedValue({
      organizationId: "org",
      authMethod: "oauth",
      scope: "mcp:other",
    });
    expect((await getRunTimes(request("metric=total"))).status).toBe(403);
  });
});

describe("the runs cursor", () => {
  const time = "2026-01-02T03:04:05.678Z";
  const cursorFor = async (cursor: string): Promise<string | undefined> => {
    await listRuns(request(`cursor=${encodeURIComponent(cursor)}`));
    return getUnifiedRuns.mock.lastCall?.[2].cursor;
  };

  it("is a time, or a time and a run id", async () => {
    expect(await cursorFor(time)).toBe(time);
    expect(await cursorFor(`${time}_run_1-a`)).toBe(`${time}_run_1-a`);
  });

  it.each([
    `${time}_`,
    `${time}_a b`,
    `${time}_${"a".repeat(65)}`,
    "2026-02-31T00:00:00.000Z_run",
    "_run",
  ])("ignores %s", async (cursor) => {
    expect(await cursorFor(cursor)).toBeUndefined();
  });
});

describe("the new run filters", () => {
  it("reads them, and drops what is not one", () => {
    const params = new URLSearchParams(
      "startType=standard&startType=standard&startType=fast&lowLatencyMissed=true&startupMin=0&startupMax=15001&executionMin=x&executionMax=5"
    );
    expect(parseRunFilters(params)).toEqual({
      startTypes: ["standard"],
      lowLatencyMissed: true,
      startupMinMs: 0,
      startupMaxMs: 15_001,
      executionMaxMs: 5,
    });
    expect(parseRunFilters(new URLSearchParams("lowLatencyMissed=1"))).toEqual(
      {}
    );
  });

  it("counts every filter as one, so its counts are never cached as unfiltered", () => {
    const filters: Required<RunQueryFilters> = {
      statuses: ["error"],
      gas: ["free"],
      sources: ["direct"],
      networks: ["1"],
      rpcEndpoints: ["org"],
      durationMinMs: 0,
      durationMaxMs: 1,
      startTypes: ["standard"],
      lowLatencyMissed: true,
      startupMinMs: 0,
      startupMaxMs: 1,
      executionMinMs: 0,
      executionMaxMs: 1,
      search: "a",
    };
    for (const [name, value] of Object.entries(filters)) {
      expect(hasFilters({ [name]: value }), name).toBe(true);
    }
    expect(hasFilters({})).toBe(false);
    expect(
      hasFilters({ statuses: [], search: " ", lowLatencyMissed: false })
    ).toBe(false);
  });
});
