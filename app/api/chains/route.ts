import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { builderCoverage, chains, explorerConfigs } from "@/lib/db/schema";
import { ErrorCategory, logSystemError, logWarn } from "@/lib/logging";
import { builderLabels } from "@/lib/rpc/rpc-config";
import {
  BUILDER_TAGS,
  hasFeeRecipient,
  LABEL_BUILDERS,
} from "@/lib/web3/bundles/builder-coverage";
import {
  type BuilderShares,
  SHARES_MAX_AGE_MS,
} from "@/lib/web3/bundles/builder-shares";
import { chainTipLimitGwei } from "@/lib/web3/gas-strategy";
import { chainHasPrivateRelay } from "@/lib/web3/send-mode";

export type ChainResponse = {
  id: string;
  chainId: number;
  name: string;
  symbol: string;
  chainType: string;
  explorerUrl: string | null;
  explorerAddressPath: string | null;
  explorerApiUrl: string | null;
  explorerApiType: string | null;
  isTestnet: boolean;
  isEnabled: boolean;
  // The chain has a private relay: the flag on and a relay URL set (never sent).
  usePrivateMempoolRpc: boolean;
  // Labels of the chain's bundle-capable builders, in order (never URLs).
  bundleBuilders: string[];
  // The highest tip the gas estimate picks here (gwei); bundle tips stop there too.
  tipLimitGwei: number | null;
  // The builder each bundleBuilders label reaches (the key of bundleBuilderShares.shares).
  bundleBuilderOf: Record<string, string>;
  // Each builder's share of sampled blocks, for information; null when not measured in 30 days.
  bundleBuilderShares: BuilderShares | null;
};

export type GetChainsResponse = ChainResponse[];

type ChainRow = {
  chain: typeof chains.$inferSelect;
  explorer: typeof explorerConfigs.$inferSelect | null;
  sharesMeasuredAt: Date | null;
  shares: Record<string, unknown> | null;
};

// Postgres codes for a missing table or column: builder_coverage not migrated yet.
const MISSING_RELATION_CODES = new Set(["42P01", "42703"]);
// The fallback is logged once per process, not on every request.
let missingLogged = false;

function sqlStateOf(error: unknown): string | undefined {
  const fields = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = fields?.code ?? fields?.cause?.code;
  return typeof code === "string" ? code : undefined;
}

// The chains with their explorer and ONLY measured_at and shares of the builder measurement;
// listed without shares only while builder_coverage is missing.
async function selectChains(includeDisabled: boolean): Promise<ChainRow[]> {
  const where = includeDisabled ? undefined : eq(chains.isEnabled, true);
  let missingCode: string | undefined;
  try {
    return await db
      .select({
        chain: chains,
        explorer: explorerConfigs,
        sharesMeasuredAt: builderCoverage.measuredAt,
        shares: builderCoverage.shares,
      })
      .from(chains)
      .leftJoin(explorerConfigs, eq(chains.chainId, explorerConfigs.chainId))
      .leftJoin(builderCoverage, eq(chains.chainId, builderCoverage.chainId))
      .where(where);
  } catch (error) {
    missingCode = sqlStateOf(error);
    if (!(missingCode && MISSING_RELATION_CODES.has(missingCode))) {
      throw error;
    }
  }
  const rows = await db
    .select({ chain: chains, explorer: explorerConfigs })
    .from(chains)
    .leftJoin(explorerConfigs, eq(chains.chainId, explorerConfigs.chainId))
    .where(where);
  if (!missingLogged) {
    missingLogged = true;
    logWarn(`[Chains] Builder shares unavailable (${missingCode})`, {
      endpoint: "/api/chains",
    });
  }
  return rows.map((row) => ({ ...row, sharesMeasuredAt: null, shares: null }));
}

// Empty on a chain whose builders are not measured.
function bundleBuilderOf(
  chainId: number,
  labels: readonly string[]
): Record<string, string> {
  const builders: Record<string, string> = {};
  if (!Object.hasOwn(BUILDER_TAGS, chainId)) {
    return builders;
  }
  for (const label of labels) {
    if (Object.hasOwn(LABEL_BUILDERS, label)) {
      builders[label] = LABEL_BUILDERS[label];
    }
  }
  return builders;
}

// Numbers only, nothing measured over 30 days ago, and only builders known by a fee
// recipient: a share counted by an extraData tag alone could be any builder's.
function builderSharesOf(row: ChainRow, now: number): BuilderShares | null {
  const measured = row.sharesMeasuredAt?.getTime();
  if (
    measured === undefined ||
    !Number.isFinite(measured) ||
    now - measured > SHARES_MAX_AGE_MS ||
    row.shares === null ||
    typeof row.shares !== "object"
  ) {
    return null;
  }
  const shares: Record<string, number> = {};
  for (const [builder, share] of Object.entries(row.shares)) {
    if (
      typeof share === "number" &&
      Number.isFinite(share) &&
      hasFeeRecipient(row.chain.chainId, builder)
    ) {
      shares[builder] = share;
    }
  }
  return { measuredAt: new Date(measured).toISOString(), shares };
}

/**
 * GET /api/chains
 * List all available chains with explorer configuration
 *
 * Query params:
 * - includeDisabled: "true" to include disabled chains (default: false)
 */
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const includeDisabled = searchParams.get("includeDisabled") === "true";

    const results = await selectChains(includeDisabled);
    const now = Date.now();

    // SECURITY: defaultPrimaryRpc / defaultFallbackRpc are intentionally NOT
    // returned. Some entries embed provider API keys (Infura, Alchemy) and the
    // response is publicly cacheable. Server-side callers read these fields
    // directly from the `chains` table.
    const response: GetChainsResponse = results.map((row) => {
      const { chain, explorer } = row;
      const bundleBuilders = builderLabels(chain.builderRpcUrls);
      return {
        id: chain.id,
        chainId: chain.chainId,
        name: chain.name,
        symbol: chain.symbol,
        chainType: chain.chainType,
        explorerUrl: explorer?.explorerUrl ?? null,
        explorerAddressPath: explorer?.explorerAddressPath ?? null,
        explorerApiUrl: explorer?.explorerApiUrl ?? null,
        explorerApiType: explorer?.explorerApiType ?? null,
        isTestnet: chain.isTestnet ?? false,
        isEnabled: chain.isEnabled ?? true,
        usePrivateMempoolRpc: chainHasPrivateRelay(chain),
        bundleBuilders,
        tipLimitGwei: chainTipLimitGwei(chain.chainId, chain.gasConfig),
        bundleBuilderOf: bundleBuilderOf(chain.chainId, bundleBuilders),
        bundleBuilderShares:
          bundleBuilders.length > 0 ? builderSharesOf(row, now) : null,
      };
    });

    return NextResponse.json(response);
  } catch (error) {
    logSystemError(ErrorCategory.DATABASE, "Failed to get chains", error, {
      endpoint: "/api/chains",
      operation: "get",
    });
    return NextResponse.json(
      {
        error: "Failed to get chains",
        details: error instanceof Error ? error.message : "Unknown error",
      },
      { status: 500 }
    );
  }
}
