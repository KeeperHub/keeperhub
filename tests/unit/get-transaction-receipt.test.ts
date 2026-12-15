import { ethers } from "ethers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { extractEventArgs } from "@/keeperhub-events/event-tracker/src/chains/event-serializer";
import type { AbiEvent } from "@/keeperhub-events/event-tracker/src/chains/validation";

vi.mock("server-only", () => ({}));

const { mockGetReceipt, mockResolveAbi, mockSafeFetch, mockSleep } = vi.hoisted(
  () => ({
    mockGetReceipt: vi.fn(),
    mockResolveAbi: vi.fn(),
    mockSafeFetch: vi.fn(),
    mockSleep: vi.fn(),
  })
);

vi.mock("@/lib/workflow/executor/step-handler", async () =>
  (await import("../mocks/step-mocks")).stepHandlerPassthrough()
);

vi.mock("@/lib/logging", () => ({
  ErrorCategory: { VALIDATION: "validation", NETWORK_RPC: "network_rpc" },
  logUserError: vi.fn(),
  logWarn: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ db: {} }));

vi.mock("@/lib/workflow/executor/helpers", () => ({
  getRpcPreferenceUserId: (): Promise<undefined> => Promise.resolve(undefined),
}));

vi.mock("@/lib/web3/explorer-link", () => ({
  resolveExplorerLink: (): Promise<null> => Promise.resolve(null),
}));

vi.mock("@/lib/rpc/network-utils", () => ({
  getChainIdFromNetwork: (network: string): number => {
    if (network === "ethereum") {
      return 1;
    }
    throw new Error(`Unsupported network: ${network}`);
  },
}));

vi.mock("@/lib/rpc/provider-factory", () => ({
  getRpcProvider: (): Promise<unknown> =>
    Promise.resolve({
      executeWithFailover: (fn: (provider: unknown) => unknown) =>
        fn({ getTransactionReceipt: mockGetReceipt }),
    }),
  isSolanaChain: (): boolean => false,
}));

vi.mock("@/lib/abi/cache", () => ({ resolveAbi: mockResolveAbi }));
vi.mock("@/lib/safe-fetch", () => ({ safeFetch: mockSafeFetch }));
vi.mock("@/lib/sleep", () => ({ sleep: mockSleep }));

import { deserializeEventTriggerData } from "@/lib/utils";
import { toJsonSafe } from "@/lib/utils/json-safe";
import {
  type GetTransactionReceiptInput,
  getTransactionReceiptStep,
} from "@/plugins/web3/steps/get-transaction-receipt";

const TX_HASH = `0x${"ab".repeat(32)}`;
const TOKEN = "0x1111111111111111111111111111111111111111";
const NFT = "0x2222222222222222222222222222222222222222";
const VAULT = "0x3333333333333333333333333333333333333333";
const OTHER = "0x4444444444444444444444444444444444444444";
const ALICE = "0x000000000000000000000000000000000000a11c";
const BOB = "0x0000000000000000000000000000000000000B0b";

type FakeLog = {
  index: number;
  address: string;
  topics: string[];
  data: string;
  removed: boolean;
};

function encodeLog(
  index: number,
  address: string,
  signature: string,
  values: unknown[]
): FakeLog {
  const fragment = ethers.EventFragment.from(signature);
  const encoded = new ethers.Interface([fragment]).encodeEventLog(
    fragment,
    values
  );
  return {
    index,
    address,
    topics: encoded.topics,
    data: encoded.data,
    removed: false,
  };
}

const ERC20_TRANSFER =
  "event Transfer(address indexed from, address indexed to, uint256 value)";
const MYSTERY = "event Mystery(address indexed who, uint256 amount)";
const REBALANCED = "event Rebalanced(uint256 amount)";

function transferLog(index: number, address = TOKEN): FakeLog {
  return encodeLog(index, address, ERC20_TRANSFER, [ALICE, BOB, BigInt(1000)]);
}

function receipt(logs: FakeLog[], status = 1): Record<string, unknown> {
  return {
    hash: TX_HASH,
    status,
    blockNumber: 100,
    blockHash: `0x${"cd".repeat(32)}`,
    index: 7,
    from: ALICE,
    to: TOKEN,
    contractAddress: null,
    gasUsed: BigInt(21_000),
    gasPrice: BigInt(2_000_000_000),
    fee: BigInt(42_000_000_000_000),
    logs,
  };
}

function makeInput(
  overrides: Partial<GetTransactionReceiptInput> = {}
): GetTransactionReceiptInput {
  return { network: "ethereum", transactionHash: TX_HASH, ...overrides };
}

