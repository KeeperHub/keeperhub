import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A transitive lib import (the classifier -> lib/logging) is server-only; stub
// the guard so db-helpers imports under vitest, same pattern as the other
// executor suites.
vi.mock("server-only", () => ({}));

// The terminal-counter emit dynamic-imports the prometheus collector and hits
// the DB for the org slug. Stub it so these tests stay a focused unit on the
// row write; a separate assertion checks it is invoked with the persisted
// classification.
const { recordTerminalSampleMock, recordSkippedSampleMock } = vi.hoisted(
  () => ({
    recordTerminalSampleMock: vi.fn(),
    recordSkippedSampleMock: vi.fn(),
  })
);
vi.mock("./terminal-counters", () => ({
  recordTerminalSample: recordTerminalSampleMock,
  recordSkippedSample: recordSkippedSampleMock,
}));

import type { DbSchema } from "./db-helpers";
import {
  claimPendingForExecution,
  claimPhantomForExecution,
  discardPhantomRow,
  updateExecutionStatus,
} from "./db-helpers";

type SetData = Record<string, unknown>;

type UpdateBuilder = {
  set: (data: SetData) => UpdateBuilder;
  where: () => UpdateBuilder;
  returning: () => Promise<Array<{ workflowId: string }>>;
};

type MockDb = {
  db: PostgresJsDatabase<DbSchema>;
  captured: { setData: SetData | null };
};

/**
 * Minimal fake of the drizzle chain updateExecutionStatus uses
 * (db.update(...).set(...).where(...).returning(...)). `returningRows` controls
 * whether the guarded CAS matched a row: a non-empty array simulates the
 * backstop winning the terminal transition, an empty array simulates a no-op
 * because the engine already closed the row.
 */
function makeDb(returningRows: Array<{ workflowId: string }>): MockDb {
  const captured: { setData: SetData | null } = { setData: null };
  const builder: UpdateBuilder = {
    set(data: SetData): UpdateBuilder {
      captured.setData = data;
      return builder;
    },
    where(): UpdateBuilder {
      return builder;
    },
    returning(): Promise<Array<{ workflowId: string }>> {
      return Promise.resolve(returningRows);
    },
  };
  const db = { update: (): UpdateBuilder => builder };
  return { db: db as unknown as PostgresJsDatabase<DbSchema>, captured };
}

describe("updateExecutionStatus classification", () => {
  beforeEach(() => {
    recordTerminalSampleMock.mockReset();
  });

  it("promotes a confidently system failure to system_error and persists the classification", async () => {
    const { db, captured } = makeDb([{ workflowId: "wf1" }]);

    await updateExecutionStatus(db, "e1", "error", {
      error: "Workflow terminated by SIGTERM signal",
    });

    expect(captured.setData).toMatchObject({
      status: "system_error",
      error: "Workflow terminated by SIGTERM signal",
      errorType: "system",
      errorCategory: "infrastructure",
      errorCode: "P-0003",
    });
    expect(captured.setData?.completedAt).toBeInstanceOf(Date);
    expect(recordTerminalSampleMock).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        workflowId: "wf1",
        status: "system_error",
        errorType: "system",
        errorCategory: "infrastructure",
      })
    );
  });

  it("keeps status=error for a user-classified failure and writes error_type=user", async () => {
    const { db, captured } = makeDb([{ workflowId: "wf1" }]);

    await updateExecutionStatus(db, "e1", "error", {
      error: "Unresolved template reference {{@node1.output}}",
    });

    expect(captured.setData).toMatchObject({
      status: "error",
      errorType: "user",
      errorCategory: "configuration",
      errorCode: null,
    });
  });

  it("writes a default classification (error_type=system) for an unmatched message without promoting", async () => {
    const { db, captured } = makeDb([{ workflowId: "wf1" }]);

    await updateExecutionStatus(db, "e1", "error", {
      error: "totally unrecognized boom",
    });

    expect(captured.setData).toMatchObject({
      status: "error",
      errorType: "system",
      errorCategory: "workflow_engine",
      errorCode: "C-0001",
    });
  });

  it("does not emit a terminal sample when the guarded update matched no row", async () => {
    const { db } = makeDb([]);

    await updateExecutionStatus(db, "e1", "error", { error: "boom" });

    expect(recordTerminalSampleMock).not.toHaveBeenCalled();
  });

  it("does not classify or set error columns for a non-error status", async () => {
    const { db, captured } = makeDb([{ workflowId: "wf1" }]);

    await updateExecutionStatus(db, "e1", "success", { output: { ok: true } });

    expect(captured.setData?.status).toBe("success");
    expect(captured.setData).not.toHaveProperty("errorType");
    expect(captured.setData).not.toHaveProperty("errorCategory");
    expect(captured.setData).not.toHaveProperty("errorCode");
    expect(recordTerminalSampleMock).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ status: "success" })
    );
  });
});

describe("updateExecutionStatus backstop guard", () => {
  // Engine outcomes the backstop's success/error write must not overwrite.
  it("never reopens an unconfirmed, not landed, skipped or finished row", async () => {
    let where: SQL | undefined;
    const builder = {
      set: () => builder,
      where: (condition: SQL) => {
        where = condition;
        return builder;
      },
      returning: () => Promise.resolve([]),
    };
    const db = {
      update: () => builder,
    } as unknown as PostgresJsDatabase<DbSchema>;

    await updateExecutionStatus(db, "e1", "success", { output: {} });

    const params = new PgDialect().sqlToQuery(where as SQL).params;
    expect(params).toEqual(
      expect.arrayContaining([
        "success",
        "error",
        "system_error",
        "skipped",
        "cancelled",
        "unconfirmed",
        "not_landed",
      ])
    );
  });
});

