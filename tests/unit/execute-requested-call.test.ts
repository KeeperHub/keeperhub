import { describe, expect, it } from "vitest";
import { buildRequestedCall } from "@/app/api/execute/_lib/requested-call";

const CONTRACT = "0x00000000000000000000000000000000000000a1";
const SPENDER = "0x00000000000000000000000000000000000000a2";
const RECIPIENT = "0x00000000000000000000000000000000000000a3";
const USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";

describe("buildRequestedCall", () => {
  it("returns exactly the contract-call allowlist", () => {
    const requested = buildRequestedCall("contract-call", {
      chainId: 11_155_111,
      network: "11155111",
      contractAddress: CONTRACT,
      functionName: "approve",
      functionArgs: `["${SPENDER}","1000"]`,
      value: "0",
      abi: "[{...}]... (truncated)",
      gasLimitMultiplier: 1.2,
      idempotencyKey: "k-1",
    });

    expect(requested).toEqual({
      chainId: 11_155_111,
      network: "11155111",
      contractAddress: CONTRACT,
      functionName: "approve",
      functionArgs: `["${SPENDER}","1000"]`,
      value: "0",
    });
  });

  it("returns exactly the transfer allowlist", () => {
    const requested = buildRequestedCall("transfer", {
      chainId: "sepolia",
      recipientAddress: RECIPIENT,
      tokenAddress: USDC,
      amount: "1.5",
      tokenConfig: { decimals: 6 },
      decimals: 6,
    });

    expect(requested).toEqual({
      chainId: "sepolia",
      network: null,
      recipientAddress: RECIPIENT,
      tokenAddress: USDC,
      amount: "1.5",
    });
  });

  it("keeps every allowlisted key, as null, when the request did not carry it", () => {
    // A native transfer has no tokenAddress, and a body may send only the
    // deprecated `network` alias. The key set stays fixed either way.
    expect(
      buildRequestedCall("transfer", {
        network: "base",
        recipientAddress: RECIPIENT,
        amount: "0.01",
      })
    ).toEqual({
      chainId: null,
      network: "base",
      recipientAddress: RECIPIENT,
      tokenAddress: null,
      amount: "0.01",
    });

    expect(buildRequestedCall("contract-call", {})).toEqual({
      chainId: null,
      network: null,
      contractAddress: null,
      functionName: null,
      functionArgs: null,
      value: null,
    });
  });

  it("never returns a field outside the allowlist, whatever the input carries", () => {
    const requested = buildRequestedCall("contract-call", {
      contractAddress: CONTRACT,
      functionName: "approve",
      privateKey: "[REDACTED]",
      headers: '{"Authorization":"Bearer secret"}',
      _rejectedConfig: { web3Connection: "eoa" },
    });

    expect(Object.keys(requested ?? {}).sort()).toEqual(
      [
        "chainId",
        "contractAddress",
        "functionArgs",
        "functionName",
        "network",
        "value",
      ].sort()
    );
    expect(JSON.stringify(requested)).not.toContain("secret");
    expect(JSON.stringify(requested)).not.toContain("REDACTED");
  });

  it("returns null for a node execution, even one carrying credentials", () => {
    expect(
      buildRequestedCall("webhook/send-webhook", {
        actionType: "webhook/send-webhook",
        webhookUrl: "https://example.com/hook",
        webhookHeaders: '{"Authorization":"Bearer secret"}',
      })
    ).toBeNull();
    expect(
      buildRequestedCall("HTTP Request", {
        actionType: "HTTP Request",
        httpHeaders: '{"Authorization":"Bearer secret"}',
      })
    ).toBeNull();
  });

  it("returns null for every other direct execution type", () => {
    for (const type of ["check-and-execute", "protocol-action", "gas-top-up"]) {
      expect(
        buildRequestedCall(type, {
          contractAddress: CONTRACT,
          functionName: "approve",
          amount: "1",
        })
      ).toBeNull();
    }
  });

  it("does not treat inherited object keys as execution types", () => {
    expect(buildRequestedCall("toString", { amount: "1" })).toBeNull();
    expect(buildRequestedCall("__proto__", { amount: "1" })).toBeNull();
  });

  it("returns null when the stored input is missing or not an object", () => {
    expect(buildRequestedCall("transfer", null)).toBeNull();
    expect(buildRequestedCall("transfer", undefined)).toBeNull();
    expect(buildRequestedCall("contract-call", "not-an-object")).toBeNull();
    expect(buildRequestedCall("contract-call", [CONTRACT])).toBeNull();
  });
});
