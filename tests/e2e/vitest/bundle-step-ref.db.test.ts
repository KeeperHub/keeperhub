import "dotenv/config";
import { eq } from "drizzle-orm";
import { ethers } from "ethers";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// tests/setup.ts stubs @/lib/db; this test must read Postgres.
vi.unmock("@/lib/db");
vi.mock("@/lib/web3/explorer-link", () => ({
  resolveExplorerLink: async () => undefined,
}));
vi.mock("@/lib/workflow/executor/step-handler", () => ({
  withStepLogging: (_input: unknown, run: () => Promise<unknown>) => run(),
}));
vi.mock("@/lib/web3/bundles/rollout", () => ({
  isBundleSendEnabledForOrg: () => true,
  isBundleAutoFeeEnabledForOrg: () => false,
}));
vi.mock("@/lib/web3/bundles/builders", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/web3/bundles/builders")>()),
  loadChainBuilders: async () => [
    { name: "titan", url: "https://titan.example" },
  ],
}));
vi.mock("@/lib/web3/bundles/searcher-key", () => ({
  getOrgSearcherWallet: () => new ethers.Wallet(`0x${"5".repeat(64)}`),
  SearcherKeyError: class extends Error {},
}));
// The core is replaced by the bundle step's own route and record: the real
// write-contract.ts keys the reservation, the real write-contract-bundle.ts
// writes the row's entry, and the landing must match the two.
const core = vi.hoisted(() => ({
  send: undefined as
    | undefined
    | ((context: Record<string, unknown>) => Promise<unknown>),
}));
vi.mock("@/plugins/web3/steps/write-contract-core", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/plugins/web3/steps/write-contract-core")
  >()),
  writeContractCore: (input: { _context: Record<string, unknown> }) =>
    core.send?.(input._context),
}));

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = `bsr_${Date.now().toString(36)}_`;
const USER_ID = `${PREFIX}user`;
const ORG_ID = `${PREFIX}org`;
const WORKFLOW_ID = `${PREFIX}wf`;
const WALLET = `0x${"bc".repeat(20)}`;
const CHAIN_ID = 1;
const HASH = `0x${"7".repeat(64)}`;

