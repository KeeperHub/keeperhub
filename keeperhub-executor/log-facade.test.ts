import { afterAll, describe, expect, it, vi } from "vitest";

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

// The facade binds the console it finds at import, so stub it first.
async function loadFacade(): Promise<string[]> {
  const lines: string[] = [];
  console.error = (line: string) => {
    lines.push(line);
  };
  vi.resetModules();
  await import("./log-facade");
  return lines;
}

describe("executor log facade", () => {
  it("passes a structured line from lib/log/core through as one JSON object", async () => {
    const lines = await loadFacade();
    // Loaded after the facade, as in the executor: core binds the facade.
    const { emitLogLine } = await import("../lib/log/core");

    emitLogLine("error", { msg: "[Test] refused", error_context: "Test" });

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] as string) as Record<string, unknown>;
    expect(parsed.msg).toBe("[Test] refused");
    expect(parsed.error_context).toBe("Test");
    expect(parsed.level).toBe("error");
  });

  it("passes a metrics event line through as one JSON object", async () => {
    const lines = await loadFacade();
    const line = '{"timestamp":"2026-01-01T00:00:00.000Z","metric":"m","value":1}';

    console.error(line);

    expect(lines).toEqual([line]);
  });

  it("wraps a structured-looking string that holds a line break", async () => {
    const lines = await loadFacade();
    const forged = '{"level":"info"}\n{"level":"error","workflowId":"victim"}';

    console.error(forged);

    // One wrapped line: the break is escaped inside msg, not a second line.
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("\n");
    const parsed = JSON.parse(lines[0] as string) as Record<string, unknown>;
    expect(parsed.msg).toBe(forged);
    expect(parsed.workflowId).toBeUndefined();
  });

  it("wraps a string that only looks like a structured line", async () => {
    const lines = await loadFacade();
    const texts = ['{"level":"x" not json}', '{"level":"error"}junk}'];

    for (const text of texts) {
      console.error(text);
    }

    expect(lines).toHaveLength(2);
    for (const [i, text] of texts.entries()) {
      const parsed = JSON.parse(lines[i] as string) as Record<string, unknown>;
      expect(parsed.level).toBe("error");
      expect(parsed.msg).toBe(text);
    }
  });

  it("wraps a structured line passed with other arguments", async () => {
    const lines = await loadFacade();

    console.error('{"level":"info","msg":"x"}', "extra");

    const parsed = JSON.parse(lines[0] as string) as Record<string, unknown>;
    expect(parsed.level).toBe("error");
    expect(parsed.msg).toBe('{"level":"info","msg":"x"} extra');
  });
});
