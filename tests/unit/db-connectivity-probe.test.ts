import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { dbProbeMetrics, poolQuery, directClient, postgresFactory, logging } =
  vi.hoisted(() => {
    const directClientMock = {
      query: vi.fn(),
      end: vi.fn(),
    };
    return {
      dbProbeMetrics: {
        up: { set: vi.fn() },
        latency: { observe: vi.fn() },
        failures: { inc: vi.fn() },
        lastSuccess: { set: vi.fn() },
      },
      poolQuery: vi.fn(),
      directClient: directClientMock,
      postgresFactory: vi.fn(() =>
        Object.assign(
          (..._args: unknown[]): unknown => directClientMock.query(),
          { end: directClientMock.end }
        )
      ),
      logging: {
        logInfo: vi.fn(),
        logSystemError: vi.fn(),
        ErrorCategory: { DATABASE: "database" },
      },
    };
  });

vi.mock("@/lib/metrics/collectors/prometheus", () => ({ dbProbeMetrics }));
vi.mock("@/lib/db", () => ({
  queryClient: (..._args: unknown[]): unknown => poolQuery(),
}));
vi.mock("@/lib/db/connection-utils", () => ({
  getDatabaseUrl: (): string => "postgres://probe-test/db",
}));
vi.mock("postgres", () => ({ default: postgresFactory }));
vi.mock("@/lib/logging", () => logging);

import {
  classifyDbProbeError,
  probePath,
  runDbProbe,
} from "@/lib/metrics/db-connectivity-probe";

type CancellableQuery = Promise<unknown> & { cancel: ReturnType<typeof vi.fn> };

function resolvedQuery(): CancellableQuery {
  return Object.assign(Promise.resolve([{ "?column?": 1 }]), {
    cancel: vi.fn(),
  });
}

function hangingQuery(): CancellableQuery {
  return Object.assign(new Promise<unknown>(() => undefined), {
    cancel: vi.fn(),
  });
}

function rejectedQuery(code: string): CancellableQuery {
  const query = Object.assign(
    Promise.reject(Object.assign(new Error(code), { code })),
    { cancel: vi.fn() }
  );
  query.catch(() => undefined);
  return query;
}

async function recoverPath(path: "pool" | "direct"): Promise<void> {
  poolQuery.mockReturnValue(resolvedQuery());
  directClient.query.mockReturnValue(resolvedQuery());
  await probePath(path);
}

