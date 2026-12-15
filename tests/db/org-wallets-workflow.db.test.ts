import "dotenv/config";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("server-only", () => ({}));
vi.unmock("@/lib/db");

import {
  organization,
  organizationWallets,
  users,
  workflowExecutions,
  workflows,
} from "@/lib/db/schema";
import { loadShortfallAlert } from "@/lib/org-wallets/alert-view";
import { closeShortfalls, recordShortfall } from "@/lib/org-wallets/alerts";
import {
  SPEND_ASSET,
  WALLET_ALERT_KIND,
  WORKFLOW_WALLET_CHECK,
} from "@/lib/org-wallets/constants";
import {
  addRunFallbackChain,
  findRunWallets,
  findWorkflowWalletSetting,
  fixRunWallets,
  listWorkflowWalletAssignments,
  saveWorkflowWalletSetting,
  workflowWalletsOf,
} from "@/lib/org-wallets/repository";
import type { ShortfallFound } from "@/lib/org-wallets/types";

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test_org_wallets_wf_";
const ORG = `${PREFIX}org`;
const USER = `${PREFIX}user`;
const WORKFLOW = `${PREFIX}workflow`;
const OTHER_WORKFLOW = `${PREFIX}workflow2`;
const RUN = `${PREFIX}run`;
const PRIMARY = `${PREFIX}primary`;
const SECOND = `${PREFIX}second`;
const THIRD = `${PREFIX}third`;
const CHAIN = 1;

const address = (n: number): string => `0x${String(n).padStart(40, "0")}`;
const TOKEN = address(99);
const covers = (amount: number, assetKey: string = SPEND_ASSET.NATIVE) => [
  { assetKey, amount: BigInt(amount) },
];

const shortfall: ShortfallFound = {
  state: "short",
  asset: SPEND_ASSET.NATIVE,
  assetKey: SPEND_ASSET.NATIVE,
  neededWei: BigInt(3),
  balanceWei: BigInt(1),
};