function fourByteResponse(signatures: string[]): Response {
  return new Response(
    JSON.stringify({
      count: signatures.length,
      results: signatures.map((text_signature) => ({ text_signature })),
    }),
    { status: 200 }
  );
}

type SuccessResult = Extract<
  Awaited<ReturnType<typeof getTransactionReceiptStep>>,
  { success: true }
>;

async function run(
  overrides: Partial<GetTransactionReceiptInput> = {}
): Promise<SuccessResult> {
  const result = await getTransactionReceiptStep(makeInput(overrides));
  if (!result.success) {
    throw new Error(`expected success, got: ${result.error}`);
  }
  return result;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSleep.mockResolvedValue(undefined);
  mockResolveAbi.mockRejectedValue(new Error("Contract may not be verified"));
  mockSafeFetch.mockImplementation(() => Promise.resolve(fourByteResponse([])));
});

describe("getTransactionReceiptStep - receipt fields", () => {
  it("returns status, gas, fee and block data", async () => {
    mockGetReceipt.mockResolvedValue(receipt([transferLog(0)]));

    const result = await run();

    expect(result).toMatchObject({
      hash: TX_HASH,
      status: "success",
      blockNumber: 100,
      transactionIndex: 7,
      from: ALICE,
      to: TOKEN,
      contractAddress: null,
      gasUsed: "21000",
      effectiveGasPrice: "2000000000",
      fee: "42000000000000",
      logCount: 1,
      truncated: false,
    });
    expect(result.logs[0]).toMatchObject({
      logIndex: 0,
      address: TOKEN,
      removed: false,
    });
    expect(result.logs[0].topics).toHaveLength(3);
    expect(result.logs[0].data).toMatch(/^0x/);
  });

  it("returns status reverted with no logs instead of failing", async () => {
    mockGetReceipt.mockResolvedValue(receipt([transferLog(0)], 0));

    const result = await run();

    expect(result).toMatchObject({
      success: true,
      status: "reverted",
      logCount: 0,
      truncated: false,
      logs: [],
      eventsByName: {},
    });
    expect(result.error).toBeUndefined();
  });
});

describe("getTransactionReceiptStep - retry", () => {
  it("retries a receipt that is not found yet", async () => {
    mockGetReceipt
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(receipt([]));

    const result = await run();

    expect(result.status).toBe("success");
    expect(mockGetReceipt).toHaveBeenCalledTimes(3);
    expect(mockSleep).toHaveBeenCalledTimes(2);
  });

  it("fails after the retries when the receipt never appears", async () => {
    mockGetReceipt.mockResolvedValue(null);

    const result = await getTransactionReceiptStep(makeInput());

    expect(result.success).toBe(false);
    expect(result.error).toContain("Transaction receipt not found");
    expect(mockGetReceipt).toHaveBeenCalledTimes(3);
  });

  it("softens a missing receipt when failOnError is off", async () => {
    mockGetReceipt.mockResolvedValue(null);

    const result = await getTransactionReceiptStep(
      makeInput({ failOnError: false })
    );

    expect(result).toMatchObject({
      success: true,
      status: null,
      logs: [],
      logCount: null,
    });
    expect(result.error).toContain("Transaction receipt not found");
  });

  it("hard-fails an invalid hash whatever failOnError says", async () => {
    const result = await getTransactionReceiptStep(
      makeInput({ transactionHash: "0x1234", failOnError: false })
    );

    expect(result.success).toBe(false);
    expect(mockGetReceipt).not.toHaveBeenCalled();
  });
});

