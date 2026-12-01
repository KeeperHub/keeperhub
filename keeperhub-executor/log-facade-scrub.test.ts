import { afterAll, describe, expect, it, vi } from "vitest";

// A legacy signed transfer (RLP list of 95 bytes), as ethers prints it.
const SIGNED_TX_BODY = `f85f800182520894${"11".repeat(20)}80801ba0${"22".repeat(32)}a0${"33".repeat(32)}`;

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

describe("executor log facade scrub", () => {
  it("keeps signed transactions out of the emitted line", async () => {
    const lines: string[] = [];
    // The facade binds the console it finds at import, so stub it first.
    console.error = (line: string) => {
      lines.push(line);
    };
    vi.resetModules();
    await import("./log-facade");

    const error = Object.assign(
      new Error(`insufficient funds (transaction="0x${SIGNED_TX_BODY}")`),
      { transaction: `0x${SIGNED_TX_BODY}` }
    );
    console.error("[Send] refused", error, { params: [`0x${SIGNED_TX_BODY}`] });

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(SIGNED_TX_BODY);
    expect(lines[0]).toContain("[REDACTED-SIGNED-TX]");
    expect(lines[0]).toContain("insufficient funds");
  });

  it("scrubs a line from lib/log/core written through the facade", async () => {
    const lines: string[] = [];
    console.error = (line: string) => {
      lines.push(line);
    };
    vi.resetModules();
    await import("./log-facade");
    // Loaded after the facade, as in the executor: core binds the facade.
    const { emitLogLine } = await import("../lib/log/core");

    emitLogLine("error", { msg: "[Test] refused", tx: `0x${SIGNED_TX_BODY}` });

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(SIGNED_TX_BODY);
    expect(lines[0]).toContain("[REDACTED-SIGNED-TX]");
  });
});
