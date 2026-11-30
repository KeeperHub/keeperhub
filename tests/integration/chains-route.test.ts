/**
 * Integration Tests for /api/chains route
 *
 * Tests the chains listing API endpoint used by the chain-select component.
 * Verifies:
 * - Only enabled chains are returned by default
 * - includeDisabled=true returns all chains
 * - Response format matches ChainResponse type
 * - Explorer configs are joined correctly
 *
 * Run with: pnpm vitest tests/integration/chains-route.test.ts
 */

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock server-only module
vi.mock("server-only", () => ({}));

// Mock database
let mockQueryResult: unknown[] = [];

// One db object for every import, so a fresh route module (vi.resetModules) shares it.
const { mockWhere, mockLogWarn, mockDb } = vi.hoisted(() => ({
  mockWhere: vi.fn(),
  mockLogWarn: vi.fn(),
  mockDb: { select: vi.fn() },
}));

// A builder that takes any number of left joins, then where().
const createQueryBuilder = (): {
  leftJoin: () => unknown;
  where: (condition: unknown) => Promise<unknown[]>;
} => ({
  leftJoin: vi.fn(() => createQueryBuilder()),
  where: mockWhere,
});

vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logWarn: mockLogWarn,
}));

mockDb.select.mockImplementation(() => ({
  from: vi.fn(() => createQueryBuilder()),
}));

vi.mock("@/lib/db", () => ({ db: mockDb }));

// Import route after mocks are set up
import { eq } from "drizzle-orm";
import { GET } from "@/app/api/chains/route";
import { chains } from "@/lib/db/schema";

// Test fixtures
const mockChains = {
  ethereumWithExplorer: {
    chain: {
      id: "chain_1",
      chainId: 1,
      name: "Ethereum Mainnet",
      symbol: "ETH",
      chainType: "evm",
      defaultPrimaryRpc: "https://eth.example.com",
      defaultFallbackRpc: "https://eth-backup.example.com",
      isTestnet: false,
      isEnabled: true,
    },
    explorer: {
      explorerUrl: "https://etherscan.io",
      explorerApiUrl: "https://api.etherscan.io/v2/api",
      explorerApiType: "etherscan",
    },
  },
  sepoliaWithExplorer: {
    chain: {
      id: "chain_11155111",
      chainId: 11_155_111,
      name: "Sepolia Testnet",
      symbol: "ETH",
      chainType: "evm",
      defaultPrimaryRpc: "https://sepolia.example.com",
      defaultFallbackRpc: null,
      isTestnet: true,
      isEnabled: true,
    },
    explorer: {
      explorerUrl: "https://sepolia.etherscan.io",
      explorerApiUrl: "https://api-sepolia.etherscan.io/v2/api",
      explorerApiType: "etherscan",
    },
  },
  baseWithExplorer: {
    chain: {
      id: "chain_8453",
      chainId: 8453,
      name: "Base",
      symbol: "ETH",
      chainType: "evm",
      defaultPrimaryRpc: "https://base.example.com",
      defaultFallbackRpc: "https://base-backup.example.com",
      isTestnet: false,
      isEnabled: true,
    },
    explorer: {
      explorerUrl: "https://basescan.org",
      explorerApiUrl: "https://api.basescan.org/api",
      explorerApiType: "etherscan",
    },
  },
  tempoDisabled: {
    chain: {
      id: "chain_4217",
      chainId: 4217,
      name: "Tempo",
      symbol: "USD",
      chainType: "evm",
      defaultPrimaryRpc: "https://tempo.example.com",
      defaultFallbackRpc: null,
      isTestnet: false,
      isEnabled: false, // Disabled chain
    },
    explorer: {
      explorerUrl: "https://explorer.tempo.xyz",
      explorerApiUrl: "https://explorer.tempo.xyz/api",
      explorerApiType: "blockscout",
    },
  },
  solanaNoExplorer: {
    chain: {
      id: "chain_101",
      chainId: 101,
      name: "Solana",
      symbol: "SOL",
      chainType: "solana",
      defaultPrimaryRpc: "https://solana.example.com",
      defaultFallbackRpc: null,
      isTestnet: false,
      isEnabled: true,
    },
    explorer: null, // No explorer config
  },
};

