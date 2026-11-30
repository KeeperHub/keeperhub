// Which steps make a paused or switch-off run billed: those that act or cost; reads, logic and data do not.
// No registry mock: protocol reads come from the generated step registry, as in every process.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { PLUGIN_STEP_IMPORTERS } from "@/lib/step-registry";
import {
  isReadOnlyQuery,
  NEUTRAL_PLUGIN_ACTIONS,
  stepActsOrCosts,
} from "@/lib/workflow/neutral-steps";

const ALLOWLIST = (
  JSON.parse(
    readFileSync(
      path.join(process.cwd(), "plugins/plugin-allowlist.json"),
      "utf8"
    )
  ) as { plugins: string[] }
).plugins;

/** The action slugs a plugin's index declares. */
function pluginSlugs(plugin: string): string[] {
  const text = readFileSync(
    path.join(process.cwd(), `plugins/${plugin}/index.ts`),
    "utf8"
  );
  return [...text.matchAll(/slug:\s*"([a-z0-9-]+)"/g)].map((m) => m[1]);
}

describe("stepActsOrCosts", () => {
  it.each([
    "web3/read-contract",
    "Read Contract",
    "web3/check-balance",
    "Check Balance",
    "Condition",
    "For Each",
    "Collect",
    "State Get",
    "math/aggregate",
    "data/filter",
    "evm-chain/gas-price",
    "cowswap/get-quote",
    "clerk/get-user",
    "lucid/discover-agent",
    // A protocol read, by the step registry.
    "aave-v3/get-user-account-data",
    // A legacy safe-wallet read, mapped to the safe protocol.
    "safe-wallet/get-owners",
  ])("%s neither acts nor costs", (nodeType) => {
    expect(stepActsOrCosts(nodeType)).toBe(false);
  });

  it.each([
    "web3/write-contract",
    "web3/transfer-funds",
    "web3/sign-typed-data",
    // It calls OpenAI on the platform's key.
    "web3/assess-risk",
    "aave-v3/supply",
    "cowswap/create-order",
    "discord/send-message",
    "sendgrid/send-email",
    "webhook/send-webhook",
    "HTTP Request",
    "code/run-code",
    "v0/send-message",
    "State Set",
    "Trip Circuit Breaker",
    "someplugin/new-action",
    "unknown-protocol/read-thing",
    "",
  ])("%s acts or costs", (nodeType) => {
    expect(stepActsOrCosts(nodeType)).toBe(true);
  });

  it("a Database Query counts unless it only reads", () => {
    expect(stepActsOrCosts("Database Query", "SELECT * FROM t")).toBe(false);
    expect(stepActsOrCosts("Database Query", "UPDATE t SET a = 1")).toBe(true);
    expect(stepActsOrCosts("Database Query")).toBe(true);
  });
});

describe("isReadOnlyQuery", () => {
  it.each([
    "SELECT * FROM t",
    "  select 1;",
    "SHOW search_path",
    "SHOW all",
    "SELECT a FROM t WHERE b = 'x' ;\n",
  ])("%s reads only", (query) => {
    expect(isReadOnlyQuery(query)).toBe(true);
  });

  it.each([
    "select 1; insert into t values (1)",
    "select 1; delete from t",
    "SELECT 1 -- note",
    "SELECT 1 /* note */",
    "SELECT 1 /* */; DELETE FROM t",
    "explain analyze insert into t values (1)",
    "EXPLAIN (ANALYZE) DELETE FROM t",
    "select 3 into t2",
    // Postgres 14 and older read a number glued to INTO or FOR as two tokens.
    "select 1into t2",
    "select 1.5into t2",
    "select 0x1into t2",
    "select * from t limit 1for update",
    "SELECT * FROM t FOR UPDATE",
    "SELECT * FROM t FOR NO KEY UPDATE",
    "select * from t for share",
    "WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x",
    "UPDATE t SET a = 1",
    "",
    // Any comment is billed: a quote, dollar quote, \r or nested comment can hide a statement from a regex.
    "-- note\nSELECT 1 /* trailing */ ;",
    "select '--'; delete from t",
    "select '/*'; delete from t; select '*/'",
    "select $$/*$$; delete from t; select $$*/$$",
    "select $a$--$a$; delete from t",
    "select E'\\'--'; delete from t",
    'select "--" from (select 1 as "--") s; delete from t',
    "select 1 --x\r; delete from t",
    "/* /* */ select 1 */ delete from t",
    "/* /* */ select 1 */ with d as (delete from t returning 1) select 1",
    "select * from t for/**/update",
    // ANALYSE is Postgres's other spelling.
    "explain analyse delete from t",
    "explain (analyse) delete from t",
    "explain (analyse on, format json) update t set x = 9",
    // EXPLAIN is never a read: a U& identifier can spell ANALYZE without the word.
    "EXPLAIN SELECT 1",
    'EXPLAIN (U&"\\0061nalyze") DELETE FROM t',
    'EXPLAIN (U&"\\0061nalyze" true, format json) UPDATE t SET x = 9',
    // Any U& text is billed, a SELECT included.
    'select u&"\\0061" from t',
  ])("%s is not a read", (query) => {
    expect(isReadOnlyQuery(query)).toBe(false);
  });
});

describe("every protocol action", () => {
  it("counts when it writes and is neutral when it reads", async () => {
    await import("@/protocols");
    const { getRegisteredProtocols } = await import("@/lib/protocol-registry");
    let reads = 0;
    for (const protocol of getRegisteredProtocols()) {
      for (const action of protocol.actions) {
        const id = `${protocol.slug}/${action.slug}`;
        expect(stepActsOrCosts(id), id).toBe(action.type !== "read");
        reads += action.type === "read" ? 1 : 0;
      }
    }
    expect(reads).toBeGreaterThan(100);
  });
});

describe("the neutral list", () => {
  it("names only actions the step registry runs, or of plugins it does not enable", () => {
    for (const id of NEUTRAL_PLUGIN_ACTIONS) {
      const [plugin, slug] = id.split("/");
      if (ALLOWLIST.includes(plugin)) {
        expect(PLUGIN_STEP_IMPORTERS[id], id).toBeDefined();
      } else {
        expect(pluginSlugs(plugin), id).toContain(slug);
      }
    }
  });

  it("no plugin action of a protocol's namespace that acts is routed as that protocol's read", () => {
    for (const plugin of ["cowswap", "safe", "hyperliquid", "robinhood"]) {
      for (const slug of pluginSlugs(plugin)) {
        const id = `${plugin}/${slug}`;
        if (!NEUTRAL_PLUGIN_ACTIONS.has(id)) {
          expect(PLUGIN_STEP_IMPORTERS[id]?.stepFunction, id).not.toBe(
            "protocolReadStep"
          );
        }
      }
    }
  });
});
