import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const logs = vi.hoisted(() => ({
  logSystemError: vi.fn(),
  logSystemWarn: vi.fn(),
  logUserError: vi.fn(),
}));
vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  ...logs,
}));

import { SecretUrl } from "@/lib/rpc/engine/secret-url";
import { createPlatformSink } from "@/lib/rpc/engine/telemetry/platform-sink";
import { createRouteSink } from "@/lib/rpc/engine/telemetry/route-sink";
import { RpcTelemetryEventType } from "@/lib/rpc/engine/telemetry/sink";
import { RpcUsageAccumulator } from "@/lib/rpc/engine/telemetry/usage";
import {
  RpcChainType,
  type RpcEndpoint,
  RpcEndpointRole,
  RpcOrigin,
  type RpcRoute,
  RpcTransport,
} from "@/lib/rpc/engine/types";
import { noopMetricsCollector } from "@/lib/rpc/providers";

function platformSink(): ReturnType<typeof createPlatformSink> {
  return createPlatformSink({
    family: RpcChainType.EVM,
    chainName: "Ethereum",
    collector: noopMetricsCollector,
  });
}

function endpoint(origin: RpcOrigin): RpcEndpoint {
  return {
    origin,
    role: RpcEndpointRole.PRIMARY,
    transport: RpcTransport.HTTP,
    url: SecretUrl.parse(`https://${origin}.example.com/key`),
    configId: origin === RpcOrigin.ORG ? "cfg_main" : null,
    configName: origin === RpcOrigin.ORG ? "Main" : null,
  };
}

function orgRoute(): RpcRoute {
  return {
    key: "route-key",
    chain: {
      chainId: 1,
      name: "Ethereum",
      chainType: RpcChainType.EVM,
      isEnabled: true,
    },
    transport: RpcTransport.HTTP,
    primary: endpoint(RpcOrigin.ORG),
    fallback: endpoint(RpcOrigin.PLATFORM),
    organizationId: "org_1",
    ownRpcOnly: false,
    notices: [],
    broadcast: [],
  };
}

describe("rpc sink events", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reports two lagging KeeperHub endpoints as a warning, not an outage", () => {
    platformSink().event({
      type: RpcTelemetryEventType.BOTH_LAGGING,
      detail: "behind",
    });
    expect(logs.logSystemWarn).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("are behind for Ethereum"),
      "behind",
      expect.objectContaining({ event: "RPC_BOTH_ENDPOINTS_LAGGING" })
    );
    expect(logs.logSystemError).not.toHaveBeenCalled();
  });

  it("reports a KeeperHub relay serving another chain", () => {
    const error = new Error("serves chain 5");
    platformSink().event({
      type: RpcTelemetryEventType.RELAY_WRONG_CHAIN,
      error,
    });
    expect(logs.logSystemError).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("Private relay serves another chain"),
      error,
      expect.objectContaining({ chain: "Ethereum" })
    );
  });

  it("keeps both events about an organization's endpoints out of platform logs", () => {
    const sink = createRouteSink(orgRoute(), {
      platformSink: platformSink(),
      recorder: new RpcUsageAccumulator(),
    });
    sink.event({ type: RpcTelemetryEventType.BOTH_LAGGING, detail: "behind" });
    sink.event({
      type: RpcTelemetryEventType.RELAY_WRONG_CHAIN,
      error: new Error("serves chain 5"),
    });
    expect(logs.logSystemWarn).not.toHaveBeenCalled();
    expect(logs.logSystemError).not.toHaveBeenCalled();
  });
});