describe.skipIf(SKIP)("workflow wallets (db-backed)", () => {
  let queryClient: ReturnType<typeof postgres>;
  let seedDb: ReturnType<typeof drizzle>;

  async function cleanup(): Promise<void> {
    await queryClient`DELETE FROM alert_deliveries WHERE organization_id = ${ORG}`;
    await queryClient`DELETE FROM alert_settings WHERE organization_id = ${ORG}`;
    await queryClient`DELETE FROM wallet_shortfalls WHERE organization_id = ${ORG}`;
    await queryClient`DELETE FROM workflow_wallets WHERE organization_id = ${ORG}`;
    await queryClient`DELETE FROM workflow_executions WHERE organization_id = ${ORG}`;
    await queryClient`DELETE FROM workflows WHERE organization_id = ${ORG}`;
    await queryClient`DELETE FROM organization_wallets WHERE organization_id = ${ORG}`;
    await queryClient`DELETE FROM organization WHERE id = ${ORG}`;
    await queryClient`DELETE FROM users WHERE id = ${USER}`;
  }

  function save(
    walletId: string,
    fallbackWalletId: string | null,
    workflowId: string = WORKFLOW
  ): Promise<void> {
    return saveWorkflowWalletSetting({
      workflowId,
      organizationId: ORG,
      primaryWalletId: PRIMARY,
      walletId,
      fallbackWalletId,
      setByUserId: USER,
    });
  }

  function record(
    workflowId: string | null,
    fallbackWalletId = THIRD,
    found = shortfall
  ): Promise<void> {
    return recordShortfall({
      organizationId: ORG,
      walletId: SECOND,
      fallbackWalletId,
      chainId: CHAIN,
      workflowId,
      shortfall: found,
      symbol: "ETH",
      decimals: 18,
    });
  }

  async function deliveryKinds(): Promise<string[]> {
    const rows = await queryClient<{ kind: string }[]>`
      SELECT kind FROM alert_deliveries WHERE organization_id = ${ORG} ORDER BY created_at`;
    return rows.map((row) => row.kind);
  }

  beforeAll(async () => {
    process.env.FAILURE_ALERTS_ROLLOUT = "all";
    queryClient = postgres(DATABASE_URL);
    seedDb = drizzle(queryClient);
    await cleanup();
    const now = new Date();
    await seedDb.insert(users).values({
      id: USER,
      email: `${USER}@org-wallets.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await seedDb
      .insert(organization)
      .values({ id: ORG, name: ORG, slug: ORG, createdAt: now });
    await seedDb.insert(organizationWallets).values(
      [PRIMARY, SECOND, THIRD].map((id, index) => ({
        id,
        userId: USER,
        organizationId: ORG,
        email: `${index}@x.test`,
        walletAddress: address(index + 1),
        isPrimary: index === 0,
        label: index === 0 ? "Primary" : `Wallet ${index + 1}`,
      }))
    );
    await seedDb.insert(workflows).values(
      [WORKFLOW, OTHER_WORKFLOW].map((id) => ({
        id,
        name: id,
        userId: USER,
        organizationId: ORG,
        nodes:
          id === WORKFLOW
            ? [
                { id: "t", type: "action", data: { config: {} } },
                {
                  id: "trigger",
                  type: "trigger",
                  data: { config: { triggerType: "Schedule" } },
                },
              ]
            : [],
        edges: [],
        createdAt: now,
        updatedAt: now,
      }))
    );
  });

  beforeEach(async () => {
    await queryClient`DELETE FROM alert_deliveries WHERE organization_id = ${ORG}`;
    await queryClient`DELETE FROM wallet_shortfalls WHERE organization_id = ${ORG}`;
    await queryClient`DELETE FROM workflow_wallets WHERE organization_id = ${ORG}`;
    await queryClient`DELETE FROM workflow_executions WHERE organization_id = ${ORG}`;
    await seedDb.insert(workflowExecutions).values({
      id: RUN,
      workflowId: WORKFLOW,
      organizationId: ORG,
      userId: USER,
      status: "running",
    });
  });

  afterAll(async () => {
    await cleanup();
    await queryClient.end();
  });

  it("stores a setting, and the primary with no fallback as no row", async () => {
    await save(SECOND, THIRD);
    expect(await findWorkflowWalletSetting(WORKFLOW, ORG)).toEqual({
      walletId: SECOND,
      fallbackWalletId: THIRD,
    });
    await save(PRIMARY, SECOND);
    expect(await findWorkflowWalletSetting(WORKFLOW, ORG)).toEqual({
      walletId: PRIMARY,
      fallbackWalletId: SECOND,
    });
    await save(PRIMARY, null);
    expect(await findWorkflowWalletSetting(WORKFLOW, ORG)).toBeNull();
  });

  it("reads each workflow's wallets for a list, unset ones as the primary", async () => {
    await save(SECOND, THIRD);
    const found = await workflowWalletsOf(ORG, [WORKFLOW, OTHER_WORKFLOW]);
    expect(found.get(WORKFLOW)).toEqual({
      walletId: SECOND,
      fallbackWalletId: THIRD,
    });
    expect(found.get(OTHER_WORKFLOW)).toEqual({
      walletId: PRIMARY,
      fallbackWalletId: null,
    });
    // Another org's lookup sees no setting and no primary.
    expect((await workflowWalletsOf(`${PREFIX}other`, [WORKFLOW])).size).toBe(
      0
    );
  });

  it("reads a setting saved under another org as unset", async () => {
    await save(SECOND, THIRD);
    expect(
      await findWorkflowWalletSetting(WORKFLOW, `${ORG}-other`)
    ).toBeNull();
  });

  it("refuses a fallback equal to the wallet", async () => {
    const error = await save(SECOND, SECOND).catch((caught: unknown) => caught);
    expect(String((error as { cause?: unknown }).cause ?? error)).toContain(
      WORKFLOW_WALLET_CHECK.FALLBACK_DIFFERS
    );
  });

  it("refuses to delete a wallet a workflow uses", async () => {
    await save(SECOND, THIRD);
    await expect(
      queryClient`DELETE FROM organization_wallets WHERE id = ${THIRD}`
    ).rejects.toThrow();
  });

  it("deletes an organization whose workflow uses an added wallet", async () => {
    const gone = `${ORG}-gone`;
    const now = new Date();
    await seedDb
      .insert(organization)
      .values({ id: gone, name: gone, slug: gone, createdAt: now });
    await seedDb.insert(organizationWallets).values(
      [`${gone}-a`, `${gone}-b`].map((id, index) => ({
        id,
        userId: USER,
        organizationId: gone,
        email: `${id}@x.test`,
        walletAddress: address(50 + index),
        isPrimary: index === 0,
        label: index === 0 ? "Primary" : "Ops",
      }))
    );
    await seedDb.insert(workflows).values({
      id: `${gone}-wf`,
      name: "wf",
      userId: USER,
      organizationId: gone,
      nodes: [],
      edges: [],
      createdAt: now,
      updatedAt: now,
    });
    await queryClient`
      INSERT INTO workflow_wallets (workflow_id, organization_id, wallet_id, fallback_wallet_id)
      VALUES (${`${gone}-wf`}, ${gone}, ${`${gone}-b`}, ${`${gone}-a`})`;
    await queryClient`DELETE FROM organization WHERE id = ${gone}`;
    const [left] = await queryClient<{ n: number }[]>`
      SELECT count(*)::int AS n FROM organization_wallets WHERE organization_id = ${gone}`;
    expect(left?.n).toBe(0);
  });

  it("fixes a run's wallets once; a later choice reads the first back", async () => {
    expect(await findRunWallets(RUN)).toBeNull();
    const first = await fixRunWallets(RUN, {
      walletId: SECOND,
      walletAddress: address(2),
      fallbackWalletId: THIRD,
      fallbackWalletAddress: address(3),
      fallbackChainIds: [],
    });
    const second = await fixRunWallets(RUN, {
      walletId: PRIMARY,
      walletAddress: address(1),
      fallbackWalletId: null,
      fallbackWalletAddress: null,
      fallbackChainIds: [],
    });
    expect(first?.walletId).toBe(SECOND);
    expect(second).toEqual(first);
  });

  it("adds a fallback chain once", async () => {
    await addRunFallbackChain(RUN, CHAIN);
    await addRunFallbackChain(RUN, CHAIN);
    await addRunFallbackChain(RUN, 10);
    const rows = await queryClient<{ chains: number[] }[]>`
      SELECT wallet_fallback_chain_ids AS chains FROM workflow_executions WHERE id = ${RUN}`;
    expect(rows[0]?.chains).toEqual([CHAIN, 10]);
  });

  it("lists each workflow with its wallet and its last signing run", async () => {
    await save(SECOND, THIRD);
    await fixRunWallets(RUN, {
      walletId: SECOND,
      walletAddress: address(2),
      fallbackWalletId: THIRD,
      fallbackWalletAddress: address(3),
      fallbackChainIds: [],
    });
    await addRunFallbackChain(RUN, CHAIN);
    await queryClient`UPDATE workflows SET deactivated_at = '2026-12-01T00:00:00Z' WHERE id = ${OTHER_WORKFLOW}`;
    const list = await listWorkflowWalletAssignments(ORG, PRIMARY);
    const mine = list.find((row) => row.workflowId === WORKFLOW);
    const other = list.find((row) => row.workflowId === OTHER_WORKFLOW);
    expect(mine).toMatchObject({
      walletId: SECOND,
      fallbackWalletId: THIRD,
      triggerType: "Schedule",
      deactivatedAt: null,
      lastRunWalletId: SECOND,
      lastRunUsedFallback: true,
      lastRunFallbackChainIds: [CHAIN],
    });
    expect(other).toMatchObject({
      walletId: PRIMARY,
      fallbackWalletId: null,
      triggerType: null,
      deactivatedAt: "2026-12-01T00:00:00.000Z",
      lastRunWalletId: null,
      lastRunUsedFallback: false,
      lastRunFallbackChainIds: [],
    });

    // A deleted run is not the last run.
    await queryClient`UPDATE workflow_executions SET deleted_at = now() WHERE id = ${RUN}`;
    const afterDelete = await listWorkflowWalletAssignments(ORG, PRIMARY);
    expect(
      afterDelete.find((row) => row.workflowId === WORKFLOW)?.lastRunWalletId
    ).toBeNull();
  });

  it("opens one shortfall per wallet, chain and asset, alerts once, and lists every workflow with its fallback", async () => {
    await record(WORKFLOW);
    await record(OTHER_WORKFLOW, PRIMARY);
    await record(WORKFLOW);
    const rows = await queryClient<{ id: string; workflows: unknown }[]>`
      SELECT id, workflows FROM wallet_shortfalls WHERE organization_id = ${ORG}`;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.workflows).toEqual([
      { workflowId: WORKFLOW, fallbackWalletId: THIRD },
      { workflowId: OTHER_WORKFLOW, fallbackWalletId: PRIMARY },
    ]);
    const kinds = await deliveryKinds();
    expect(kinds.length).toBeGreaterThan(0);
    expect(new Set(kinds)).toEqual(new Set([WALLET_ALERT_KIND.FALLBACK_USED]));

    const view = await loadShortfallAlert(rows[0]?.id ?? "");
    expect(view).toMatchObject({
      walletLabel: "Wallet 2",
      walletAddress: address(2),
      symbol: "ETH",
      neededWei: "3",
      balanceWei: "1",
    });
    expect(view?.workflows.map((flow) => flow.fallback?.label)).toEqual([
      "Wallet 3",
      "Primary",
    ]);

    await record(WORKFLOW, THIRD, {
      ...shortfall,
      asset: SPEND_ASSET.TOKEN,
      assetKey: TOKEN,
    });
    const [count] = await queryClient<{ n: number }[]>`
      SELECT count(*)::int AS n FROM wallet_shortfalls WHERE organization_id = ${ORG}`;
    expect(count?.n).toBe(2);
  });

  it("leaves a deleted workflow out of the alert", async () => {
    await record(WORKFLOW);
    await record(OTHER_WORKFLOW);
    await queryClient`UPDATE workflows SET deleted_at = now() WHERE id = ${OTHER_WORKFLOW}`;
    try {
      const [row] = await queryClient<{ id: string }[]>`
        SELECT id FROM wallet_shortfalls WHERE organization_id = ${ORG}`;
      const view = await loadShortfallAlert(row?.id ?? "");
      expect(view?.workflows.map((flow) => flow.id)).toEqual([WORKFLOW]);
    } finally {
      await queryClient`UPDATE workflows SET deleted_at = NULL WHERE id = ${OTHER_WORKFLOW}`;
    }
  });

  it("alerts again for a shortfall still open a day after its last alert", async () => {
    await record(WORKFLOW);
    const first = (await deliveryKinds()).length;
    await record(WORKFLOW);
    expect((await deliveryKinds()).length).toBe(first);
    await queryClient`
      UPDATE wallet_shortfalls
      SET alerted_at = now() - interval '25 hours', short_since = now() - interval '49 hours'
      WHERE organization_id = ${ORG}`;
    await record(WORKFLOW);
    expect((await deliveryKinds()).length).toBe(first * 2);
    await record(WORKFLOW);
    expect((await deliveryKinds()).length).toBe(first * 2);
  });

  it("closes a shortfall only for its asset and at least the amount it needed, once", async () => {
    await record(WORKFLOW);
    await closeShortfalls(ORG, SECOND, CHAIN, covers(2));
    await closeShortfalls(ORG, SECOND, CHAIN, covers(3, TOKEN));
    expect(await deliveryKinds()).not.toContain(WALLET_ALERT_KIND.FUNDED_AGAIN);

    await closeShortfalls(ORG, SECOND, CHAIN, covers(3));
    await closeShortfalls(ORG, SECOND, CHAIN, covers(3));
    const kinds = await deliveryKinds();
    const fundedCount = kinds.filter(
      (kind) => kind === WALLET_ALERT_KIND.FUNDED_AGAIN
    ).length;
    expect(fundedCount).toBeGreaterThan(0);
    expect(fundedCount).toBe(
      kinds.filter((kind) => kind === WALLET_ALERT_KIND.FALLBACK_USED).length
    );
    await record(WORKFLOW);
    const rows = await queryClient<{ funded: Date | null }[]>`
      SELECT funded_at AS funded FROM wallet_shortfalls WHERE organization_id = ${ORG} ORDER BY short_since`;
    expect(rows.map((row) => row.funded === null)).toEqual([false, true]);
  });

  it("records the shortfall but sends nothing while the organization's alerts are paused", async () => {
    await queryClient`
      INSERT INTO alert_settings (organization_id, paused_until)
      VALUES (${ORG}, now() + interval '1 hour')`;
    try {
      await record(WORKFLOW);
      expect(await deliveryKinds()).toEqual([]);
      const [row] = await queryClient<{ n: number }[]>`
        SELECT count(*)::int AS n FROM wallet_shortfalls WHERE organization_id = ${ORG}`;
      expect(row?.n).toBe(1);
    } finally {
      await queryClient`DELETE FROM alert_settings WHERE organization_id = ${ORG}`;
    }
    // Once the pause ends, the next move sends the first message, not a reminder.
    await record(WORKFLOW);
    const sent = await queryClient<{ sequence: number }[]>`
      SELECT DISTINCT sequence FROM alert_deliveries WHERE organization_id = ${ORG}`;
    expect(sent.map((item) => item.sequence)).toEqual([0]);
  });

  it("closes a shortfall with no message for a week and opens a fresh one", async () => {
    await record(WORKFLOW);
    await queryClient`
      UPDATE wallet_shortfalls
      SET alerted_at = now() - interval '8 days', short_since = now() - interval '30 days',
        last_moved_at = now() - interval '8 days'
      WHERE organization_id = ${ORG}`;
    await record(WORKFLOW);
    const rows = await queryClient<{ open: boolean }[]>`
      SELECT funded_at IS NULL AS open FROM wallet_shortfalls
      WHERE organization_id = ${ORG} ORDER BY short_since`;
    expect(rows.map((row) => row.open)).toEqual([false, true]);
    const sent = await queryClient<{ kind: string; sequence: number }[]>`
      SELECT DISTINCT kind, sequence FROM alert_deliveries WHERE organization_id = ${ORG}`;
    // Two first messages, no funded one and no 30-day reminder.
    expect(sent.every((item) => item.sequence === 0)).toBe(true);
    expect(sent.map((item) => item.kind)).not.toContain("wallet_funded");
  });

  it("keeps a shortfall open while moves continue, even with no message for a week", async () => {
    await record(WORKFLOW);
    await queryClient`
      UPDATE wallet_shortfalls
      SET alerted_at = now() - interval '8 days', short_since = now() - interval '9 days',
        last_moved_at = now() - interval '2 days'
      WHERE organization_id = ${ORG}`;
    await record(WORKFLOW);
    const rows = await queryClient<{ open: boolean; recent: boolean }[]>`
      SELECT funded_at IS NULL AS open, last_moved_at > now() - interval '1 minute' AS recent
      FROM wallet_shortfalls WHERE organization_id = ${ORG}`;
    // Open, and this move restarts the week.
    expect(rows).toEqual([{ open: true, recent: true }]);
  });

  it("sends no funded message for a shortfall nobody was told about", async () => {
    await queryClient`
      INSERT INTO alert_settings (organization_id, paused_until)
      VALUES (${ORG}, now() + interval '1 hour')`;
    try {
      await record(WORKFLOW);
    } finally {
      await queryClient`DELETE FROM alert_settings WHERE organization_id = ${ORG}`;
    }
    await closeShortfalls(ORG, SECOND, CHAIN, covers(100));
    expect(await deliveryKinds()).toEqual([]);
    const [row] = await queryClient<{ open: boolean }[]>`
      SELECT funded_at IS NULL AS open FROM wallet_shortfalls WHERE organization_id = ${ORG}`;
    expect(row?.open).toBe(false);
  });

  it("keeps the latest amounts and the fallback each workflow moved to last", async () => {
    await record(WORKFLOW);
    await record(WORKFLOW, PRIMARY, {
      ...shortfall,
      neededWei: BigInt(9),
      balanceWei: BigInt(4),
    });
    const [row] = await queryClient<
      { needed: string; balance: string; workflows: unknown }[]
    >`
      SELECT needed_wei AS needed, balance_wei AS balance, workflows
      FROM wallet_shortfalls WHERE organization_id = ${ORG}`;
    expect(row).toMatchObject({
      needed: "9",
      balance: "4",
      workflows: [{ workflowId: WORKFLOW, fallbackWalletId: PRIMARY }],
    });
  });

  it("closing with nothing open queues nothing", async () => {
    await closeShortfalls(ORG, SECOND, CHAIN, covers(100));
    expect(await deliveryKinds()).toEqual([]);
  });
});
