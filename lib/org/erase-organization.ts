import "server-only";

import { and, eq, isNull, lt, type SQL, sql } from "drizzle-orm";
import { PAYG_PAYMENT_STATUS } from "@/lib/billing/payg/constants";
import { db } from "@/lib/db";
import { organization, paygPayments } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { restorableUntil } from "@/lib/org/deleted-record";
import {
  ERASED_BY_ORGANIZATION,
  ERASED_BY_RUN,
  ERASED_BY_WALLET,
  ERASED_BY_WORKFLOW,
} from "@/lib/org/erase-plan";
import { findOpenBill, type OpenBill } from "@/lib/org/last-bill";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { recordAuditEvent } from "@/lib/security/audit-log";
import { DAY_MS, MINUTE_MS } from "@/lib/utils/duration";

const RUNS_PER_BATCH = 200;
const ROWS_PER_BATCH = 2000;
// The next day continues where this one stopped.
const MAX_RUNTIME_MS = 4 * MINUTE_MS;
// Waiting longer than this after it could have been erased needs a person.
const OVERDUE_MS = 14 * DAY_MS;

type Executor = typeof db | Tx;

export type EraseResult = {
  organizationId: string;
  result: "erased" | "waiting" | "not finished" | "failed";
  reason?: OpenBill;
  left?: Record<string, number>;
};

const workflowsOf = (id: string): SQL =>
  sql`(SELECT w.id FROM workflows w WHERE w.organization_id = ${id})`;
const runsOf = (id: string): SQL =>
  sql`(SELECT e.id FROM workflow_executions e WHERE e.workflow_id IN ${workflowsOf(id)})`;
const walletsOf = (id: string): SQL =>
  sql`(SELECT lower(a.wallet_address) FROM organization_wallets a WHERE a.organization_id = ${id})`;

/** Runs that a payment refers to. */
const paidRuns = (id: string): SQL => sql`(
  SELECT p.execution_id FROM payg_payments p WHERE p.organization_id = ${id}
  UNION
  SELECT p.execution_id FROM workflow_payments p
  WHERE p.workflow_id IN ${workflowsOf(id)} AND p.execution_id IS NOT NULL
)`;

/** Runs name their organization themselves, older ones only their workflow. */
const runOwners = (id: string): SQL[] => [
  sql`workflow_id IN ${workflowsOf(id)}`,
  sql`organization_id = ${id}`,
];

type Target = { table: string; where: SQL };

function targets(id: string): Target[] {
  return [
    ...ERASED_BY_RUN.map((table) => ({
      table,
      where: sql`execution_id IN ${runsOf(id)}`,
    })),
    ...ERASED_BY_WORKFLOW.map((table) => ({
      table,
      where: sql`workflow_id IN ${workflowsOf(id)}`,
    })),
    ...ERASED_BY_ORGANIZATION.map((table) => ({
      table,
      where: sql`organization_id = ${id}`,
    })),
    ...ERASED_BY_WALLET.map((table) => ({
      table,
      where: sql`lower(wallet_address) IN ${walletsOf(id)}`,
    })),
    {
      table: "direct_executions",
      where: sql`organization_id = ${id} AND id NOT IN ${paidRuns(id)}`,
    },
    ...runOwners(id).map((owner) => ({
      table: "workflow_executions",
      where: sql`${owner} AND id NOT IN ${paidRuns(id)}`,
    })),
    {
      table: "workflows",
      where: sql`organization_id = ${id} AND NOT EXISTS (SELECT 1 FROM workflow_executions e WHERE e.workflow_id = workflows.id)
        AND NOT EXISTS (SELECT 1 FROM workflow_payments p WHERE p.workflow_id = workflows.id)`,
    },
  ];
}

// The workflow engine's own copy of each run, with its inputs and outputs.
const ENGINE_TABLES = [
  ["workflow_events", "run_id"],
  ["workflow_hooks", "run_id"],
  ["workflow_steps", "run_id"],
  ["workflow_stream_chunks", "run_id"],
  ["workflow_waits", "run_id"],
  ["workflow_runs", "id"],
] as const;

async function hasEngineTables(): Promise<boolean> {
  const [row] = await db.execute<{ found: boolean }>(
    sql`SELECT to_regclass('workflow.workflow_waits') IS NOT NULL AS found`
  );
  return row?.found === true;
}

