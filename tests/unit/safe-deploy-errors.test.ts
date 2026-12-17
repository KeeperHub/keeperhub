import { ethers } from "ethers";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { formatSafeDeployError } from "@/lib/safe/deploy-errors";

describe("formatSafeDeployError", () => {
  it("formats Panic errors with their numeric code", () => {
    // Panic(uint256) selector 0x4e487b71 followed by code 17 (0x11, overflow)
    const encoded = ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [17]);
    const panicData = `0x4e487b71${encoded.slice(2)}`;
    const report = formatSafeDeployError({ data: panicData });

    expect(report.kind).toBe("unknown");
    expect(report.message).toBe("Safe deploy failed: Panic(17)");
  });

  it("formats division by zero panic (code 18)", () => {
    const encoded = ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [18]);
    const panicData = `0x4e487b71${encoded.slice(2)}`;
    const report = formatSafeDeployError({ data: panicData });

    expect(report.kind).toBe("unknown");
    expect(report.message).toBe("Safe deploy failed: Panic(18)");
  });

  it("formats an unmapped uint256 panic code as its exact decimal", () => {
    const huge = ethers.MaxUint256;
    const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
      ["uint256"],
      [huge]
    );
    const panicData = `0x4e487b71${encoded.slice(2)}`;
    const report = formatSafeDeployError({ data: panicData });

    expect(report.message).toBe(
      `Safe deploy failed: Panic(${huge.toString()})`
    );
  });

  it("formats create2 call failed as already-deployed", () => {
    const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
      ["string"],
      ["Create2 call failed"]
    );
    const errorData = `0x08c379a0${encoded.slice(2)}`;
    const report = formatSafeDeployError({ data: errorData });

    expect(report.kind).toBe("already-deployed");
    expect(report.message).toContain("A Safe is already deployed");
  });

  it("keeps signed transactions and provider keys out of an unknown error", () => {
    const signed = `0xf85f800182520894${"11".repeat(20)}80801ba0${"22".repeat(32)}a0${"33".repeat(32)}`;
    const report = formatSafeDeployError(
      new Error(
        `could not coalesce error (payload={ "params": [ "${signed}" ] }, requestUrl="https://eth-mainnet.g.alchemy.com/v2/FAKE_TEST_KEY_DO_NOT_USE_AAAA")`
      )
    );

    expect(report.kind).toBe("unknown");
    expect(report.message).not.toContain(signed.slice(2));
    expect(report.message).not.toContain("FAKE_TEST_KEY_DO_NOT_USE_AAAA");
    expect(report.message).toContain("could not coalesce error");
  });
});
