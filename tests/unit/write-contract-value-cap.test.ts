import { beforeEach, describe, expect, it, vi } from "vitest";

// writeContractStep composes withStepValueCap and applyFailOnError. A
// value-cap denial (daily cap exceeded, or a malformed ethValue caught
// during cap parsing) must always hard-fail, even with failOnError off,
// since it carries no errorClass and is not a writeContractCore result.
// applyFailOnError must run only on the actual writeContractCore result.

vi.mock("server-only", () => ({}));

vi.mock("@/lib/metrics/instrumentation/plugin", async () =>
  (await import("../mocks/step-mocks")).pluginMetricsPassthrough()
);

vi.mock("@/lib/workflow/executor/step-handler", async () =>
  (await import("../mocks/step-mocks")).stepHandlerPassthrough()
);

vi.mock("drizzle-orm", () => ({ eq: () => ({}) }));

vi.mock("@/lib/db", () => ({
  db: {
    query: {
      explorerConfigs: { findFirst: vi.fn().mockResolvedValue(undefined) },
    },
  },
}));

vi.mock("@/lib/db/schema", () => ({ explorerConfigs: { chainId: "chainId" } }));

vi.mock("@/lib/explorer", () => ({
  getAddressUrl: vi.fn(),
  getTransactionUrl: vi.fn(),
}));

vi.mock("@/lib/rpc/network-utils", () => ({
  getChainIdFromNetwork: vi.fn().mockReturnValue(1),
}));

const { mockWithStepValueCap, mockApplyFailOnError, mockWriteContractCore } =
  vi.hoisted(() => {
    const mockWithStepValueCap = vi.fn();
    const mockApplyFailOnError = vi.fn(
      (result: unknown, _failOnError: unknown) => ({
        ...(result as object),
        softened: true,
      })
    );
    const mockWriteContractCore = vi.fn();

    return {
      mockWithStepValueCap,
      mockApplyFailOnError,
      mockWriteContractCore,
    };
  });

vi.mock("@/lib/execute/value-ledger", () => ({
  withStepValueCap: (...args: unknown[]) => mockWithStepValueCap(...args),
}));

vi.mock("@/plugins/web3/steps/write-contract-core", () => ({
  writeContractCore: (input: unknown) => mockWriteContractCore(input),
  applyFailOnError: (result: unknown, failOnError: unknown) =>
    mockApplyFailOnError(result, failOnError),
}));

const recorder = vi.hoisted(() => ({
  current: undefined as
    | undefined
    | { notSent: (reason: string) => void; finish: (result: unknown) => void },
}));
vi.mock("@/lib/web3/bundles/run-recorder", () => ({
  bundleRunRecorder: () => recorder.current,
}));

import { ORG_HALTED_REASON } from "@/lib/execute/org-circuit-breaker";
import {
  type WriteContractInput,
  writeContractStep,
} from "@/plugins/web3/steps/write-contract";