/** One batch of runs with everything under them; how many there were. */
async function eraseRuns(
  id: string,
  owner: SQL,
  engine: boolean
): Promise<number> {
  return await db.transaction(async (tx) => {
    const runs = await tx.execute<{ id: string; run_id: string | null }>(sql`
      SELECT id, run_id FROM workflow_executions
      WHERE ${owner} AND id NOT IN ${paidRuns(id)}
      LIMIT ${RUNS_PER_BATCH}`);
    if (runs.length === 0) {
      return 0;
    }
    await eraseUnder(tx, [...runs], engine);
    await tx.execute(
      sql`DELETE FROM workflow_executions WHERE id IN ${list(runs.map((run) => run.id))}`
    );
    return runs.length;
  });
}

const list = (ids: string[]): SQL =>
  sql`(${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `
  )})`;

async function eraseUnder(
  tx: Tx,
  runs: { id: string; run_id: string | null }[],
  engine: boolean
): Promise<void> {
  const ids = list(runs.map((run) => run.id));
  for (const table of [...ERASED_BY_RUN, "feedback"]) {
    await tx.execute(
      sql`DELETE FROM ${sql.identifier(table)} WHERE execution_id IN ${ids}`
    );
  }
  const engineIds = runs.flatMap((run) => run.run_id ?? []);
  if (!engine || engineIds.length === 0) {
    return;
  }
  for (const [table, column] of ENGINE_TABLES) {
    await tx.execute(
      sql`DELETE FROM workflow.${sql.identifier(table)} WHERE ${sql.identifier(column)} IN ${list(engineIds)}`
    );
  }
}

/** One batch of rows; how many there were. */
async function eraseRows({ table, where }: Target): Promise<number> {
  const name = sql.identifier(table);
  const rows = await db.execute(sql`
    DELETE FROM ${name} WHERE ctid = ANY (ARRAY(
      SELECT ctid FROM ${name} WHERE ${where} LIMIT ${ROWS_PER_BATCH}))
    RETURNING 1`);
  return rows.length;
}

/** Cleared in the rows a payment refers to; only the bare row stays. */
const EMPTIED = {
  workflow_executions: [
    "input",
    "output",
    "error",
    "execution_trace",
    "current_node_id",
    "current_node_name",
    "last_successful_node_id",
    "last_successful_node_name",
    "run_id",
    "triggered_by_user_api_key_id",
    "triggered_by_org_api_key_id",
    "triggered_by_ip",
    "triggered_by_country",
    "triggered_by_credential_label",
    "executed_workflow_hash",
    "dispatch_key",
  ],
  direct_executions: [
    "input",
    "output",
    "error",
    "rpc_config_id",
    "rpc_endpoints",
  ],
  workflows: [
    "description",
    "input_schema",
    "output_mapping",
    "listed_slug",
    "key",
    "category",
    "chain",
    "featured_protocol",
    "source_workflow_id",
  ],
  workflow_payments: ["deliverable"],
} as const;

type EmptiedTable = keyof typeof EMPTIED;

const columnsOf = (table: EmptiedTable): SQL[] =>
  EMPTIED[table].map((column) => sql`${sql.identifier(column)}`);
const isFilled = (table: EmptiedTable): SQL =>
  sql`num_nonnulls(${sql.join(columnsOf(table), sql`, `)}) > 0`;
const cleared = (table: EmptiedTable): SQL =>
  sql.join(
    columnsOf(table).map((column) => sql`${column} = NULL`),
    sql`, `
  );

/** What must also be cleared in columns that cannot be empty. */
const BARE: Partial<Record<EmptiedTable, SQL>> = {
  workflow_executions: sql`transaction_hashes = (
    SELECT coalesce(jsonb_agg(entry - 'nodeId' - 'nodeName'), '[]'::jsonb)
    FROM jsonb_array_elements(transaction_hashes) AS entry)`,
  direct_executions: sql`api_key_id = '', receipts = '[]'::jsonb`,
  workflows: sql`name = 'Erased', nodes = '[]'::jsonb, edges = '[]'::jsonb,
    deleted_at = coalesce(deleted_at, now())`,
};

type FilledRows = Target & { table: EmptiedTable };

/** Kept rows that still hold something. */
function unemptied(id: string): FilledRows[] {
  return [
    ...runOwners(id).map((owner) => ({
      table: "workflow_executions" as const,
      where: sql`${owner} AND (${isFilled("workflow_executions")} OR transaction_hashes @? '$[*].nodeId' OR transaction_hashes @? '$[*].nodeName')`,
    })),
    {
      table: "direct_executions",
      where: sql`organization_id = ${id} AND (${isFilled("direct_executions")} OR api_key_id <> '' OR receipts <> '[]'::jsonb)`,
    },
    {
      table: "workflows",
      where: sql`organization_id = ${id} AND (${isFilled("workflows")} OR name <> 'Erased' OR nodes <> '[]'::jsonb OR edges <> '[]'::jsonb)`,
    },
    {
      table: "workflow_payments",
      where: sql`workflow_id IN ${workflowsOf(id)} AND ${isFilled("workflow_payments")}`,
    },
  ];
}

/** One batch of rows a payment refers to; how many there were. */
async function emptyRows(
  { table, where }: FilledRows,
  engine: boolean
): Promise<number> {
  const name = sql.identifier(table);
  return await db.transaction(async (tx) => {
    const runId =
      table === "workflow_executions" ? sql`run_id` : sql`NULL AS run_id`;
    const rows = await tx.execute<{ id: string; run_id: string | null }>(
      sql`SELECT id, ${runId} FROM ${name} WHERE ${where} LIMIT ${RUNS_PER_BATCH}`
    );
    if (rows.length === 0) {
      return 0;
    }
    if (table === "workflow_executions") {
      await eraseUnder(tx, [...rows], engine);
    }
    const bare = BARE[table];
    await tx.execute(sql`
      UPDATE ${name} SET ${cleared(table)}${bare ? sql`, ${bare}` : sql``}
      WHERE id IN ${list(rows.map((row) => row.id))}`);
    return rows.length;
  });
}

async function countLeft(
  executor: Executor,
  id: string
): Promise<Record<string, number>> {
  const left: Record<string, number> = {};
  for (const { table, where } of [...targets(id), ...unemptied(id)]) {
    const [row] = await executor.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)} WHERE ${where}`
    );
    if (row && row.n > 0) {
      left[table] = (left[table] ?? 0) + row.n;
    }
  }
  return left;
}