describe("db connectivity probe", () => {
  beforeEach(async () => {
    process.env.DB_PROBE_TIMEOUT_MS = "20";
    process.env.DB_PROBE_ATTEMPTS = "1";
    directClient.end.mockResolvedValue(undefined);
    // Each test starts with both paths up, so outage logging is not latched.
    await recoverPath("pool");
    await recoverPath("direct");
    vi.clearAllMocks();
    directClient.end.mockResolvedValue(undefined);
  });

  afterEach(() => {
    Reflect.deleteProperty(process.env, "DB_PROBE_TIMEOUT_MS");
    Reflect.deleteProperty(process.env, "DB_PROBE_ATTEMPTS");
  });

  describe("classifyDbProbeError", () => {
    it("classifies the probe's own timeout", () => {
      expect(classifyDbProbeError(new Error("Timeout after 20ms"), 20)).toBe(
        "timeout"
      );
    });

    it("classifies a server statement timeout", () => {
      const error = Object.assign(new Error("canceled"), { code: "57014" });
      expect(classifyDbProbeError(error, 20)).toBe("timeout");
    });

    it("classifies connection failures", () => {
      for (const code of ["CONNECT_TIMEOUT", "ECONNREFUSED", "ENOTFOUND"]) {
        const error = Object.assign(new Error(code), { code });
        expect(classifyDbProbeError(error, 20)).toBe("connect");
      }
    });

    it("classifies a full connection limit", () => {
      const error = Object.assign(new Error("too many"), { code: "53300" });
      expect(classifyDbProbeError(error, 20)).toBe("too_many_connections");
    });

    it("falls back to error", () => {
      expect(classifyDbProbeError(new Error("boom"), 20)).toBe("error");
      expect(classifyDbProbeError("not an error", 20)).toBe("error");
    });
  });

  it("marks the pool path up on success", async () => {
    poolQuery.mockReturnValue(resolvedQuery());

    await expect(probePath("pool")).resolves.toBe(true);

    expect(dbProbeMetrics.up.set).toHaveBeenCalledWith({ path: "pool" }, 1);
    expect(dbProbeMetrics.lastSuccess.set).toHaveBeenCalledWith(
      { path: "pool" },
      expect.any(Number)
    );
    expect(dbProbeMetrics.failures.inc).not.toHaveBeenCalled();
  });

  it("cancels a pool query that times out and marks the path down", async () => {
    const query = hangingQuery();
    poolQuery.mockReturnValue(query);

    await expect(probePath("pool")).resolves.toBe(false);

    expect(query.cancel).toHaveBeenCalledOnce();
    expect(dbProbeMetrics.failures.inc).toHaveBeenCalledWith({
      path: "pool",
      reason: "timeout",
    });
    expect(dbProbeMetrics.up.set).toHaveBeenCalledWith({ path: "pool" }, 0);
  });

  it("retries before giving up", async () => {
    process.env.DB_PROBE_ATTEMPTS = "2";
    poolQuery
      .mockReturnValueOnce(hangingQuery())
      .mockReturnValueOnce(resolvedQuery());

    await expect(probePath("pool")).resolves.toBe(true);

    expect(poolQuery).toHaveBeenCalledTimes(2);
    expect(dbProbeMetrics.failures.inc).toHaveBeenCalledOnce();
    expect(dbProbeMetrics.up.set).toHaveBeenCalledWith({ path: "pool" }, 1);
    expect(logging.logSystemError).not.toHaveBeenCalled();
  });

  it("logs once per outage and once on recovery", async () => {
    poolQuery.mockReturnValue(hangingQuery());

    await probePath("pool");
    await probePath("pool");

    expect(logging.logSystemError).toHaveBeenCalledOnce();
    expect(logging.logSystemError).toHaveBeenCalledWith(
      "database",
      "[DB Probe] Database unreachable",
      expect.any(Error),
      expect.objectContaining({ path: "pool", reason: "timeout" })
    );

    poolQuery.mockReturnValue(resolvedQuery());
    await probePath("pool");

    expect(logging.logInfo).toHaveBeenCalledWith(
      "[DB Probe] Database reachable again",
      expect.objectContaining({ path: "pool" })
    );
  });

  it("closes the direct connection on success and on failure", async () => {
    directClient.query.mockReturnValue(resolvedQuery());
    await expect(probePath("direct")).resolves.toBe(true);
    expect(directClient.end).toHaveBeenCalledTimes(1);

    directClient.query.mockReturnValue(rejectedQuery("ECONNREFUSED"));
    await expect(probePath("direct")).resolves.toBe(false);
    expect(directClient.end).toHaveBeenCalledTimes(2);
    expect(dbProbeMetrics.failures.inc).toHaveBeenCalledWith({
      path: "direct",
      reason: "connect",
    });
  });

  it("opens the direct connection with the probe name and a bounded connect", async () => {
    directClient.query.mockReturnValue(resolvedQuery());

    await probePath("direct");

    expect(postgresFactory).toHaveBeenCalledWith(
      "postgres://probe-test/db",
      expect.objectContaining({
        max: 1,
        connect_timeout: 1,
        connection: expect.objectContaining({
          application_name: "keeperhub-db-probe",
        }),
      })
    );
  });

  it("probes both paths and skips a run while one is in flight", async () => {
    const query = hangingQuery();
    poolQuery.mockReturnValue(query);
    directClient.query.mockReturnValue(resolvedQuery());

    const first = runDbProbe();
    const second = runDbProbe();
    await Promise.all([first, second]);

    expect(poolQuery).toHaveBeenCalledOnce();
    expect(postgresFactory).toHaveBeenCalledOnce();
  });
});
