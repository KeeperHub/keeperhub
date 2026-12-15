import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

// Keep the SSRF guard's `instanceof SsrfBlockedError` check working while
// avoiding loading the real server-only safe-fetch module (undici/sentry).
const { assertUrlIsPublic, FakeSsrfBlockedError, mockLogSecurityEvent } =
  vi.hoisted(() => {
    class HoistedSsrfBlockedError extends Error {}
    return {
      assertUrlIsPublic: vi.fn(),
      FakeSsrfBlockedError: HoistedSsrfBlockedError,
      mockLogSecurityEvent: vi.fn(),
    };
  });
vi.mock("@/lib/logging", () => ({ logSecurityEvent: mockLogSecurityEvent }));
vi.mock("@/lib/safe-fetch", () => ({
  assertUrlIsPublic,
  currentSafeFetchCaller: () => ({ userId: "user-1", organizationId: "org-1" }),
  SsrfBlockedError: FakeSsrfBlockedError,
}));

const { testFn, getIntegration, getCredentialMapping } = vi.hoisted(() => ({
  testFn: vi.fn(),
  getIntegration: vi.fn(),
  getCredentialMapping: vi.fn(),
}));
vi.mock("@/plugins/registry", () => ({
  getIntegration,
  getCredentialMapping,
}));

import { handlePluginTest } from "@/lib/db/test-connection";

const URL_FIELD = {
  id: "apiUrl",
  label: "Blockscout Instance URL",
  type: "url" as const,
  configKey: "apiUrl",
  envVar: "BLOCKSCOUT_API_URL",
};

function pluginWithUrlField() {
  return {
    type: "blockscout",
    formFields: [
      URL_FIELD,
      {
        id: "apiKey",
        label: "API Key",
        type: "password" as const,
        configKey: "apiKey",
        envVar: "BLOCKSCOUT_API_KEY",
      },
    ],
    testConfig: { getTestFunction: () => Promise.resolve(testFn) },
  };
}

describe("handlePluginTest url-field SSRF guard", () => {
  beforeEach(() => {
    assertUrlIsPublic.mockReset();
    mockLogSecurityEvent.mockReset();
    testFn.mockReset();
    getIntegration.mockReset();
    getCredentialMapping.mockReset().mockReturnValue({});
  });

  it("blocks a url field pointing at an internal address and never runs the test", async () => {
    getIntegration.mockReturnValue(pluginWithUrlField());
    assertUrlIsPublic.mockRejectedValue(
      new FakeSsrfBlockedError(
        "Outbound request to 169.254.169.254 blocked by SSRF policy (link-local)."
      )
    );

    const result = await handlePluginTest("blockscout", {
      apiUrl: "http://169.254.169.254",
    });

    expect(result.status).toBe("error");
    expect(result.message).toContain("Blockscout Instance URL");
    expect(testFn).not.toHaveBeenCalled();
    expect(mockLogSecurityEvent).toHaveBeenCalledWith(
      "ssrf_connection_blocked",
      expect.objectContaining({
        plugin: "blockscout",
        userId: "user-1",
        organizationId: "org-1",
      })
    );
  });

  it("allows a public url field and runs the test", async () => {
    getIntegration.mockReturnValue(pluginWithUrlField());
    assertUrlIsPublic.mockResolvedValue(undefined);
    testFn.mockResolvedValue({ success: true });

    const result = await handlePluginTest("blockscout", {
      apiUrl: "https://eth.blockscout.com",
    });

    expect(assertUrlIsPublic).toHaveBeenCalledWith(
      "https://eth.blockscout.com"
    );
    expect(testFn).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("success");
  });

  it("skips an empty url field and still runs the test", async () => {
    getIntegration.mockReturnValue(pluginWithUrlField());
    testFn.mockResolvedValue({ success: true });

    const result = await handlePluginTest("blockscout", {});

    expect(assertUrlIsPublic).not.toHaveBeenCalled();
    expect(testFn).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("success");
  });
});

describe("handlePluginTest url-field SSRF guard for secret url fields", () => {
  it("still checks a url field flagged secret", async () => {
    assertUrlIsPublic
      .mockReset()
      .mockRejectedValue(
        new FakeSsrfBlockedError("blocked by SSRF policy (private).")
      );
    testFn.mockReset();
    getCredentialMapping.mockReset().mockReturnValue({});
    getIntegration.mockReturnValue({
      type: "evm-chain",
      formFields: [
        {
          id: "rpcUrl",
          label: "JSON-RPC URL",
          type: "url" as const,
          secret: true,
          configKey: "EVM_CHAIN_RPC_URL",
        },
      ],
      testConfig: { getTestFunction: () => Promise.resolve(testFn) },
    });

    const result = await handlePluginTest("evm-chain", {
      EVM_CHAIN_RPC_URL: "http://10.0.0.1",
    });

    expect(result.status).toBe("error");
    expect(assertUrlIsPublic).toHaveBeenCalledWith("http://10.0.0.1");
    expect(testFn).not.toHaveBeenCalled();
  });

  it("does not echo a malformed secret url in the error", async () => {
    assertUrlIsPublic
      .mockReset()
      .mockRejectedValue(new TypeError("Invalid URL: not-a-url-key123"));
    testFn.mockReset();
    getCredentialMapping.mockReset().mockReturnValue({});
    getIntegration.mockReturnValue({
      type: "evm-chain",
      formFields: [
        {
          id: "rpcUrl",
          label: "JSON-RPC URL",
          type: "url" as const,
          secret: true,
          configKey: "EVM_CHAIN_RPC_URL",
        },
      ],
      testConfig: { getTestFunction: () => Promise.resolve(testFn) },
    });

    const result = await handlePluginTest("evm-chain", {
      EVM_CHAIN_RPC_URL: "not-a-url-key123",
    });

    expect(result.status).toBe("error");
    expect(result.message).not.toContain("key123");
  });
});
