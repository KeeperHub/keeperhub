import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import { isHeld } from "@/lib/notifications/failure-alerts/disable-at-limit";
import { heldSql } from "@/lib/notifications/failure-alerts/held-sql";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {} }));

describe("heldSql", () => {
  it("compiles to the held predicate", () => {
    const { sql, params } = new PgDialect().sqlToQuery(heldSql());
    expect(sql).toBe(
      '("alert_incidents"."workflow_disabled_at" IS NOT NULL\n  AND ("alert_incidents"."workflow_reenabled_at" IS NULL\n    OR "alert_incidents"."workflow_reenabled_at" < "alert_incidents"."workflow_disabled_at"))'
    );
    expect(params).toEqual([]);
  });

  it("agrees with isHeld on the four states", () => {
    const at = new Date("2026-01-01T00:00:00Z");
    const later = new Date("2026-01-02T00:00:00Z");
    expect(
      isHeld({ workflowDisabledAt: null, workflowReenabledAt: null })
    ).toBe(false);
    expect(isHeld({ workflowDisabledAt: at, workflowReenabledAt: null })).toBe(
      true
    );
    expect(isHeld({ workflowDisabledAt: at, workflowReenabledAt: later })).toBe(
      false
    );
    expect(isHeld({ workflowDisabledAt: later, workflowReenabledAt: at })).toBe(
      true
    );
  });
});
