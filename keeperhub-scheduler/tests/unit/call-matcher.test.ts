import { ethers } from "ethers";
import { describe, expect, it } from "vitest";
import { callDispatchKey } from "../../lib/dispatch-key.js";
import type { CallWorkflow } from "../../lib/types.js";
import { parseChainIdFilter } from "../../tx-dispatcher/api-client.js";
import {
  type RpcTransaction,
  buildCallIndex,
  matchTransaction,
} from "../../tx-dispatcher/call-matcher.js";

const CONTRACT = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
const RECIPIENT = "0xabCDeF0123456789AbcdEf0123456789aBCDEF01";

const ABI = [
  {
    type: "function",
    name: "setX",
    stateMutability: "nonpayable",
    inputs: [
      { name: "owner", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "configure",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "config",
        type: "tuple",
        components: [
          { name: "limit", type: "uint64" },
          { name: "enabled", type: "bool" },
        ],
      },
      { name: "ids", type: "uint256[]" },
    ],
    outputs: [],
  },
] as const;

const iface = new ethers.Interface(ABI);

function workflow(
  id: string,
  functionName: "setX" | "configure",
  overrides: Partial<CallWorkflow> = {},
): CallWorkflow {
  const fragment = iface.getFunction(functionName);
  if (!fragment) {
    throw new Error(`no fragment ${functionName}`);
  }
  return {
    id,
    name: id,
    userId: "user-1",
    organizationId: null,
    contractAddress: CONTRACT,
    selector: fragment.selector,
    functionAbi: ABI.find((entry) => entry.name === functionName) as Record<
      string,
      unknown
    >,
    argFilters: null,
    ...overrides,
  };
}

function tx(input: string, to: string | null = CONTRACT): RpcTransaction {
  return {
    hash: `0x${"ab".repeat(32)}`,
    from: "0x3333333333333333333333333333333333333333",
    to,
    input,
    value: "0x0",
    transactionIndex: "0x2",
  };
}

const setXCall = iface.encodeFunctionData("setX", [RECIPIENT, 42n]);

describe("buildCallIndex", () => {
  it("indexes workflows by lowercase contract address and selector", () => {
    const index = buildCallIndex([
      workflow("a", "setX", {
        contractAddress: CONTRACT.toUpperCase().replace("0X", "0x"),
      }),
      workflow("b", "setX"),
      workflow("c", "configure"),
    ]);
    const bySelector = index.get(CONTRACT);
    expect(
      bySelector?.get(setXCall.slice(0, 10))?.map((e) => e.workflow.id),
    ).toEqual(["a", "b"]);
    expect(bySelector?.size).toBe(2);
  });

  it("skips a workflow whose ABI does not parse or whose selector disagrees", () => {
    const index = buildCallIndex([
      workflow("bad-abi", "setX", { functionAbi: { type: "function" } }),
      workflow("bad-selector", "setX", { selector: "0xdeadbeef" }),
    ]);
    expect(index.size).toBe(0);
  });
});

describe("matchTransaction", () => {
  it("decodes a direct call to the watched function", () => {
    const index = buildCallIndex([workflow("wf", "setX")]);
    const [match] = matchTransaction(index, tx(setXCall));
    expect(match.workflow.id).toBe("wf");
    expect(match.call).toEqual({
      functionName: "setX",
      functionSignature: "setX(address,uint256)",
      selector: setXCall.slice(0, 10),
      args: {
        owner: { value: RECIPIENT, type: "address" },
        amount: { value: "42", type: "uint256" },
      },
    });
  });

  it("ignores other contracts, other functions, contract creation and short input", () => {
    const index = buildCallIndex([workflow("wf", "setX")]);
    const configureCall = iface.encodeFunctionData("configure", [
      [1n, true],
      [],
    ]);
    expect(matchTransaction(index, tx(setXCall, OTHER))).toEqual([]);
    expect(matchTransaction(index, tx(configureCall))).toEqual([]);
    expect(matchTransaction(index, tx(setXCall, null))).toEqual([]);
    expect(matchTransaction(index, tx("0x"))).toEqual([]);
  });

  it("drops calldata that carries the selector but does not decode", () => {
    const index = buildCallIndex([workflow("wf", "setX")]);
    expect(matchTransaction(index, tx(setXCall.slice(0, 20)))).toEqual([]);
  });

  it("applies argument filters positionally, ignoring case, with empty as any", () => {
    const index = buildCallIndex([
      workflow("owner-match", "setX", {
        argFilters: [RECIPIENT.toLowerCase(), ""],
      }),
      workflow("amount-match", "setX", { argFilters: ["", "42"] }),
      workflow("amount-miss", "setX", { argFilters: ["", "43"] }),
      workflow("owner-miss", "setX", { argFilters: [OTHER] }),
    ]);
    expect(
      matchTransaction(index, tx(setXCall)).map((m) => m.workflow.id),
    ).toEqual(["owner-match", "amount-match"]);
  });

  it("serializes tuples and arrays like Event trigger args", () => {
    const index = buildCallIndex([
      workflow("wf", "configure", { argFilters: ["", '["7","8"]'] }),
    ]);
    const input = iface.encodeFunctionData("configure", [
      [5n, true],
      [7n, 8n],
    ]);
    const [match] = matchTransaction(index, tx(input));
    expect(match.call.args).toEqual({
      config: {
        value: {
          limit: { value: "5", type: "uint64" },
          enabled: { value: "true", type: "bool" },
        },
        type: "tuple",
      },
      ids: { value: ["7", "8"], type: "uint256[]" },
    });
  });
});

describe("callDispatchKey", () => {
  it("is one key per workflow, chain and transaction, whatever the hash case", () => {
    expect(callDispatchKey("wf", 8453, `0x${"AB".repeat(32)}`)).toBe(
      `call:wf:8453:0x${"ab".repeat(32)}`,
    );
  });
});

describe("parseChainIdFilter", () => {
  it("reads a comma-separated list and treats an empty value as all chains", () => {
    expect(parseChainIdFilter("1, 8453,,x")).toEqual(new Set([1, 8453]));
    expect(parseChainIdFilter("")).toBeNull();
    expect(parseChainIdFilter(undefined)).toBeNull();
  });
});
