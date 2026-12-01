// The free-run rule (paused by KeeperHub, or let through by the skip_if_running switch), as an oracle
// over every combination of the run's end and what its logs say.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const h = vi.hoisted(() => ({
  gasOrHash: false,
  // The other succeeded steps: their node types (a Database Query's SQL too, which the rule must ignore).
  steps: [] as {
    nodeType: string;
    query?: string;
    status?: string;
    error?: string;
  }[],
  // A pending_transactions row of this run.
  sent: false,
  marked: false as boolean | null,
  // The run's user set an RPC URL of their own; null: the read answered nothing.
  ownRpc: false as boolean | null,
  fails: false,
  warns: [] as unknown[][],
}));

// Each read answers by the fields it selects.
vi.mock("@/lib/db", () => ({
  db: {
    select: (fields: Record<string, unknown>) => ({
      from: () => ({
        where: () => {
          if (h.fails) {
            return Promise.reject(new Error("db down"));
          }
          if ("nonce" in fields) {
            return { limit: async () => (h.sent ? [{ nonce: 7 }] : []) };
          }
          if ("marked" in fields) {
            return Promise.resolve([{ marked: h.marked, ownRpc: h.ownRpc }]);
          }
          return Promise.resolve(
            "nodeType" in fields ? h.steps : [{ gasOrHash: h.gasOrHash }]
          );
        },
      }),
    }),
  },
}));
vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logSystemWarn: (...args: unknown[]) => {
    h.warns.push(args);
  },
}));

import { RUN_OUTCOME_REASON } from "@/lib/workflow/executor/run-outcome-keys";
import { freeRunBilling } from "@/lib/workflow/switch-off-billing";

const BUSY =
  "Wallet is busy: 0xabc already has 3 runs or writes waiting to send on chain 1 while a bundle step holds it, so nothing was sent.";

const ENDS = {
  paused: {
    status: "skipped",
    code: "bundle-paused" as const,
    error: RUN_OUTCOME_REASON.paused,
  },
  inFlight: {
    status: "skipped",
    code: null,
    error: RUN_OUTCOME_REASON.skipped,
  },
  inFlightCopy: {
    status: "skipped",
    code: null,
    error: RUN_OUTCOME_REASON.skippedPublicCopy,
  },
  busy: { status: "error", code: null, error: BUSY },
  // Not the classifier's Wallet is busy: a message that only mentions it.
  quotedBusy: {
    status: "error",
    code: null,
    error: `Step failed: ${BUSY}`,
  },
  waiting: {
    status: "skipped",
    code: "bundle-waiting" as const,
    error: RUN_OUTCOME_REASON.waiting,
  },
  unread: {
    status: "skipped",
    code: "bundle-switch-unread" as const,
    error: RUN_OUTCOME_REASON.switchUnread,
  },
  reverted: { status: "error", code: null, error: "execution reverted" },
  success: { status: "success", code: null, error: null },
};

// The free kind each end can have; the rest are never free.
const KIND_OF: Record<string, "paused" | "switch-off" | undefined> = {
  paused: "paused",
  inFlight: "switch-off",
  inFlightCopy: "switch-off",
  busy: "switch-off",
};

const STEP_SETS: Record<
  string,
  { nodeType: string; query?: string; status?: string; error?: string }[]
> = {
  none: [],
  logic: [{ nodeType: "Condition" }, { nodeType: "math/aggregate" }],
  // Reads count only when they may have gone to the user's own RPC URL.
  reads: [
    { nodeType: "web3/read-contract" },
    { nodeType: "Condition" },
    { nodeType: "math/aggregate" },
  ],
  message: [{ nodeType: "Condition" }, { nodeType: "discord/send-message" }],
  http: [{ nodeType: "HTTP Request" }],
  // Any Database Query, a plain SELECT included: it can call a function with side effects.
  dbQuery: [
    {
      nodeType: "Database Query",
      query: "SELECT net.http_post('https://example.com/hook')",
    },
  ],
  // Each a request to a URL the user's connection or step sets.
  blockscout: [{ nodeType: "blockscout/get-address-info" }],
  predge: [{ nodeType: "predge/read-signal" }],
  evmChain: [{ nodeType: "evm-chain/gas-price" }],
  lucid: [{ nodeType: "lucid/discover-agent" }],
  unknown: [{ nodeType: "someplugin/new-action" }],
  // A step that acted can fail after it (continue on error): still billed.
  aiFailed: [
    { nodeType: "web3/assess-risk", status: "error", error: "model timeout" },
  ],
  // The busy refusal is the run's own free end.
  busyStep: [{ nodeType: "web3/write-contract", status: "error", error: BUSY }],
};
const ACTS = new Set([
  "message",
  "http",
  "dbQuery",
  "blockscout",
  "predge",
  "evmChain",
  "lucid",
  "unknown",
  "aiFailed",
]);

beforeEach(() => {
  h.gasOrHash = false;
  h.steps = [];
  h.sent = false;
  h.marked = false;
  h.ownRpc = false;
  h.fails = false;
  h.warns = [];
});

describe("freeRunBilling", () => {
  it("is free exactly when the rule says so (every combination)", async () => {
    for (const [name, end] of Object.entries(ENDS)) {
      for (const hashes of [[], [{ hash: "0xab" }]]) {
        for (const gas of [null, "0", "21000"]) {
          for (const factsKnown of [true, false]) {
            for (const gasOrHash of [false, true]) {
              for (const sent of [false, true]) {
                for (const steps of Object.keys(STEP_SETS)) {
                  for (const [marked, ownRpc] of [
                    [false, false],
                    [true, false],
                    [null, false],
                    [true, true],
                    [true, null],
                  ] as const) {
                    Object.assign(h, {
                      gasOrHash,
                      sent,
                      steps: STEP_SETS[steps],
                      marked,
                      ownRpc,
                    });
                    const kind = KIND_OF[name];
                    const free =
                      kind !== undefined &&
                      hashes.length === 0 &&
                      Number(gas ?? 0) === 0 &&
                      factsKnown &&
                      !gasOrHash &&
                      !sent &&
                      !ACTS.has(steps) &&
                      !(steps === "reads" && ownRpc !== false) &&
                      (kind === "paused" || marked === true);
                    const combo = {
                      name,
                      hashes,
                      gas,
                      factsKnown,
                      gasOrHash,
                      sent,
                      steps,
                      marked,
                      ownRpc,
                    };
                    expect(
                      {
                        ...combo,
                        billing: await freeRunBilling("run-1", {
                          ...end,
                          transactionHashes: hashes,
                          gasUsedWei: gas,
                          factsKnown,
                        }),
                      },
                      JSON.stringify(combo)
                    ).toEqual({
                      ...combo,
                      billing: free ? { billable: false } : {},
                    });
                  }
                }
              }
            }
          }
        }
      }
    }
  });

  it("bills a run whose facts cannot be read, and says so", async () => {
    h.fails = true;
    h.marked = true;
    expect(
      await freeRunBilling("run-1", {
        ...ENDS.busy,
        transactionHashes: [],
        gasUsedWei: null,
        factsKnown: true,
      })
    ).toEqual({});
    expect(h.warns).toHaveLength(1);
    expect(h.warns[0][1]).toContain("stays billed");
  });
});