/** Still deleted, not erased, and past the time in which it can be restored. */
async function lockDue(tx: Tx, id: string, now: Date): Promise<boolean> {
  const [org] = await tx
    .select({
      deletedAt: organization.deletedAt,
      erasedAt: organization.erasedAt,
    })
    .from(organization)
    .where(eq(organization.id, id))
    .for("update");
  return (
    org !== undefined &&
    org.deletedAt !== null &&
    org.erasedAt === null &&
    now >= restorableUntil(org.deletedAt)
  );
}

/**
 * Closes what KeeperHub still owes for runs that did not start. It pays only
 * for later runs of the same organization, and from now on there are none.
 */
async function closeCredits(
  { id: organizationId, name }: { id: string; name: string },
  now: Date
): Promise<void> {
  await db.transaction(async (tx) => {
    // Not while it can still be restored: then the credit is good again.
    if (!(await lockDue(tx, organizationId, now))) {
      return;
    }
    const closed = await tx
      .update(paygPayments)
      .set({ status: PAYG_PAYMENT_STATUS.closed })
      .where(
        and(
          eq(paygPayments.organizationId, organizationId),
          eq(paygPayments.status, PAYG_PAYMENT_STATUS.refundDue)
        )
      )
      .returning({ id: paygPayments.id, amountRaw: paygPayments.amountRaw });
    if (closed.length === 0) {
      return;
    }
    const total = closed.reduce(
      (sum, { amountRaw }) => sum + BigInt(amountRaw),
      BigInt(0)
    );
    await recordAuditEvent({
      actor: {
        userId: null,
        organizationId,
        authMethod: "internal",
        actorLabel: "KeeperHub",
        organizationLabel: name,
      },
      action: AUDIT_ACTIONS.orgCreditClosed,
      resourceType: AUDIT_RESOURCE_TYPES.organization,
      resourceId: organizationId,
      metadata: {
        payments: closed.map(({ id }) => id),
        totalRaw: total.toString(),
      },
      executor: tx,
    });
  });
}

