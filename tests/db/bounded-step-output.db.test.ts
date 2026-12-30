/** What a step's output too large to send keeps, on a real Postgres. */

import "dotenv/config";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { workflowExecutionLogs } from "../../lib/db/schema";
import { boundedStepOutput } from "../../lib/workflow/bounded-jsonb";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const SKIP = !DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";

const HASH = `0x${"ab".repeat(32)}`;
const BIG = "x".repeat(1_100_000);

describe.skipIf(SKIP)("boundedStepOutput", () => {
  let client: ReturnType<typeof postgres>;

  beforeAll(async () => {
    // One connection, whose temporary table hides the real one.
    client = postgres(DATABASE_URL, { max: 1 });
    await client`CREATE TEMP TABLE workflow_execution_logs (output jsonb)`;
  });

  afterAll(async () => {
    await client?.end();
  });

  async function read(output: unknown): Promise<unknown> {
    await client`TRUNCATE pg_temp.workflow_execution_logs`;
    await client`INSERT INTO workflow_execution_logs VALUES (${JSON.stringify(output)}::text::jsonb)`;
    const [row] = await drizzle(client)
      .select({ output: boundedStepOutput(workflowExecutionLogs.output) })
      .from(workflowExecutionLogs);
    return row.output;
  }

  const marker = {
    _truncated: true,
    originalSize: expect.any(Number),
    preview: expect.any(String),
  };

  it("returns a small output as it is", async () => {
    const output = { transactionHash: HASH, chainId: 1, result: "ok" };
    expect(await read(output)).toEqual(output);
  });

  it("keeps the hash and the chain of a large one", async () => {
    const output = { transactionHash: HASH, chainId: 1, result: BIG };
    expect(await read(output)).toEqual({
      ...marker,
      transactionHash: HASH,
      chainId: 1,
    });
  });

  it.each([
    ["has neither", { result: BIG }],
    ["holds a huge value there", { transactionHash: BIG, chainId: { a: BIG } }],
    ["is a list", [BIG]],
    ["is a text", BIG],
  ])("returns only the marker when a large one %s", async (_, output) => {
    expect(await read(output)).toEqual(marker);
  });
});
