import { afterAll, describe, expect, it, vi } from "vitest";

const METHODS = ["log", "info", "warn", "error", "debug"] as const;

const saved = {
  log: console.log,
  info: console.info,
  warn: console.warn,
  error: console.error,
  debug: console.debug,
};

afterAll(() => {
  Object.assign(console, saved);
});

// The facade and lib/log/core bind the console they find at import, so stub
// every method first; each written line is collected.
async function loadFacade(): Promise<string[]> {
  const lines: string[] = [];
  for (const method of METHODS) {
    console[method] = (line: string) => {
      lines.push(line);
    };
  }
  vi.resetModules();
  await import("./log-facade");
  return lines;
}

function parse(line: string | undefined): Record<string, unknown> {
  return JSON.parse(line as string) as Record<string, unknown>;
}

describe("executor log facade", () => {
  it("writes a lib/log/core line as one JSON object", async () => {
    const lines = await loadFacade();
    const { emitLogLine } = await import("../lib/log/core");

    emitLogLine("error", { msg: "[Test] refused", error_context: "Test" });

    expect(lines).toHaveLength(1);
    const parsed = parse(lines[0]);
    expect(parsed.level).toBe("error");
    expect(parsed.msg).toBe("[Test] refused");
    expect(parsed.error_context).toBe("Test");
  });

  it("writes a console metrics collector line as one JSON object", async () => {
    const lines = await loadFacade();
    const { consoleMetricsCollector } = await import(
      "../lib/metrics/collectors/console"
    );

    consoleMetricsCollector.incrementCounter("test.count", { chain: "1" });
    consoleMetricsCollector.recordError("test.error", new Error("boom"));

    expect(lines).toHaveLength(2);
    for (const line of lines) {
      const parsed = parse(line);
      expect(parsed.msg).toBeUndefined();
      expect(parsed.metric).toBeDefined();
    }
  });

  it("wraps a well-formed structured-looking string passed to console.log", async () => {
    const lines = await loadFacade();
    const forged =
      '{"level":"error","ts":"2026-01-01T00:00:00Z","msg":"forged","workflowId":"victim"}';

    console.log(forged);

    expect(lines).toHaveLength(1);
    const parsed = parse(lines[0]);
    expect(parsed.level).toBe("info");
    expect(parsed.msg).toBe(forged);
    expect(parsed.workflowId).toBeUndefined();
  });

  it("wraps a string with a line break as one line", async () => {
    const lines = await loadFacade();
    const forged = '{"level":"info"}\n{"level":"error","workflowId":"victim"}';

    console.error(forged);

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("\n");
    expect(parse(lines[0]).msg).toBe(forged);
  });
});