describe("getTransactionReceiptStep - decoding order", () => {
  it("prefers the user ABI over the built-in catalog", async () => {
    mockGetReceipt.mockResolvedValue(receipt([transferLog(0)]));
    const abi = [
      "event Transfer(address indexed src, address indexed dst, uint256 wad)",
    ];

    const result = await run({ abis: [{ address: TOKEN, abi }] });

    expect(result.logs[0].decodingSource).toBe("user");
    expect(result.logs[0].decoded?.args).toEqual({
      src: ethers.getAddress(ALICE),
      dst: ethers.getAddress(BOB),
      wad: "1000",
    });
  });

  it("decodes common token, NFT and Safe events from the built-in catalog", async () => {
    mockGetReceipt.mockResolvedValue(
      receipt([
        transferLog(0),
        encodeLog(
          1,
          NFT,
          "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
          [ALICE, BOB, BigInt(42)]
        ),
        encodeLog(
          2,
          VAULT,
          "event ExecutionSuccess(bytes32 indexed txHash, uint256 payment)",
          [`0x${"11".repeat(32)}`, BigInt(0)]
        ),
      ])
    );

    const result = await run();

    expect(result.logs.map((log) => log.decodingSource)).toEqual([
      "known",
      "known",
      "known",
    ]);
    expect(result.logs[0].decoded).toEqual({
      eventName: "Transfer",
      signature: "Transfer(address,address,uint256)",
      args: {
        from: ethers.getAddress(ALICE),
        to: ethers.getAddress(BOB),
        value: "1000",
      },
    });
    expect(result.logs[1].decoded?.args).toMatchObject({ tokenId: "42" });
    expect(result.logs[2].decoded?.eventName).toBe("ExecutionSuccess");
    expect(mockResolveAbi).not.toHaveBeenCalled();
    expect(mockSafeFetch).not.toHaveBeenCalled();
  });

  it("decodes Safe v1.3.0 events, which carry every field in the data, with the same arg names", async () => {
    const safeTxHash = `0x${"22".repeat(32)}`;
    mockGetReceipt.mockResolvedValue(
      receipt([
        encodeLog(0, VAULT, "event AddedOwner(address owner)", [ALICE]),
        encodeLog(
          1,
          VAULT,
          "event ExecutionSuccess(bytes32 txHash, uint256 payment)",
          [safeTxHash, BigInt(3)]
        ),
      ])
    );

    const result = await run();

    expect(result.logs.map((log) => log.decodingSource)).toEqual([
      "known",
      "known",
    ]);
    expect(result.logs[0].decoded?.args).toEqual({
      owner: ethers.getAddress(ALICE),
    });
    expect(result.logs[1].decoded?.args).toEqual({
      txHash: safeTxHash,
      payment: "3",
    });
    expect(mockSafeFetch).not.toHaveBeenCalled();
  });

  it("falls back to the explorer ABI, then 4byte, then raw", async () => {
    const unknownTopic = `0x${"ee".repeat(32)}`;
    mockGetReceipt.mockResolvedValue(
      receipt([
        encodeLog(0, VAULT, REBALANCED, [BigInt(5)]),
        encodeLog(1, OTHER, MYSTERY, [ALICE, BigInt(9)]),
        { ...transferLog(2, OTHER), topics: [unknownTopic] },
      ])
    );
    mockResolveAbi.mockImplementation(
      ({ contractAddress }: { contractAddress: string }) =>
        contractAddress === VAULT
          ? Promise.resolve({
              abi: new ethers.Interface([REBALANCED]).formatJson(),
              source: "explorer",
            })
          : Promise.reject(new Error("Contract may not be verified"))
    );
    mockSafeFetch.mockImplementation((url: string) =>
      Promise.resolve(
        fourByteResponse(
          url.includes(unknownTopic) ? [] : ["Mystery(address,uint256)"]
        )
      )
    );

    const result = await run();

    expect(result.logs.map((log) => log.decodingSource)).toEqual([
      "explorer",
      "4byte",
      null,
    ]);
    expect(result.logs[0].decoded?.args).toEqual({ amount: "5" });
    expect(result.logs[1].decoded).toEqual({
      eventName: "Mystery",
      signature: "Mystery(address,uint256)",
      args: { arg0: ethers.getAddress(ALICE), arg1: "9" },
    });
    expect(result.logs[2]).toMatchObject({
      decoded: null,
      topics: [unknownTopic],
    });
    expect(mockSafeFetch.mock.calls[0][0]).toContain("/event-signatures/");
  });

  it("makes no outside lookups when lookup is off", async () => {
    mockGetReceipt.mockResolvedValue(
      receipt([encodeLog(0, VAULT, REBALANCED, [BigInt(5)])])
    );

    const result = await run({ autoFetchAbis: "false" });

    expect(result.logs[0].decoded).toBeNull();
    expect(mockResolveAbi).not.toHaveBeenCalled();
    expect(mockSafeFetch).not.toHaveBeenCalled();
  });

  it("looks up at most 20 contracts on the explorer per run", async () => {
    const logs = Array.from({ length: 25 }, (_, index) =>
      encodeLog(
        index,
        ethers.zeroPadValue(ethers.toBeHex(index + 1), 20),
        REBALANCED,
        [BigInt(1)]
      )
    );
    mockGetReceipt.mockResolvedValue(receipt(logs));

    await run();

    expect(mockResolveAbi).toHaveBeenCalledTimes(20);
  });

  it("reports an indexed string as the hash its topic holds", async () => {
    mockGetReceipt.mockResolvedValue(
      receipt([
        encodeLog(0, VAULT, "event Named(string indexed name, uint256 n)", [
          "hello",
          BigInt(1),
        ]),
      ])
    );
    const abi = ["event Named(string indexed name, uint256 n)"];

    const result = await run({
      abis: JSON.stringify([{ address: VAULT, abi }]),
    });

    expect(result.logs[0].decoded?.args).toEqual({
      name: ethers.id("hello"),
      n: "1",
    });
  });
});

