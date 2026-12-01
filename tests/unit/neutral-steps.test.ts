// Which steps make a paused or switch-off run billed: those that act or cost; reads, logic and data do not.
// No registry mock: protocol reads come from the generated step registry, as in every process.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { getActionEgress } from "@/lib/features";
import { PLUGIN_STEP_IMPORTERS } from "@/lib/step-registry";
import {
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
    "cowswap/get-quote",
    "clerk/get-user",
    // A protocol read, by the step registry.
    "aave-v3/get-user-account-data",
    // A legacy safe-wallet read, mapped to the safe protocol.
    "safe-wallet/get-owners",
  ])("%s neither acts nor costs", (nodeType) => {
    expect(stepActsOrCosts(nodeType, false)).toBe(false);
  });

  it.each([
    "Condition",
    "For Each",
    "Collect",
    "State Get",
    "math/aggregate",
    "data/filter",
  ])(
    "%s stays neutral when the user has an RPC URL of their own",
    (nodeType) => {
      expect(stepActsOrCosts(nodeType, true)).toBe(false);
    }
  );

  it.each([
    "web3/read-contract",
    "Read Contract",
    "web3/check-balance",
    "cowswap/get-quote",
    "aave-v3/get-user-account-data",
  ])(
    "%s counts when the user has an RPC URL of their own: it may have gone to their server",
    (nodeType) => {
      expect(stepActsOrCosts(nodeType, true)).toBe(true);
    }
  );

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
    // A GET to any origin and path the user picks: an HTTP request to their own server.
    "lucid/discover-agent",
    // A GET to the instance or signal URL the user's connection sets.
    "blockscout/get-address-balance",
    "blockscout/get-address-info",
    "blockscout/get-address-counters",
    "blockscout/get-transaction",
    "blockscout/get-token-info",
    "predge/read-signal",
    // A POST to the JSON-RPC URL the user's EVM Chain connection sets.
    "evm-chain/chain-info",
    "evm-chain/eth-balance",
    "evm-chain/erc20-balance",
    "evm-chain/gas-price",
    // A SELECT can call a function with side effects (net.http_post, dblink_exec, pg_notify).
    "Database Query",
    "",
  ])("%s acts or costs", (nodeType) => {
    expect(stepActsOrCosts(nodeType, false)).toBe(true);
    expect(stepActsOrCosts(nodeType, true)).toBe(true);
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
        expect(stepActsOrCosts(id, false), id).toBe(action.type !== "read");
        expect(stepActsOrCosts(id, true), id).toBe(true);
        reads += action.type === "read" ? 1 : 0;
      }
    }
    expect(reads).toBeGreaterThan(100);
  });
});

describe("the neutral list", () => {
  it("names no action that can reach a host the user chooses: every enabled one is fixed-host or none", () => {
    const reachesUser = [...NEUTRAL_PLUGIN_ACTIONS].filter((id) => {
      const egress = getActionEgress(id);
      // Actions of plugins the allowlist does not enable are not registered ("unknown").
      return (
        egress !== "unknown" && egress !== "fixed-host" && egress !== "none"
      );
    });
    expect(reachesUser).toEqual([]);
  });

  it("counts every enabled action that can reach a host the user chooses", async () => {
    const { getAllActions } = await import("@/plugins/registry");
    // An empty registry would pass the sweep: the plugins must be loaded.
    expect(getAllActions().length).toBeGreaterThan(100);
    const free = getAllActions()
      .filter((action) => getActionEgress(action.id) === "user-destination")
      .filter((action) => !stepActsOrCosts(action.id, false))
      .map((action) => action.id);
    expect(free).toEqual([]);
  });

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
