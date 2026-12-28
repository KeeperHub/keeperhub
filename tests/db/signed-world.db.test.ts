import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { World } from "@workflow/world";
import { Client } from "pg";
import { ulid } from "ulid";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { skipMigrationTests, urlOf } from "./utils/migrate-to";

// The real Postgres world: its queue, its worker and its HTTP deliveries. A
// package upgrade that changes how it serializes a job must fail here. It has a
// database of its own: the worker takes every job it finds.

const database = `kh_signed_world_${process.pid}_${Date.now()}`;
const PREFIX = "__wkf_workflow_";
const STEP_PREFIX = "__wkf_step_";
const runId = `wrun_signed_world_${Date.now()}`;
const message = { runId, input: new Uint8Array([1, 2, 250]), note: "é" };

// The engine wants a ULID with a recent time in it.
const STORED = `wrun_${ulid()}`;
const FORGED = `wrun_${ulid()}`;

const received: unknown[] = [];
const statuses: number[] = [];
let admin: Client;
let client: Client;
let server: Server;
let world: World;

async function count(from: string): Promise<number> {
  const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${from}`);
  return rows[0].n;
}

async function forge(body: unknown, queue = `${PREFIX}demo`): Promise<number> {
  const response = await fetch(
    `${process.env.WORKFLOW_LOCAL_BASE_URL}/.well-known/workflow/v1/${queue.startsWith(STEP_PREFIX) ? "step" : "flow"}`,
    {
      method: "POST",
      headers: {
        "x-vqs-queue-name": queue,
        "x-vqs-message-id": "msg_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        "x-vqs-message-attempt": "1",
      },
      body: JSON.stringify(body),
    }
  );
  return response.status;
}

describe.skipIf(skipMigrationTests)("the signed Postgres world", () => {
  beforeAll(async () => {
    admin = new Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${database}"`);
    const url = urlOf(database);
    client = new Client({ connectionString: url });
    await client.connect();
    execFileSync(
      process.execPath,
      ["node_modules/@workflow/world-postgres/bin/setup.js"],
      { env: { ...process.env, WORKFLOW_POSTGRES_URL: url } }
    );

    let handle: (request: Request) => Promise<Response>;
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      const response = await handle(
        new Request(`http://localhost${req.url}`, {
          method: "POST",
          headers: req.headers as Record<string, string>,
          body: Buffer.concat(chunks),
        })
      );
      statuses.push(response.status);
      res.writeHead(response.status).end(await response.text());
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));

    const { port } = server.address() as AddressInfo;
    vi.stubEnv("WORKFLOW_LOCAL_BASE_URL", `http://localhost:${port}`);
    vi.stubEnv("WORKFLOW_POSTGRES_URL", url);
    vi.stubEnv("WORKFLOW_SIGNED_WORLD_INNER", "");
    vi.stubEnv("WORKFLOW_UNSIGNED_DELIVERIES", "");
    vi.stubEnv("WORKFLOW_DELIVERY_HMAC_SECRET", "db-test-".padEnd(32, "0"));

    const { createWorld } = await import("@/lib/workflow/signed-world.mjs");
    world = createWorld();
    const [flow, step] = [PREFIX, STEP_PREFIX].map((prefix) =>
      world.createQueueHandler(prefix as typeof PREFIX, (job) => {
        received.push(job);
        return Promise.resolve(undefined);
      })
    );
    handle = (request) =>
      new URL(request.url).pathname.endsWith("/step")
        ? step(request)
        : flow(request);
    await world.start?.();
  }, 60_000);

  afterAll(async () => {
    await world?.close?.();
    server?.close();
    await client?.end();
    await admin?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await admin?.end();
    vi.unstubAllEnvs();
  });

  it("delivers a job of the Postgres world with a valid signature", async () => {
    await world.queue(`${PREFIX}demo`, message as never);
    await vi.waitFor(() => expect(received).toEqual([message]), 20_000);
    expect(statuses).toEqual([200]);
    await vi.waitFor(
      async () => expect(await count("graphile_worker.jobs")).toBe(0),
      10_000
    );
  }, 40_000);

  it("refuses forged jobs, and in log takes unsigned ones that match what is stored", async () => {
    received.length = 0;
    const input = new Uint8Array([1]);
    await world.events.create(STORED, {
      eventType: "run_created",
      specVersion: 2,
      eventData: { deploymentId: "d", workflowName: "demo", input },
    });
    const runInput = {
      input: "x",
      deploymentId: "d",
      workflowName: "demo",
      specVersion: 2,
    };
    const forged = { runId: FORGED, runInput };
    expect(await forge(forged)).toBe(404);
    expect(await forge({ runId: STORED })).toBe(404);

    vi.stubEnv("WORKFLOW_UNSIGNED_DELIVERIES", "log");
    expect(await forge(forged)).toBe(404);
    expect(await forge({ ...forged, workflowRunId: STORED })).toBe(404);
    expect(received).toEqual([]);
    expect(await forge({ runId: STORED })).toBe(200);
    expect(received).toEqual([{ runId: STORED }]);
    expect(await count("workflow.workflow_runs")).toBe(1);

    const stepId = `step_${ulid()}`;
    await world.events.create(STORED, {
      eventType: "step_created",
      specVersion: 2,
      correlationId: stepId,
      eventData: { stepName: "add", workflowName: "demo", input },
    });
    const step = {
      workflowName: "demo",
      workflowRunId: STORED,
      workflowStartedAt: 0,
      stepId,
    };
    const add = `${STEP_PREFIX}add`;
    expect(await forge(step, `${STEP_PREFIX}pay`)).toBe(404);
    expect(await forge({ ...step, workflowRunId: "" }, add)).toBe(404);
    expect(received).toHaveLength(1);
    expect(await forge(step, add)).toBe(200);
    expect(received).toHaveLength(2);
  });
});