// Helper to create a mock request
function createRequest(url: string): NextRequest {
  return new NextRequest(new URL(url, "http://localhost:3000"));
}

describe("/api/chains route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQueryResult = [];
    mockWhere.mockReset();
    mockWhere.mockImplementation(() => Promise.resolve(mockQueryResult));
  });

  describe("GET /api/chains", () => {
    it("should return only enabled chains by default", async () => {
      // Setup: Return enabled chains only
      mockQueryResult = [
        mockChains.ethereumWithExplorer,
        mockChains.sepoliaWithExplorer,
        mockChains.baseWithExplorer,
        mockChains.solanaNoExplorer,
      ];

      const request = createRequest("/api/chains");
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data).toHaveLength(4);

      // Verify all returned chains are enabled
      for (const chain of data) {
        expect(chain.isEnabled).toBe(true);
      }
    });

    it("should return all chains when includeDisabled=true", async () => {
      // Setup: Return all chains including disabled
      mockQueryResult = [
        mockChains.ethereumWithExplorer,
        mockChains.sepoliaWithExplorer,
        mockChains.baseWithExplorer,
        mockChains.tempoDisabled,
        mockChains.solanaNoExplorer,
      ];

      const request = createRequest("/api/chains?includeDisabled=true");
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data).toHaveLength(5);

      // Verify disabled chain is included
      const tempoChain = data.find(
        (c: { chainId: number }) => c.chainId === 4217
      );
      expect(tempoChain).toBeDefined();
      expect(tempoChain.isEnabled).toBe(false);
      // No filter at all.
      expect(mockWhere).toHaveBeenCalledWith(undefined);
    });

    it("filters on enabled chains by default", async () => {
      await GET(createRequest("/api/chains"));
      expect(mockWhere).toHaveBeenCalledTimes(1);
      expect(mockWhere.mock.calls[0][0]).toEqual(eq(chains.isEnabled, true));
    });

    it("should return correct response format for ChainResponse", async () => {
      mockQueryResult = [mockChains.ethereumWithExplorer];

      const request = createRequest("/api/chains");
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data).toHaveLength(1);

      const chain = data[0];
      // Verify all expected fields are present
      expect(chain).toHaveProperty("id", "chain_1");
      expect(chain).toHaveProperty("chainId", 1);
      expect(chain).toHaveProperty("name", "Ethereum Mainnet");
      expect(chain).toHaveProperty("symbol", "ETH");
      expect(chain).toHaveProperty("chainType", "evm");
      // SECURITY: defaultPrimaryRpc / defaultFallbackRpc must NOT be returned
      // by the public endpoint (some entries embed provider API keys).
      expect(chain).not.toHaveProperty("defaultPrimaryRpc");
      expect(chain).not.toHaveProperty("defaultFallbackRpc");
      expect(chain).toHaveProperty("explorerUrl", "https://etherscan.io");
      expect(chain).toHaveProperty(
        "explorerApiUrl",
        "https://api.etherscan.io/v2/api"
      );
      expect(chain).toHaveProperty("explorerApiType", "etherscan");
      expect(chain).toHaveProperty("isTestnet", false);
      expect(chain).toHaveProperty("isEnabled", true);
      // No gas config on the row: the default tip limit.
      expect(chain).toHaveProperty("tipLimitGwei", 500);
    });

    it("reports the tip limit as the gas strategy reads it: default, chain override, row config", async () => {
      const withGas = (chainId: number, gasConfig: unknown) => ({
        ...mockChains.ethereumWithExplorer,
        chain: { ...mockChains.ethereumWithExplorer.chain, chainId, gasConfig },
      });
      mockQueryResult = [
        withGas(1, null),
        withGas(8453, {}),
        withGas(1, { maxPriorityFeeGwei: 42 }),
        withGas(1, { maxPriorityFeeGwei: "x" }),
      ];
      const response = await GET(createRequest("/api/chains"));
      const data = (await response.json()) as { tipLimitGwei: unknown }[];
      expect(data.map((chain) => chain.tipLimitGwei)).toEqual([
        500,
        5,
        42,
        null,
      ]);
    });

    it("reports a private relay only with the flag on and a relay URL set, never the URL", async () => {
      const withRelay = (
        usePrivateMempoolRpc: boolean,
        defaultPrivateRpcUrl: string | null
      ) => ({
        ...mockChains.ethereumWithExplorer,
        chain: {
          ...mockChains.ethereumWithExplorer.chain,
          usePrivateMempoolRpc,
          defaultPrivateRpcUrl,
        },
      });
      mockQueryResult = [
        withRelay(true, "https://relay.example"),
        withRelay(true, null),
        withRelay(false, "https://relay.example"),
      ];

      const data = await (await GET(createRequest("/api/chains"))).json();

      expect(
        data.map(
          (chain: { usePrivateMempoolRpc: boolean }) =>
            chain.usePrivateMempoolRpc
        )
      ).toEqual([true, false, false]);
      expect(JSON.stringify(data)).not.toContain("relay.example");
    });

    it("lists bundle-capable builder labels in stored order, never their URLs", async () => {
      mockQueryResult = [
        {
          ...mockChains.ethereumWithExplorer,
          chain: {
            ...mockChains.ethereumWithExplorer.chain,
            builderRpcUrls: [
              {
                label: "zeta",
                url: "https://zeta.builder.example",
                methods: ["bundle"],
              },
              {
                label: "alpha",
                url: "https://alpha.builder.example",
                methods: ["bundle", "raw"],
              },
              {
                label: "rawonly",
                url: "https://raw.builder.example",
                methods: ["raw"],
              },
              {
                label: "Bad Name",
                url: "https://bad.builder.example",
                methods: ["bundle"],
              },
            ],
          },
        },
        mockChains.sepoliaWithExplorer,
      ];

      const data = await (await GET(createRequest("/api/chains"))).json();

      expect(
        data.map((chain: { bundleBuilders: string[] }) => chain.bundleBuilders)
      ).toEqual([["zeta", "alpha"], []]);
      expect(JSON.stringify(data)).not.toContain("builder.example");
    });

    it("should handle chains without explorer config", async () => {
      mockQueryResult = [mockChains.solanaNoExplorer];

      const request = createRequest("/api/chains");
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data).toHaveLength(1);

      const chain = data[0];
      expect(chain.chainId).toBe(101);
      expect(chain.name).toBe("Solana");
      // Explorer fields should be null when no explorer config
      expect(chain.explorerUrl).toBeNull();
      expect(chain.explorerApiUrl).toBeNull();
      expect(chain.explorerApiType).toBeNull();
    });

    it("should return empty array when no chains exist", async () => {
      mockQueryResult = [];

      const request = createRequest("/api/chains");
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data).toEqual([]);
    });

    it("should separate mainnets and testnets correctly", async () => {
      mockQueryResult = [
        mockChains.ethereumWithExplorer, // mainnet
        mockChains.sepoliaWithExplorer, // testnet
        mockChains.baseWithExplorer, // mainnet
      ];

      const request = createRequest("/api/chains");
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);

      const mainnets = data.filter((c: { isTestnet: boolean }) => !c.isTestnet);
      const testnets = data.filter((c: { isTestnet: boolean }) => c.isTestnet);

      expect(mainnets).toHaveLength(2);
      expect(testnets).toHaveLength(1);
      expect(testnets[0].name).toBe("Sepolia Testnet");
    });

    it("should support filtering by chain type for frontend", async () => {
      // This test verifies the data can be filtered by chainType on the client
      mockQueryResult = [
        mockChains.ethereumWithExplorer,
        mockChains.baseWithExplorer,
        mockChains.solanaNoExplorer,
      ];

      const request = createRequest("/api/chains");
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);

      // Frontend can filter by chainType
      const evmChains = data.filter(
        (c: { chainType: string }) => c.chainType === "evm"
      );
      const solanaChains = data.filter(
        (c: { chainType: string }) => c.chainType === "solana"
      );

      expect(evmChains).toHaveLength(2);
      expect(solanaChains).toHaveLength(1);
    });
  });

  describe("bundleBuilderShares", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const mainnet = (sharesMeasuredAt: Date | null, shares: unknown) => ({
      ...mockChains.ethereumWithExplorer,
      chain: {
        ...mockChains.ethereumWithExplorer.chain,
        builderRpcUrls: [
          {
            label: "titan",
            url: "https://titan.builder.example",
            methods: ["bundle"],
          },
        ],
      },
      sharesMeasuredAt,
      shares,
    });

    it("maps each listed label to the builder it reaches", async () => {
      mockQueryResult = [
        {
          ...mockChains.ethereumWithExplorer,
          chain: {
            ...mockChains.ethereumWithExplorer.chain,
            builderRpcUrls: ["flashbots", "beaverbuild", "titan", "custom"].map(
              (label) => ({
                label,
                url: `https://${label}.builder.example`,
                methods: ["bundle"],
              })
            ),
          },
          sharesMeasuredAt: null,
          shares: null,
        },
        mockChains.sepoliaWithExplorer,
      ];
      const data = await (await GET(createRequest("/api/chains"))).json();
      expect(data[0].bundleBuilderOf).toEqual({
        flashbots: "buildernet",
        beaverbuild: "buildernet",
        titan: "titan",
      });
      expect(data[1].bundleBuilderOf).toEqual({});
    });

    it("maps no label on a chain whose builders are not measured", async () => {
      mockQueryResult = [
        {
          ...mockChains.ethereumWithExplorer,
          chain: {
            ...mockChains.ethereumWithExplorer.chain,
            chainId: 990_003,
            builderRpcUrls: [
              {
                label: "titan",
                url: "https://titan.builder.example",
                methods: ["bundle"],
              },
            ],
          },
          sharesMeasuredAt: null,
          shares: null,
        },
      ];
      const data = await (await GET(createRequest("/api/chains"))).json();
      expect(data[0].bundleBuilders).toEqual(["titan"]);
      expect(data[0].bundleBuilderOf).toEqual({});
    });

    it("gives the measurement time and numeric shares, selecting no ops column", async () => {
      const measured = new Date(Date.now() - DAY);
      mockQueryResult = [
        mainnet(measured, { titan: 0.5, buildernet: 0.25, bad: "x" }),
        {
          ...mockChains.sepoliaWithExplorer,
          sharesMeasuredAt: measured,
          shares: { titan: 0.5 },
        },
      ];
      const data = await (await GET(createRequest("/api/chains"))).json();
      expect(data[0].bundleBuilderShares).toEqual({
        measuredAt: measured.toISOString(),
        shares: { titan: 0.5, buildernet: 0.25 },
      });
      // No builders: no shares.
      expect(data[1].bundleBuilderShares).toBeNull();
      const { db } = await import("@/lib/db");
      expect(Object.keys(vi.mocked(db.select).mock.calls[0][0] ?? {})).toEqual([
        "chain",
        "explorer",
        "sharesMeasuredAt",
        "shares",
      ]);
      expect(JSON.stringify(data)).not.toMatch(
        /tagOnly|tag_only|topUnattributed|unattributed|coverage|lastError|lowRuns|runState/
      );
    });

    it("leaves out a share counted by a copyable tag alone (no fee recipient)", async () => {
      const measured = new Date(Date.now() - DAY);
      mockQueryResult = [
        mainnet(measured, { titan: 0.4, btcs: 0.2, unknown: 0.1 }),
      ];
      const data = await (await GET(createRequest("/api/chains"))).json();
      expect(data[0].bundleBuilderShares).toEqual({
        measuredAt: measured.toISOString(),
        shares: { titan: 0.4 },
      });
    });

    it("is null when never measured or measured over 30 days ago", async () => {
      mockQueryResult = [
        mainnet(null, null),
        mainnet(new Date(Date.now() - 31 * DAY), { titan: 0.5 }),
        mainnet(new Date(Date.now() - 29 * DAY), { titan: 0.5 }),
      ];
      const data = await (await GET(createRequest("/api/chains"))).json();
      expect(
        data.map(
          (chain: { bundleBuilderShares: unknown }) =>
            chain.bundleBuilderShares !== null
        )
      ).toEqual([false, false, true]);
    });

    it("keeps shares exactly 30 days old and drops them 1 ms later", async () => {
      const now = Date.parse("2026-11-28T12:00:00Z");
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      try {
        mockQueryResult = [
          mainnet(new Date(now - 30 * DAY), { titan: 0.5 }),
          mainnet(new Date(now - 30 * DAY - 1), { titan: 0.5 }),
        ];
        const data = await (await GET(createRequest("/api/chains"))).json();
        expect(
          data.map(
            (chain: { bundleBuilderShares: unknown }) =>
              chain.bundleBuilderShares !== null
          )
        ).toEqual([true, false]);
      } finally {
        vi.useRealTimers();
      }
    });

    // drizzle wraps the Postgres error; the SQLSTATE is on its cause.
    const sqlError = (code: string) =>
      Object.assign(new Error("Failed query"), {
        cause: Object.assign(new Error("postgres"), { code }),
      });

    // A fresh route module, so its once-per-process log flag starts unset.
    const freshGet = async (): Promise<typeof GET> => {
      vi.resetModules();
      return (await import("@/app/api/chains/route")).GET;
    };

    it.each(["42P01", "42703"])(
      "lists the chains without shares while builder_coverage is missing (%s)",
      async (code) => {
        const get = await freshGet();
        mockWhere.mockImplementationOnce(() => Promise.reject(sqlError(code)));
        mockQueryResult = [mockChains.ethereumWithExplorer];
        const response = await get(createRequest("/api/chains"));
        expect(response.status).toBe(200);
        const data = await response.json();
        expect(data).toHaveLength(1);
        expect(data[0].bundleBuilderShares).toBeNull();
        expect(mockWhere).toHaveBeenCalledTimes(2);
        expect(mockLogWarn).toHaveBeenCalledTimes(1);
        expect(mockLogWarn.mock.calls[0][0]).toBe(
          `[Chains] Builder shares unavailable (${code})`
        );
      }
    );

    it("logs the missing table once per process, not on every request", async () => {
      const get = await freshGet();
      mockWhere.mockImplementation(
        (): Promise<unknown[]> =>
          mockWhere.mock.calls.length % 2 === 1
            ? Promise.reject(sqlError("42P01"))
            : Promise.resolve([mockChains.ethereumWithExplorer])
      );
      for (let request = 0; request < 3; request++) {
        const response = await get(createRequest("/api/chains"));
        expect(response.status).toBe(200);
      }
      expect(mockWhere).toHaveBeenCalledTimes(6);
      expect(mockLogWarn).toHaveBeenCalledTimes(1);
    });

    it("fails on any other error, without a second query", async () => {
      mockWhere.mockImplementationOnce(() => Promise.reject(sqlError("57014")));
      const response = await GET(createRequest("/api/chains"));
      expect(response.status).toBe(500);
      expect(mockWhere).toHaveBeenCalledTimes(1);
      expect(mockLogWarn).not.toHaveBeenCalled();
    });
  });

  describe("error handling", () => {
    it("should return 500 on database error", async () => {
      // Mock a database error
      const { db } = await import("@/lib/db");
      vi.mocked(db.select).mockImplementationOnce(() => {
        throw new Error("Database connection failed");
      });

      const request = createRequest("/api/chains");
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(500);
      expect(data).toHaveProperty("error", "Failed to get chains");
      expect(data).toHaveProperty("details");
    });
  });
});