describe("writeContractStep value-cap interaction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("hard-fails a value-cap denial without softening, even when failOnError is false", async () => {
    const denial = { success: false, error: "Daily spending cap exceeded" };
    mockWithStepValueCap.mockImplementation(async () => denial);

    const input: WriteContractInput = {
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: "[]",
      abiFunction: "transfer",
      ethValue: "1",
      failOnError: false,
      _context: {
        nodeId: "node-1",
        nodeName: "Write",
        nodeType: "web3/write-contract",
        organizationId: "org-1",
      },
    };
    const result = await writeContractStep(input);

    expect(result).toBe(denial);
    expect(mockWriteContractCore).not.toHaveBeenCalled();
    expect(mockApplyFailOnError).not.toHaveBeenCalled();
  });

  it("never forwards a payerParam the node config supplied to the core", async () => {
    // payerParam is an internal writeContractCore option: the core uses it to
    // overwrite an ABI argument with the resolved paying address. The
    // workflow executor spreads node config into the step input, so without
    // the strip a web3/write-contract node could name the argument the core
    // rewrites -- and the stablecoin ceiling is the thing that decides what
    // the rewritten call is allowed to move.
    mockWriteContractCore.mockResolvedValue({ success: true });
    mockWithStepValueCap.mockImplementation(
      async (_args: unknown, run: () => Promise<unknown>) => run()
    );

    const input: WriteContractInput = {
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: "[]",
      abiFunction: "transferFrom",
      payerParam: "from",
      _context: {
        nodeId: "node-1",
        nodeName: "Write",
        nodeType: "web3/write-contract",
        organizationId: "org-1",
      },
    };
    const result = await writeContractStep(input);

    expect(result.success).toBe(true);
    expect(mockWriteContractCore).toHaveBeenCalledTimes(1);
    const coreInput = mockWriteContractCore.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect("payerParam" in coreInput).toBe(false);
  });

  describe("the bundle run's recorder", () => {
    const input = {
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: "[]",
      abiFunction: "kick",
      failOnError: false,
      _context: { nodeId: "node-1", nodeName: "Write", nodeType: "web3" },
    } as WriteContractInput;
    const notSent = vi.fn();
    const finish = vi.fn();

    beforeEach(() => {
      recorder.current = { notSent, finish };
      mockWithStepValueCap.mockImplementation(
        async (_args: unknown, run: () => Promise<unknown>) => run()
      );
      return () => {
        recorder.current = undefined;
      };
    });

    it("reaches the core, and ends with the result before it is softened", async () => {
      const failure = { success: false, error: "reverted" };
      mockWriteContractCore.mockResolvedValue(failure);
      await writeContractStep(input);
      expect(mockWriteContractCore.mock.calls[0][0]._context).toMatchObject({
        nodeId: "node-1",
        bundleRecorder: recorder.current,
      });
      expect(finish).toHaveBeenCalledWith(failure);
      expect(notSent).not.toHaveBeenCalled();
    });

    it("is told of a value-cap denial", async () => {
      const denial = { success: false, error: "Daily spending cap exceeded" };
      mockWithStepValueCap.mockResolvedValue(denial);
      await writeContractStep(input);
      expect(notSent).toHaveBeenCalledWith("value-cap");
      expect(finish).toHaveBeenCalledWith(denial);
    });

    it("is not told of a cap when the organization is halted", async () => {
      const halted = { success: false, error: ORG_HALTED_REASON };
      mockWithStepValueCap.mockResolvedValue(halted);
      await writeContractStep({ ...input, ethValue: "0.1" });
      expect(notSent).not.toHaveBeenCalled();
      expect(finish).toHaveBeenCalledWith(halted);
    });

    it("gets the core's result when ending the reservation throws after it", async () => {
      const landed = { success: true, route: "bundle", included: true };
      mockWriteContractCore.mockResolvedValue(landed);
      mockWithStepValueCap.mockImplementation(
        async (_args: unknown, run: () => Promise<unknown>) => {
          await run();
          throw new Error("settle failed");
        }
      );
      await expect(writeContractStep(input)).rejects.toThrow("settle failed");
      expect(finish.mock.calls).toEqual([[landed]]);
      expect(notSent).not.toHaveBeenCalled();
    });

    it.each([
      { lease: false, recorded: false },
      { lease: false, recorded: true },
      { lease: true, recorded: false },
      { lease: true, recorded: true },
    ])(
      "the core gets what there is: lease $lease, recorder $recorded",
      async ({ lease, recorded }) => {
        const valueLease = { at: vi.fn() };
        if (!recorded) {
          recorder.current = undefined;
        }
        mockWriteContractCore.mockResolvedValue({ success: true });
        mockWithStepValueCap.mockImplementation(
          async (_args: unknown, run: (held?: unknown) => Promise<unknown>) =>
            run(lease ? valueLease : undefined)
        );
        await writeContractStep(input);
        expect(mockWriteContractCore.mock.calls[0][0]._context).toEqual({
          ...input._context,
          ...(lease && { valueLease }),
          ...(recorded && { bundleRecorder: recorder.current }),
        });
      }
    );

    it.each(["abc", "{{@a:B.c}}", "-1"])(
      "is not told of a cap when the ETH value cannot be read: %s",
      async (ethValue) => {
        const failure = { success: false, error: "Invalid ETH value" };
        mockWithStepValueCap.mockResolvedValue(failure);
        await writeContractStep({ ...input, ethValue });
        expect(notSent).not.toHaveBeenCalled();
        expect(finish).toHaveBeenCalledWith(failure);
      }
    );

    it("ends a step that throws, whose error stays the step's", async () => {
      mockWriteContractCore.mockRejectedValue(new Error("boom"));
      await expect(writeContractStep(input)).rejects.toThrow("boom");
      expect(finish).toHaveBeenCalledWith(undefined);
      expect(notSent).not.toHaveBeenCalled();
    });
  });

  it("applies failOnError softening to a genuine writeContractCore result", async () => {
    const coreFailure = {
      success: false,
      error: "Contract call failed: Error(Splitter/kicked-too-soon)",
    };
    mockWriteContractCore.mockResolvedValue(coreFailure);
    mockWithStepValueCap.mockImplementation(
      async (_args: unknown, run: () => Promise<unknown>) => run()
    );

    const input: WriteContractInput = {
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: "[]",
      abiFunction: "transfer",
      failOnError: false,
      _context: {
        nodeId: "node-1",
        nodeName: "Write",
        nodeType: "web3/write-contract",
        organizationId: "org-1",
      },
    };
    const result = await writeContractStep(input);

    expect(mockApplyFailOnError).toHaveBeenCalledWith(coreFailure, false);
    expect(result).toEqual({ ...coreFailure, softened: true });
  });
});