describe("getTransactionReceiptStep - filters and cap", () => {
  it("keeps only logs from the listed addresses", async () => {
    mockGetReceipt.mockResolvedValue(
      receipt([transferLog(0, TOKEN), transferLog(1, OTHER)])
    );

    const result = await run({ filterAddresses: `["${OTHER}"]` });

    expect(result.logs.map((log) => log.address)).toEqual([OTHER]);
    expect(result.logCount).toBe(1);
  });

  it("keeps only listed event names or topic0 values", async () => {
    const mystery = encodeLog(1, OTHER, MYSTERY, [ALICE, BigInt(1)]);
    mockGetReceipt.mockResolvedValue(
      receipt([
        transferLog(0),
        mystery,
        encodeLog(2, VAULT, REBALANCED, [BigInt(1)]),
      ])
    );

    const result = await run({
      autoFetchAbis: false,
      filterEvents: `Transfer, ${mystery.topics[0].toUpperCase().replace("0X", "0x")}`,
    });

    expect(result.logs.map((log) => log.logIndex)).toEqual([0, 1]);
    expect(result.eventsByName).toEqual({ Transfer: [0] });
  });

  it("caps the logs and sets truncated", async () => {
    mockGetReceipt.mockResolvedValue(
      receipt([0, 1, 2, 3, 4].map((index) => transferLog(index)))
    );

    const result = await run({ maxLogs: "2" });

    expect(result.logs.map((log) => log.logIndex)).toEqual([0, 1]);
    expect(result.logCount).toBe(5);
    expect(result.truncated).toBe(true);
    expect(result.eventsByName).toEqual({ Transfer: [0, 1] });
  });

  it("refuses a max above the hard cap", async () => {
    const result = await getTransactionReceiptStep(
      makeInput({ maxLogs: 2001 })
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("Max logs");
    expect(mockGetReceipt).not.toHaveBeenCalled();
  });

  it("refuses a filter entry that is not an address", async () => {
    const result = await getTransactionReceiptStep(
      makeInput({ filterAddresses: "0x1234" })
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("Filter addresses");
  });
});

describe("getTransactionReceiptStep - serialization parity", () => {
  it("serializes args the same way as the Event trigger", async () => {
    const event: AbiEvent = {
      type: "event",
      name: "Rich",
      inputs: [
        { name: "who", type: "address", indexed: true },
        { name: "id", type: "bytes32", indexed: true },
        { name: "amount", type: "uint256", indexed: false },
        { name: "delta", type: "int8", indexed: false },
        { name: "ok", type: "bool", indexed: false },
        { name: "note", type: "string", indexed: false },
        { name: "blob", type: "bytes", indexed: false },
        { name: "ids", type: "uint256[]", indexed: false },
        { name: "flags", type: "bool[2]", indexed: false },
        {
          name: "pos",
          type: "tuple",
          indexed: false,
          components: [
            { name: "size", type: "uint128" },
            { name: "owner", type: "address" },
          ],
        },
      ],
    };
    const iface = new ethers.Interface([event]);
    const fragment = iface.getEvent("Rich") as ethers.EventFragment;
    const encoded = iface.encodeEventLog(fragment, [
      ALICE,
      `0x${"22".repeat(32)}`,
      BigInt(`1${"0".repeat(30)}`),
      BigInt(-5),
      true,
      "hi",
      "0xbeef",
      [BigInt(1), BigInt(2)],
      [true, false],
      [BigInt(7), BOB],
    ]);
    mockGetReceipt.mockResolvedValue(
      receipt([
        {
          index: 0,
          address: VAULT,
          topics: encoded.topics,
          data: encoded.data,
          removed: false,
        },
      ])
    );

    const result = await run({ abis: [{ address: VAULT, abi: [event] }] });

    const parsed = iface.parseLog(encoded) as ethers.LogDescription;
    const triggerArgs = toJsonSafe(
      deserializeEventTriggerData({ args: extractEventArgs(parsed, [event]) })
        .args
    );
    expect(triggerArgs).toMatchObject({
      amount: "1000000000000000000000000000000",
      delta: "-5",
      ok: true,
      ids: ["1", "2"],
      flags: [true, false],
      pos: { size: "7", owner: ethers.getAddress(BOB) },
    });
    expect(result.logs[0].decoded?.args).toEqual(triggerArgs);
  });
});
