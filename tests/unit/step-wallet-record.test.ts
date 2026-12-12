import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A signing step's wallet is noted by the signer and saved on its log row.

vi.mock("server-only", () => ({}));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { WORKFLOW_ENGINE: "workflow_engine" },
  logSystemError: vi.fn(),
}));
vi.mock("@/lib/metrics/instrumentation/workflow", () => ({
  recordStepMetrics: vi.fn(),
}));
vi.mock("@/lib/workflow/executor/step-claim", () => ({
  acquireStepClaim: vi.fn(() => Promise.resolve({ outcome: "run" })),
  releaseStepClaim: vi.fn(() => Promise.resolve()),
  stepClaimScope: vi.fn((scope: unknown) => scope),
}));
vi.mock("@/lib/workflow/executor/logging", () => ({
  incrementCompletedSteps: vi.fn(),
  logStepCompleteDb: vi.fn(),
  logStepStartDb: vi.fn(),
  logWorkflowCompleteDb: vi.fn(),
  updateCurrentStep: vi.fn(),
}));

import { WALLET_SOURCE } from "@/lib/org-wallets/constants";
import {
  linkStepContext,
  noteStepWallet,
} from "@/lib/org-wallets/step-wallet-record";
import type { SigningWallet } from "@/lib/org-wallets/types";
import {
  logStepCompleteDb,
  logStepStartDb,
} from "@/lib/workflow/executor/logging";
import {
  type StepContext,
  withStepLogging,
} from "@/lib/workflow/executor/step-handler";

const OWN: SigningWallet = {
  id: "w-own",
  address: "0x1111111111111111111111111111111111111111",
  turnkeySubOrgId: "sub-1",
  isPrimary: false,
  source: WALLET_SOURCE.WORKFLOW,
  fallbackWalletId: "w-back",
};
const BACKUP: SigningWallet = {
  ...OWN,
  id: "w-back",
  address: "0x2222222222222222222222222222222222222222",
  source: WALLET_SOURCE.FALLBACK,
};

function stepContext(): StepContext {
  return {
    executionId: "exec-1",
    nodeId: "node-1",
    nodeName: "Pay",
    nodeType: "web3/transfer-funds",
  };
}

function saved(): unknown {
  return vi.mocked(logStepCompleteDb).mock.calls.at(-1)?.[0].signingWallet;
}

describe("step signing wallet record", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(logStepStartDb).mockResolvedValue({
      logId: "log-1",
      startTime: Date.now(),
    });
  });

  it("saves the last wallet the step chose, with its source", async () => {
    const context = stepContext();
    await withStepLogging({ _context: context }, () => {
      noteStepWallet(context, OWN);
      noteStepWallet(context, BACKUP);
      return Promise.resolve({ success: true });
    });
    expect(saved()).toEqual({
      walletId: "w-back",
      address: BACKUP.address,
      source: "fallback",
    });
  });

  it("saves it on a failed or thrown step too, and nothing on a step that never signs", async () => {
    const context = stepContext();
    await withStepLogging({ _context: context }, () => {
      noteStepWallet(context, OWN);
      return Promise.resolve({ success: false, error: "Insufficient" });
    });
    expect(saved()).toMatchObject({ walletId: "w-own", source: "workflow" });

    await expect(
      withStepLogging({ _context: context }, () => {
        noteStepWallet(context, { ...OWN, source: WALLET_SOURCE.PRIMARY });
        return Promise.reject(new Error("boom"));
      })
    ).rejects.toThrow("boom");
    expect(saved()).toMatchObject({ source: "primary" });

    // A retry of the same step starts empty.
    await withStepLogging({ _context: context }, () =>
      Promise.resolve({ success: true })
    );
    expect(saved()).toBeNull();
  });

  it("keeps it on the error row when the step ran and handling its output then threw", async () => {
    const context = stepContext();
    // Reading the error to redact it throws, after the step has run.
    await withStepLogging({ _context: context }, () => {
      noteStepWallet(context, OWN);
      return Promise.resolve({
        success: false,
        get error(): string {
          throw new Error("unreadable");
        },
      });
    }).catch(() => undefined);
    expect(vi.mocked(logStepCompleteDb).mock.calls.at(-1)?.[0].status).toBe(
      "error"
    );
    expect(saved()).toMatchObject({ walletId: "w-own" });
  });

  it("records through a narrowed copy of the step's context", async () => {
    const context = stepContext();
    await withStepLogging({ _context: context }, () => {
      const narrowed = { executionId: context.executionId };
      linkStepContext(narrowed, context);
      noteStepWallet(narrowed, OWN);
      return Promise.resolve({ success: true });
    });
    expect(saved()).toMatchObject({ walletId: "w-own" });
  });
});

describe("signing steps", () => {
  it("look up their wallet with the step variants, which record it", () => {
    const plain = /\b(runSigningWallet|runOwnSigningWallet)\(/;
    const offenders: string[] = [];
    for (const plugin of readdirSync("plugins", { withFileTypes: true })) {
      const steps = join("plugins", plugin.name, "steps");
      if (!plugin.isDirectory()) {
        continue;
      }
      let names: string[] = [];
      try {
        names = readdirSync(steps);
      } catch {
        continue;
      }
      for (const name of names) {
        if (plain.test(readFileSync(join(steps, name), "utf8"))) {
          offenders.push(`${steps}/${name}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