describe("writeContractStep value cap for bundles", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const ENDED = { settle: "settled", release: "released", hold: "held" };
  // A lease that records "res-1" wherever the bundle signs.
  const LEASE = {
    at: async () => ({ allowed: true as const, reservationId: "res-1" }),
  };

  // Mirrors withValueCap: run with the reservation's lease, then end it as `ends` says.
  async function capOutcome(
    core: object
  ): Promise<"settled" | "released" | "held"> {
    let outcome: "settled" | "released" | "held" | undefined;
    mockWriteContractCore.mockResolvedValue(core);
    mockWithStepValueCap.mockImplementation(
      async (
        _args: unknown,
        run: (lease?: unknown) => Promise<{ success: boolean }>,
        ends: (result: {
          success: boolean;
        }) => "settle" | "release" | "hold" = (result) =>
          result.success ? "settle" : "release"
      ) => {
        const result = await run(LEASE);
        outcome = ENDED[ends(result)] as "settled" | "released" | "held";
        return result;
      }
    );
    await writeContractStep({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: "[]",
      abiFunction: "kick",
      ethValue: "1",
      _context: {
        nodeId: "node-1",
        nodeName: "Write",
        nodeType: "web3/write-contract",
        organizationId: "org-1",
        executionId: "exec-1",
      },
    });
    if (!outcome) {
      throw new Error("the value cap was not consulted");
    }
    return outcome;
  }

  const sent = { route: "bundle", targetBlocks: [11, 12] };

  it.each([
    [
      "skipped in flight",
      { success: true, route: "skipped-in-flight", included: false },
      "released",
    ],
    [
      "not picked (decided miss, may still land until the nonce is used)",
      {
        success: true,
        ...sent,
        included: false,
        notIncludedReason: "not-picked",
      },
      "held",
    ],
    [
      "not checked (may still land)",
      {
        success: true,
        ...sent,
        included: false,
        notIncludedReason: "not-checked",
      },
      "settled",
    ],
    [
      "landed",
      { success: true, ...sent, included: true, transactionHash: "0xab" },
      "settled",
    ],
    [
      "a replay that may still land (keeps its own charge)",
      {
        success: true,
        route: "bundle",
        included: false,
        notIncludedReason: "not-checked",
      },
      "settled",
    ],
    [
      "a replay that landed (keeps its own charge)",
      {
        success: true,
        route: "bundle",
        included: true,
        transactionHash: "0xab",
      },
      "settled",
    ],
  ])("%s: the reservation is %s", async (_name, core, expected) => {
    expect(await capOutcome(core)).toBe(expected);
  });

  it.each([
    ["bundle", undefined, { nodeId: "node-1" }],
    ["bundle-and-public", 2, { nodeId: "node-1", iterationIndex: 2 }],
    ["transaction", 2, undefined],
    [undefined, undefined, undefined],
  ])(
    "keys the reservation by step for Send as %s (iteration %s)",
    async (sendMode, iterationIndex, bundleStep) => {
      mockWithStepValueCap.mockImplementation(async () => ({ success: true }));
      await writeContractStep({
        contractAddress: "0x1234567890123456789012345678901234567890",
        network: "ethereum",
        abi: "[]",
        abiFunction: "kick",
        ethValue: "1",
        ...(sendMode && { sendMode }),
        _context: {
          nodeId: "node-1",
          nodeName: "Write",
          nodeType: "web3/write-contract",
          organizationId: "org-1",
          executionId: "exec-1",
          ...(iterationIndex !== undefined && { iterationIndex }),
        },
      } as WriteContractInput);
      const [args] = mockWithStepValueCap.mock.calls[0] as [
        { bundleStep?: unknown },
      ];
      expect(args.bundleStep).toEqual(bundleStep);
    }
  );

  it("passes the reservation's lease, and only the lease, to the core for the bundle row", async () => {
    await capOutcome({ success: true, ...sent, included: true });
    expect(mockWriteContractCore).toHaveBeenCalledWith(
      expect.objectContaining({
        _context: expect.objectContaining({ valueLease: LEASE }),
      })
    );
    const [coreInput] = mockWriteContractCore.mock.calls[0] as [
      { _context: Record<string, unknown> },
    ];
    expect(coreInput._context).not.toHaveProperty("valueReservationId");
  });
});
