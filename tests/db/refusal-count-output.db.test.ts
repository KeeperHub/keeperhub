/**
 * A run's output is user data, but the failure-alert streak reads a refusal
 * count from it. This seeds non-numeric counts next to valid ones and checks
 * that the streak still loads, each bad count read as one refusal.
 */

import "dotenv/config";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  organization,
  users,
  workflowExecutions,
  workflows,
} from "../../lib/db/schema";
import {
  COUNT_ALL_FAILURES,
  type CountedFailures,
} from "../../lib/notifications/failure-alerts/constants";
import type { RefusedRun } from "../../lib/notifications/failure-alerts/streak-runs";

// vitest runs in Node, not an SSR context.
vi.mock("server-only", () => ({}));
// tests/setup.ts stubs @/lib/db; these queries must run on Postgres.
vi.unmock("@/lib/db");

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";

const PREFIX = "test_refusal_count_";
const ORG_ID = `${PREFIX}org`;
const USER_ID = `${PREFIX}user`;
const ATTEMPTS_WF = `${PREFIX}wf_attempts`;
const REFUSED_WF = `${PREFIX}wf_refused`;
const NINE_DIGITS_WF = `${PREFIX}wf_nine_digits`;

/** What a run's output may hold where KeeperHub writes a refusal count. */
const BAD_VALUES: unknown[] = [
  // Strings, even of digits: the writer stores a JSON number.
  "",
  "x",
  "1.5",
  " 21000 ",
  "7",
  "0x5208",
  "1e3",
  "1_000",
  "1".repeat(79),
  // Reads as 0, and a row stands for at least one refusal.
  0,
  // JSON numbers that are not a plain integer of at most 9 digits.
  1.5,
  -2,
  9_999_999_999,
  1e20,
  // Other JSON.
  null,
  true,
  [],
  { a: 1 },
];

type Kind = "success" | "failed" | "skipped" | "billing";

describe.skipIf(SKIP)("non-numeric refusal counts in a streak", () => {
  let queryClient: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;
  let loadRefusalStreak: (
    workflowId: string,
    events: number,
    since: Date | null,
    counted: CountedFailures
  ) => Promise<RefusedRun[] | null>;
  let loadNewestRefusal: (
    workflowId: string,
    since: Date,
    counted: CountedFailures
  ) => Promise<RefusedRun | null>;

  const now = new Date();
  const minutesAgo = (m: number): Date => new Date(now.getTime() - m * 60_000);

  async function cleanup(): Promise<void> {
    const pattern = `${PREFIX}%`;
    await queryClient`DELETE FROM alert_queue WHERE workflow_id LIKE ${pattern}`;
    await queryClient`DELETE FROM workflow_executions WHERE workflow_id LIKE ${pattern}`;
    await queryClient`DELETE FROM workflows WHERE id LIKE ${pattern}`;
    await queryClient`DELETE FROM users WHERE id LIKE ${pattern}`;
    await queryClient`DELETE FROM organization WHERE id LIKE ${pattern}`;
  }

  function workflow(id: string) {
    return {
      id,
      name: id,
      userId: USER_ID,
      organizationId: ORG_ID,
      enabled: true,
      nodes: [],
      edges: [],
    };
  }

  function attempt(
    id: string,
    workflowId: string,
    at: Date,
    output: unknown,
    kind: Kind
  ): typeof workflowExecutions.$inferInsert {
    return {
      id,
      workflowId,
      userId: USER_ID,
      organizationId: ORG_ID,
      status: kind === "success" || kind === "skipped" ? kind : "error",
      triggerSource: "webhook",
      output,
      startedAt: at,
      completedAt: at,
      ...(kind === "failed"
        ? {
            error: "Step failed",
            errorCategory: "validation",
            errorType: "user",
          }
        : {}),
      // A refusal: skipped, or a billing error that was never billable.
      ...(kind === "skipped" || kind === "billing"
        ? {
            error: "Execution limit reached",
            errorCategory: "billing",
            errorType: "user",
            billable: false,
          }
        : {}),
    };
  }

  beforeAll(async () => {
    queryClient = postgres(DATABASE_URL);
    db = drizzle(queryClient);
    await cleanup();

    await db.insert(organization).values({
      id: ORG_ID,
      name: "refusal count org",
      slug: ORG_ID,
      createdAt: now,
    });
    await db.insert(users).values({
      id: USER_ID,
      email: `${USER_ID}@keeperhub.test`,
      emailVerified: false,
      createdAt: now,
      updatedAt: now,
    });
    await db
      .insert(workflows)
      .values([
        workflow(ATTEMPTS_WF),
        workflow(REFUSED_WF),
        workflow(NINE_DIGITS_WF),
      ]);

    await db.insert(workflowExecutions).values([
      // A refused row (valid count) above finished runs whose own output holds a bad one.
      attempt(
        `${PREFIX}att_refused`,
        ATTEMPTS_WF,
        minutesAgo(1),
        { refusals: BAD_VALUES.length + 1 },
        "skipped"
      ),
      ...BAD_VALUES.map((value, i) =>
        attempt(
          `${PREFIX}att_${i}`,
          ATTEMPTS_WF,
          minutesAgo(10 + i),
          { refusals: value },
          i % 2 === 0 ? "success" : "failed"
        )
      ),
      // Refused rows holding a bad count: each stands for one refusal.
      attempt(
        `${PREFIX}ref_valid`,
        REFUSED_WF,
        minutesAgo(1),
        { refusals: 2 },
        "skipped"
      ),
      ...BAD_VALUES.map((value, i) =>
        attempt(
          `${PREFIX}ref_${i}`,
          REFUSED_WF,
          minutesAgo(10 + i),
          { refusals: value },
          i % 2 === 0 ? "skipped" : "billing"
        )
      ),
      attempt(
        `${PREFIX}nine_digits`,
        NINE_DIGITS_WF,
        minutesAgo(1),
        { refusals: 999_999_999 },
        "skipped"
      ),
    ]);

    ({ loadRefusalStreak, loadNewestRefusal } = await import(
      "@/lib/notifications/failure-alerts/streak-runs"
    ));
  });

  afterAll(async () => {
    await cleanup();
    await queryClient.end();
  });

  it("reads a refusal streak past runs whose output holds a non-numeric refusals", async () => {
    const events = BAD_VALUES.length + 1;
    const streak = await loadRefusalStreak(
      ATTEMPTS_WF,
      events,
      null,
      COUNT_ALL_FAILURES
    );
    expect(streak?.map((r) => r.refusals)).toEqual([events]);
  });

  it("counts a refused row holding a bad refusals as one refusal", async () => {
    const events = 2 + BAD_VALUES.length;
    const streak = await loadRefusalStreak(
      REFUSED_WF,
      events,
      null,
      COUNT_ALL_FAILURES
    );
    expect(streak?.map((r) => r.refusals)).toEqual([
      2,
      ...Array.from({ length: BAD_VALUES.length }, () => 1),
    ]);
    const newest = await loadNewestRefusal(
      REFUSED_WF,
      minutesAgo(60),
      COUNT_ALL_FAILURES
    );
    expect(newest?.refusals).toBe(2);
  });

  it("reads a 9-digit refusal count exactly", async () => {
    const newest = await loadNewestRefusal(
      NINE_DIGITS_WF,
      minutesAgo(60),
      COUNT_ALL_FAILURES
    );
    expect(newest?.refusals).toBe(999_999_999);
  });
});
