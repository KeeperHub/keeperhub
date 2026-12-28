import "server-only";

import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { isStatementTimeout } from "@/lib/db/errors";
import { ErrorCategory, logSystemWarn } from "@/lib/logging";

const TIME_LIMIT_MS = 5000;

type Client = Pick<typeof db, "select" | "execute">;

/** Runs one query. */
export type QueryRunner = <T>(
  query: (client: Client) => PromiseLike<T>
) => Promise<T>;

/** With only the connection pool's own timeout. */
export const untimed: QueryRunner = async (query) => await query(db);

class TimeLimitError extends Error {
  constructor() {
    super("This took too long. Choose a shorter range.");
    this.name = "TimeLimitError";
  }
}

/**
 * Runs `work` in one read-only transaction that stops after 5 seconds, counted
 * over all its queries. They run one after the other, also under Promise.all.
 * `work` must send every query through `run`: one on `db` would take a second
 * connection while holding the first, and enough requests would block the pool.
 */
export async function withTimeLimit<T>(
  name: string,
  work: (run: QueryRunner) => Promise<T>,
  limitMs: number = TIME_LIMIT_MS
): Promise<T> {
  try {
    return await db.transaction(
      (tx) => {
        const end = performance.now() + limitMs;
        let last: Promise<unknown> = Promise.resolve();
        // After an error nothing more may run: the connection goes back to the pool.
        const run: QueryRunner = (query) => {
          const next = last.then(async () => {
            const left = Math.floor(end - performance.now());
            if (left < 1) {
              throw new TimeLimitError();
            }
            await tx.execute(
              sql`SELECT set_config('statement_timeout', ${String(left)}, true)`
            );
            return await query(tx);
          });
          last = next;
          return next;
        };
        return work(run);
      },
      { accessMode: "read only" }
    );
  } catch (error) {
    if (!(error instanceof TimeLimitError || isStatementTimeout(error))) {
      throw error;
    }
    logSystemWarn(
      ErrorCategory.DATABASE,
      `[Analytics] ${name} stopped at its time limit`,
      error
    );
    throw new TimeLimitError();
  }
}

/** The answer for a request that ran out of time, already logged; null for any other error. */
export function timeLimitResponse(error: unknown): Response | null {
  return error instanceof TimeLimitError
    ? NextResponse.json({ error: error.message }, { status: 503 })
    : null;
}
