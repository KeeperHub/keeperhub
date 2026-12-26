import { existsSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { start } = vi.hoisted(() => ({ start: vi.fn() }));

vi.mock("workflow/runtime", () => ({ getWorld: () => ({ start }) }));
vi.mock("@/lib/logger", () => ({}));
vi.mock("@sentry/nextjs", () => ({}));
vi.mock("@/lib/web3/bundles/rollout", () => ({ reportBundleSetup: vi.fn() }));
vi.mock("@/lib/mcp/rate-limit", () => ({
  startRateLimitCleanupInterval: vi.fn(),
  warmRateLimitRedis: vi.fn(),
}));
vi.mock("@/lib/rpc/engine/usage-store", () => ({
  startRpcUsageFlusher: vi.fn(),
}));

import { register } from "@/instrumentation";

beforeEach(() => {
  const env = {
    NEXT_RUNTIME: "nodejs",
    NODE_ENV: "production",
    WORKFLOW_TARGET_WORLD: "@workflow/world-postgres",
    WORKFLOW_SIGNED_WORLD_INNER: "",
    WORKFLOW_POSTGRES_URL: "",
    DATABASE_URL: "",
    METRICS_COLLECTOR: "",
    BETTER_AUTH_SECRET: "test",
    OAUTH_JWT_SECRET: "test",
    MCP_SESSION_SECRET: "test",
  };
  for (const [name, value] of Object.entries(env)) {
    vi.stubEnv(name, value);
  }
  // register() installs process-wide handlers.
  vi.spyOn(process, "on").mockReturnValue(process);
  start.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const SIGNED_WORLD = "./lib/workflow/signed-world.mjs";

function worlds(): (string | undefined)[] {
  return [
    process.env.WORKFLOW_TARGET_WORLD,
    process.env.WORKFLOW_SIGNED_WORLD_INNER,
  ];
}

it("starts the signed world where the deployment names it", async () => {
  vi.stubEnv("WORKFLOW_TARGET_WORLD", SIGNED_WORLD);
  await register();
  expect(start).toHaveBeenCalledOnce();
  expect(worlds()).toEqual([SIGNED_WORLD, ""]);
  expect(existsSync(SIGNED_WORLD)).toBe(true);
});

it("signs the Postgres world of a deployment with the old setting", async () => {
  let atStart: (string | undefined)[] = [];
  start.mockImplementation(() => {
    atStart = worlds();
  });
  await register();
  expect(atStart).toEqual([SIGNED_WORLD, "@workflow/world-postgres"]);
});

it("signs the default local world, which it does not start", async () => {
  vi.stubEnv("WORKFLOW_TARGET_WORLD", "");
  await register();
  expect(worlds()).toEqual([SIGNED_WORLD, "local"]);
  expect(start).not.toHaveBeenCalled();
});

it("does not start with a world it cannot sign", async () => {
  vi.stubEnv("WORKFLOW_TARGET_WORLD", "lib/workflow/signed-world.mjs");
  await expect(register()).rejects.toThrow("is not supported");
});

it("says at startup that jobs without a valid signature are accepted", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const said = () =>
    log.mock.calls.flat().join().includes("without a valid signature");
  await register();
  expect(said()).toBe(false);
  vi.stubEnv("WORKFLOW_UNSIGNED_DELIVERIES", "log");
  await register();
  expect(said()).toBe(true);
});