/** Says once a day that an organization waits, when that takes too long. */
function warnWhenOverdue(
  organizationId: string,
  deletedAt: Date,
  now: Date,
  reason: OpenBill
): void {
  const overdue = restorableUntil(deletedAt).getTime() + OVERDUE_MS;
  if (now.getTime() < overdue || reason === "paid period not over yet") {
    return;
  }
  logSystemError(
    ErrorCategory.BILLING,
    `[Erase organization] Still waiting: ${reason}. It needs a person`,
    new Error("A deleted organization cannot be erased"),
    { organization_id: organizationId }
  );
}

async function eraseOne(
  org: { id: string; name: string; deletedAt: Date },
  now: Date,
  deadline: number
): Promise<EraseResult> {
  const { id: organizationId } = org;
  let reason = await findOpenBill(organizationId, org.deletedAt, now);
  if (reason === "credit owed") {
    await closeCredits(org, now);
    reason = await findOpenBill(organizationId, org.deletedAt, now);
  }
  if (reason) {
    warnWhenOverdue(organizationId, org.deletedAt, now, reason);
    return { organizationId, result: "waiting", reason };
  }
  // A restore takes the same lock and is refused from now on.
  if (!(await db.transaction((tx) => lockDue(tx, organizationId, now)))) {
    return { organizationId, result: "waiting" };
  }
  const engine = await hasEngineTables();
  const steps = [
    ...runOwners(organizationId).map(
      (owner) => () => eraseRuns(organizationId, owner, engine)
    ),
    ...targets(organizationId).map((target) => () => eraseRows(target)),
    ...unemptied(organizationId).map((rows) => () => emptyRows(rows, engine)),
  ];
  for (const step of steps) {
    while ((await step()) > 0) {
      if (Date.now() > deadline) {
        return { organizationId, result: "not finished" };
      }
    }
  }
  const left = await db.transaction((tx) => finish(tx, org, now));
  if (Object.keys(left).length > 0) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[Erase organization] Something is left; tried again tomorrow",
      new Error(`Rows left in ${Object.keys(left).join(", ")}`),
      { organization_id: organizationId }
    );
    return { organizationId, result: "failed", left };
  }
  return { organizationId, result: "erased" };
}

/** Checks that nothing is left, and only then says that it is erased. */
async function finish(
  tx: Tx,
  { id: organizationId, name }: { id: string; name: string },
  now: Date
): Promise<Record<string, number>> {
  if (!(await lockDue(tx, organizationId, now))) {
    return { organization: 1 };
  }
  const left = await countLeft(tx, organizationId);
  if (Object.keys(left).length > 0) {
    return left;
  }
  await tx
    .update(organization)
    .set({
      erasedAt: now,
      logo: null,
      metadata: null,
      haltedBy: null,
      haltedReason: null,
      enforcedMfaFactors: null,
      mcpMaxScope: null,
    })
    .where(eq(organization.id, organizationId));
  await recordAuditEvent({
    actor: {
      userId: null,
      organizationId,
      authMethod: "internal",
      actorLabel: "KeeperHub",
      organizationLabel: name,
    },
    action: AUDIT_ACTIONS.orgErased,
    resourceType: AUDIT_RESOURCE_TYPES.organization,
    resourceId: organizationId,
    executor: tx,
  });
  return {};
}

/** Erases the data of every organization that was deleted long enough ago. */
export async function eraseDeletedOrganizations(
  now: Date = new Date()
): Promise<EraseResult[]> {
  const deadline = Date.now() + MAX_RUNTIME_MS;
  const deleted = await db
    .select({
      id: organization.id,
      name: organization.name,
      deletedAt: organization.deletedAt,
    })
    .from(organization)
    .where(and(lt(organization.deletedAt, now), isNull(organization.erasedAt)))
    .orderBy(organization.deletedAt);
  const results: EraseResult[] = [];
  for (const { id, name, deletedAt } of deleted) {
    if (!deletedAt || now < restorableUntil(deletedAt)) {
      continue;
    }
    if (Date.now() > deadline) {
      break;
    }
    try {
      results.push(await eraseOne({ id, name, deletedAt }, now, deadline));
    } catch (error) {
      // One organization must not hold back the others.
      logSystemError(
        ErrorCategory.DATABASE,
        "[Erase organization] Failed; tried again tomorrow",
        error,
        { organization_id: id }
      );
      results.push({ organizationId: id, result: "failed" });
    }
  }
  return results;
}