async function cleanup(): Promise<void> {
  const client = postgres(DATABASE_URL, { max: 1 });
  try {
    await client`DELETE FROM pending_transactions WHERE wallet_address = ${WALLET}`;
    await client`DELETE FROM wallet_locks WHERE wallet_address = ${WALLET}`;
    await client`DELETE FROM workflow_executions WHERE workflow_id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM workflows WHERE id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM org_value_reservations WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM organization_spend_caps WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
  } finally {
    await client.end();
  }
}

const chainView = {
  getTransactionCount: async () => 7,
  getBlockNumber: async () => 100,
  getTransactionReceipt: async () => null,
  getTransaction: async () => null,
};

describe.skipIf(SKIP)("a bundle step's reservation and its landing", () => {
  let db: typeof import("@/lib/db").db;
  let schema: typeof import("@/lib/db/schema");
  let nonces: typeof import("@/lib/web3/nonce-manager");
  let ledger: typeof import("@/lib/execute/value-ledger");
  let ext: typeof import("@/lib/db/schema-extensions");

  beforeAll(async () => {
    await cleanup();
    ({ db } = await import("@/lib/db"));
    schema = await import("@/lib/db/schema");
    nonces = await import("@/lib/web3/nonce-manager");
    ledger = await import("@/lib/execute/value-ledger");
    ext = await import("@/lib/db/schema-extensions");
    // Loaded once here: the first import of the step outlasts a test's timeout.
    await import("@/plugins/web3/steps/write-contract");
    await import("@/plugins/web3/steps/write-contract-bundle");
    await db.insert(schema.users).values({
      id: USER_ID,
      name: "step ref owner",
      email: `${PREFIX}@ref.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(schema.organization).values({
      id: ORG_ID,
      name: "Ref",
      slug: ORG_ID.replaceAll("_", "-"),
      createdAt: new Date(),
    });
    await db.insert(schema.workflows).values({
      id: WORKFLOW_ID,
      name: WORKFLOW_ID,
      userId: USER_ID,
      organizationId: ORG_ID,
      nodes: [],
      edges: [],
    });
  }, 120_000);

  afterAll(async () => {
    await cleanup();
  });

  it.each([
    {
      nodeId: "write-1",
      iterationIndex: undefined,
      loopPass: undefined,
      ref: "::write-1",
    },
    {
      nodeId: "write-1",
      iterationIndex: 2,
      loopPass: undefined,
      ref: ":2:write-1",
    },
    // Pass 0 is today's key exactly.
    {
      nodeId: "write-1",
      iterationIndex: undefined,
      loopPass: 0,
      ref: "::write-1",
    },
    {
      nodeId: "write-1",
      iterationIndex: undefined,
      loopPass: 2,
      ref: ":@2:write-1",
    },
    { nodeId: "write-1", iterationIndex: 1, loopPass: 3, ref: ":1@3:write-1" },
    // A node id may hold a colon: it never reads as another node's pass.
    {
      nodeId: "write-1:2",
      iterationIndex: undefined,
      loopPass: undefined,
      ref: "::write-1:2",
    },
    {
      nodeId: "write-1:2",
      iterationIndex: 1,
      loopPass: 3,
      ref: ":1@3:write-1:2",
    },
    // An entry that stores pass 0 reads as no pass: never "@0".
    {
      nodeId: "write-1",
      iterationIndex: 1,
      loopPass: undefined,
      storedPass: 0,
      ref: ":1:write-1",
    },
  ] as {
    nodeId: string;
    iterationIndex?: number;
    loopPass?: number;
    storedPass?: number;
    ref: string;
  }[])(
    "counts the landed value once for the step that sent it (node $nodeId, iteration $iterationIndex, loop-back pass $loopPass, stored pass $storedPass)",
    async ({ nodeId, iterationIndex, loopPass, storedPass, ref }) => {
      const executionId = `${PREFIX}run${nodeId.length}_${iterationIndex ?? "x"}_${loopPass ?? "x"}_${storedPass ?? "x"}`;
      await db.insert(schema.workflowExecutions).values({
        id: executionId,
        workflowId: WORKFLOW_ID,
        userId: USER_ID,
        status: "running",
      });
      const { prepareBundleRoute } = await import(
        "@/plugins/web3/steps/write-contract-bundle"
      );
      core.send = async (context) => {
        const prepared = await prepareBundleRoute({
          organizationId: ORG_ID,
          chainId: CHAIN_ID,
          context,
          config: { sendMode: "bundle" },
        });
        if (!prepared.ok) {
          throw new Error(prepared.failure.error);
        }
        const { route } = prepared;
        // The reservation travels only as the lease, as the bundle send reads it at its nonce.
        const at = await route.valueLease?.at({
          chainId: CHAIN_ID,
          walletAddress: WALLET,
          nonce: 7,
        });
        if (!at?.allowed) {
          throw new Error("expected the step's value lease");
        }
        const manager = new nonces.NonceManager();
        const { session } = await manager.startSession(
          WALLET,
          CHAIN_ID,
          executionId,
          chainView as never
        );
        await manager.recordBundle(session, 7, {
          hashes: [HASH],
          lastTargetBlock: 102,
          workflowId: route.workflowId,
          node: route.node,
          valueReservationId: at.reservationId,
        });
        await manager.confirmNonce(session, 7, HASH);
        await manager.endSession(session);
        return { success: true, route: "bundle", included: true };
      };

      const { writeContractStep } = await import(
        "@/plugins/web3/steps/write-contract"
      );
      const result = await writeContractStep({
        contractAddress: "0x1234567890123456789012345678901234567890",
        network: "1",
        abi: "[]",
        abiFunction: "kick",
        ethValue: "0.0000000000000006",
        sendMode: "bundle",
        _context: {
          executionId,
          organizationId: ORG_ID,
          workflowId: WORKFLOW_ID,
          nodeId,
          nodeName: "Write Contract",
          nodeType: "web3/write-contract",
          ...(iterationIndex !== undefined && { iterationIndex }),
          ...(loopPass !== undefined && { loopPass }),
        },
      } as Parameters<typeof writeContractStep>[0]);

      expect(result).toMatchObject({ success: true, included: true });
      if (storedPass !== undefined) {
        const client = postgres(DATABASE_URL, { max: 1 });
        try {
          const updated = await client`UPDATE pending_transactions
            SET bundle_runs = jsonb_set(bundle_runs, '{0,node,loopPass}', ${storedPass}::text::jsonb)
            WHERE wallet_address = ${WALLET}
              AND bundle_runs->0->>'executionId' = ${executionId}`;
          expect(updated.count).toBe(1);
        } finally {
          await client.end();
        }
      }
      // Confirmed with the step's hash: counts only if the entry's step matches the reservation's ref.
      expect(await ledger.sumOrgValueTodayWei(db, ORG_ID)).toBe(BigInt(600));
      const [reservation] = await db
        .select({ ref: ext.orgValueReservations.ref })
        .from(ext.orgValueReservations)
        .where(eq(ext.orgValueReservations.organizationId, ORG_ID));
      expect(reservation?.ref).toBe(`${executionId}${ref}`);
      await db
        .delete(ext.orgValueReservations)
        .where(eq(ext.orgValueReservations.organizationId, ORG_ID));
      await db
        .delete(ext.pendingTransactions)
        .where(eq(ext.pendingTransactions.walletAddress, WALLET));
    },
    30_000
  );
});
