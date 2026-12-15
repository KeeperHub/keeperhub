/**
 * Shared vi.mock factories for step-file tests (the standard preamble from
 * plugins/CLAUDE.md). Use the async-import form so vitest's mock hoisting
 * stays correct - the factory resolves this module lazily, after hoisting:
 *
 *   vi.mock("@/lib/workflow/executor/step-handler", async () =>
 *     (await import("../mocks/step-mocks")).stepHandlerPassthrough()
 *   );
 *
 * Only the invariant passthrough shapes live here. Mocks whose bodies differ
 * per test (db row shapes, logging spies with per-test categories) stay local
 * to their test files.
 */

import { vi } from "vitest";
import { WALLET_ERROR, WALLET_SOURCE } from "@/lib/org-wallets/constants";

export function stepHandlerPassthrough() {
  return {
    runPluginStep: (
      _options: unknown,
      input: unknown,
      fn: (input: unknown) => unknown
    ) => fn(input),
    withStepLogging: (_input: unknown, fn: () => unknown) => fn(),
  };
}

export function pluginMetricsPassthrough() {
  return {
    withPluginMetrics: (_opts: unknown, fn: () => unknown) => fn(),
  };
}

export function utilsGetErrorMessage() {
  return {
    getErrorMessage: (e: unknown) =>
      e instanceof Error ? e.message : String(e),
  };
}

type WalletRefusal = { ok: false; code: string; message: string };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A test's mock of an export; undefined when the module lacks it or it is real. */
function optionalExport<M extends object, K extends keyof M>(
  module: M,
  name: K
): M[K] | undefined {
  // Listing names never reads a missing export, which a vi.mock module refuses.
  if (!Object.keys(module).includes(String(name))) {
    return;
  }
  const value = module[name];
  return vi.isMockFunction(value) ? value : undefined;
}

/**
 * Stands in for lib/org-wallets/run-wallet in step tests written before
 * per-workflow wallets: every step signs with the primary wallet, read from
 * the test's own wallet-helpers mock, and its Safe mode from the test's
 * signer-resolver mock. Use as:
 *
 *   vi.mock("@/lib/org-wallets/run-wallet", async () =>
 *     (await import("../mocks/step-mocks")).primaryRunWallet()
 *   );
 */
export async function primaryRunWallet() {
  const helpers = await import("@/lib/web3/wallet-helpers");
  const resolver = await import("@/lib/safe/signer-resolver");

  async function primary(organizationId: string) {
    const refused = (error: unknown): WalletRefusal => ({
      ok: false,
      code: WALLET_ERROR.NO_PRIMARY,
      message: messageOf(error),
    });
    const readWallet = optionalExport(helpers, "getOrganizationWallet");
    const readAddress = optionalExport(helpers, "getOrganizationWalletAddress");
    let address = "0x0000000000000000000000000000000000000001";
    let turnkeySubOrgId: string | null = null;
    try {
      if (readWallet) {
        const wallet = await readWallet(organizationId);
        address = wallet.walletAddress;
        turnkeySubOrgId = wallet.turnkeySubOrgId ?? null;
      } else if (readAddress) {
        address = await readAddress(organizationId);
      }
    } catch (error) {
      return refused(error);
    }
    return {
      ok: true as const,
      wallet: {
        id: "wallet-primary",
        address,
        turnkeySubOrgId,
        isPrimary: true,
        source: WALLET_SOURCE.PRIMARY,
      },
    };
  }

  return {
    primarySigningWallet: primary,
    runSigningWallet: (_context: unknown, organizationId: string) =>
      primary(organizationId),
    runOwnSigningWallet: (_context: unknown, organizationId: string) =>
      primary(organizationId),
    stepSigningWallet: (_context: unknown, organizationId: string) =>
      primary(organizationId),
    stepOwnSigningWallet: (_context: unknown, organizationId: string) =>
      primary(organizationId),
    noteReplayedWallet: async (): Promise<void> => undefined,
    chosenSigningWallet: (organizationId: string) => primary(organizationId),
    resolveStepSigner: async (input: {
      organizationId: string;
      chainId: number;
      web3Connection?: string | null;
    }) => {
      const found = await primary(input.organizationId);
      if (!found.ok) {
        return found;
      }
      const signerMode = await resolver.resolveSignerForNode({
        organizationId: input.organizationId,
        chainId: input.chainId,
        web3Connection: input.web3Connection,
      });
      return { ok: true as const, wallet: found.wallet, signerMode };
    },
  };
}

type FallbackCall = { chosen: unknown; need: () => Promise<unknown> };

/** The fallback check the stand-in below calls; a test may make it move. */
export const walletForSpendSpy = vi.fn(
  (
    input: FallbackCall
  ): Promise<
    { ok: true; wallet: unknown } | { ok: false; code: string; message: string }
  > => Promise.resolve({ ok: true as const, wallet: input.chosen })
);

/** lib/org-wallets/fallback with no fallback: every send keeps its wallet. */
export function noWalletFallback() {
  return {
    walletForSpend: (input: FallbackCall) => walletForSpendSpy(input),
  };
}
