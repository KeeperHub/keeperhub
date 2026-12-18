import crypto from "node:crypto";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/db", async () => {
  const { drizzle: realDrizzle } = await import("drizzle-orm/postgres-js");
  const pg = (await import("postgres")).default;
  const connection =
    process.env.DATABASE_URL ??
    "postgresql://postgres:postgres@localhost:5433/keeperhub_test";
  return { db: realDrizzle(pg(connection, { max: 2, idle_timeout: 1 })) };
});

vi.mock("@/lib/safe/price-oracle", () => ({
  weiToUsd: ({ amountWei }: { amountWei: bigint }) =>
    Promise.resolve((Number(amountWei) / 1e18) * 2000),
}));

import {
  organization,
  organizationPolicies,
  organizationWallets,
  policyDecisions,
  policyLimitUsage,
  safeWallets,
  users,
} from "@/lib/db/schema";
import {
  Capability,
  FactProvenance,
  FactState,
  POLICY_SCHEMA_VERSION,
  PolicyCheckpoint,
  PolicyDecisionReason,
  type PolicyFacts,
  PolicyOutcome,
  PolicyRole,
  PrincipalKind,
} from "@/lib/policy";
import { enforcePolicy } from "@/lib/policy/guard";
import { assertSigningAllowed } from "@/lib/policy/signing-guard";
import { invalidateAllPolicies } from "@/lib/policy/store";

/**
 * Two organizations, one engine, one database.
 *
 * Every other policy suite proves a rule works. This one proves a rule reaches
 * only the organization that wrote it. A guardrail that leaks across a tenant
 * boundary is worse than no guardrail, because one organization's cap would
 * then be another organization's outage, and one organization's allow would be
 * another organization's open door.
 */

const shouldSkip = process.env.SKIP_INFRA_TESTS === "true";
const id = () => crypto.randomBytes(11).toString("base64url");

const CHAIN = 8453;
const CONTRACT = "0x1111111111111111111111111111111111111111";
const OTHER_CONTRACT = "0x2222222222222222222222222222222222222222";
const TRANSFER_SELECTOR = "0xa9059cbb";
const ARN = `kh:chain/${CHAIN}/contract/${CONTRACT}/fn/${TRANSFER_SELECTOR}`;
const OTHER_ARN = `kh:chain/${CHAIN}/contract/${OTHER_CONTRACT}/fn/${TRANSFER_SELECTOR}`;

const UNKNOWN = { state: FactState.UNKNOWN } as const;

function facts(
  capability: Capability,
  overrides: Partial<PolicyFacts> = {}
): PolicyFacts {
  return {
    capability,
    resource: UNKNOWN,
    chainId: UNKNOWN,
    contractAddress: UNKNOWN,
    selector: UNKNOWN,
    protocolSlug: UNKNOWN,
    assets: UNKNOWN,
    counterparties: UNKNOWN,
    nativeValueWei: UNKNOWN,
    usdValue: UNKNOWN,
    unbounded: UNKNOWN,
    gasPriceGwei: UNKNOWN,
    gasLimit: UNKNOWN,
    signerMode: UNKNOWN,
    triggerType: UNKNOWN,
    workflowId: UNKNOWN,
    workflowTags: UNKNOWN,
    projectId: UNKNOWN,
    sourceIp: UNKNOWN,
    httpHost: UNKNOWN,
    httpUrl: UNKNOWN,
    httpMethod: UNKNOWN,
    resourceId: UNKNOWN,
    ...overrides,
  };
}

const known = (value: unknown) => ({
  state: FactState.KNOWN,
  value,
  provenance: FactProvenance.AUTHORITATIVE,
});

function writeFacts(arn: string, usd?: string): PolicyFacts {
  return facts(Capability.CONTRACT_WRITE, {
    resource: known(arn) as PolicyFacts["resource"],
    chainId: known(CHAIN) as PolicyFacts["chainId"],
    ...(usd === undefined
      ? {}
      : { usdValue: known(usd) as PolicyFacts["usdValue"] }),
  });
}