type ClaimRow = { id: string };
type ClaimBehavior = () => Promise<ClaimRow[]>;

/**
 * Fake of the drizzle chains the claim helpers use: the gated CAS
 * (db.update(...).set(...).where(...).returning(...)) and the point lookup in
 * classifyClaimMiss (db.select(...).from(...).where(...).limit(...)). Each
 * returning() call consumes the next queued behavior (the last one repeats),
 * so a test can fail the first attempt and resolve the retry. `missRows` is
 * what the disambiguating select returns after a zero-row CAS.
 */
function makeClaimDb(
  behaviors: ClaimBehavior[],
  missRows: ClaimRow[] = []
): { db: PostgresJsDatabase<DbSchema>; updateCalls: () => number } {
  let updateCalls = 0;
  const updateBuilder = {
    set: () => updateBuilder,
    where: () => updateBuilder,
    returning: () => {
      const behavior = behaviors[Math.min(updateCalls, behaviors.length - 1)];
      updateCalls++;
      return behavior();
    },
  };
  const db = {
    update: () => updateBuilder,
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve(missRows),
        }),
      }),
    }),
  };
  return {
    db: db as unknown as PostgresJsDatabase<DbSchema>,
    updateCalls: () => updateCalls,
  };
}

function transientDbError(code: string): Error {
  return Object.assign(new Error(`transient ${code}`), { code });
}

describe("execution-claim CAS retry", () => {
  beforeEach(() => {
    // The retry loop logs each transient miss; keep the suite output clean.
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("retries a transient DB error and then claims (pending path)", async () => {
    const { db, updateCalls } = makeClaimDb([
      () => Promise.reject(transientDbError("08006")),
      () => Promise.resolve([{ id: "e1" }]),
    ]);

    await expect(claimPendingForExecution(db, "e1", null)).resolves.toBe("claimed");
    expect(updateCalls()).toBe(2);
  });

  it("retries a transient DB error and then claims (phantom path)", async () => {
    const { db, updateCalls } = makeClaimDb([
      () => Promise.reject(transientDbError("CONNECTION_CLOSED")),
      () => Promise.resolve([{ id: "e1" }]),
    ]);

    await expect(
      claimPhantomForExecution(db, "e1", { field: 1 }, "hash", {
        claim: null,
        lowLatencySetting: null,
      })
    ).resolves.toBe("claimed");
    expect(updateCalls()).toBe(2);
  });

  it("gives up after the attempt cap on a persistent transient error and rethrows", async () => {
    const { db, updateCalls } = makeClaimDb([
      () => Promise.reject(transientDbError("ECONNRESET")),
    ]);

    await expect(claimPendingForExecution(db, "e1", null)).rejects.toMatchObject({
      code: "ECONNRESET",
    });
    expect(updateCalls()).toBe(3);
  });

  it("does not retry a non-transient error", async () => {
    const { db, updateCalls } = makeClaimDb([
      () => Promise.reject(new Error("syntax error at or near")),
    ]);

    await expect(claimPendingForExecution(db, "e1", null)).rejects.toThrow(
      "syntax error"
    );
    expect(updateCalls()).toBe(1);
  });

  it("classifies a clean zero-row CAS miss without retrying", async () => {
    const { db, updateCalls } = makeClaimDb([() => Promise.resolve([])], []);

    await expect(claimPendingForExecution(db, "e1", null)).resolves.toBe("not_found");
    expect(updateCalls()).toBe(1);
  });
});

describe("discardPhantomRow", () => {
  const discard = {
    reason: "disabled" as const,
    error: "Execution skipped: workflow is not executable (disabled).",
  };

  beforeEach(() => {
    recordSkippedSampleMock.mockReset();
  });

  // The row is resolved, not deleted: a delete would release its dispatch key
  // and let a later dispatcher create a second row for the same occurrence.
  it("resolves the row to a non-billable skipped state with the reason", async () => {
    const { db, captured } = makeDb([{ workflowId: "wf1" }]);

    await discardPhantomRow(db, "e1", discard);

    expect(captured.setData).toMatchObject({
      status: "skipped",
      billable: false,
      error: discard.error,
      errorCategory: "configuration",
      errorType: "user",
      output: { refusals: 1 },
    });
    expect(captured.setData?.completedAt).toBeInstanceOf(Date);
    expect(recordSkippedSampleMock).toHaveBeenCalledWith(db, {
      workflowId: "wf1",
      reason: "disabled",
    });
  });

  it("does not count a skip when the row already advanced past phantom/pending", async () => {
    const { db, captured } = makeDb([]);

    await discardPhantomRow(db, "e1", discard);

    expect(captured.setData?.status).toBe("skipped");
    expect(recordSkippedSampleMock).not.toHaveBeenCalled();
  });

  // A stale Pyth signal is skipped but is not a refusal, so it has no category.
  it("skips an invalid upstream signal without a refusal category", async () => {
    const { db, captured } = makeDb([{ workflowId: "wf1" }]);

    await discardPhantomRow(db, "e1", {
      reason: "upstream_invalid",
      error: "Pyth signal expired before execution started.",
    });

    expect(captured.setData).toMatchObject({ status: "skipped", billable: false });
    expect(captured.setData?.errorCategory).toBeUndefined();
    expect(captured.setData?.output).toBeUndefined();
    expect(recordSkippedSampleMock).toHaveBeenCalledWith(db, {
      workflowId: "wf1",
      reason: "upstream_invalid",
    });
  });

  it("is a no-op for an id-less message", async () => {
    const { db, captured } = makeDb([{ workflowId: "wf1" }]);

    await discardPhantomRow(db, undefined, discard);

    expect(captured.setData).toBeNull();
    expect(recordSkippedSampleMock).not.toHaveBeenCalled();
  });
});
