import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getAnalyticsSummary, getUnifiedRuns } from "@/lib/analytics/queries";
import { db } from "@/lib/db";
import {
  organization,
  users,
  workflowExecutions,
  workflows,
} from "@/lib/db/schema";

// Needs a dedicated local *_analytics database initialized with pnpm db:migrate.
vi.unmock("@/lib/db");
vi.mock("server-only", () => ({}));
vi.hoisted(() => {
  if (process.env.ANALYTICS_TEST_DATABASE_URL) {
    const url = new URL(process.env.ANALYTICS_TEST_DATABASE_URL);
    if (
      !(
        ["localhost", "127.0.0.1"].includes(url.hostname) &&
        url.pathname.endsWith("_analytics")
      )
    ) {
      throw new Error(
        "Analytics integration tests require a dedicated local *_analytics database"
      );
    }
    process.env.DATABASE_URL = process.env.ANALYTICS_TEST_DATABASE_URL;
  }
});

describe.skipIf(!process.env.ANALYTICS_TEST_DATABASE_URL)(
  "Analytics runs of a deleted workflow (real Postgres)",
  () => {
    const userId = `an-test-${randomUUID()}`;
    const organizationId = `an-test-${randomUUID()}`;
    const liveId = `an-live-${randomUUID()}`;
    const deletedId = `an-del-${randomUUID()}`;

    beforeAll(async () => {
      const now = new Date();
      await db.insert(users).values({
        id: userId,
        name: "Analytics test",
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(organization).values({
        id: organizationId,
        name: "Analytics tests",
        slug: organizationId,
        createdAt: now,
      });
      for (const [id, name] of [
        [liveId, "Live Flow"],
        [deletedId, "Gone Flow"],
      ] as const) {
        await db.insert(workflows).values({
          id,
          name,
          userId,
          organizationId,
          nodes: [],
          edges: [],
        });
        await db.insert(workflowExecutions).values({
          id: `an-exec-${randomUUID()}`,
          workflowId: id,
          userId,
          status: "success",
          startedAt: now,
          completedAt: now,
        });
      }
      // Deleted after its run exists, as the by-key delete does.
      await db
        .update(workflows)
        .set({ deletedAt: now })
        .where(eq(workflows.id, deletedId));
    });

    afterAll(async () => {
      for (const id of [liveId, deletedId]) {
        await db
          .delete(workflowExecutions)
          .where(eq(workflowExecutions.workflowId, id));
        await db.delete(workflows).where(eq(workflows.id, id));
      }
      await db.delete(organization).where(eq(organization.id, organizationId));
      await db.delete(users).where(eq(users.id, userId));
    });

    it("lists the run of a soft-deleted workflow flagged as deleted", async () => {
      const { runs, total } = await getUnifiedRuns(organizationId, "24h");
      const byId = new Map(runs.map((r) => [r.workflowId, r]));

      expect(total).toBe(2);
      expect(byId.get(deletedId)?.workflowName).toBe("Gone Flow");
      expect(byId.get(deletedId)?.workflowDeleted).toBe(true);
      expect(byId.get(liveId)?.workflowDeleted).toBe(false);
    });

    it("counts the deleted workflow's run in the summary totals", async () => {
      const summary = await getAnalyticsSummary(organizationId, "24h");
      expect(summary.totalRuns).toBe(2);
    });
  }
);