describe.skipIf(shouldSkip)("two organizations under one engine", () => {
  let client: ReturnType<typeof postgres>;
  let testDb: ReturnType<typeof drizzle>;

  let userA: string;
  let userB: string;
  let orgA: string;
  let orgB: string;
  let walletA: string;
  let walletB: string;
  const created: string[] = [];

  const principalFor = (orgId: string, userId: string) =>
    ({
      kind: PrincipalKind.MEMBER,
      userId,
      organizationId: orgId,
      role: PolicyRole.MEMBER,
    }) as const;

  async function addPolicy(
    orgId: string,
    userId: string,
    document: Record<string, unknown>,
    options: { enforcement?: "enforce" | "monitor"; enabled?: boolean } = {}
  ): Promise<string> {
    const [row] = await testDb
      .insert(organizationPolicies)
      .values({
        organizationId: orgId,
        name: String(document.name),
        enforcement: options.enforcement ?? "enforce",
        enabled: options.enabled ?? true,
        document: document as never,
        createdBy: userId,
      })
      .returning();
    invalidateAllPolicies();
    const policyId = row?.id ?? "";
    created.push(policyId);
    return policyId;
  }

  async function removePolicy(policyId: string): Promise<void> {
    await testDb
      .delete(organizationPolicies)
      .where(eq(organizationPolicies.id, policyId));
    invalidateAllPolicies();
  }

  function denyDocument(name: string, arn: string) {
    return {
      schemaVersion: POLICY_SCHEMA_VERSION,
      name,
      enforcement: "enforce",
      manages: ["contract.write"],
      statements: [
        {
          sid: "refuse-the-contract",
          effect: "deny",
          capability: ["contract.write"],
          resource: [arn],
        },
      ],
    };
  }

  beforeAll(async () => {
    client = postgres(
      process.env.DATABASE_URL ??
        "postgresql://postgres:postgres@localhost:5433/keeperhub_test",
      { max: 5 }
    );
    testDb = drizzle(client);

    userA = id();
    userB = id();
    orgA = id();
    orgB = id();
    walletA = `0xaaaa${"0".repeat(32)}aaaa`;
    walletB = `0xbbbb${"0".repeat(32)}bbbb`;
    const now = new Date();

    for (const [userId, orgId, wallet, label] of [
      [userA, orgA, walletA, "A"],
      [userB, orgB, walletB, "B"],
    ] as const) {
      await testDb.insert(users).values({
        id: userId,
        name: `Cross org ${label}`,
        email: `${userId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      });
      await testDb.insert(organization).values({
        id: orgId,
        name: `Cross org ${label}`,
        slug: orgId.toLowerCase(),
        createdAt: now,
      });
      await testDb.insert(organizationWallets).values({
        userId,
        organizationId: orgId,
        email: `${userId}@example.test`,
        walletAddress: wallet,
        turnkeySubOrgId: `sub-${orgId}`,
        isActive: true,
        createdAt: now,
      });
    }
  });

  afterAll(async () => {
    for (const orgId of [orgA, orgB]) {
      await testDb
        .delete(policyLimitUsage)
        .where(eq(policyLimitUsage.organizationId, orgId));
      await testDb
        .delete(policyDecisions)
        .where(eq(policyDecisions.organizationId, orgId));
      await testDb
        .delete(organizationPolicies)
        .where(eq(organizationPolicies.organizationId, orgId));
      await testDb
        .delete(organizationWallets)
        .where(eq(organizationWallets.organizationId, orgId));
      await testDb.delete(organization).where(eq(organization.id, orgId));
    }
    await testDb.delete(users).where(eq(users.id, userA));
    await testDb.delete(users).where(eq(users.id, userB));
    await client.end();
    invalidateAllPolicies();
  });

  describe("a rule reaches only the organization that wrote it", () => {
    let policyId: string;

    beforeAll(async () => {
      policyId = await addPolicy(
        orgA,
        userA,
        denyDocument("A refuses the contract", ARN)
      );
    });

    afterAll(async () => {
      await removePolicy(policyId);
    });

    it("refuses the call in the organization that refused it", async () => {
      const verdict = await enforcePolicy({
        principal: principalFor(orgA, userA),
        organizationId: orgA,
        capability: Capability.CONTRACT_WRITE,
        facts: writeFacts(ARN),
        checkpoint: PolicyCheckpoint.NODE,
      });

      expect(verdict.blocked).toBe(true);
      expect(verdict.decision.reason).toBe(PolicyDecisionReason.EXPLICIT_DENY);
    });

    it("leaves the identical call in the other organization untouched", async () => {
      const verdict = await enforcePolicy({
        principal: principalFor(orgB, userB),
        organizationId: orgB,
        capability: Capability.CONTRACT_WRITE,
        facts: writeFacts(ARN),
        checkpoint: PolicyCheckpoint.NODE,
      });

      expect(verdict.blocked).toBe(false);
      expect(verdict.decision.outcome).toBe(PolicyOutcome.UNMANAGED);
    });

    it("does not make the other organization's scope an allowlist", async () => {
      // A claims contract.write. If claiming leaked, B's unrelated write would
      // come back NO_MATCHING_ALLOW rather than unmanaged.
      const verdict = await enforcePolicy({
        principal: principalFor(orgB, userB),
        organizationId: orgB,
        capability: Capability.CONTRACT_WRITE,
        facts: writeFacts(OTHER_ARN),
        checkpoint: PolicyCheckpoint.NODE,
      });

      expect(verdict.decision.reason).not.toBe(
        PolicyDecisionReason.NO_MATCHING_ALLOW
      );
      expect(verdict.blocked).toBe(false);
    });

    it("attributes each decision to the organization that was acting", async () => {
      const rowsForA = await testDb
        .select({ id: policyDecisions.id })
        .from(policyDecisions)
        .where(
          and(
            eq(policyDecisions.organizationId, orgA),
            eq(policyDecisions.outcome, PolicyOutcome.DENY)
          )
        );
      const rowsForB = await testDb
        .select({ id: policyDecisions.id })
        .from(policyDecisions)
        .where(
          and(
            eq(policyDecisions.organizationId, orgB),
            eq(policyDecisions.checkpoint, PolicyCheckpoint.NODE)
          )
        );

      expect(rowsForA.length).toBeGreaterThan(0);
      // B was never governed, so it has no rows at all, denied or otherwise.
      expect(rowsForB).toHaveLength(0);
    });
  });

  describe("an allow in one organization is not an allow in another", () => {
    const allowDocument = {
      schemaVersion: POLICY_SCHEMA_VERSION,
      name: "B permits the contract",
      enforcement: "enforce",
      manages: ["contract.write"],
      statements: [
        {
          sid: "permit-the-contract",
          effect: "allow",
          capability: ["contract.write"],
          resource: [ARN],
        },
      ],
    };
    let denyId: string;
    let allowId: string;

    beforeAll(async () => {
      denyId = await addPolicy(orgA, userA, denyDocument("A refuses", ARN));
      allowId = await addPolicy(orgB, userB, allowDocument);
    });

    afterAll(async () => {
      await removePolicy(denyId);
      await removePolicy(allowId);
    });

    it("permits it where it was permitted", async () => {
      const verdict = await enforcePolicy({
        principal: principalFor(orgB, userB),
        organizationId: orgB,
        capability: Capability.CONTRACT_WRITE,
        facts: writeFacts(ARN),
        checkpoint: PolicyCheckpoint.NODE,
      });

      expect(verdict.blocked).toBe(false);
      expect(verdict.decision.reason).toBe(PolicyDecisionReason.EXPLICIT_ALLOW);
    });

    it("still refuses it where it was refused", async () => {
      const verdict = await enforcePolicy({
        principal: principalFor(orgA, userA),
        organizationId: orgA,
        capability: Capability.CONTRACT_WRITE,
        facts: writeFacts(ARN),
        checkpoint: PolicyCheckpoint.NODE,
      });

      expect(verdict.blocked).toBe(true);
    });

    it("refuses a write B permitted on one contract but not another", async () => {
      const verdict = await enforcePolicy({
        principal: principalFor(orgB, userB),
        organizationId: orgB,
        capability: Capability.CONTRACT_WRITE,
        facts: writeFacts(OTHER_ARN),
        checkpoint: PolicyCheckpoint.NODE,
      });

      expect(verdict.blocked).toBe(true);
      expect(verdict.decision.reason).toBe(
        PolicyDecisionReason.NO_MATCHING_ALLOW
      );
    });
  });

  describe("a budget belongs to one organization", () => {
    const cappedDocument = (name: string) => ({
      schemaVersion: POLICY_SCHEMA_VERSION,
      name,
      enforcement: "enforce",
      manages: ["contract.write"],
      statements: [
        {
          sid: "permit-under-a-cap",
          effect: "allow",
          capability: ["contract.write"],
          resource: [ARN],
          limit: [
            {
              metric: "usd",
              window: "1d",
              max: "100",
              scope: "organization",
            },
          ],
        },
      ],
    });
    let capA: string;
    let capB: string;

    beforeAll(async () => {
      capA = await addPolicy(orgA, userA, cappedDocument("A daily cap"));
      capB = await addPolicy(orgB, userB, cappedDocument("B daily cap"));
    });

    afterAll(async () => {
      await removePolicy(capA);
      await removePolicy(capB);
    });

    const spend = (orgId: string, userId: string, usd: string) =>
      enforcePolicy({
        principal: principalFor(orgId, userId),
        organizationId: orgId,
        capability: Capability.CONTRACT_WRITE,
        facts: writeFacts(ARN, usd),
        checkpoint: PolicyCheckpoint.NODE,
      });

    it("spends one organization's headroom down to nothing", async () => {
      const first = await spend(orgA, userA, "60");
      expect(first.blocked).toBe(false);

      const second = await spend(orgA, userA, "60");
      expect(second.blocked).toBe(true);
      expect(second.decision.reason).toBe(PolicyDecisionReason.LIMIT_EXCEEDED);
    });

    it("leaves the other organization's identical cap untouched", async () => {
      const verdict = await spend(orgB, userB, "60");

      expect(verdict.blocked).toBe(false);
      expect(verdict.decision.reason).toBe(PolicyDecisionReason.EXPLICIT_ALLOW);
    });

    it("writes each ledger row under its own organization", async () => {
      const rowsA = await testDb
        .select({ used: policyLimitUsage.used })
        .from(policyLimitUsage)
        .where(eq(policyLimitUsage.organizationId, orgA));
      const rowsB = await testDb
        .select({ used: policyLimitUsage.used })
        .from(policyLimitUsage)
        .where(eq(policyLimitUsage.organizationId, orgB));

      expect(rowsA).toHaveLength(1);
      expect(rowsB).toHaveLength(1);
      expect(Number(rowsA[0]?.used)).toBe(60);
      expect(Number(rowsB[0]?.used)).toBe(60);
    });
  });

  describe("a decision receipt is not transferable", () => {
    let denyId: string;

    beforeAll(async () => {
      // B refuses the contract, so if B got through it could only be on the
      // receipt rather than on its own rules.
      denyId = await addPolicy(orgB, userB, denyDocument("B refuses", ARN));
    });

    afterAll(async () => {
      await removePolicy(denyId);
    });

    it("does not let one organization's receipt carry another's signature", async () => {
      const digestRow = {
        organizationId: orgA,
        checkpoint: PolicyCheckpoint.NODE,
        capability: Capability.CONTRACT_WRITE,
        resource: ARN,
        outcome: PolicyOutcome.ALLOW,
        reason: PolicyDecisionReason.EXPLICIT_ALLOW,
        matchedSids: ["permit"],
        governingPolicyIds: [],
        facts: {},
        receiptStatus: "pending" as const,
        receiptExpiresAt: new Date(Date.now() + 600_000),
        observedOnly: false,
        principalKind: PrincipalKind.MEMBER,
        principalId: userA,
        durationMs: 1,
      };

      // The digest the signing check will compute for this exact call.
      const { intentDigest } = await import("@/lib/policy/intent-digest");
      const digest = intentDigest({
        chainId: CHAIN,
        to: CONTRACT,
        selector: TRANSFER_SELECTOR,
        valueWei: "0",
      });

      await testDb
        .insert(policyDecisions)
        .values({ ...digestRow, intentDigest: digest } as never);

      await expect(
        assertSigningAllowed(
          { organizationId: orgB, chainId: CHAIN },
          {
            to: CONTRACT,
            data: `${TRANSFER_SELECTOR}${"0".repeat(128)}`,
            value: null,
          }
        )
      ).rejects.toThrow();
    });
  });

  describe("whose wallet the signature spends", () => {
    it("refuses when one organization signs from another's wallet", async () => {
      await expect(
        assertSigningAllowed(
          { organizationId: orgA, chainId: CHAIN },
          { from: walletB, to: CONTRACT, data: null, value: null }
        )
      ).rejects.toMatchObject({
        reason: PolicyDecisionReason.CROSS_ORGANIZATION_SENDER,
      });
    });

    it("refuses in the other direction too", async () => {
      await expect(
        assertSigningAllowed(
          { organizationId: orgB, chainId: CHAIN },
          { from: walletA, to: CONTRACT, data: null, value: null }
        )
      ).rejects.toMatchObject({
        reason: PolicyDecisionReason.CROSS_ORGANIZATION_SENDER,
      });
    });

    it("allows an organization to spend from its own wallet", async () => {
      await expect(
        assertSigningAllowed(
          { organizationId: orgA, chainId: CHAIN },
          { from: walletA, to: CONTRACT, data: null, value: null }
        )
      ).resolves.toBeUndefined();
    });

    it("refuses an address two organizations both claim", async () => {
      // The unique index keeps one address from being two organizations' keys,
      // but nothing stops it being one organization's key and another's Safe.
      // Ambiguous ownership has to refuse: reading it as an address nobody
      // holds would let either organization spend from it.
      const shared = `0xcccc${"0".repeat(32)}cccc`;
      const now = new Date();
      await testDb.insert(organizationWallets).values({
        userId: userA,
        organizationId: orgA,
        email: `${userA}-shared@example.test`,
        walletAddress: shared,
        isActive: false,
        createdAt: now,
      });
      await testDb.insert(safeWallets).values({
        organizationId: orgB,
        chainId: 999,
        safeAddress: shared,
        owners: [walletB],
        threshold: 1,
        saltNonce: "9",
        singletonAddress: CONTRACT,
        factoryAddress: CONTRACT,
        createdAt: now,
        updatedAt: now,
      });

      try {
        await expect(
          assertSigningAllowed(
            { organizationId: orgA, chainId: CHAIN },
            { from: shared, to: CONTRACT, data: null, value: null }
          )
        ).rejects.toMatchObject({
          reason: PolicyDecisionReason.CROSS_ORGANIZATION_SENDER,
        });
      } finally {
        await testDb
          .delete(organizationWallets)
          .where(eq(organizationWallets.walletAddress, shared));
        await testDb
          .delete(safeWallets)
          .where(eq(safeWallets.safeAddress, shared));
      }
    });
  });

  describe("every account an organization holds, not only its key", () => {
    const safeA = `0xdddd${"0".repeat(32)}dddd`;
    const safeB = `0xeeee${"0".repeat(32)}eeee`;
    const solanaB = "So11111111111111111111111111111111111111112";

    beforeAll(async () => {
      const now = new Date();
      await testDb.insert(safeWallets).values([
        {
          organizationId: orgA,
          chainId: CHAIN,
          safeAddress: safeA,
          owners: [walletA],
          threshold: 1,
          saltNonce: "1",
          singletonAddress: CONTRACT,
          factoryAddress: CONTRACT,
          createdAt: now,
          updatedAt: now,
        },
        {
          organizationId: orgB,
          chainId: CHAIN,
          safeAddress: safeB,
          owners: [walletB],
          threshold: 1,
          saltNonce: "2",
          singletonAddress: CONTRACT,
          factoryAddress: CONTRACT,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      await testDb
        .update(organizationWallets)
        .set({ solanaAddress: solanaB })
        .where(eq(organizationWallets.organizationId, orgB));
    });

    afterAll(async () => {
      for (const orgId of [orgA, orgB]) {
        await testDb
          .delete(safeWallets)
          .where(eq(safeWallets.organizationId, orgId));
      }
    });

    it("refuses a Safe another organization owns", async () => {
      // A Safe holds the balance. Resolving only the Turnkey key left this
      // address attributable to nobody, so naming it as the sender got past the
      // cross-organization check entirely.
      await expect(
        assertSigningAllowed(
          { organizationId: orgA, chainId: CHAIN },
          { from: safeB, to: CONTRACT, data: null, value: null }
        )
      ).rejects.toMatchObject({
        reason: PolicyDecisionReason.CROSS_ORGANIZATION_SENDER,
      });
    });

    it("allows an organization to spend from its own Safe", async () => {
      await expect(
        assertSigningAllowed(
          { organizationId: orgA, chainId: CHAIN },
          { from: safeA, to: CONTRACT, data: null, value: null }
        )
      ).resolves.toBeUndefined();
    });

    it("matches a Safe address whatever case it arrives in", async () => {
      await expect(
        assertSigningAllowed(
          { organizationId: orgA, chainId: CHAIN },
          {
            from: safeB.toUpperCase().replace("0X", "0x"),
            to: CONTRACT,
            data: null,
            value: null,
          }
        )
      ).rejects.toMatchObject({
        reason: PolicyDecisionReason.CROSS_ORGANIZATION_SENDER,
      });
    });

    it("refuses a Solana account another organization holds", async () => {
      await expect(
        assertSigningAllowed(
          { organizationId: orgA, chainId: CHAIN },
          { from: solanaB, to: CONTRACT, data: null, value: null }
        )
      ).rejects.toMatchObject({
        reason: PolicyDecisionReason.CROSS_ORGANIZATION_SENDER,
      });
    });

    it("records the attempt against the organization whose account it was", async () => {
      await expect(
        assertSigningAllowed(
          { organizationId: orgA, chainId: CHAIN },
          { from: safeB, to: CONTRACT, data: null, value: null }
        )
      ).rejects.toThrow();

      const rows = await testDb
        .select({ reason: policyDecisions.reason })
        .from(policyDecisions)
        .where(
          and(
            eq(policyDecisions.organizationId, orgB),
            eq(
              policyDecisions.reason,
              PolicyDecisionReason.CROSS_ORGANIZATION_SENDER
            )
          )
        );

      // The caller's own log is not where anybody looks for this.
      expect(rows.length).toBeGreaterThan(0);
    });
  });

  describe("policies colliding inside one organization", () => {
    it("lets a deny in one policy override an allow in another", async () => {
      const allowId = await addPolicy(orgA, userA, {
        schemaVersion: POLICY_SCHEMA_VERSION,
        name: "A permits",
        enforcement: "enforce",
        manages: ["contract.write"],
        statements: [
          {
            sid: "permit",
            effect: "allow",
            capability: ["contract.write"],
            resource: [ARN],
          },
        ],
      });
      const denyId = await addPolicy(
        orgA,
        userA,
        denyDocument("A refuses", ARN)
      );

      try {
        const verdict = await enforcePolicy({
          principal: principalFor(orgA, userA),
          organizationId: orgA,
          capability: Capability.CONTRACT_WRITE,
          facts: writeFacts(ARN),
          checkpoint: PolicyCheckpoint.NODE,
        });

        expect(verdict.blocked).toBe(true);
        expect(verdict.decision.reason).toBe(
          PolicyDecisionReason.EXPLICIT_DENY
        );
      } finally {
        await removePolicy(allowId);
        await removePolicy(denyId);
      }
    });

    it("blocks when one of the colliding policies is enforcing", async () => {
      const monitorId = await addPolicy(
        orgA,
        userA,
        denyDocument("A watches", ARN),
        { enforcement: "monitor" }
      );
      const enforceId = await addPolicy(
        orgA,
        userA,
        denyDocument("A refuses", ARN),
        { enforcement: "enforce" }
      );

      try {
        const verdict = await enforcePolicy({
          principal: principalFor(orgA, userA),
          organizationId: orgA,
          capability: Capability.CONTRACT_WRITE,
          facts: writeFacts(ARN),
          checkpoint: PolicyCheckpoint.NODE,
        });

        expect(verdict.blocked).toBe(true);
        expect(verdict.decision.observedOnly).toBe(false);
      } finally {
        await removePolicy(monitorId);
        await removePolicy(enforceId);
      }
    });

    it("records but does not block when every policy is watching", async () => {
      const monitorId = await addPolicy(
        orgA,
        userA,
        denyDocument("A watches", ARN),
        { enforcement: "monitor" }
      );

      try {
        const verdict = await enforcePolicy({
          principal: principalFor(orgA, userA),
          organizationId: orgA,
          capability: Capability.CONTRACT_WRITE,
          facts: writeFacts(ARN),
          checkpoint: PolicyCheckpoint.NODE,
        });

        expect(verdict.blocked).toBe(false);
        expect(verdict.decision.outcome).toBe(PolicyOutcome.DENY);
        expect(verdict.decision.observedOnly).toBe(true);
      } finally {
        await removePolicy(monitorId);
      }
    });

    it("leaves a disabled policy inert", async () => {
      const disabledId = await addPolicy(
        orgA,
        userA,
        denyDocument("A refuses", ARN),
        { enabled: false }
      );

      try {
        const verdict = await enforcePolicy({
          principal: principalFor(orgA, userA),
          organizationId: orgA,
          capability: Capability.CONTRACT_WRITE,
          facts: writeFacts(ARN),
          checkpoint: PolicyCheckpoint.NODE,
        });

        expect(verdict.blocked).toBe(false);
        expect(verdict.decision.outcome).toBe(PolicyOutcome.UNMANAGED);
      } finally {
        await removePolicy(disabledId);
      }
    });
  });

  describe("reads and writes are separate scopes", () => {
    let denyId: string;

    beforeAll(async () => {
      denyId = await addPolicy(orgA, userA, denyDocument("A refuses", ARN));
    });

    afterAll(async () => {
      await removePolicy(denyId);
    });

    it("does not let a rule about writes govern a read", async () => {
      const verdict = await enforcePolicy({
        principal: principalFor(orgA, userA),
        organizationId: orgA,
        capability: Capability.CONTRACT_READ,
        facts: facts(Capability.CONTRACT_READ, {
          resource: known(ARN) as PolicyFacts["resource"],
          chainId: known(CHAIN) as PolicyFacts["chainId"],
        }),
        checkpoint: PolicyCheckpoint.NODE,
      });

      // The resource pattern claims the contract, so the read is governed; what
      // must not happen is the write statement matching a read capability.
      expect(verdict.decision.reason).not.toBe(
        PolicyDecisionReason.EXPLICIT_DENY
      );
    });
  });

  describe("an organization the engine does not know", () => {
    it("refuses rather than treating the absence as permission", async () => {
      const verdict = await enforcePolicy({
        principal: principalFor(orgA, userA),
        organizationId: null,
        capability: Capability.CONTRACT_WRITE,
        facts: writeFacts(ARN),
        checkpoint: PolicyCheckpoint.NODE,
      });

      expect(verdict.blocked).toBe(true);
      expect(verdict.decision.reason).toBe(PolicyDecisionReason.NO_PRINCIPAL);
    });
  });
});
