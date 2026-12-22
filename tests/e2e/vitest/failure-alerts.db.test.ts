import "dotenv/config";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChannelPayload } from "../../../components/failure-alerts/method-drafts";
import { scheduleDispatchKey } from "../../../keeperhub-scheduler/lib/dispatch-key";
import { EXECUTION_LIMIT_REFUSAL } from "../../../lib/billing/dispatch-refusal";
import {
  failureAlertChannels,
  failureAlertDeliveries,
  failureAlertHeartbeat,
  integrations,
  member,
  organization,
  orgFailureAlertSettings,
  pendingTransactions,
  securityAuditLog,
  users,
  workflowExecutions,
  workflowFailureAlertOverrides,
  workflowFailureAlertQueue,
  workflowFailureIncidents,
  workflowSchedules,
  workflows,
} from "../../../lib/db/schema";
import { ExecutionErrorType } from "../../../lib/errors/execution-error-type";
import { parseHistoryCursor } from "../../../lib/notifications/failure-alerts/history-entry";
import { SKIP_REASON } from "../../../lib/notifications/failure-alerts/stored-reasons";
import type { WorkflowAlertView } from "../../../lib/notifications/failure-alerts/view-types";

// vitest runs in Node, not an SSR context.
vi.mock("server-only", () => ({}));

// tests/setup.ts stubs @/lib/db; the cycle must read and write Postgres.
vi.unmock("@/lib/db");

// Discord, Telegram, Slack and PagerDuty answer from here, so CI never reaches the internet.
const providers = vi.hoisted(() => {
  type Call = { url: string; method: string; body: string; auth: string };
  const calls: Call[] = [];
  const DEAD = "fa-dead";
  // Tokens a provider no longer accepts, as if revoked after they worked.
  const revoked = new Set<string>();
  // Tokens (REST API) or routing keys (Events API) answering 503 for now.
  const down = new Set<string>();
  // Routing keys (Events API) or tokens (REST API) rate-limited for now.
  const limited = new Set<string>();
  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  function answer(url: URL, method: string, marker: string): Response {
    const dead =
      marker.includes(DEAD) || [...revoked].some((t) => marker.includes(t));
    switch (url.hostname) {
      case "discord.com":
        if (dead) {
          return json(404, { message: "Unknown Webhook", code: 10_015 });
        }
        return method === "GET"
          ? json(200, { id: "1", type: 1 })
          : new Response(null, { status: 204 });
      case "api.telegram.org":
        return dead
          ? json(401, {
              ok: false,
              error_code: 401,
              description: "Unauthorized",
            })
          : json(200, { ok: true, result: { id: -1001, type: "group" } });
      case "slack.com":
        return json(
          200,
          dead ? { ok: false, error: "invalid_auth" } : { ok: true }
        );
      case "api.pagerduty.com": {
        if ([...limited].some((t) => marker.includes(t))) {
          return json(429, { error: { message: "Rate Limit Exceeded" } });
        }
        if ([...down].some((t) => marker.includes(t))) {
          return json(503, { error: { message: "Service Unavailable" } });
        }
        if (dead) {
          return json(401, { error: { message: "Unauthorized", code: 2006 } });
        }
        const serviceId = decodeURIComponent(url.pathname.split("/")[2] ?? "");
        if (url.pathname.includes("/integrations/")) {
          return json(200, {
            integration: { id: "PFAINT1", integration_key: "fa-live-routing" },
          });
        }
        return json(200, {
          service: {
            id: serviceId,
            name: "Fake service",
            status: "active",
            html_url: `https://fa.pagerduty.com/service-directory/${serviceId}`,
            integrations: [
              { id: "PFAINT1", type: "events_api_v2_inbound_integration" },
            ],
          },
        });
      }
      case "events.pagerduty.com":
        if ([...limited].some((k) => marker.includes(k))) {
          return json(429, { status: "throttle event", message: "Too fast" });
        }
        if ([...down].some((k) => marker.includes(k))) {
          return json(503, { status: "unavailable", message: "Try later" });
        }
        return json(202, { status: "success", message: "Event processed" });
      default:
        throw new TypeError(`fetch failed: ${url.hostname} is not stubbed`);
    }
  }

  function safeFetch(
    input: string | URL,
    init: RequestInit & { plugin?: string } = {}
  ): Promise<Response> {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const body = typeof init.body === "string" ? init.body : "";
    const auth = new Headers(init.headers).get("authorization") ?? "";
    const marker = `${url.href} ${auth} ${body}`;
    // Only this suite's fake credentials get an answer; anything else looks like no network.
    if (!marker.includes("fa-")) {
      return Promise.reject(
        new TypeError(`fetch failed: ${url.hostname} is not stubbed`)
      );
    }
    calls.push({ url: url.href, method, body, auth });
    return Promise.resolve(answer(url, method, marker));
  }

  return { calls, safeFetch, revoked, down, limited };
});

// Makes stopChannel throw for one org.
const hooks = vi.hoisted(() => ({
  failMembersFor: undefined as string | undefined,
}));

vi.mock("@/lib/notifications/org-recipients", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/notifications/org-recipients")>();
  return {
    ...actual,
    loadOrgMembers: (
      ...args: Parameters<typeof actual.loadOrgMembers>
    ): ReturnType<typeof actual.loadOrgMembers> => {
      if (args[0] === hooks.failMembersFor) {
        return Promise.reject(new Error("members lookup failed"));
      }
      return actual.loadOrgMembers(...args);
    },
  };
});

vi.mock("@/lib/safe-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/safe-fetch")>()),
  safeFetch: providers.safeFetch,
}));

// Platform errors the cycle raised, so a test can tell which reached our team.
const platformErrors = vi.hoisted(() => ({
  logged: [] as { message: string; labels?: Record<string, string> }[],
}));
vi.mock("@/lib/logging", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/logging")>();
  return {
    ...actual,
    logSystemError: (...args: Parameters<typeof actual.logSystemError>) => {
      platformErrors.logged.push({ message: args[1], labels: args[3] });
      actual.logSystemError(...args);
    },
  };
});

type Db = typeof import("@/lib/db")["db"];
type Cycle = typeof import("@/lib/notifications/failure-alerts/cycle");
type Outbox = typeof import("@/lib/notifications/failure-alerts/outbox");
type Settings = typeof import("@/lib/notifications/failure-alerts/settings");
type WorkflowSettings =
  typeof import("@/lib/notifications/failure-alerts/workflow-settings");
type TestSend = typeof import("@/lib/notifications/failure-alerts/test-send");
type OrgPause = typeof import("@/lib/notifications/failure-alerts/org-pause");
type Watchdog = typeof import("@/lib/notifications/failure-alerts/watchdog");
type Policy = typeof import("@/lib/notifications/failure-alerts/policy");
type OrgRecipients = typeof import("@/lib/notifications/org-recipients");
type CreateIntegration =
  typeof import("@/lib/db/integrations")["createIntegration"];

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";

const PREFIX = "test_failure_alerts_";
const RUN = Date.now().toString(36);
const APP = "http://localhost:3000";
const MINUTE = 60_000;
const SUITE_TIMEOUT = 120_000;

type Mail = { to: string; subject: string; text: string };
type Org = { orgId: string; userId: string; email: string; name: string };

const mails: Mail[] = [];
let emailStatus = 202;
let sendGrid: Server;

let db: Db;
let cycle: Cycle;
let outbox: Outbox;
let settings: Settings;
let workflowSettings: WorkflowSettings;
let testSend: TestSend;
let orgPause: OrgPause;
let watchdog: Watchdog;
let policy: Policy;
let orgRecipients: OrgRecipients;
let createIntegration: CreateIntegration;
let syncWorkflowSchedule: typeof import("@/lib/schedule-service")["syncWorkflowSchedule"];
let resetOrgCircuitBreaker: typeof import("@/lib/execute/org-circuit-breaker")["resetOrgCircuitBreaker"];

const savedEnv: Record<string, string | undefined> = {};
const orgIds: string[] = [];
let counter = 0;

const nextId = (kind: string): string => {
  counter += 1;
  return `${PREFIX}${RUN}_${kind}${counter}`;
};

const at = (minutesFromNow: number): Date =>
  new Date(Date.now() + minutesFromNow * MINUTE);

function setEnv(key: string, value: string): void {
  if (!(key in savedEnv)) {
    savedEnv[key] = process.env[key];
  }
  process.env[key] = value;
}

/** Answers SendGrid's v3 mail/send shape and records what it took. */
function startSendGridStub(): Promise<Server> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      if (emailStatus === 202) {
        const parsed = JSON.parse(body);
        mails.push({
          to: parsed.personalizations[0].to[0].email,
          subject: parsed.personalizations[0].subject,
          text: parsed.content[0].value,
        });
      }
      res.statusCode = emailStatus;
      res.end(emailStatus === 202 ? "" : '{"errors":["stub outage"]}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

/** Removes every row this suite made, including the append-only audit rows. */
async function cleanup(): Promise<void> {
  const client = postgres(DATABASE_URL, { max: 1 });
  const pattern = `${PREFIX}%`;
  try {
    await client.begin(async (tx) => {
      // The audit log is append-only; the replica role skips its guard (and every cascade).
      await tx`SET LOCAL session_replication_role = 'replica'`;
      await tx`DELETE FROM security_audit_log WHERE organization_id LIKE ${pattern} OR resource_id LIKE ${pattern}`;
      await tx`DELETE FROM alert_deliveries WHERE organization_id LIKE ${pattern}`;
      await tx`DELETE FROM alert_incidents WHERE organization_id LIKE ${pattern}`;
      await tx`DELETE FROM alert_methods WHERE organization_id LIKE ${pattern}`;
      await tx`DELETE FROM alert_overrides WHERE organization_id LIKE ${pattern}`;
      await tx`DELETE FROM alert_queue WHERE workflow_id LIKE ${pattern}`;
      await tx`DELETE FROM alert_email_usage WHERE organization_id LIKE ${pattern}`;
      await tx`DELETE FROM alert_settings WHERE organization_id LIKE ${pattern}`;
      await tx`DELETE FROM workflow_executions WHERE workflow_id LIKE ${pattern}`;
      await tx`DELETE FROM workflow_schedules WHERE workflow_id LIKE ${pattern}`;
      await tx`DELETE FROM workflows WHERE id LIKE ${pattern}`;
      await tx`DELETE FROM integrations WHERE organization_id LIKE ${pattern}`;
      await tx`DELETE FROM member WHERE organization_id LIKE ${pattern}`;
      await tx`DELETE FROM organization WHERE id LIKE ${pattern}`;
      await tx`DELETE FROM users WHERE id LIKE ${pattern}`;
    });
  } finally {
    await client.end();
  }
}

async function makeOrg(
  tag: string,
  options: { walletOnly?: boolean } = {}
): Promise<Org> {
  const userId = nextId(`user_${tag}_`);
  const orgId = nextId(`org_${tag}_`);
  const email = options.walletOnly
    ? `0x${`${tag}${RUN}`.padEnd(40, "0").slice(0, 40)}@wallet.keeperhub.com`
    : `${tag}-${RUN}@failure-alerts.test`;
  const name = `FA ${tag} ${RUN}`;
  await db.insert(users).values({
    id: userId,
    name: `${tag} owner`,
    email,
    emailVerified: !options.walletOnly,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await db.insert(organization).values({
    id: orgId,
    name,
    slug: orgId.replaceAll("_", "-"),
    createdAt: new Date(),
  });
  await db.insert(member).values({
    id: nextId("member_"),
    organizationId: orgId,
    userId,
    role: "owner",
    createdAt: new Date(),
  });
  // Only this suite's orgs are switched on, so the cycle never alerts anyone else.
  orgIds.push(orgId);
  setEnv("FAILURE_ALERTS_ROLLOUT", `orgs:${orgIds.join(",")}`);
  return { orgId, userId, email, name };
}

/** Keeps an org in the database but outside the rollout. */
function leaveRollout(org: Org): void {
  orgIds.splice(orgIds.indexOf(org.orgId), 1);
  setEnv("FAILURE_ALERTS_ROLLOUT", `orgs:${orgIds.join(",")}`);
}

async function addSchedule(workflowId: string): Promise<void> {
  await db.insert(workflowSchedules).values({
    workflowId,
    cronExpression: "*/5 * * * *",
    createdAt: at(-120),
    updatedAt: at(-120),
  });
}

async function makeWorkflow(
  org: Org,
  name: string,
  triggerType = "Schedule"
): Promise<string> {
  const id = nextId("wf_");
  await db.insert(workflows).values({
    id,
    name: wfName(name),
    userId: org.userId,
    organizationId: org.orgId,
    nodes: [
      {
        id: "trigger",
        type: "trigger",
        position: { x: 0, y: 0 },
        data: { type: "trigger", label: "Trigger", config: { triggerType } },
      },
    ],
    edges: [],
    enabled: true,
  });
  return id;
}

async function addRun(
  org: Org,
  workflowId: string,
  status:
    | "success"
    | "error"
    | "skipped"
    | "not_landed"
    | "system_error"
    | "phantom"
    | "pending",
  options: {
    at?: Date;
    source?: string;
    credential?: string;
    errorType?: ExecutionErrorType;
  } = {}
): Promise<void> {
  const startedAt = options.at ?? new Date();
  await db.insert(workflowExecutions).values({
    id: nextId("run_"),
    workflowId,
    userId: org.userId,
    organizationId: org.orgId,
    status,
    triggerSource: options.source ?? "schedule",
    triggeredByCredentialType: options.credential ?? null,
    startedAt,
    completedAt: new Date(startedAt.getTime() + 1000),
    error:
      status === "error" || status === "system_error"
        ? "execution reverted (RPC 429)"
        : null,
    errorType: options.errorType ?? null,
  });
}

/** Skip the 30-minute recovery hold: make held recovery rows due now. */
async function endRecoveryHold(orgId: string): Promise<void> {
  await db
    .update(failureAlertDeliveries)
    .set({ nextAttemptAt: new Date() })
    .where(
      and(
        eq(failureAlertDeliveries.organizationId, orgId),
        eq(failureAlertDeliveries.kind, "recovery"),
        eq(failureAlertDeliveries.state, "pending")
      )
    );
}

async function addFailures(
  org: Org,
  workflowId: string,
  count: number,
  firstAt = -6
): Promise<void> {
  for (let i = 0; i < count; i++) {
    await addRun(org, workflowId, "error", { at: at(firstAt + i) });
  }
}

const runCycle = (): ReturnType<Cycle["runFailureAlertCycle"]> =>
  cycle.runFailureAlertCycle(APP);

async function openIncident(
  workflowId: string
): Promise<typeof workflowFailureIncidents.$inferSelect | undefined> {
  const [row] = await db
    .select()
    .from(workflowFailureIncidents)
    .where(
      and(
        eq(workflowFailureIncidents.workflowId, workflowId),
        isNull(workflowFailureIncidents.resolvedAt)
      )
    );
  return row;
}

async function incidentById(
  id: string | undefined
): Promise<typeof workflowFailureIncidents.$inferSelect | undefined> {
  const [row] = await db
    .select()
    .from(workflowFailureIncidents)
    .where(eq(workflowFailureIncidents.id, id ?? ""));
  return row;
}

/** Forget looked-up routing keys, so the next send asks PagerDuty again. */
async function clearRoutingKeys(): Promise<void> {
  // The same module instance the senders use.
  const core = await import("@/plugins/pagerduty/steps/pagerduty-core");
  core.clearRoutingKeyCache();
}

/** A PagerDuty method of the workflow's own, with the workflow on its own methods. */
async function ownPagerDutyMethod(
  org: Org,
  workflowId: string
): Promise<Channel> {
  const own = await makeChannel(org, "pagerduty", "always", "live");
  await db
    .update(failureAlertChannels)
    .set({ workflowId })
    .where(eq(failureAlertChannels.id, own.id));
  await db
    .insert(workflowFailureAlertOverrides)
    .values({ workflowId, organizationId: org.orgId, customChannels: true })
    .onConflictDoNothing();
  return own;
}

/** Dedup keys of PagerDuty resolves sent since a point in the call log. */
function resolvesSince(before: number): string[] {
  return providers.calls
    .slice(before)
    .filter((c) => c.url.includes("events.pagerduty.com/v2/enqueue"))
    .map(
      (c) => JSON.parse(c.body) as { event_action: string; dedup_key: string }
    )
    .filter((e) => e.event_action === "resolve")
    .map((e) => e.dedup_key);
}

async function deliveriesOf(
  orgId: string
): Promise<(typeof failureAlertDeliveries.$inferSelect)[]> {
  return await db
    .select()
    .from(failureAlertDeliveries)
    .where(eq(failureAlertDeliveries.organizationId, orgId));
}

async function channelById(
  id: string
): Promise<typeof failureAlertChannels.$inferSelect | undefined> {
  const [row] = await db
    .select()
    .from(failureAlertChannels)
    .where(eq(failureAlertChannels.id, id));
  return row;
}

async function isEnabled(workflowId: string): Promise<boolean | undefined> {
  const [row] = await db
    .select({ enabled: workflows.enabled })
    .from(workflows)
    .where(eq(workflows.id, workflowId));
  return row?.enabled;
}

async function setEnabled(workflowId: string, enabled: boolean): Promise<void> {
  await db
    .update(workflows)
    .set({ enabled })
    .where(eq(workflows.id, workflowId));
}

const mailsTo = (org: Org): Mail[] => mails.filter((m) => m.to === org.email);

/** Workflow names are data, not copy, so they survive wording changes. */
const wfName = (name: string): string => `${name} ${RUN}`;

const mailsAbout = (org: Org, name: string): Mail[] =>
  mailsTo(org).filter(
    (m) => m.subject.includes(wfName(name)) || m.text.includes(wfName(name))
  );

async function deliveredEmailCount(org: Org): Promise<number> {
  return (await deliveriesOf(org.orgId)).filter(
    (d) => d.channel === "email" && d.state === "delivered"
  ).length;
}

/** Stop notices queued by email, sent or not. */
async function stoppedNotices(
  org: Org
): Promise<(typeof failureAlertDeliveries.$inferSelect)[]> {
  return (await deliveriesOf(org.orgId)).filter(
    (d) => d.kind === "channel_stopped" && d.channel === "email"
  );
}

/** Delivered emails of one kind; kinds are stable where the wording is not. */
async function sentEmails(
  org: Org,
  kind: string
): Promise<(typeof failureAlertDeliveries.$inferSelect)[]> {
  return (await deliveriesOf(org.orgId)).filter(
    (d) => d.kind === kind && d.channel === "email" && d.state === "delivered"
  );
}

type ChannelKind = "discord" | "telegram" | "pagerduty" | "slack";
type Health = "live" | "dead";
type Channel = typeof failureAlertChannels.$inferSelect & { token: string };

/** An org-shared connection plus a method row; health picks the fake provider's answer. */
async function makeChannel(
  org: Org,
  kind: ChannelKind,
  role: "always" | "backup",
  health: Health,
  options: { checked?: boolean; destination?: string } = {}
): Promise<Channel> {
  const token = `fa-${health}-${nextId("tok_")}`;
  const configs: Record<ChannelKind, Record<string, string>> = {
    discord: { webhookUrl: `https://discord.com/api/webhooks/1/${token}` },
    telegram: { botToken: `123456:${token}` },
    pagerduty: { apiToken: token },
    slack: { apiKey: `xoxb-${token}` },
  };
  const destinations: Record<ChannelKind, string> = {
    discord: "",
    telegram: "-1001",
    pagerduty: "PFA0001",
    slack: "#alerts",
  };
  const integration = await createIntegration({
    userId: org.userId,
    name: `${kind} ${health}`,
    type: kind,
    config: configs[kind] as never,
    organizationId: org.orgId,
  });
  const [channel] = await db
    .insert(failureAlertChannels)
    .values({
      organizationId: org.orgId,
      kind,
      integrationId: integration.id,
      destination: options.destination ?? destinations[kind],
      role,
      // A checked channel skips the silent check, so the send path itself runs.
      lastHealthCheckAt: options.checked === false ? null : new Date(),
    })
    .returning();
  if (!channel) {
    throw new Error("channel insert returned nothing");
  }
  return { ...channel, token };
}

/** A connection the org can pick, with no method row yet (what the editor sends for a new one). */
async function makeConnection(
  org: Org,
  kind: ChannelKind,
  health: Health
): Promise<string> {
  const channel = await makeChannel(org, kind, "always", health);
  await db
    .delete(failureAlertChannels)
    .where(eq(failureAlertChannels.id, channel.id));
  return channel.integrationId;
}

const callsTo = (
  fragment: string
): { url: string; method: string; body: string }[] =>
  providers.calls.filter((c) => c.url.includes(fragment));

async function settingsError(run: () => Promise<unknown>): Promise<{
  message: string;
  status?: number;
}> {
  try {
    await run();
  } catch (error) {
    return {
      message: (error as Error).message,
      status: (error as { status?: number }).status,
    };
  }
  return { message: "" };
}

const NO_RUN_ROW =
  "[FailureAlerts] A missed scheduled run has no run row for its slot";
const NO_RUN_ROW_MANY =
  "[FailureAlerts] Many missed scheduled runs have no run row for their slot";
const SCHEDULER_DOWN =
  "[FailureAlerts] Many scheduled workflows have not run; the scheduler may be down";

/** Per-slot no-run-row errors raised for this workflow so far. */
const noRunRowErrors = (workflowId: string) =>
  platformErrors.logged.filter(
    (entry) =>
      entry.message === NO_RUN_ROW && entry.labels?.workflow_id === workflowId
  );

/** A millisecond anchor, as a schedule saved mid-second has; its first slot after a 2-hour-old start is about 116 minutes old. */
const slotAnchor = (): Date =>
  new Date(Math.floor(Date.now() / 1000) * 1000 - 121 * MINUTE + 123);

async function addIntervalSchedule(
  workflowId: string,
  anchorAt: Date,
  intervalSeconds = 5 * 60
): Promise<string> {
  const [row] = await db
    .insert(workflowSchedules)
    .values({
      workflowId,
      cronExpression: "*/5 * * * *",
      intervalSeconds,
      anchorAt,
      createdAt: at(-120),
      updatedAt: at(-120),
    })
    .returning({ id: workflowSchedules.id });
  if (!row) {
    throw new Error("schedule insert returned nothing");
  }
  return row.id;
}

const DISABLED_WORDING = /turned off/i;
const TEST_WORDING = /test/i;
const PAGED_WORDING = /paged/i;
const EMAIL_WORDING = /email/i;

describe.skipIf(SKIP)("workflow failure alerts (real Postgres)", () => {
  beforeAll(async () => {
    await cleanup();
    sendGrid = await startSendGridStub();
    const { port } = sendGrid.address() as AddressInfo;
    setEnv("SENDGRID_API_URL", `http://127.0.0.1:${port}/v3/mail/send`);
    setEnv("SENDGRID_API_KEY", "stub-key");
    setEnv("FAILURE_ALERTS_ROLLOUT", "orgs:");
    // The not-landing alert is read only where bundles are on.
    setEnv("BUNDLE_SEND_ROLLOUT", "all");
    setEnv("NEXT_PUBLIC_BILLING_ENABLED", "true");
    setEnv(
      "INTEGRATION_ENCRYPTION_KEY",
      process.env.INTEGRATION_ENCRYPTION_KEY ?? "ab".repeat(32)
    );
    // lib/email reads SENDGRID_API_URL at load, so the app modules load after the env is set.
    vi.resetModules();
    ({ db } = await import("@/lib/db"));
    ({ createIntegration } = await import("@/lib/db/integrations"));
    cycle = await import("@/lib/notifications/failure-alerts/cycle");
    outbox = await import("@/lib/notifications/failure-alerts/outbox");
    settings = await import("@/lib/notifications/failure-alerts/settings");
    workflowSettings = await import(
      "@/lib/notifications/failure-alerts/workflow-settings"
    );
    testSend = await import("@/lib/notifications/failure-alerts/test-send");
    orgPause = await import("@/lib/notifications/failure-alerts/org-pause");
    watchdog = await import("@/lib/notifications/failure-alerts/watchdog");
    policy = await import("@/lib/notifications/failure-alerts/policy");
    orgRecipients = await import("@/lib/notifications/org-recipients");
    ({ syncWorkflowSchedule } = await import("@/lib/schedule-service"));
    ({ resetOrgCircuitBreaker } = await import(
      "@/lib/execute/org-circuit-breaker"
    ));
  }, 60_000);

  afterAll(async () => {
    await cleanup();
    await new Promise<void>((resolve) => {
      if (sendGrid) {
        sendGrid.close(() => resolve());
      } else {
        resolve();
      }
    });
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }, 60_000);

  // Steps run in order and share one org: one streak from launch to recovery.
  describe("detection and streaks", { timeout: SUITE_TIMEOUT }, () => {
    let acme: Org;
    let wf: string;
    let incidentId: string | undefined;

    beforeAll(async () => {
      acme = await makeOrg("acme");
      wf = await makeWorkflow(acme, "OETH Vault TVL Watchdog");
      await addRun(acme, wf, "success", { at: at(-120) });
    });

    it("emails a launch notice to the owner of an org that already had runs", async () => {
      await runCycle();
      expect(await sentEmails(acme, "launch_notice")).toHaveLength(1);
      expect(mailsTo(acme)).toHaveLength(1);
      const [row] = await db
        .select()
        .from(orgFailureAlertSettings)
        .where(eq(orgFailureAlertSettings.organizationId, acme.orgId));
      expect(row?.countingSince).toBeTruthy();
    });

    it("does not open an incident at 2 automated failures (manual, skipped, not landed and System errors turned off do not count)", async () => {
      // System off for the rest of this block (run alone too: the row may not exist yet).
      await db
        .insert(orgFailureAlertSettings)
        .values({
          organizationId: acme.orgId,
          countingSince: at(-60),
          countSystem: false,
        })
        .onConflictDoUpdate({
          target: orgFailureAlertSettings.organizationId,
          set: { countSystem: false },
        });
      for (let i = 0; i < 2; i++) {
        await addRun(acme, wf, "error", { at: at(-5 + i * 0.5) });
      }
      await addRun(acme, wf, "error", {
        at: at(-2.5),
        source: "manual",
        credential: "session",
      });
      await addRun(acme, wf, "skipped", { at: at(-2) });
      await addRun(acme, wf, "system_error", { at: at(-1.5) });
      // Neither counts nor resets: the next failure still opens the incident.
      await addRun(acme, wf, "not_landed", { at: at(-1.2) });
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
    });

    it("opens an incident and emails the owner at the 3rd automated failure (the default), linking to the Runs tab", async () => {
      await addRun(acme, wf, "error", { at: at(-1) });
      await runCycle();
      const incident = await openIncident(wf);
      incidentId = incident?.id;
      expect(incident?.failureCount).toBe(3);
      expect(await sentEmails(acme, "alert")).toHaveLength(1);
      const alert = mailsAbout(acme, "OETH Vault TVL Watchdog").at(-1);
      expect(alert?.text).toContain(`/workflows/${wf}?tab=runs`);
    });

    it("sends no second alert for the same streak and keeps counting", async () => {
      const before = mailsTo(acme).length;
      await addRun(acme, wf, "error");
      await addRun(acme, wf, "error");
      await runCycle();
      expect(mailsTo(acme)).toHaveLength(before);
      expect((await openIncident(wf))?.failureCount).toBe(5);
    });

    it("sends a daily reminder while it keeps failing", async () => {
      await db
        .update(workflowFailureIncidents)
        .set({ lastNotifiedAt: at(-25 * 60) })
        .where(eq(workflowFailureIncidents.workflowId, wf));
      await runCycle();
      expect(await sentEmails(acme, "reminder")).toHaveLength(1);
    });

    it("resolves on an automated success and sends the recovery after the 30-minute hold", async () => {
      await addRun(acme, wf, "success");
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
      expect(await sentEmails(acme, "recovery")).toHaveLength(0);
      const held = (await deliveriesOf(acme.orgId)).find(
        (d) => d.kind === "recovery"
      );
      expect(held?.state).toBe("pending");
      expect(held?.nextAttemptAt.getTime()).toBeGreaterThan(
        Date.now() + 25 * 60 * 1000
      );
      await endRecoveryHold(acme.orgId);
      await runCycle();
      expect(await sentEmails(acme, "recovery")).toHaveLength(1);
    });

    it("drops an alert taken over after the workflow recovered instead of sending it", async () => {
      const staleId = nextId("delivery_");
      const lateTo = `late-${RUN}@failure-alerts.test`;
      await db.insert(failureAlertDeliveries).values({
        id: staleId,
        organizationId: acme.orgId,
        incidentId: incidentId ?? "",
        kind: "alert",
        sequence: 99,
        channel: "email",
        recipient: lateTo,
        dedupKey: `${staleId}-stale`,
        state: "sending",
        attempts: 1,
        nextAttemptAt: at(-60),
        updatedAt: at(-60),
      });
      await runCycle();
      const [row] = await db
        .select()
        .from(failureAlertDeliveries)
        .where(eq(failureAlertDeliveries.id, staleId));
      expect(row?.state).toBe("skipped");
      expect(mails.some((m) => m.to === lateTo)).toBe(false);
    });
  });

  // Each case has its own workflow in one org with a 1-hour time limit.
  describe("streak rules", { timeout: SUITE_TIMEOUT }, () => {
    let eps: Org;

    beforeAll(async () => {
      eps = await makeOrg("eps");
      await db.insert(orgFailureAlertSettings).values({
        organizationId: eps.orgId,
        threshold: 5,
        timeLimitMinutes: 60,
        countingSince: at(-24 * 60),
      });
    });

    it("opens a time-limit incident at 2 failures over an hour apart, and closes it quietly when paused", async () => {
      const slow = await makeWorkflow(eps, "Slow schedule");
      await addRun(eps, slow, "error", { at: at(-180) });
      await addRun(eps, slow, "error", { at: at(-90) });
      await runCycle();
      expect((await openIncident(slow))?.openedBy).toBe("time");

      // Pausing writes no run, so only the sweep can notice.
      await setEnabled(slow, false);
      const before = mailsAbout(eps, "Slow schedule").length;
      await runCycle();
      const [closed] = await db
        .select()
        .from(workflowFailureIncidents)
        .where(eq(workflowFailureIncidents.workflowId, slow));
      expect(closed?.resolvedReason).toBe("disabled");
      expect(mailsAbout(eps, "Slow schedule")).toHaveLength(before);
    });

    it("opens no incident while paused, re-checks when the pause ends, then alerts", async () => {
      const paused = await makeWorkflow(eps, "Paused one");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: paused,
        organizationId: eps.orgId,
        pausedUntil: at(60),
      });
      await addFailures(eps, paused, 5);
      await runCycle();
      expect(await openIncident(paused)).toBeUndefined();
      const [queued] = await db
        .select()
        .from(workflowFailureAlertQueue)
        .where(eq(workflowFailureAlertQueue.workflowId, paused));
      expect(queued?.dueAt.getTime()).toBeGreaterThan(Date.now());

      await db
        .update(workflowFailureAlertOverrides)
        .set({ pausedUntil: at(-1) })
        .where(eq(workflowFailureAlertOverrides.workflowId, paused));
      await db
        .update(workflowFailureAlertQueue)
        .set({ dueAt: at(-1) })
        .where(eq(workflowFailureAlertQueue.workflowId, paused));
      await runCycle();
      expect(await openIncident(paused)).toBeDefined();
    });

    it("never alerts for a manual-only workflow", async () => {
      const manual = await makeWorkflow(eps, "Manual only", "Manual");
      for (let i = 0; i < 6; i++) {
        await addRun(eps, manual, "error", {
          at: at(-6 + i),
          source: "manual",
          credential: "session",
        });
      }
      await runCycle();
      expect(await openIncident(manual)).toBeUndefined();
    });

    it("counts API-key runs even though they are labelled manual", async () => {
      const api = await makeWorkflow(eps, "API driven");
      for (let i = 0; i < 5; i++) {
        await addRun(eps, api, "error", {
          at: at(-6 + i),
          source: "manual",
          credential: "org_api_key",
        });
      }
      await runCycle();
      expect(await openIncident(api)).toBeDefined();
    });

    it("queues the alert of an incident that was opened but never queued (crash in between)", async () => {
      const lostWf = await makeWorkflow(eps, "Lost alert");
      const [lost] = await db
        .insert(workflowFailureIncidents)
        .values({
          organizationId: eps.orgId,
          workflowId: lostWf,
          openedBy: "count",
          threshold: 5,
          failureCount: 5,
          firstFailedAt: at(-30),
          lastFailedAt: at(-6),
          openedAt: at(-5),
        })
        .returning();
      await runCycle();
      expect((await incidentById(lost?.id))?.alertQueuedAt).toBeTruthy();
      const rows = (await deliveriesOf(eps.orgId)).filter(
        (d) => d.incidentId === lost?.id
      );
      expect(rows.length).toBeGreaterThan(0);
    });
  });

  // Independent cases, each with its own org.
  describe("concurrency and grouping", { timeout: SUITE_TIMEOUT }, () => {
    it("two cycles at once open one incident and send one alert", async () => {
      const org = await makeOrg("parallel");
      const wf = await makeWorkflow(org, "Rebalance vault");
      await addFailures(org, wf, 5);
      await Promise.all([runCycle(), runCycle()]);
      const incidents = await db
        .select()
        .from(workflowFailureIncidents)
        .where(eq(workflowFailureIncidents.workflowId, wf));
      expect(incidents).toHaveLength(1);
      expect(await sentEmails(org, "alert")).toHaveLength(1);
      // One mail per delivered row: nothing was sent twice.
      expect(mailsTo(org)).toHaveLength(await deliveredEmailCount(org));
    });

    it("a grouped email notes a workflow that ran out of funds earlier, from how the incident opened", async () => {
      const org = await makeOrg("omicron");
      const names = ["Funds Keeper", "Plain Keeper A", "Plain Keeper B"];
      for (const name of names) {
        const id = await makeWorkflow(org, name);
        await db.insert(workflowFailureIncidents).values({
          organizationId: org.orgId,
          workflowId: id,
          openedBy: name === "Funds Keeper" ? "funding" : "count",
          threshold: 5,
          failureCount: 5,
          firstFailedAt: at(-30),
          lastFailedAt: at(-6),
          lastError: "execution reverted",
          openedAt: at(-5),
        });
      }
      await runCycle();
      const grouped = mailsTo(org).find((m) =>
        names.every((n) => m.text.includes(wfName(n)))
      );
      // Its latest error is not a funds error, so no "Wallet out of funds:" prefix.
      expect(grouped?.text).toContain(
        `${wfName("Funds Keeper")}: 5 failed runs in a row, ran out of funds earlier`
      );
      expect(grouped?.text).not.toContain("Wallet out of funds:");
      expect(grouped?.text).not.toContain(
        `${wfName("Plain Keeper A")}: 5 failed runs in a row, ran out of funds earlier`
      );
    });

    it("sends one daily reminder listing every org-rule workflow still failing", async () => {
      const org = await makeOrg("digest");
      const names = ["Digest A", "Digest B", "Digest C"];
      const ids: string[] = [];
      for (const name of names) {
        const id = await makeWorkflow(org, name);
        const [incident] = await db
          .insert(workflowFailureIncidents)
          .values({
            organizationId: org.orgId,
            workflowId: id,
            openedBy: "count",
            threshold: 5,
            failureCount: 5,
            firstFailedAt: at(-30 * 60),
            lastFailedAt: at(-6),
            lastError: "execution reverted",
            openedAt: at(-26 * 60),
            alertQueuedAt: at(-26 * 60),
            lastNotifiedAt: at(-25 * 60),
          })
          .returning();
        ids.push(incident?.id ?? "");
      }
      await runCycle();
      const reminders = (await deliveriesOf(org.orgId)).filter(
        (d) => d.kind === "reminder"
      );
      // One row per recipient and method, not one per workflow.
      expect(reminders).toHaveLength(1);
      expect(reminders[0]?.incidentId).toBeNull();
      expect(reminders[0]?.context).toMatchObject({
        incidentIds: expect.arrayContaining(ids),
      });
      const mail = mailsTo(org).find((m) =>
        names.every((n) => m.text.includes(wfName(n)))
      );
      expect(mail?.subject).toContain(
        "Daily reminder: 3 workflows are still failing"
      );
      const counts = await db
        .select({ n: workflowFailureIncidents.reminderCount })
        .from(workflowFailureIncidents)
        .where(inArray(workflowFailureIncidents.id, ids));
      expect(counts.map((c) => c.n)).toEqual([1, 1, 1]);
      // Claimed for today: the next cycle sends nothing more.
      await runCycle();
      expect(
        (await deliveriesOf(org.orgId)).filter((d) => d.kind === "reminder")
      ).toHaveLength(1);
    });

    it("takes reminders due later the same day into the daily message", async () => {
      const org = await makeOrg("digestlate");
      const ids: string[] = [];
      for (const [name, notified] of [
        ["Late A", -25 * 60],
        ["Late B", -25 * 60],
        ["Late C", -15 * 60],
      ] as const) {
        const id = await makeWorkflow(org, name);
        const [incident] = await db
          .insert(workflowFailureIncidents)
          .values({
            organizationId: org.orgId,
            workflowId: id,
            openedBy: "count",
            threshold: 5,
            failureCount: 5,
            firstFailedAt: at(-30 * 60),
            lastFailedAt: at(-6),
            openedAt: at(-26 * 60),
            alertQueuedAt: at(-26 * 60),
            lastNotifiedAt: at(notified),
          })
          .returning();
        ids.push(incident?.id ?? "");
      }
      await runCycle();
      const reminders = (await deliveriesOf(org.orgId)).filter(
        (d) => d.kind === "reminder"
      );
      expect(reminders).toHaveLength(1);
      expect(reminders[0]?.context).toMatchObject({
        incidentIds: expect.arrayContaining(ids),
      });
    });

    it("never sends a reminder early when no shared message forms", async () => {
      const org = await makeOrg("digestnone");
      const ids: string[] = [];
      for (const [name, notified] of [
        ["Alone due", -25 * 60],
        ["Alone early", -15 * 60],
      ] as const) {
        const id = await makeWorkflow(org, name);
        const [incident] = await db
          .insert(workflowFailureIncidents)
          .values({
            organizationId: org.orgId,
            workflowId: id,
            openedBy: "count",
            threshold: 5,
            failureCount: 5,
            firstFailedAt: at(-30 * 60),
            lastFailedAt: at(-6),
            openedAt: at(-26 * 60),
            alertQueuedAt: at(-26 * 60),
            lastNotifiedAt: at(notified),
          })
          .returning();
        ids.push(incident?.id ?? "");
      }
      await runCycle();
      const reminders = (await deliveriesOf(org.orgId)).filter(
        (d) => d.kind === "reminder"
      );
      expect(reminders.map((d) => d.incidentId)).toEqual([ids[0]]);
      const [early] = await db
        .select({ n: workflowFailureIncidents.reminderCount })
        .from(workflowFailureIncidents)
        .where(eq(workflowFailureIncidents.id, ids[1] ?? ""));
      expect(early?.n).toBe(0);
    });

    it("the low-email warning says nobody is told once used up when no chat method works", async () => {
      const org = await makeOrg("pi");
      await db.execute(sql`
        INSERT INTO alert_email_usage (organization_id, period_start, sent)
        VALUES (${org.orgId}, date_trunc('month', now() AT TIME ZONE 'UTC'), 79)
      `);
      const wf = await makeWorkflow(org, "Keeper near cap");
      await addFailures(org, wf, 5);
      await runCycle();
      await runCycle();
      const warning = (await sentEmails(org, "cap_warning")).length;
      expect(warning).toBe(1);
      const mail = mailsTo(org).find((m) => m.subject.includes("80 of"));
      expect(mail?.text).toContain("nobody is told");
    });

    it("three workflows failing in one cycle send one grouped email naming all three", async () => {
      const org = await makeOrg("delta");
      const names = ["Vault A", "Vault B", "Vault C"];
      for (const name of names) {
        await addFailures(org, await makeWorkflow(org, name), 5);
      }
      await runCycle();
      const alerts = await sentEmails(org, "alert");
      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.context?.incidentIds).toHaveLength(3);
      const grouped = mailsTo(org).filter((m) =>
        names.every((n) => m.text.includes(wfName(n)))
      );
      expect(grouped.length).toBeGreaterThan(0);
      expect(mailsTo(org)).toHaveLength(await deliveredEmailCount(org));
    });
  });

  // Steps run in order and share one org: an email outage, then plan B, then recovery.
  describe("delivery, backups and retries", { timeout: SUITE_TIMEOUT }, () => {
    let acme: Org;
    let wf: string;
    let incidentId: string | undefined;
    let discord: Channel;

    beforeAll(async () => {
      acme = await makeOrg("outage");
      discord = await makeChannel(acme, "discord", "backup", "dead");
      wf = await makeWorkflow(acme, "Harvest keeper");
      await addFailures(acme, wf, 5);
    });

    afterAll(() => {
      emailStatus = 202;
    });

    it("retries an email the provider refused with 503, about a minute out", async () => {
      emailStatus = 503;
      await runCycle();
      incidentId = (await openIncident(wf))?.id;
      const row = (await deliveriesOf(acme.orgId)).find(
        (d) =>
          d.incidentId === incidentId && d.channel === "email" && !d.isBackup
      );
      expect(row?.state, row?.lastError ?? "").toBe("retrying");
      expect(row?.lastStatus).toBe(503);
      expect(row?.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    });

    it("queues the backup channel once the backup wait is over, with the reason", async () => {
      await db
        .update(failureAlertDeliveries)
        .set({ backupAt: at(-1) })
        .where(
          and(
            eq(failureAlertDeliveries.incidentId, incidentId ?? ""),
            eq(failureAlertDeliveries.channel, "email")
          )
        );
      await runCycle();
      const row = (await deliveriesOf(acme.orgId)).find(
        (d) => d.incidentId === incidentId && d.channel === "discord"
      );
      expect(row?.isBackup).toBe(true);
      expect(String(row?.context?.backupReason ?? "")).toMatch(EMAIL_WORDING);
    });

    it("treats a deleted Discord webhook as a permanent failure and pauses the channel", async () => {
      const row = (await deliveriesOf(acme.orgId)).find(
        (d) => d.incidentId === incidentId && d.channel === "discord"
      );
      expect(row?.state, `${row?.lastStatus} ${row?.lastError}`).toBe("failed");
      expect(row?.lastStatus).toBe(404);
      const posts = callsTo(discord.token).filter((c) => c.method === "POST");
      expect(posts).toHaveLength(1);
      const after = await channelById(discord.id);
      expect(after?.stoppedAt).toBeTruthy();
      expect(after?.stoppedReason).toBeTruthy();
    });

    it("delivers the late alert and the paused-channel notice once email recovers", async () => {
      emailStatus = 202;
      await db
        .update(failureAlertDeliveries)
        .set({ nextAttemptAt: at(-1) })
        .where(
          and(
            eq(failureAlertDeliveries.organizationId, acme.orgId),
            eq(failureAlertDeliveries.state, "retrying")
          )
        );
      await runCycle();
      expect(mailsAbout(acme, "Harvest keeper").length).toBeGreaterThan(0);
      expect(await sentEmails(acme, "alert")).toHaveLength(1);
      expect(await sentEmails(acme, "channel_stopped")).toHaveLength(1);
    });
  });

  // Independent cases, each with its own org and PagerDuty or chat channel.
  describe("PagerDuty and chat channels", { timeout: SUITE_TIMEOUT }, () => {
    it("PagerDuty with a bad token fails for good and sends a backup email saying nobody was paged", async () => {
      const org = await makeOrg("beta");
      await makeChannel(org, "pagerduty", "always", "dead");
      const wf = await makeWorkflow(org, "Liquidation guard");
      await addFailures(org, wf, 5);
      await runCycle();
      const rows = await deliveriesOf(org.orgId);
      const page = rows.find((d) => d.channel === "pagerduty");
      expect(page?.state, page?.lastError ?? "").toBe("failed");
      expect(page?.lastStatus).toBe(401);
      const backup = rows.find(
        (d) => d.channel === "email" && d.isBackup && d.state === "delivered"
      );
      expect(backup).toBeDefined();
      expect(String(backup?.context?.backupReason ?? "")).toMatch(
        PAGED_WORDING
      );
      // The email is not a page, so it carries no PagerDuty connection.
      expect(backup?.context?.pagerDutyIntegrationId).toBeUndefined();
    });

    it("pages PagerDuty and resolves the same incident key on recovery", async () => {
      const org = await makeOrg("pdlive");
      const channel = await makeChannel(org, "pagerduty", "always", "live");
      const wf = await makeWorkflow(org, "Paging keeper");
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === channel.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");

      await addRun(org, wf, "success");
      await runCycle();
      await endRecoveryHold(org.orgId);
      await runCycle();
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === channel.id && d.kind === "recovery"
      );
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("delivered");
      const events = callsTo("events.pagerduty.com/v2/enqueue")
        .map(
          (c) =>
            JSON.parse(c.body) as {
              event_action: string;
              dedup_key: string;
              payload?: { summary?: string };
            }
        )
        .filter(
          (e) =>
            e.event_action === "resolve" ||
            e.payload?.summary?.includes(wfName("Paging keeper"))
        );
      const trigger = events.find((e) => e.event_action === "trigger");
      expect(trigger?.dedup_key).toBeTruthy();
      expect(
        events.some(
          (e) =>
            e.event_action === "resolve" && e.dedup_key === trigger?.dedup_key
        )
      ).toBe(true);
    });

    it("resolves through the page's connection after the workflow's own PagerDuty method is removed", async () => {
      const org = await makeOrg("pdremoved");
      const wf = await makeWorkflow(org, "Removed pager");
      const own = await ownPagerDutyMethod(org, wf);
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === own.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      expect(page?.context?.pagerDutyIntegrationId).toBe(own.integrationId);

      // Back to the org's methods while the incident is open: the row goes.
      await db
        .update(workflowFailureAlertOverrides)
        .set({ customChannels: false })
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      await db
        .delete(failureAlertChannels)
        .where(eq(failureAlertChannels.id, own.id));
      const before = providers.calls.length;

      await addRun(org, wf, "success");
      await runCycle();
      await endRecoveryHold(org.orgId);
      await runCycle();
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === own.id && d.kind === "recovery"
      );
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("delivered");
      expect(resolvesSince(before)).toEqual([`kh-fa-${page?.incidentId}`]);
    });

    it("a backup page records its own connection, not the failed page's", async () => {
      const org = await makeOrg("pdbackup");
      const failing = await makeChannel(org, "pagerduty", "always", "dead");
      const backup = await makeChannel(org, "pagerduty", "backup", "live", {
        destination: "PFA0002",
      });
      const wf = await makeWorkflow(org, "Backup pager");
      await addFailures(org, wf, 5);
      await runCycle();
      const rows = await deliveriesOf(org.orgId);
      const first = rows.find((d) => d.channelId === failing.id);
      expect(first?.state, first?.lastError ?? "").toBe("failed");
      const second = rows.find((d) => d.channelId === backup.id && d.isBackup);
      expect(second?.state, second?.lastError ?? "").toBe("delivered");
      expect(second?.context?.pagerDutyIntegrationId).toBe(
        backup.integrationId
      );
    });

    it("resolves a page queued without its connection through an org method on the same service", async () => {
      const org = await makeOrg("pdlegacy");
      const wf = await makeWorkflow(org, "Legacy pager");
      // An older method on the same service that stopped: passed over for a working one.
      const stale = await makeChannel(org, "pagerduty", "always", "dead");
      await db
        .update(failureAlertChannels)
        .set({ stoppedAt: new Date(), createdAt: at(-60) })
        .where(eq(failureAlertChannels.id, stale.id));
      const orgMethod = await makeChannel(org, "pagerduty", "always", "live");
      const own = await ownPagerDutyMethod(org, wf);
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === own.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      // As queued before pages recorded their connection.
      await db
        .update(failureAlertDeliveries)
        .set({ context: null })
        .where(eq(failureAlertDeliveries.id, page?.id ?? ""));
      await db
        .update(workflowFailureAlertOverrides)
        .set({ customChannels: false })
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      await db
        .delete(failureAlertChannels)
        .where(eq(failureAlertChannels.id, own.id));

      await addRun(org, wf, "success");
      await runCycle();
      await endRecoveryHold(org.orgId);
      await runCycle();
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === own.id && d.kind === "recovery"
      );
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("delivered");
      // The org's method only lends its connection: its own record is untouched.
      const after = await channelById(orgMethod.id);
      expect(after?.lastDeliveredAt).toBeNull();
      expect(after?.lastFailedAt).toBeNull();
    });

    it("resolves on the service the page went to after its method is pointed elsewhere", async () => {
      const org = await makeOrg("pdretarget");
      const method = await makeChannel(org, "pagerduty", "always", "live");
      const wf = await makeWorkflow(org, "Retargeted pager");
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      const paged = await channelById(method.id);

      // Same method, now on another service, while the incident is open.
      await db
        .update(failureAlertChannels)
        .set({ destination: "PFA0999" })
        .where(eq(failureAlertChannels.id, method.id));
      const before = providers.calls.length;
      await addRun(org, wf, "success");
      await runCycle();
      await endRecoveryHold(org.orgId);
      await runCycle();
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "recovery"
      );
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("delivered");
      // The old service's routing key is cached from the page; the new one is never asked for.
      const calls = providers.calls.slice(before);
      expect(calls.some((c) => c.url.includes("PFA0999"))).toBe(false);
      expect(resolvesSince(before)).toEqual([`kh-fa-${page?.incidentId}`]);
      // Not sent through the method as it is now, so its record is not this send's.
      expect((await channelById(method.id))?.lastDeliveredAt).toEqual(
        paged?.lastDeliveredAt
      );
    });

    it("resolves through another method on the service when the page's connection is gone", async () => {
      const org = await makeOrg("pdgone");
      const wf = await makeWorkflow(org, "Reconnected pager");
      const own = await ownPagerDutyMethod(org, wf);
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === own.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");

      // PagerDuty reconnected: the old connection and its method go, a new org method takes the service.
      const before = providers.calls.length;
      await makeChannel(org, "pagerduty", "always", "live");
      await db
        .delete(failureAlertChannels)
        .where(eq(failureAlertChannels.id, own.id));
      await db
        .delete(integrations)
        .where(eq(integrations.id, own.integrationId));
      await db
        .update(workflowFailureAlertOverrides)
        .set({ customChannels: false })
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));

      await addRun(org, wf, "success");
      await runCycle();
      await endRecoveryHold(org.orgId);
      await runCycle();
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === own.id && d.kind === "recovery"
      );
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("delivered");
      expect(resolvesSince(before)).toEqual([`kh-fa-${page?.incidentId}`]);
    });

    it("resolves through the method's new connection after the page's key is revoked", async () => {
      const org = await makeOrg("pdrevoked");
      const method = await makeChannel(org, "pagerduty", "always", "live");
      const wf = await makeWorkflow(org, "Rekeyed pager");
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");

      // The old key is revoked in PagerDuty; the method moves to a new connection, same service.
      const fresh = await makeChannel(org, "pagerduty", "backup", "live");
      await db
        .delete(failureAlertChannels)
        .where(eq(failureAlertChannels.id, fresh.id));
      await db
        .update(failureAlertChannels)
        .set({ integrationId: fresh.integrationId })
        .where(eq(failureAlertChannels.id, method.id));
      providers.revoked.add(method.token);
      await clearRoutingKeys();
      const before = providers.calls.length;
      try {
        await addRun(org, wf, "success");
        await runCycle();
        await endRecoveryHold(org.orgId);
        await runCycle();
      } finally {
        providers.revoked.delete(method.token);
      }
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "recovery"
      );
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("delivered");
      expect(resolvesSince(before)).toEqual([`kh-fa-${page?.incidentId}`]);
      // The method as it is now is asked first: the revoked key is never tried.
      const withOldKey = providers.calls
        .slice(before)
        .filter((c) => c.auth.includes(method.token));
      expect(withOldKey).toEqual([]);
      expect((await channelById(method.id))?.stoppedAt).toBeNull();
    });

    it("moves on to another connection on the service when the page's key is revoked", async () => {
      const org = await makeOrg("pdnext");
      const wf = await makeWorkflow(org, "Moved-on pager");
      const own = await ownPagerDutyMethod(org, wf);
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === own.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      const orgMethod = await makeChannel(org, "pagerduty", "always", "live");
      await db
        .update(workflowFailureAlertOverrides)
        .set({ customChannels: false })
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      await db
        .delete(failureAlertChannels)
        .where(eq(failureAlertChannels.id, own.id));
      providers.revoked.add(own.token);
      await clearRoutingKeys();
      const before = providers.calls.length;
      try {
        await addRun(org, wf, "success");
        await runCycle();
        await endRecoveryHold(org.orgId);
        await runCycle();
      } finally {
        providers.revoked.delete(own.token);
      }
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === own.id && d.kind === "recovery"
      );
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("delivered");
      expect(resolvesSince(before)).toEqual([`kh-fa-${page?.incidentId}`]);
      const lender = await channelById(orgMethod.id);
      expect([lender?.stoppedAt, lender?.lastFailedAt]).toEqual([null, null]);
    });

    it("says to resolve it in PagerDuty when no connection can", async () => {
      const org = await makeOrg("pdnowhere");
      const wf = await makeWorkflow(org, "Stranded pager");
      const own = await ownPagerDutyMethod(org, wf);
      await addFailures(org, wf, 5);
      await runCycle();
      await db
        .update(workflowFailureAlertOverrides)
        .set({ customChannels: false })
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      await db
        .delete(failureAlertChannels)
        .where(eq(failureAlertChannels.id, own.id));
      providers.revoked.add(own.token);
      await clearRoutingKeys();
      try {
        await addRun(org, wf, "success");
        await runCycle();
        await endRecoveryHold(org.orgId);
        await runCycle();
      } finally {
        providers.revoked.delete(own.token);
      }
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === own.id && d.kind === "recovery"
      );
      expect(resolveRow?.state).toBe("failed");
      expect(resolveRow?.lastError).toMatch(
        / Resolve the incident in PagerDuty\.$/
      );
    });

    it("stops the method on file whose key is revoked, though another connection resolves", async () => {
      const org = await makeOrg("pdownfail");
      const method = await makeChannel(org, "pagerduty", "always", "live");
      const wf = await makeWorkflow(org, "Half-broken pager");
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      await makeChannel(org, "pagerduty", "backup", "live");
      providers.revoked.add(method.token);
      await clearRoutingKeys();
      const before = providers.calls.length;
      let report: Awaited<ReturnType<typeof runCycle>> | undefined;
      try {
        await addRun(org, wf, "success");
        await runCycle();
        await endRecoveryHold(org.orgId);
        report = await runCycle();
      } finally {
        providers.revoked.delete(method.token);
      }
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "recovery"
      );
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("delivered");
      expect(resolvesSince(before)).toEqual([`kh-fa-${page?.incidentId}`]);
      expect(report?.channelsStopped).toBe(1);
      // Broken for good: its failure is on record, it is stopped, and the org is told.
      const after = await channelById(method.id);
      expect(after?.lastFailedAt).not.toBeNull();
      expect(after?.lastError ?? "").toMatch(/HTTP 401/);
      expect(after?.stoppedAt).not.toBeNull();
      expect(after?.stoppedReason ?? "").toMatch(/HTTP 401/);
      expect(await stoppedNotices(org)).toHaveLength(1);
    });

    it("keeps a resolve delivered when stopping its broken method fails, and logs it", async () => {
      const org = await makeOrg("pdstopthrows");
      const method = await makeChannel(org, "pagerduty", "always", "live");
      const wf = await makeWorkflow(org, "Unstoppable pager");
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      await makeChannel(org, "pagerduty", "backup", "live");
      providers.revoked.add(method.token);
      await clearRoutingKeys();
      const before = providers.calls.length;
      const stats = outbox.emptyDrainStats();
      let loggedBefore = 0;
      try {
        await addRun(org, wf, "success");
        await runCycle();
        await endRecoveryHold(org.orgId);
        hooks.failMembersFor = org.orgId;
        loggedBefore = platformErrors.logged.length;
        // Only the drain: the evaluator would hit the failing lookup first.
        await outbox.drainOutbox(APP, stats, Date.now() + 30_000);
      } finally {
        hooks.failMembersFor = undefined;
        providers.revoked.delete(method.token);
      }
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "recovery"
      );
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("delivered");
      expect(resolvesSince(before)).toEqual([`kh-fa-${page?.incidentId}`]);
      expect(
        platformErrors.logged.slice(loggedBefore).map((entry) => entry.message)
      ).toContain(
        "[FailureAlerts] Could not record or stop a PagerDuty method after its resolve"
      );
      expect(stats.channelsStopped).toBe(0);
      // Its failure is on record; the stop did not happen.
      const after = await channelById(method.id);
      expect(after?.lastError ?? "").toMatch(/HTTP 401/);
      expect(after?.stoppedAt).toBeNull();
    });

    it("moves past a connection whose PagerDuty API is down to one that resolves now", async () => {
      const org = await makeOrg("pdpastdown");
      const method = await makeChannel(org, "pagerduty", "always", "live");
      const wf = await makeWorkflow(org, "Outage-proof pager");
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      // The method moves to a new connection whose PagerDuty API is down.
      const fresh = await makeChannel(org, "pagerduty", "backup", "live");
      await db
        .delete(failureAlertChannels)
        .where(eq(failureAlertChannels.id, fresh.id));
      await db
        .update(failureAlertChannels)
        .set({ integrationId: fresh.integrationId })
        .where(eq(failureAlertChannels.id, method.id));
      providers.down.add(fresh.token);
      await clearRoutingKeys();
      const before = providers.calls.length;
      try {
        await addRun(org, wf, "success");
        await runCycle();
        await endRecoveryHold(org.orgId);
        await runCycle();
      } finally {
        providers.down.delete(fresh.token);
      }
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "recovery"
      );
      // Resolved on the first attempt, through the page's connection.
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("delivered");
      expect(resolveRow?.attempts).toBe(1);
      expect(resolvesSince(before)).toEqual([`kh-fa-${page?.incidentId}`]);
      // A brief outage of its own is not held against the method.
      const after = await channelById(method.id);
      expect([after?.stoppedAt, after?.lastFailedAt]).toEqual([null, null]);
    });

    it("stops the method on file whose key is revoked while the next connection is down for now", async () => {
      const org = await makeOrg("pdowndown");
      const method = await makeChannel(org, "pagerduty", "always", "live");
      const wf = await makeWorkflow(org, "Twice-broken pager");
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      // The method's new connection is revoked; the page's connection is down for now.
      const fresh = await makeChannel(org, "pagerduty", "backup", "live");
      await db
        .delete(failureAlertChannels)
        .where(eq(failureAlertChannels.id, fresh.id));
      await db
        .update(failureAlertChannels)
        .set({ integrationId: fresh.integrationId })
        .where(eq(failureAlertChannels.id, method.id));
      providers.revoked.add(fresh.token);
      providers.down.add(method.token);
      await clearRoutingKeys();
      try {
        await addRun(org, wf, "success");
        await runCycle();
        await endRecoveryHold(org.orgId);
        await runCycle();
      } finally {
        providers.revoked.delete(fresh.token);
        providers.down.delete(method.token);
      }
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "recovery"
      );
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("retrying");
      // Stopped for its own failure, not the outage that keeps the row open.
      const after = await channelById(method.id);
      expect(after?.stoppedAt).not.toBeNull();
      expect(after?.stoppedReason ?? "").toMatch(/HTTP 401/);
      expect(await stoppedNotices(org)).toHaveLength(1);
    });

    it("resolves through another of this workflow's own methods on the service", async () => {
      const org = await makeOrg("pdsibling");
      const wf = await makeWorkflow(org, "Two-key pager");
      const own = await makeChannel(org, "pagerduty", "always", "live");
      const sibling = await makeChannel(org, "pagerduty", "backup", "live");
      await db
        .update(failureAlertChannels)
        .set({ workflowId: wf })
        .where(inArray(failureAlertChannels.id, [own.id, sibling.id]));
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: org.orgId,
        customChannels: true,
      });
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === own.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      // The paging method and its connection go; its sibling stays.
      await db
        .delete(failureAlertChannels)
        .where(eq(failureAlertChannels.id, own.id));
      await db
        .delete(integrations)
        .where(eq(integrations.id, own.integrationId));
      const before = providers.calls.length;

      await addRun(org, wf, "success");
      await runCycle();
      await endRecoveryHold(org.orgId);
      await runCycle();
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === own.id && d.kind === "recovery"
      );
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("delivered");
      expect(resolvesSince(before)).toEqual([`kh-fa-${page?.incidentId}`]);
    });

    it("never resolves through another workflow's own method on the service", async () => {
      const org = await makeOrg("pdborrow");
      const wf = await makeWorkflow(org, "Lone pager");
      const own = await ownPagerDutyMethod(org, wf);
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === own.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      // Another workflow has its own method on the same service.
      const other = await makeWorkflow(org, "Neighbour pager");
      const neighbour = await ownPagerDutyMethod(org, other);
      // This workflow's connection and method go.
      await db
        .delete(failureAlertChannels)
        .where(eq(failureAlertChannels.id, own.id));
      await db
        .delete(integrations)
        .where(eq(integrations.id, own.integrationId));
      await db
        .update(workflowFailureAlertOverrides)
        .set({ customChannels: false })
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      const before = providers.calls.length;

      await addRun(org, wf, "success");
      await runCycle();
      await endRecoveryHold(org.orgId);
      await runCycle();
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === own.id && d.kind === "recovery"
      );
      expect(resolveRow?.state).toBe("failed");
      expect(resolvesSince(before)).toEqual([]);
      const borrowed = providers.calls
        .slice(before)
        .filter((c) => c.auth.includes(neighbour.token));
      expect(borrowed).toEqual([]);
    });

    it("still tries the method on file when its connection is deleted, and stops it", async () => {
      const org = await makeOrg("pddeleted");
      const method = await makeChannel(org, "pagerduty", "always", "live");
      const wf = await makeWorkflow(org, "Disconnected pager");
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      await makeChannel(org, "pagerduty", "backup", "live");
      await db
        .delete(integrations)
        .where(eq(integrations.id, method.integrationId));
      const before = providers.calls.length;

      await addRun(org, wf, "success");
      await runCycle();
      await endRecoveryHold(org.orgId);
      await runCycle();
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "recovery"
      );
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("delivered");
      expect(resolvesSince(before)).toEqual([`kh-fa-${page?.incidentId}`]);
      // A broken method is still judged, so its owner hears about it.
      const after = await channelById(method.id);
      expect(after?.stoppedAt).not.toBeNull();
      expect(await stoppedNotices(org)).toHaveLength(1);
    });

    it("waits out a rate limit instead of trying every connection on the service", async () => {
      const org = await makeOrg("pdlimited");
      const method = await makeChannel(org, "pagerduty", "always", "live");
      const wf = await makeWorkflow(org, "Throttled pager");
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      await makeChannel(org, "pagerduty", "backup", "live");
      providers.limited.add("fa-live-routing");
      const before = providers.calls.length;
      try {
        await addRun(org, wf, "success");
        await runCycle();
        await endRecoveryHold(org.orgId);
        await runCycle();
      } finally {
        providers.limited.delete("fa-live-routing");
      }
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "recovery"
      );
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("retrying");
      // The limit is on the service's key, so the backup's connection is not asked too.
      expect(resolvesSince(before)).toEqual([`kh-fa-${page?.incidentId}`]);
      expect((await channelById(method.id))?.stoppedAt).toBeNull();
    });

    it("waits out an Events API outage instead of trying every connection on the service", async () => {
      const org = await makeOrg("pdeventsdown");
      const method = await makeChannel(org, "pagerduty", "always", "live");
      const wf = await makeWorkflow(org, "Outage pager");
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      await makeChannel(org, "pagerduty", "backup", "live");
      providers.down.add("fa-live-routing");
      const before = providers.calls.length;
      try {
        await addRun(org, wf, "success");
        await runCycle();
        await endRecoveryHold(org.orgId);
        await runCycle();
      } finally {
        providers.down.delete("fa-live-routing");
      }
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "recovery"
      );
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("retrying");
      // Every connection posts to the same Events host and key: one post, not one per method.
      expect(resolvesSince(before)).toEqual([`kh-fa-${page?.incidentId}`]);
      expect((await channelById(method.id))?.stoppedAt).toBeNull();
    });

    it("moves past a connection whose own API token is rate-limited", async () => {
      const org = await makeOrg("pdtokenlimit");
      const method = await makeChannel(org, "pagerduty", "always", "live");
      const wf = await makeWorkflow(org, "Busy-token pager");
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      await makeChannel(org, "pagerduty", "backup", "live");
      // The token's limit is its own: another connection's token is not limited.
      providers.limited.add(method.token);
      await clearRoutingKeys();
      const before = providers.calls.length;
      try {
        await addRun(org, wf, "success");
        await runCycle();
        await endRecoveryHold(org.orgId);
        await runCycle();
      } finally {
        providers.limited.delete(method.token);
      }
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "recovery"
      );
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("delivered");
      expect(resolveRow?.attempts).toBe(1);
      expect(resolvesSince(before)).toEqual([`kh-fa-${page?.incidentId}`]);
      const after = await channelById(method.id);
      expect([after?.stoppedAt, after?.lastFailedAt]).toEqual([null, null]);
    });

    it("stops the method on file whose key is revoked while the service is rate-limited, once", async () => {
      const org = await makeOrg("pdrevokedlimit");
      const method = await makeChannel(org, "pagerduty", "always", "live");
      const wf = await makeWorkflow(org, "Revoked and throttled pager");
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      // The method's new connection is revoked; the page's connection hits the service's limit.
      const fresh = await makeChannel(org, "pagerduty", "backup", "live");
      await db
        .delete(failureAlertChannels)
        .where(eq(failureAlertChannels.id, fresh.id));
      await db
        .update(failureAlertChannels)
        .set({ integrationId: fresh.integrationId })
        .where(eq(failureAlertChannels.id, method.id));
      providers.revoked.add(fresh.token);
      providers.limited.add("fa-live-routing");
      await clearRoutingKeys();
      const before = providers.calls.length;
      try {
        await addRun(org, wf, "success");
        await runCycle();
        await endRecoveryHold(org.orgId);
        await runCycle();
      } finally {
        providers.limited.delete("fa-live-routing");
      }
      const isResolve = (d: { channelId: string | null; kind: string }) =>
        d.channelId === method.id && d.kind === "recovery";
      const resolveRow = (await deliveriesOf(org.orgId)).find(isResolve);
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("retrying");
      expect(resolvesSince(before)).toEqual([`kh-fa-${page?.incidentId}`]);
      const after = await channelById(method.id);
      expect(after?.stoppedAt).not.toBeNull();
      expect(after?.stoppedReason ?? "").toMatch(/HTTP 401/);
      // The retry resolves through the page's connection and stops nothing again.
      try {
        await db
          .update(failureAlertDeliveries)
          .set({ nextAttemptAt: at(-1) })
          .where(eq(failureAlertDeliveries.id, resolveRow?.id ?? ""));
        await runCycle();
      } finally {
        providers.revoked.delete(fresh.token);
      }
      const retried = (await deliveriesOf(org.orgId)).find(isResolve);
      expect(retried?.state, retried?.lastError ?? "").toBe("delivered");
      expect(resolvesSince(before)).toEqual([
        `kh-fa-${page?.incidentId}`,
        `kh-fa-${page?.incidentId}`,
      ]);
      expect(await stoppedNotices(org)).toHaveLength(1);
      const still = await channelById(method.id);
      expect([still?.stoppedAt, still?.stoppedReason]).toEqual([
        after?.stoppedAt,
        after?.stoppedReason,
      ]);
    });

    it("tries a live method's connection on the service before a stopped one's", async () => {
      const org = await makeOrg("pdlivefirst");
      const wf = await makeWorkflow(org, "Choosy pager");
      const own = await ownPagerDutyMethod(org, wf);
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === own.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      // The paging method and its connection go; the org has an older stopped method and a live one.
      const stopped = await makeChannel(org, "pagerduty", "always", "live");
      await db
        .update(failureAlertChannels)
        .set({
          stoppedAt: new Date(),
          stoppedReason: "Stopped by a test.",
          createdAt: new Date(Date.now() - 60_000),
        })
        .where(eq(failureAlertChannels.id, stopped.id));
      await makeChannel(org, "pagerduty", "backup", "live");
      await db
        .delete(failureAlertChannels)
        .where(eq(failureAlertChannels.id, own.id));
      await db
        .delete(integrations)
        .where(eq(integrations.id, own.integrationId));
      await clearRoutingKeys();
      const before = providers.calls.length;

      await addRun(org, wf, "success");
      await runCycle();
      await endRecoveryHold(org.orgId);
      await runCycle();
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === own.id && d.kind === "recovery"
      );
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("delivered");
      expect(resolvesSince(before)).toEqual([`kh-fa-${page?.incidentId}`]);
      const asked = providers.calls
        .slice(before)
        .filter((c) => c.auth.includes(stopped.token));
      expect(asked).toEqual([]);
    });

    it("with no connection it can use, says why the one it tried failed", async () => {
      const org = await makeOrg("pdnoneusable");
      const method = await makeChannel(org, "pagerduty", "always", "live");
      const wf = await makeWorkflow(org, "Unplugged pager");
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      // The method and its connection both go: nothing on the service can be used.
      await db
        .delete(failureAlertChannels)
        .where(eq(failureAlertChannels.id, method.id));
      await db
        .delete(integrations)
        .where(eq(integrations.id, method.integrationId));

      await addRun(org, wf, "success");
      await runCycle();
      await endRecoveryHold(org.orgId);
      await runCycle();
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "recovery"
      );
      expect(resolveRow?.state).toBe("failed");
      expect(resolveRow?.lastError ?? "").toMatch(
        /^The connection was deleted/
      );
    });

    it("resolves through the connection of the page that went out, not a later one that failed", async () => {
      const org = await makeOrg("pdlatest");
      const method = await makeChannel(org, "pagerduty", "always", "live");
      const wf = await makeWorkflow(org, "Twice-paged pager");
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      // A later page to the same method, through a connection that has died since.
      const dead = await makeChannel(org, "pagerduty", "backup", "dead");
      await db
        .delete(failureAlertChannels)
        .where(eq(failureAlertChannels.id, dead.id));
      if (!page) {
        throw new Error("no page");
      }
      const { id: _id, ...copy } = page;
      await db.insert(failureAlertDeliveries).values({
        ...copy,
        dedupKey: `${page.dedupKey}|later`,
        sequence: page.sequence + 1,
        state: "failed",
        attempts: 1,
        context: { pagerDutyIntegrationId: dead.integrationId },
        createdAt: new Date(page.createdAt.getTime() + 60_000),
      });
      await db
        .delete(failureAlertChannels)
        .where(eq(failureAlertChannels.id, method.id));
      const before = providers.calls.length;

      await addRun(org, wf, "success");
      await runCycle();
      await endRecoveryHold(org.orgId);
      await runCycle();
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === method.id && d.kind === "recovery"
      );
      expect(resolveRow?.state, resolveRow?.lastError ?? "").toBe("delivered");
      expect(resolvesSince(before)).toEqual([`kh-fa-${page.incidentId}`]);
      const withDeadKey = providers.calls
        .slice(before)
        .filter((c) => c.auth.includes(dead.token));
      expect(withDeadKey).toEqual([]);
    });

    it("says none of the PagerDuty methods this workflow can use sends to the service when an old page's method is gone", async () => {
      const org = await makeOrg("pdnomethod");
      const wf = await makeWorkflow(org, "Orphaned pager");
      const own = await ownPagerDutyMethod(org, wf);
      await addFailures(org, wf, 5);
      await runCycle();
      const page = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === own.id && d.kind === "alert"
      );
      expect(page?.state, page?.lastError ?? "").toBe("delivered");
      // As queued before pages recorded their connection.
      await db
        .update(failureAlertDeliveries)
        .set({ context: null })
        .where(eq(failureAlertDeliveries.id, page?.id ?? ""));
      await db
        .update(workflowFailureAlertOverrides)
        .set({ customChannels: false })
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      await db
        .delete(failureAlertChannels)
        .where(eq(failureAlertChannels.id, own.id));
      const before = providers.calls.length;

      await addRun(org, wf, "success");
      await runCycle();
      await endRecoveryHold(org.orgId);
      await runCycle();
      const resolveRow = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === own.id && d.kind === "recovery"
      );
      expect(resolveRow?.state).toBe("failed");
      expect(resolveRow?.lastError).toBe(
        "None of the PagerDuty methods this workflow can use sends to this service any more. Resolve the incident in PagerDuty."
      );
      expect(resolvesSince(before)).toEqual([]);
    });

    it("posts the alert to a working Discord channel set to Always", async () => {
      const org = await makeOrg("chat");
      const channel = await makeChannel(org, "discord", "always", "live");
      const wf = await makeWorkflow(org, "Discord keeper");
      await addFailures(org, wf, 5);
      await runCycle();
      const row = (await deliveriesOf(org.orgId)).find(
        (d) => d.channelId === channel.id
      );
      expect(row?.state, row?.lastError ?? "").toBe("delivered");
      const posts = callsTo(channel.token).filter((c) => c.method === "POST");
      expect(posts).toHaveLength(1);
      expect(posts[0]?.body).toContain(wfName("Discord keeper"));
    });
  });

  describe("Free plan cap", { timeout: SUITE_TIMEOUT }, () => {
    it("caps an alert email over 100 a month but still sends the one-time launch notice", async () => {
      const org = await makeOrg("gamma");
      await db.execute(sql`
        INSERT INTO alert_email_usage (organization_id, period_start, sent)
        VALUES (${org.orgId}, date_trunc('month', now() AT TIME ZONE 'UTC'), 100)
      `);
      const wf = await makeWorkflow(org, "Keeper capped");
      await addFailures(org, wf, 5);
      await runCycle();
      const rows = await deliveriesOf(org.orgId);
      expect(
        rows.some(
          (d) =>
            d.kind === "alert" && d.channel === "email" && d.state === "capped"
        )
      ).toBe(true);
      expect(await sentEmails(org, "launch_notice")).toHaveLength(1);
      expect(mailsTo(org)).toHaveLength(1);
    });

    it("sends a test email to the caller, marked as a test, without counting it", async () => {
      const org = await makeOrg("tester");
      const usage = async (): Promise<number> => {
        const rows = await db.execute<{ sent: number }>(sql`
          SELECT sent FROM alert_email_usage WHERE organization_id = ${org.orgId}
        `);
        return Number([...rows][0]?.sent ?? 0);
      };
      const before = await usage();
      const result = await testSend.sendTest({
        organizationId: org.orgId,
        userId: org.userId,
        request: { channel: "email", to: "me" },
      });
      expect(result.delivered, result.message).toBe(true);
      const [mail] = mailsTo(org);
      expect(mail?.subject).toMatch(TEST_WORDING);
      expect(await usage()).toBe(before);
    });
  });

  // Steps run in order and share one org.
  describe("channel health and pause", { timeout: SUITE_TIMEOUT }, () => {
    let org: Org;
    let dead: Channel;
    let live: Channel;

    beforeAll(async () => {
      org = await makeOrg("health");
      dead = await makeChannel(org, "discord", "always", "dead", {
        checked: false,
      });
      live = await makeChannel(org, "telegram", "always", "live", {
        checked: false,
      });
    });

    it("the silent check pauses a dead channel without posting to it", async () => {
      await runCycle();
      const after = await channelById(dead.id);
      expect(after?.stoppedAt).toBeTruthy();
      expect(after?.stoppedReason).toBeTruthy();
      const deliveries = await deliveriesOf(org.orgId);
      expect(deliveries.some((d) => d.channelId === dead.id)).toBe(false);
      const calls = callsTo(dead.token);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((c) => c.method === "GET")).toBe(true);
    });

    it("leaves a working channel live, records the check and posts nothing", async () => {
      const after = await channelById(live.id);
      expect(after?.stoppedAt).toBeNull();
      expect(after?.lastHealthCheckAt).toBeTruthy();
      const calls = callsTo(live.token);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((c) => c.url.includes("/getChat"))).toBe(true);
    });

    it("tells the owner the channel was paused", async () => {
      await runCycle();
      expect(await sentEmails(org, "channel_stopped")).toHaveLength(1);
    });

    it("a workflow's own method that dies tells the owner, the alert people and the workflow's people, and is flagged", async () => {
      const own = await makeOrg("wfdead");
      const addUser = async (tag: string, role: string): Promise<string> => {
        const id = nextId(`user_${tag}_`);
        await db.insert(users).values({
          id,
          name: tag,
          email: `${tag}-${RUN}@failure-alerts.test`,
          emailVerified: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        await db.insert(member).values({
          id: nextId("member_"),
          organizationId: own.orgId,
          userId: id,
          role,
          createdAt: new Date(),
        });
        return id;
      };
      const oncall = await addUser("wfdead-oncall", "admin");
      const dev = await addUser("wfdead-dev", "member");
      // The org's alerts go to on-call only, so the owner is not among them.
      await db.insert(orgFailureAlertSettings).values({
        organizationId: own.orgId,
        threshold: 5,
        recipientUserIds: [oncall],
        countingSince: at(-60),
      });
      const wf = await makeWorkflow(own, "Vault keeper");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: own.orgId,
        customChannels: true,
        recipientUserIds: [dev],
      });
      const telegram = await makeChannel(own, "telegram", "always", "dead", {
        checked: false,
      });
      await db
        .update(failureAlertChannels)
        .set({ workflowId: wf })
        .where(eq(failureAlertChannels.id, telegram.id));

      await runCycle();
      await runCycle();

      const notices = (await deliveriesOf(own.orgId)).filter(
        (d) => d.kind === "channel_stopped" && d.channel === "email"
      );
      expect(new Set(notices.map((d) => d.recipient))).toEqual(
        new Set([
          own.email,
          `wfdead-oncall-${RUN}@failure-alerts.test`,
          `wfdead-dev-${RUN}@failure-alerts.test`,
        ])
      );
      expect(notices[0]?.context?.workflowId).toBe(wf);
      expect(String(notices[0]?.context?.workflowName)).toContain(
        "Vault keeper"
      );
      const mail = mailsTo(own).find((m) =>
        m.subject.includes("stopped working for the workflow Vault keeper")
      );
      expect(mail?.text).toContain(`/workflows/${wf}`);

      const view = await settings.loadOrgSettingsView(own.orgId, own.userId);
      expect(view.customWorkflows.find((w) => w.id === wf)?.brokenMethods).toBe(
        1
      );
    });

    it("a Telegram test with a revoked token reports the provider error and records it", async () => {
      const telegram = await makeChannel(org, "telegram", "always", "dead");
      const result = await testSend.sendTest({
        organizationId: org.orgId,
        userId: org.userId,
        request: {
          channel: "telegram",
          integrationId: telegram.integrationId,
          destination: "-1001",
          channelId: telegram.id,
        },
      });
      expect(result.delivered).toBe(false);
      expect(result.classification).toBe("permanent");
      const after = await channelById(telegram.id);
      expect(after?.lastTestOk).toBe(false);
      expect(after?.lastTestedAt).toBeTruthy();
    });

    it("flags a wallet-only org as unreachable and records that nobody could be emailed", async () => {
      const wallet = await makeOrg("wallet", { walletOnly: true });
      const wf = await makeWorkflow(wallet, "Wallet keeper");
      await addFailures(wallet, wf, 5);
      await runCycle();
      const state = await settings.loadInAppAlertState(wallet.orgId);
      expect(state).toEqual({
        unreachable: true,
        failingWorkflows: 1,
        pausedUntil: null,
      });
      const rows = await deliveriesOf(wallet.orgId);
      expect(
        rows.some(
          (d) => d.recipient === "(nobody reachable)" && d.state === "failed"
        )
      ).toBe(true);
    });
  });

  // Steps run in order and share one org with a five-minute schedule.
  describe("missed runs", { timeout: SUITE_TIMEOUT }, () => {
    let theta: Org;
    let wf: string;
    let incidentId: string | undefined;

    beforeAll(async () => {
      theta = await makeOrg("theta");
      wf = await makeWorkflow(theta, "Hourly Rebalancer");
      await db.insert(workflowSchedules).values({
        workflowId: wf,
        cronExpression: "*/5 * * * *",
        createdAt: at(-120),
        updatedAt: at(-120),
      });
      await db.insert(orgFailureAlertSettings).values({
        organizationId: theta.orgId,
        countingSince: at(-120),
      });
    });

    it("opens a not-running alert for a schedule that has not run", async () => {
      await runCycle();
      const incident = await openIncident(wf);
      incidentId = incident?.id;
      expect(incident?.openedBy).toBe("missed");
      expect(await sentEmails(theta, "alert")).toHaveLength(1);
      expect(mailsAbout(theta, "Hourly Rebalancer")).toHaveLength(1);
    });

    it("sends the not-running alert once", async () => {
      await runCycle();
      expect(await sentEmails(theta, "alert")).toHaveLength(1);
    });

    it("a run started by a person does not end it", async () => {
      await addRun(theta, wf, "success", { at: at(0.2), source: "manual" });
      await runCycle();
      expect((await incidentById(incidentId))?.resolvedAt).toBeNull();
    });

    it("closes with a running-again message once it runs", async () => {
      await addRun(theta, wf, "success", { at: at(0.5) });
      await runCycle();
      expect((await incidentById(incidentId))?.resolvedReason).toBe("ran");
      expect(await sentEmails(theta, "recovery")).toHaveLength(1);
    });
  });

  // Steps run in order: missed runs with and without a run row for their dispatch key.
  describe("missed runs with no run row for their slot", {
    timeout: SUITE_TIMEOUT,
  }, () => {
    const anchorAt = slotAnchor();
    const dueAt = new Date(anchorAt.getTime() + 5 * MINUTE);
    let rowlessOrg: Org;
    let rowOrg: Org;
    let outsideOrg: Org;
    let pausedOrg: Org;
    let rowless: string;
    let rowlessSchedule: string;
    let phantom: string;
    let pending: string;
    let outside: string;
    let paused: string;
    let refused: string;
    let refusedLate: string;
    let nextRefused: string;
    let nextRefusedSchedule: string;
    let shortDue: Date;

    /** An hourly refused row holding one refusal at `refusedAt`, as admission writes it. */
    async function addRefusal(
      workflowId: string,
      refusedAt: Date
    ): Promise<void> {
      await db.insert(workflowExecutions).values({
        id: nextId("run_"),
        workflowId,
        userId: outsideOrg.userId,
        organizationId: outsideOrg.orgId,
        status: "skipped",
        billable: false,
        error: EXECUTION_LIMIT_REFUSAL,
        errorCategory: "billing",
        errorType: "user",
        triggerSource: "schedule",
        output: { refusals: 1 },
        dispatchKey: `refused:${workflowId}:execution_limit:${refusedAt.toISOString().slice(0, 13)}`,
        startedAt: refusedAt,
        completedAt: refusedAt,
      });
    }

    /** The row the dispatcher writes for the slot, left in this status. */
    async function addDispatched(
      org: Org,
      workflowId: string,
      scheduleId: string,
      status: "phantom" | "pending"
    ): Promise<void> {
      await db.insert(workflowExecutions).values({
        id: nextId("run_"),
        workflowId,
        userId: org.userId,
        organizationId: org.orgId,
        status,
        triggerSource: "schedule",
        dispatchKey: scheduleDispatchKey(scheduleId, dueAt),
        startedAt: dueAt,
      });
    }

    beforeAll(async () => {
      rowlessOrg = await makeOrg("rowless");
      rowOrg = await makeOrg("keyedrow");
      outsideOrg = await makeOrg("rowlessout");
      pausedOrg = await makeOrg("rowlesspaused");
      for (const org of [rowlessOrg, rowOrg, outsideOrg]) {
        await db.insert(orgFailureAlertSettings).values({
          organizationId: org.orgId,
          countingSince: at(-120),
        });
      }
      await db.insert(orgFailureAlertSettings).values({
        organizationId: pausedOrg.orgId,
        countingSince: at(-120),
        pausedUntil: at(60),
      });
      leaveRollout(outsideOrg);
      rowless = await makeWorkflow(rowlessOrg, "No Run Row");
      rowlessSchedule = await addIntervalSchedule(rowless, anchorAt);
      phantom = await makeWorkflow(rowOrg, "Sent Never Picked Up");
      await addDispatched(
        rowOrg,
        phantom,
        await addIntervalSchedule(phantom, anchorAt),
        "phantom"
      );
      pending = await makeWorkflow(rowOrg, "Sent Still Queued");
      await addDispatched(
        rowOrg,
        pending,
        await addIntervalSchedule(pending, anchorAt),
        "pending"
      );
      outside = await makeWorkflow(outsideOrg, "Outside Rollout No Row");
      await addIntervalSchedule(outside, anchorAt);
      paused = await makeWorkflow(pausedOrg, "Paused Org No Row");
      await addIntervalSchedule(paused, anchorAt);
      // Every 3 hours, last due 90 minutes ago: refusals older than the hour refusalFor looks back.
      const longDue = new Date(
        Math.floor(Date.now() / 1000) * 1000 - 90 * MINUTE
      );
      const everyThreeHours = async (name: string): Promise<string> => {
        const id = await makeWorkflow(outsideOrg, name);
        await addIntervalSchedule(
          id,
          new Date(longDue.getTime() - 180 * MINUTE),
          180 * 60
        );
        return id;
      };
      refused = await everyThreeHours("Refused Long Interval");
      await addRefusal(refused, new Date(longDue.getTime() + 2000));
      refusedLate = await everyThreeHours("Refused Late Long Interval");
      await addRefusal(refusedLate, new Date(longDue.getTime() + 3 * MINUTE));
      // Every 2 minutes; only its next slot was refused.
      nextRefused = await makeWorkflow(outsideOrg, "Next Slot Refused");
      nextRefusedSchedule = await addIntervalSchedule(
        nextRefused,
        anchorAt,
        2 * 60
      );
      shortDue = new Date(anchorAt.getTime() + 2 * MINUTE);
      await addRefusal(
        nextRefused,
        new Date(shortDue.getTime() + 2 * MINUTE + 2000)
      );
    });

    // They stay late until they run; later steps should not count them.
    afterAll(async () => {
      for (const id of [outside, paused, refused, refusedLate, nextRefused]) {
        await setEnabled(id, false);
      }
    });

    it("alerts the customer as before and our team once when no run row carries the slot's key", async () => {
      await runCycle();
      const incident = await openIncident(rowless);
      expect(incident?.openedBy).toBe("missed");
      expect(incident?.firstFailedAt.toISOString()).toBe(dueAt.toISOString());
      expect(await sentEmails(rowlessOrg, "alert")).toHaveLength(1);
      const [mail] = mailsAbout(rowlessOrg, "No Run Row");
      expect(mail?.subject).toContain(`Missed run: ${wfName("No Run Row")}`);
      expect(noRunRowErrors(rowless)).toEqual([
        {
          message: NO_RUN_ROW,
          labels: {
            workflow_id: rowless,
            schedule_id: rowlessSchedule,
            due_at: dueAt.toISOString(),
          },
        },
      ]);
    });

    it("alerts only the customer when a run row carries the slot's key", async () => {
      for (const id of [phantom, pending]) {
        const incident = await openIncident(id);
        expect(incident?.openedBy).toBe("missed");
        expect(incident?.firstFailedAt.toISOString()).toBe(dueAt.toISOString());
        expect(noRunRowErrors(id)).toEqual([]);
      }
      expect(await sentEmails(rowOrg, "alert")).toHaveLength(2);
      expect(mailsAbout(rowOrg, "Sent Never Picked Up")).toHaveLength(1);
      expect(mailsAbout(rowOrg, "Sent Still Queued")).toHaveLength(1);
    });

    it("alerts our team, and not the customer, for an org outside the rollout", async () => {
      expect(await openIncident(outside)).toBeUndefined();
      expect(mailsTo(outsideOrg)).toEqual([]);
      expect(noRunRowErrors(outside)).toHaveLength(1);
      expect(noRunRowErrors(outside)[0]?.labels?.due_at).toBe(
        dueAt.toISOString()
      );
    });

    it("alerts our team, and not the customer, for an org with alerts paused", async () => {
      expect(await openIncident(paused)).toBeUndefined();
      expect(mailsTo(pausedOrg)).toEqual([]);
      expect(noRunRowErrors(paused)).toHaveLength(1);
    });

    it("alerts nobody when a refusal over an hour old covers the slot", async () => {
      expect(await openIncident(refused)).toBeUndefined();
      expect(noRunRowErrors(refused)).toEqual([]);
    });

    it("counts a refusal recorded 3 minutes after the slot, as a late dispatch records it", async () => {
      expect(await openIncident(refusedLate)).toBeUndefined();
      expect(noRunRowErrors(refusedLate)).toEqual([]);
    });

    it("does not let a refusal of the next slot cover an earlier slot with no row", async () => {
      expect(noRunRowErrors(nextRefused)).toEqual([
        {
          message: NO_RUN_ROW,
          labels: {
            workflow_id: nextRefused,
            schedule_id: nextRefusedSchedule,
            due_at: shortDue.toISOString(),
          },
        },
      ]);
    });

    it("does not raise it again on the next cycle", async () => {
      const opened = (await openIncident(rowless))?.id;
      await runCycle();
      expect((await openIncident(rowless))?.id).toBe(opened);
      for (const id of [rowless, outside, paused]) {
        expect(noRunRowErrors(id)).toHaveLength(1);
      }
      for (const id of [phantom, pending]) {
        expect(noRunRowErrors(id)).toEqual([]);
      }
      expect(await sentEmails(rowlessOrg, "alert")).toHaveLength(1);
      expect(await openIncident(outside)).toBeUndefined();
      expect(await openIncident(paused)).toBeUndefined();
    });
  });

  // Steps run in order: more slots with no run row than one cycle reports one by one.
  describe("many missed runs with no run row", {
    timeout: SUITE_TIMEOUT,
  }, () => {
    const workflowIds: string[] = [];
    let loggedBefore = 0;

    const many = () =>
      platformErrors.logged
        .slice(loggedBefore)
        .filter((entry) => entry.message === NO_RUN_ROW_MANY);

    beforeAll(async () => {
      const org = await makeOrg("manyrowless");
      leaveRollout(org);
      const anchorAt = slotAnchor();
      for (let i = 0; i < 21; i++) {
        const id = await makeWorkflow(org, `Many No Row ${i}`);
        await addIntervalSchedule(id, anchorAt);
        workflowIds.push(id);
      }
    });

    afterAll(async () => {
      for (const id of workflowIds) {
        await setEnabled(id, false);
      }
    });

    it("raises one error with a count and samples instead of one per slot", async () => {
      loggedBefore = platformErrors.logged.length;
      await runCycle();
      const [aggregate, ...rest] = many();
      expect(rest).toEqual([]);
      expect(Number(aggregate?.labels?.slots)).toBeGreaterThanOrEqual(21);
      const sample = aggregate?.labels?.sample?.split(" ") ?? [];
      expect(sample).toHaveLength(5);
      for (const key of sample) {
        expect(key.startsWith("schedule:")).toBe(true);
      }
      for (const id of workflowIds) {
        expect(noRunRowErrors(id)).toEqual([]);
      }
    });

    it("raises nothing for them on the next cycle", async () => {
      loggedBefore = platformErrors.logged.length;
      await runCycle();
      expect(many()).toEqual([]);
      for (const id of workflowIds) {
        expect(noRunRowErrors(id)).toEqual([]);
      }
    });
  });

  // Late schedules in orgs outside the rollout still point at a scheduler outage.
  describe("missed runs during a scheduler outage", {
    timeout: SUITE_TIMEOUT,
  }, () => {
    let mu: Org;
    let longAgo: string;
    let recent: string;
    let lastRunAt: Date;
    let loggedBefore = 0;
    const outageWorkflows: string[] = [];

    beforeAll(async () => {
      for (const tag of ["byA", "byB", "byC"]) {
        const bystander = await makeOrg(tag);
        leaveRollout(bystander);
        for (let i = 0; i < 7; i++) {
          const id = await makeWorkflow(bystander, `Bystander ${tag} ${i}`);
          await addSchedule(id);
          outageWorkflows.push(id);
        }
      }
      mu = await makeOrg("mu");
      await db.insert(orgFailureAlertSettings).values({
        organizationId: mu.orgId,
        countingSince: at(-120),
      });
      longAgo = await makeWorkflow(mu, "Five Minute Poller");
      recent = await makeWorkflow(mu, "Five Minute Pricer");
      outageWorkflows.push(longAgo, recent);
      for (const id of [longAgo, recent]) {
        await addSchedule(id);
      }
      lastRunAt = at(-60);
      await addRun(mu, longAgo, "success", { at: lastRunAt });
      await addRun(mu, recent, "success", { at: at(-20) });
      loggedBefore = platformErrors.logged.length;
    });

    afterAll(async () => {
      for (const id of outageWorkflows) {
        await setEnabled(id, false);
      }
    });

    it("holds a fresh miss, but not one that started over 30 minutes ago, and names its first missed run", async () => {
      await runCycle();
      expect(await openIncident(recent)).toBeUndefined();
      const incident = await openIncident(longAgo);
      expect(incident?.openedBy).toBe("missed");
      const first = incident?.firstFailedAt.getTime() ?? 0;
      expect(first).toBeGreaterThan(lastRunAt.getTime());
      expect(first).toBeLessThanOrEqual(lastRunAt.getTime() + 6 * MINUTE);
    });

    it("reports no single slot without a run row while the scheduler looks down", () => {
      const messages = platformErrors.logged
        .slice(loggedBefore)
        .map((entry) => entry.message);
      expect(messages).toContain(SCHEDULER_DOWN);
      expect(messages).not.toContain(NO_RUN_ROW);
      expect(messages).not.toContain(NO_RUN_ROW_MANY);
    });
  });

  // Steps run in order: an org with a schedule that never ran and no stored start.
  describe("missed runs without a stored start", {
    timeout: SUITE_TIMEOUT,
  }, () => {
    let nu: Org;
    let wf: string;
    let stored: Date | null | undefined;

    const countingSince = async (): Promise<Date | null | undefined> => {
      const [row] = await db
        .select({ countingSince: orgFailureAlertSettings.countingSince })
        .from(orgFailureAlertSettings)
        .where(eq(orgFailureAlertSettings.organizationId, nu.orgId));
      return row?.countingSince;
    };

    beforeAll(async () => {
      nu = await makeOrg("nu");
      wf = await makeWorkflow(nu, "Stopped Before Rollout");
      await addSchedule(wf);
    });

    it("stores the start on its first cycle and alerts nothing yet", async () => {
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
      stored = await countingSince();
      expect(stored).toBeTruthy();
      expect(stored?.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it("measures later cycles from the stored start, so it alerts", async () => {
      await cycle.runFailureAlertCycle(APP, at(6));
      expect((await openIncident(wf))?.openedBy).toBe("missed");
      expect((await countingSince())?.getTime()).toBe(stored?.getTime());
    });
  });

  // Steps run in order: schedules that come back after a gap count from their return.
  describe("missed runs after a gap", { timeout: SUITE_TIMEOUT }, () => {
    let pi: Org;
    let haltedOrg: Org;
    let reenabled: string;
    let recron: string;
    let unhalted: string;
    let backAt: Date;

    const scheduleNodes = (cron: string) =>
      [
        {
          id: "trigger",
          type: "trigger",
          position: { x: 0, y: 0 },
          data: {
            type: "trigger",
            label: "Trigger",
            config: { triggerType: "Schedule", scheduleCron: cron },
          },
        },
      ] as Parameters<typeof syncWorkflowSchedule>[1];

    beforeAll(async () => {
      pi = await makeOrg("regap");
      haltedOrg = await makeOrg("unhalted");
      for (const org of [pi, haltedOrg]) {
        await db.insert(orgFailureAlertSettings).values({
          organizationId: org.orgId,
          countingSince: at(-300),
        });
      }
      reenabled = await makeWorkflow(pi, "Turned Back On");
      await addSchedule(reenabled);
      await addRun(pi, reenabled, "success", { at: at(-118) });
      await setEnabled(reenabled, false);
      recron = await makeWorkflow(pi, "Cron Changed");
      await db.insert(workflowSchedules).values({
        workflowId: recron,
        cronExpression: "0 0 1 1 *",
        createdAt: at(-120),
        updatedAt: at(-120),
      });
      unhalted = await makeWorkflow(haltedOrg, "Back From Halt");
      await addSchedule(unhalted);
      await db
        .update(organization)
        .set({ haltedAt: at(-120) })
        .where(eq(organization.id, haltedOrg.orgId));
      await runCycle();
    });

    it("does not alert when a workflow, a new cron or a halted org comes back", async () => {
      // The same writes the enable toggle, a cron save and Reset make.
      backAt = new Date();
      await setEnabled(reenabled, true);
      await syncWorkflowSchedule(reenabled, scheduleNodes("*/5 * * * *"), {
        restart: true,
      });
      await syncWorkflowSchedule(recron, scheduleNodes("*/5 * * * *"));
      const reset = await resetOrgCircuitBreaker({
        organizationId: haltedOrg.orgId,
        requestedByUserId: haltedOrg.userId,
      });
      expect(reset).toEqual({ reset: true, wasHalted: true });
      await runCycle();
      for (const id of [reenabled, recron, unhalted]) {
        expect(await openIncident(id)).toBeUndefined();
      }
    });

    it("still alerts when it then misses a run", async () => {
      await cycle.runFailureAlertCycle(APP, at(16));
      for (const id of [reenabled, recron, unhalted]) {
        const incident = await openIncident(id);
        expect(incident?.openedBy).toBe("missed");
        expect(incident?.firstFailedAt.getTime()).toBeGreaterThan(
          backAt.getTime()
        );
      }
    });
  });

  // Deactivation does not reach workflows.deactivated_at, and halting stops dispatch.
  describe("deactivated and halted orgs", { timeout: SUITE_TIMEOUT }, () => {
    const cases: { org: Org; wf: string; incidentId?: string }[] = [];

    beforeAll(async () => {
      for (const tag of ["deactivated_org", "halted_org"]) {
        const org = await makeOrg(tag);
        const wf = await makeWorkflow(org, `Keeper ${tag}`);
        await addFailures(org, wf, 5);
        cases.push({ org, wf });
      }
      await runCycle();
      for (const item of cases) {
        item.incidentId = (await openIncident(item.wf))?.id;
      }
    });

    it("closes a deactivated org's incident, holds a halted org's quietly, and sends no reminder", async () => {
      expect(cases.every((item) => item.incidentId)).toBe(true);
      const [halted, deactivated] = cases;
      await db
        .update(organization)
        .set({ haltedAt: new Date() })
        .where(eq(organization.id, halted.org.orgId));
      await db
        .update(organization)
        .set({ deactivatedAt: new Date() })
        .where(eq(organization.id, deactivated.org.orgId));
      for (const item of cases) {
        await db
          .update(workflowFailureIncidents)
          .set({ lastNotifiedAt: at(-25 * 60) })
          .where(eq(workflowFailureIncidents.id, item.incidentId ?? ""));
      }
      await runCycle();
      const kept = await incidentById(halted.incidentId);
      expect(kept?.resolvedAt).toBeNull();
      expect((await incidentById(deactivated.incidentId))?.resolvedReason).toBe(
        "disabled"
      );
      for (const item of cases) {
        expect(await sentEmails(item.org, "reminder")).toHaveLength(0);
      }

      // Lifting the halt continues the same incident: no second alert.
      const alertsBefore = (await deliveriesOf(halted.org.orgId)).filter(
        (d) => d.kind === "alert"
      ).length;
      await db
        .update(organization)
        .set({ haltedAt: null })
        .where(eq(organization.id, halted.org.orgId));
      await addFailures(halted.org, halted.wf, 2, -1);
      await runCycle();
      expect((await openIncident(halted.wf))?.id).toBe(halted.incidentId);
      expect(
        (await deliveriesOf(halted.org.orgId)).filter((d) => d.kind === "alert")
      ).toHaveLength(alertsBefore);
    });
  });

  describe("flapping workflows", { timeout: SUITE_TIMEOUT }, () => {
    it("reopens the same incident on a failure inside the recovery hold, with no new alert or page", async () => {
      const org = await makeOrg("flap");
      await db.insert(orgFailureAlertSettings).values({
        organizationId: org.orgId,
        countingSince: at(-24 * 60),
      });
      const pd = await makeChannel(org, "pagerduty", "always", "live");
      const wf = await makeWorkflow(org, "Flapping keeper");
      await addFailures(org, wf, 5, -20);
      await runCycle();
      const first = await openIncident(wf);
      expect(first).toBeTruthy();
      const alerts = (await deliveriesOf(org.orgId)).filter(
        (d) => d.kind === "alert"
      ).length;

      await addRun(org, wf, "success", { at: at(-10) });
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
      await addRun(org, wf, "error", { at: at(-5) });
      await runCycle();

      expect((await openIncident(wf))?.id).toBe(first?.id);
      const rows = await deliveriesOf(org.orgId);
      expect(rows.filter((d) => d.kind === "alert")).toHaveLength(alerts);
      const recoveries = rows.filter((d) => d.kind === "recovery");
      expect(recoveries.length).toBeGreaterThan(0);
      expect(recoveries.every((d) => d.state === "skipped")).toBe(true);
      expect(await sentEmails(org, "recovery")).toHaveLength(0);
      const resolves = () =>
        callsTo("events.pagerduty.com/v2/enqueue")
          .map(
            (c) =>
              JSON.parse(c.body) as { event_action: string; dedup_key: string }
          )
          .filter((e) => e.dedup_key === `kh-fa-${first?.id}`);
      expect(
        resolves().filter((e) => e.event_action === "resolve")
      ).toHaveLength(0);

      // Healthy again for the whole hold: one recovery, and the same page resolved.
      await addRun(org, wf, "success", { at: at(-1) });
      await runCycle();
      await endRecoveryHold(org.orgId);
      await runCycle();
      expect(await sentEmails(org, "recovery")).toHaveLength(1);
      const pageResolve = (await deliveriesOf(org.orgId)).find(
        (d) =>
          d.channelId === pd.id && d.kind === "recovery" && d.sequence === 1
      );
      expect(pageResolve?.state, pageResolve?.lastError ?? "").toBe(
        "delivered"
      );
      expect(
        resolves().filter((e) => e.event_action === "resolve")
      ).toHaveLength(1);
      expect(
        resolves().filter((e) => e.event_action === "trigger")
      ).toHaveLength(1);

      // The recovery went out: a later streak is a new incident.
      await addFailures(org, wf, 5, 0);
      await runCycle();
      const next = await openIncident(wf);
      expect(next?.id).toBeTruthy();
      expect(next?.id).not.toBe(first?.id);
    });

    it("opens a new incident when the failure comes after the hold", async () => {
      const org = await makeOrg("flapafter");
      await db.insert(orgFailureAlertSettings).values({
        organizationId: org.orgId,
        countingSince: at(-24 * 60),
      });
      const wf = await makeWorkflow(org, "Settled keeper");
      await addFailures(org, wf, 5, -120);
      await runCycle();
      const first = await openIncident(wf);
      await addRun(org, wf, "success", { at: at(-100) });
      await runCycle();
      await db
        .update(workflowFailureIncidents)
        .set({ resolvedAt: at(-95) })
        .where(eq(workflowFailureIncidents.id, first?.id ?? ""));
      await addRun(org, wf, "error", { at: at(-5) });
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
      expect((await incidentById(first?.id))?.resolvedReason).toBe("success");
    });
  });

  describe("platform errors and the time rule", {
    timeout: SUITE_TIMEOUT,
  }, () => {
    let org: Org;

    beforeAll(async () => {
      org = await makeOrg("sys");
      await db.insert(orgFailureAlertSettings).values({
        organizationId: org.orgId,
        threshold: 3,
        timeLimitMinutes: 60,
        countSystem: false,
        countingSince: at(-24 * 60),
      });
    });

    it("with System off, steps over our own platform errors: they neither count nor break the streak", async () => {
      const ours = await makeWorkflow(org, "Platform failures");
      await addRun(org, ours, "system_error", {
        at: at(-4),
        errorType: "system",
      });
      await addRun(org, ours, "system_error", {
        at: at(-3),
        errorType: "system",
      });
      await addRun(org, ours, "system_error", {
        at: at(-2),
        errorType: "system",
      });
      await runCycle();
      expect(await openIncident(ours)).toBeUndefined();

      const mixed = await makeWorkflow(org, "Mixed failures");
      await addRun(org, mixed, "error", { at: at(-5), errorType: "user" });
      await addRun(org, mixed, "system_error", {
        at: at(-4),
        errorType: "system",
      });
      await addRun(org, mixed, "error", { at: at(-3) });
      await addRun(org, mixed, "system_error", {
        at: at(-2),
        errorType: "system",
      });
      await addRun(org, mixed, "error", { at: at(-1) });
      await runCycle();
      const incident = await openIncident(mixed);
      expect(incident?.openedBy).toBe("count");
      expect(incident?.failureCount).toBe(3);
    });

    it("needs two failures for the time rule, and never turns the workflow off for it", async () => {
      const once = await makeWorkflow(org, "One slow failure");
      await addRun(org, once, "error", { at: at(-120) });
      await runCycle();
      expect(await openIncident(once)).toBeUndefined();

      const twice = await makeWorkflow(org, "Two slow failures");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: twice,
        organizationId: org.orgId,
        disableWorkflow: true,
      });
      await addRun(org, twice, "error", { at: at(-120) });
      await addRun(org, twice, "error", { at: at(-30) });
      await runCycle();
      const incident = await openIncident(twice);
      expect(incident?.openedBy).toBe("time");
      expect(incident?.workflowDisabledAt).toBeNull();
      expect(await isEnabled(twice)).toBe(true);
    });
  });

  describe("which failed runs count", { timeout: SUITE_TIMEOUT }, () => {
    // Counting the new kinds started a day ago, as after the release.
    const settle = async (org: Org, counted: Record<string, unknown>) => {
      await db.insert(orgFailureAlertSettings).values({
        organizationId: org.orgId,
        threshold: 3,
        timeLimitMinutes: null,
        countingSince: at(-24 * 60),
        kindsCountedSince: at(-24 * 60),
        ...counted,
      });
    };

    it("counts an error KeeperHub does not recognise as User, whatever is unchecked", async () => {
      const org = await makeOrg("kindsunknown");
      await settle(org, { countExternal: false, countSystem: false });
      const wf = await makeWorkflow(org, "Unrecognised errors");
      for (const minutes of [-4, -3, -2]) {
        await addRun(org, wf, "error", {
          at: at(minutes),
          errorType: "system",
        });
      }
      await runCycle();
      expect((await openIncident(wf))?.failureCount).toBe(3);
    });

    it("counts Provider failures by their own setting, apart from System", async () => {
      const addFailures = async (org: Org, wf: string): Promise<void> => {
        await addRun(org, wf, "system_error", {
          at: at(-5),
          errorType: "system",
        });
        await addRun(org, wf, "system_error", {
          at: at(-4),
          errorType: "provider",
        });
        await addRun(org, wf, "error", { at: at(-3), errorType: "provider" });
        await addRun(org, wf, "system_error", {
          at: at(-2),
          errorType: "provider",
        });
      };
      const noProvider = await makeOrg("kindsnoprovider");
      await settle(noProvider, { countProvider: false });
      const quiet = await makeWorkflow(noProvider, "Provider left out");
      await addFailures(noProvider, quiet);
      const noSystem = await makeOrg("kindsnosystem");
      await settle(noSystem, { countSystem: false });
      const loud = await makeWorkflow(noSystem, "System left out");
      await addFailures(noSystem, loud);
      await runCycle();
      // Only the System failure counts: below the limit of 3.
      expect(await openIncident(quiet)).toBeUndefined();
      // The three Provider failures count; the System one is stepped over.
      expect((await openIncident(loud))?.failureCount).toBe(3);
    });

    it("steps over System and unrecognised failures from before the release that counts them", async () => {
      const org = await makeOrg("kindsrelease");
      await settle(org, { kindsCountedSince: at(-10) });
      const wf = await makeWorkflow(org, "Old platform errors");
      await addRun(org, wf, "system_error", {
        at: at(-30),
        errorType: "system",
      });
      await addRun(org, wf, "error", { at: at(-25), errorType: "system" });
      await addRun(org, wf, "error", { at: at(-20) });
      await addRun(org, wf, "system_error", {
        at: at(-5),
        errorType: "system",
      });
      await runCycle();
      // Two counted (the User error and the new System one): below the limit of 3.
      expect(await openIncident(wf)).toBeUndefined();
      await addRun(org, wf, "error", { at: at(-1), errorType: "system" });
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.failureCount).toBe(3);
      // The User error at -20 starts it: the older platform errors are not in it.
      expect(
        Math.abs((incident?.firstFailedAt.getTime() ?? 0) - at(-20).getTime())
      ).toBeLessThan(60_000);
    });

    it("unchecked failures take no slot in the window: User errors behind many newer External ones still alert", async () => {
      const org = await makeOrg("kindswindow");
      await settle(org, { countExternal: false });
      const wf = await makeWorkflow(org, "Buried user errors");
      for (const minutes of [-40, -39, -38]) {
        await addRun(org, wf, "error", { at: at(minutes) });
      }
      // More External errors than the window (threshold x 4) holds.
      for (let i = 0; i < 14; i++) {
        await addRun(org, wf, "error", {
          at: at(-30 + i),
          errorType: "external",
        });
      }
      await runCycle();
      expect((await openIncident(wf))?.failureCount).toBe(3);
    });

    it("an alert quotes a System failure as the run page words it, not its internal text", async () => {
      const org = await makeOrg("kindsquote");
      await settle(org, {});
      const wf = await makeWorkflow(org, "Internal text");
      for (const minutes of [-4, -3, -2]) {
        await addRun(org, wf, "system_error", {
          at: at(minutes),
          errorType: "system",
        });
      }
      await db
        .update(workflowExecutions)
        .set({
          error: "Failed query: select token from secrets",
          errorCode: "C-0002",
        })
        .where(eq(workflowExecutions.workflowId, wf));
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.lastError).toBeTruthy();
      expect(incident?.lastError).not.toContain("Failed query");
      for (const mail of mailsAbout(org, "Internal text")) {
        expect(JSON.stringify(mail)).not.toContain("Failed query");
      }
    });

    it("a platform-side failure does not end a bundles-not-landing alert; the workflow's own failure does, as a failed run", async () => {
      const org = await makeOrg("kindsnotlanding");
      await settle(org, {});
      const wf = await makeWorkflow(org, "Missing bundles");
      for (const minutes of [-10, -9, -8]) {
        await addRun(org, wf, "not_landed", { at: at(minutes) });
      }
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.openedBy).toBe("not_landing");
      await addRun(org, wf, "system_error", {
        at: at(-3),
        errorType: "system",
      });
      await addRun(org, wf, "error", { at: at(-2), errorType: "system" });
      await runCycle();
      expect((await incidentById(incident?.id))?.resolvedAt).toBeNull();
      await addRun(org, wf, "error", { at: at(-1), errorType: "user" });
      await runCycle();
      expect((await incidentById(incident?.id))?.resolvedReason).toBe("ran");
      const recovery = (await deliveriesOf(org.orgId)).find(
        (d) => d.kind === "recovery"
      );
      expect(recovery?.context).toMatchObject({ ranButFailed: true });
    });

    it("with a kind unchecked, reads only the newest rows to fill the window", async () => {
      const org = await makeOrg("kindsscancap");
      const wf = await makeWorkflow(org, "Long External outage");
      for (const minutes of [-600, -599, -598]) {
        await addRun(org, wf, "error", { at: at(minutes), errorType: "user" });
      }
      const { loadStreakRuns, STREAK_SCAN_ROWS } = await import(
        "@/lib/notifications/failure-alerts/streak-runs"
      );
      const addExternal = async (n: number, from: number): Promise<void> => {
        await db.insert(workflowExecutions).values(
          Array.from({ length: n }, (_, i) => ({
            id: `${wf}-ext-${from + i}`,
            workflowId: wf,
            userId: org.userId,
            status: "error" as const,
            errorType: ExecutionErrorType.EXTERNAL,
            error: "webhook down",
            triggerSource: "schedule",
            startedAt: at(-500 + (from + i) * 0.1),
            completedAt: at(-500 + (from + i) * 0.1),
          }))
        );
      };
      const { newestCountedAttemptFailed } = await import(
        "@/lib/notifications/failure-alerts/streak-runs"
      );
      const noExternal = {
        external: false,
        system: true,
        provider: true,
        newKindsSince: null,
      };
      await addExternal(STREAK_SCAN_ROWS - 3, 0);
      expect(await loadStreakRuns(wf, 10, noExternal)).toHaveLength(3);
      expect(await newestCountedAttemptFailed(wf, noExternal)).toBe(true);
      await addExternal(3, STREAK_SCAN_ROWS - 3);
      expect(await loadStreakRuns(wf, 10, noExternal)).toHaveLength(0);
      expect(await newestCountedAttemptFailed(wf, noExternal)).toBe(false);
    });

    it("unrecognised errors alert but never turn a workflow off", async () => {
      const org = await makeOrg("kindsunknownoff");
      await settle(org, {});
      const wf = await makeWorkflow(org, "Unknown errors at the limit");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: org.orgId,
        disableWorkflow: true,
      });
      for (const minutes of [-4, -3, -2]) {
        await addRun(org, wf, "error", {
          at: at(minutes),
          errorType: "system",
        });
      }
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.failureCount).toBe(3);
      expect(incident?.workflowDisabledAt).toBeNull();
      expect(await isEnabled(wf)).toBe(true);
    });

    it("with no settings row (an org newer than the release), steps over none of the new kinds", async () => {
      const org = await makeOrg("kindsnorow");
      const { loadOrgPolicy } = await import(
        "@/lib/notifications/failure-alerts/policy"
      );
      const policy = await loadOrgPolicy(org.orgId);
      expect(policy.counted.newKindsSince ?? null).toBeNull();
      expect(policy.counted.system).toBe(true);
    });

    it("counts a System failure on the first evaluation of an org with no settings yet", async () => {
      const org = await makeOrg("kindsfirstcycle");
      const wf = await makeWorkflow(org, "First cycle");
      for (const minutes of [-3, -2, -1]) {
        await addRun(org, wf, "system_error", {
          at: at(minutes),
          errorType: "system",
        });
      }
      await runCycle();
      expect((await openIncident(wf))?.failureCount).toBe(3);
    });

    it("counts User, External and System failures by default", async () => {
      const org = await makeOrg("kindsdefault");
      await settle(org, {});
      const external = await makeWorkflow(org, "External failures");
      for (const minutes of [-4, -3, -2]) {
        await addRun(org, external, "error", {
          at: at(minutes),
          errorType: "external",
        });
      }
      const system = await makeWorkflow(org, "KeeperHub failures");
      for (const minutes of [-4, -3, -2]) {
        await addRun(org, system, "system_error", {
          at: at(minutes),
          errorType: "system",
        });
      }
      const mixed = await makeWorkflow(org, "All kinds");
      await addRun(org, mixed, "error", { at: at(-3), errorType: "user" });
      await addRun(org, mixed, "error", { at: at(-2), errorType: "external" });
      await addRun(org, mixed, "system_error", {
        at: at(-1),
        errorType: "system",
      });
      await runCycle();
      for (const wf of [external, system, mixed]) {
        const incident = await openIncident(wf);
        expect(incident?.openedBy).toBe("count");
        expect(incident?.failureCount).toBe(3);
      }
      expect(mailsAbout(org, "External failures").length).toBeGreaterThan(0);
      expect(mailsAbout(org, "KeeperHub failures").length).toBeGreaterThan(0);
    });

    it("steps over External failures when the org turns them off", async () => {
      const org = await makeOrg("kindsnoext");
      await settle(org, { countExternal: false });
      const external = await makeWorkflow(org, "Only external");
      for (const minutes of [-4, -3, -2]) {
        await addRun(org, external, "error", {
          at: at(minutes),
          errorType: "external",
        });
      }
      // External failures between User ones neither count nor end the streak.
      const mixed = await makeWorkflow(org, "User around external");
      await addRun(org, mixed, "error", { at: at(-5) });
      await addRun(org, mixed, "error", { at: at(-4), errorType: "external" });
      await addRun(org, mixed, "error", { at: at(-3) });
      await addRun(org, mixed, "error", { at: at(-2), errorType: "external" });
      await addRun(org, mixed, "error", { at: at(-1), errorType: "user" });
      await runCycle();
      expect(await openIncident(external)).toBeUndefined();
      const incident = await openIncident(mixed);
      expect(incident?.failureCount).toBe(3);
      expect(mailsAbout(org, "Only external")).toEqual([]);
    });

    it("steps over System failures when the org turns them off", async () => {
      const org = await makeOrg("kindsnosys");
      await settle(org, { countSystem: false });
      const system = await makeWorkflow(org, "Only system");
      for (const minutes of [-4, -3, -2]) {
        await addRun(org, system, "system_error", {
          at: at(minutes),
          errorType: "system",
        });
      }
      await runCycle();
      expect(await openIncident(system)).toBeUndefined();
    });

    it("follows the workflow's own choice over the org's, field by field", async () => {
      const org = await makeOrg("kindsown");
      await settle(org, { countExternal: false });
      const own = await makeWorkflow(org, "Counts external itself");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: own,
        organizationId: org.orgId,
        countExternal: true,
      });
      const noSystem = await makeWorkflow(org, "Ignores system itself");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: noSystem,
        organizationId: org.orgId,
        countSystem: false,
      });
      for (const minutes of [-4, -3, -2]) {
        await addRun(org, own, "error", {
          at: at(minutes),
          errorType: "external",
        });
        await addRun(org, noSystem, "system_error", {
          at: at(minutes),
          errorType: "system",
        });
      }
      await runCycle();
      expect((await openIncident(own))?.failureCount).toBe(3);
      expect(await openIncident(noSystem)).toBeUndefined();
    });

    it("alerts on System failures but never turns the workflow off for them", async () => {
      const org = await makeOrg("kindsdisable");
      await settle(org, {});
      const wf = await makeWorkflow(org, "Off at the limit");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: org.orgId,
        disableWorkflow: true,
      });
      await addRun(org, wf, "error", { at: at(-30) });
      await addRun(org, wf, "system_error", {
        at: at(-29),
        errorType: "system",
      });
      await addRun(org, wf, "system_error", {
        at: at(-28),
        errorType: "system",
      });
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.failureCount).toBe(3);
      expect(incident?.workflowDisabledAt).toBeNull();
      expect(await isEnabled(wf)).toBe(true);

      // Three of its own failures, System ones stepped over: now it is turned off.
      await addRun(org, wf, "error", { at: at(-20), errorType: "external" });
      await addRun(org, wf, "system_error", {
        at: at(-19),
        errorType: "system",
      });
      await addRun(org, wf, "error", { at: at(-18) });
      await runCycle();
      expect((await openIncident(wf))?.workflowDisabledAt).not.toBeNull();
      expect(await isEnabled(wf)).toBe(false);
    });

    it("turns a workflow off at once when the User and External failures alone reach the limit", async () => {
      const org = await makeOrg("kindsdisablenow");
      await settle(org, {});
      const wf = await makeWorkflow(org, "Off with system between");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: org.orgId,
        disableWorkflow: true,
      });
      await addRun(org, wf, "error", { at: at(-5) });
      await addRun(org, wf, "system_error", {
        at: at(-4),
        errorType: "system",
      });
      await addRun(org, wf, "error", { at: at(-3), errorType: "external" });
      await addRun(org, wf, "error", { at: at(-2) });
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.failureCount).toBe(4);
      expect(incident?.workflowDisabledAt).not.toBeNull();
      expect(await isEnabled(wf)).toBe(false);
    });

    it("queues an alert check when a run ends system_error", async () => {
      const org = await makeOrg("kindstrigger");
      const wf = await makeWorkflow(org, "Queued by system error");
      await db
        .delete(workflowFailureAlertQueue)
        .where(eq(workflowFailureAlertQueue.workflowId, wf));
      await addRun(org, wf, "system_error", { errorType: "system" });
      const [row] = await db
        .select({ fedAt: workflowFailureAlertQueue.fedAt })
        .from(workflowFailureAlertQueue)
        .where(eq(workflowFailureAlertQueue.workflowId, wf));
      expect(row?.fedAt).not.toBeNull();

      // The real path: a row the reaper or executor moves to system_error.
      const other = await makeWorkflow(org, "Reaped run");
      await addRun(org, other, "pending");
      await db
        .delete(workflowFailureAlertQueue)
        .where(eq(workflowFailureAlertQueue.workflowId, other));
      await db
        .update(workflowExecutions)
        .set({ status: "system_error", completedAt: new Date() })
        .where(eq(workflowExecutions.workflowId, other));
      const [reaped] = await db
        .select({ fedAt: workflowFailureAlertQueue.fedAt })
        .from(workflowFailureAlertQueue)
        .where(eq(workflowFailureAlertQueue.workflowId, other));
      expect(reaped?.fedAt).not.toBeNull();
    });

    it("rejects a kind that is not true, false or null, on the org and on a workflow", async () => {
      const org = await makeOrg("kindsbadinput");
      const body = { threshold: 3, recipientUserIds: [org.userId] };
      for (const bad of ["false", 0, 1, "yes", {}]) {
        await expect(
          settings.parseOrgSettings({ ...body, countSystem: bad }, org.orgId)
        ).rejects.toThrow("countSystem must be true, false or null.");
      }
      const wf = await makeWorkflow(org, "Bad kinds");
      await expect(
        workflowSettings.saveWorkflowOverride({
          workflowId: wf,
          organizationId: org.orgId,
          userId: org.userId,
          body: { countExternal: "false", version: 0 },
        })
      ).rejects.toThrow("countExternal must be true, false or null.");
      await expect(
        workflowSettings.saveWorkflowOverride({
          workflowId: wf,
          organizationId: org.orgId,
          userId: org.userId,
          body: { countProvider: "false", version: 0 },
        })
      ).rejects.toThrow("countProvider must be true, false or null.");
      // Null on the org keeps it as it is.
      const kept = await settings.parseOrgSettings(
        { ...body, countSystem: null },
        org.orgId
      );
      expect(kept.counted.countSystem).toBeNull();
      expect(kept.counted.countProvider).toBeNull();
    });

    it("saves the org's choice, keeps it when left out, and says the rules changed", async () => {
      const org = await makeOrg("kindsorgsave");
      const body = { threshold: 3, recipientUserIds: [org.userId] };
      const first = await settings.saveOrgSettings(
        org.orgId,
        await settings.parseOrgSettings(
          {
            ...body,
            countExternal: false,
            countSystem: true,
            countProvider: false,
          },
          org.orgId
        ),
        org.userId
      );
      expect(first.rulesChanged).toBe(true);
      let view = await settings.loadOrgSettingsView(org.orgId, org.userId);
      expect(view).toMatchObject({
        countExternal: false,
        countSystem: true,
        countProvider: false,
      });

      // Left out: stays as it is, and nothing the evaluator reads changed.
      const same = await settings.saveOrgSettings(
        org.orgId,
        await settings.parseOrgSettings(body, org.orgId),
        org.userId
      );
      expect(same.rulesChanged).toBe(false);
      view = await settings.loadOrgSettingsView(org.orgId, org.userId);
      expect(view).toMatchObject({
        countExternal: false,
        countSystem: true,
        countProvider: false,
      });

      const changed = await settings.saveOrgSettings(
        org.orgId,
        await settings.parseOrgSettings(
          { ...body, countSystem: false },
          org.orgId
        ),
        org.userId
      );
      expect(changed.rulesChanged).toBe(true);
      view = await settings.loadOrgSettingsView(org.orgId, org.userId);
      expect(view).toMatchObject({
        countExternal: false,
        countSystem: false,
        countProvider: false,
      });

      const provider = await settings.saveOrgSettings(
        org.orgId,
        await settings.parseOrgSettings(
          { ...body, countProvider: true },
          org.orgId
        ),
        org.userId
      );
      expect(provider.rulesChanged).toBe(true);
      view = await settings.loadOrgSettingsView(org.orgId, org.userId);
      expect(view).toMatchObject({
        countExternal: false,
        countSystem: false,
        countProvider: true,
      });

      // A caller older than countProvider sends System alone: it still covers Provider.
      for (const value of [true, false]) {
        const older = await settings.saveOrgSettings(
          org.orgId,
          await settings.parseOrgSettings(
            { ...body, countSystem: value },
            org.orgId
          ),
          org.userId
        );
        expect(older.rulesChanged).toBe(true);
        view = await settings.loadOrgSettingsView(org.orgId, org.userId);
        expect(view).toMatchObject({
          countSystem: value,
          countProvider: value,
        });
      }

      // Sent together, each keeps its own value.
      await settings.saveOrgSettings(
        org.orgId,
        await settings.parseOrgSettings(
          { ...body, countSystem: true, countProvider: false },
          org.orgId
        ),
        org.userId
      );
      view = await settings.loadOrgSettingsView(org.orgId, org.userId);
      expect(view).toMatchObject({ countSystem: true, countProvider: false });

      // System resent unchanged, Provider left out: Provider takes it too.
      const resent = await settings.saveOrgSettings(
        org.orgId,
        await settings.parseOrgSettings(
          { ...body, countSystem: true },
          org.orgId
        ),
        org.userId
      );
      expect(resent.rulesChanged).toBe(true);
      view = await settings.loadOrgSettingsView(org.orgId, org.userId);
      expect(view).toMatchObject({ countSystem: true, countProvider: true });
    });

    it("saves a workflow's own choice, shows it in effect, and follows the org again when cleared", async () => {
      const org = await makeOrg("kindswfsave");
      await settle(org, { countExternal: false });
      const wf = await makeWorkflow(org, "Own kinds");
      const view = async (): Promise<WorkflowAlertView> => {
        const loaded = await workflowSettings.loadWorkflowForAlerts(wf);
        if (!loaded) {
          throw new Error("workflow not found");
        }
        return workflowSettings.loadWorkflowAlertView(loaded, org.userId);
      };
      const onOrg = await view();
      expect(onOrg.org).toMatchObject({
        countExternal: false,
        countSystem: true,
      });
      expect(onOrg.override).toMatchObject({
        countExternal: null,
        countSystem: null,
      });
      expect(onOrg.effective).toMatchObject({
        countExternal: false,
        countSystem: true,
        source: "org",
      });

      const saved = await workflowSettings.saveWorkflowOverride({
        workflowId: wf,
        organizationId: org.orgId,
        userId: org.userId,
        body: {
          countExternal: true,
          countSystem: false,
          countProvider: true,
          version: 0,
        },
      });
      expect(saved.rulesChanged).toBe(true);
      const own = await view();
      expect(own.override).toMatchObject({
        countExternal: true,
        countSystem: false,
        countProvider: true,
      });
      expect(own.effective).toMatchObject({
        countExternal: true,
        countSystem: false,
        countProvider: true,
        source: "custom",
      });
      const listed = await settings.loadOrgSettingsView(org.orgId, org.userId);
      expect(listed.customWorkflows.find((w) => w.id === wf)).toMatchObject({
        countExternal: true,
        countSystem: false,
        countProvider: true,
      });

      // Nothing of its own left: back on the org's rules.
      const cleared = await workflowSettings.saveWorkflowOverride({
        workflowId: wf,
        organizationId: org.orgId,
        userId: org.userId,
        body: {
          countExternal: null,
          countSystem: null,
          countProvider: null,
          version: own.version,
        },
      });
      expect(cleared.reset).toBe(true);
      expect((await view()).effective).toMatchObject({
        countExternal: false,
        countSystem: true,
        source: "org",
      });
    });

    it("keeps a workflow's own kinds when a save leaves them out, follows the org on null, and lets System alone set Provider", async () => {
      const org = await makeOrg("kindswfkept");
      await settle(org, {});
      const wf = await makeWorkflow(org, "Kept kinds");
      const override = async () => {
        const loaded = await workflowSettings.loadWorkflowForAlerts(wf);
        if (!loaded) {
          throw new Error("workflow not found");
        }
        return (
          await workflowSettings.loadWorkflowAlertView(loaded, org.userId)
        ).override;
      };
      await workflowSettings.saveWorkflowOverride({
        workflowId: wf,
        organizationId: org.orgId,
        userId: org.userId,
        body: { countSystem: false, version: 0 },
      });
      // System sent alone also set Provider; an older client then saves a threshold only.
      await workflowSettings.saveWorkflowOverride({
        workflowId: wf,
        organizationId: org.orgId,
        userId: org.userId,
        body: { threshold: 5, version: 1 },
      });
      expect(await override()).toMatchObject({
        threshold: 5,
        countExternal: null,
        countSystem: false,
        countProvider: false,
      });
      // Only a version, as an API client resuming may send: the kept kind is still its own, so no reset.
      const kept = await workflowSettings.saveWorkflowOverride({
        workflowId: wf,
        organizationId: org.orgId,
        userId: org.userId,
        body: { version: 2 },
      });
      expect(kept.reset).toBeUndefined();
      expect(await override()).toMatchObject({
        threshold: null,
        countSystem: false,
        countProvider: false,
      });
      // Provider's own choice survives a save that leaves it out.
      await workflowSettings.saveWorkflowOverride({
        workflowId: wf,
        organizationId: org.orgId,
        userId: org.userId,
        body: { countProvider: true, version: 3 },
      });
      await workflowSettings.saveWorkflowOverride({
        workflowId: wf,
        organizationId: org.orgId,
        userId: org.userId,
        body: { threshold: 2, version: 4 },
      });
      expect(await override()).toMatchObject({
        threshold: 2,
        countSystem: false,
        countProvider: true,
      });
      await workflowSettings.saveWorkflowOverride({
        workflowId: wf,
        organizationId: org.orgId,
        userId: org.userId,
        body: {
          threshold: 5,
          countSystem: null,
          countProvider: true,
          version: 5,
        },
      });
      expect(await override()).toMatchObject({
        threshold: 5,
        countSystem: null,
        countProvider: true,
      });
      // An older client's "follow the org" sends System as null: Provider follows too, so nothing is left.
      const followed = await workflowSettings.saveWorkflowOverride({
        workflowId: wf,
        organizationId: org.orgId,
        userId: org.userId,
        body: { countExternal: null, countSystem: null, version: 6 },
      });
      expect(followed.reset).toBe(true);
      expect(await override()).toMatchObject({
        countExternal: null,
        countSystem: null,
        countProvider: null,
      });
    });
  });

  describe("stale deliveries", { timeout: SUITE_TIMEOUT }, () => {
    it("drops rows queued over an hour ago and their backups, but retries younger ones", async () => {
      const org = await makeOrg("stale");
      const insert = async (
        tag: string,
        patch: Partial<typeof failureAlertDeliveries.$inferInsert>
      ): Promise<string> => {
        const id = nextId("delivery_");
        await db.insert(failureAlertDeliveries).values({
          id,
          organizationId: org.orgId,
          kind: "alerts_resumed",
          sequence: 0,
          channel: "email",
          recipient: org.email,
          dedupKey: `${id}-${tag}`,
          ...patch,
        });
        return id;
      };
      const old = await insert("old", {
        state: "retrying",
        attempts: 3,
        createdAt: at(-61),
        nextAttemptAt: at(-1),
      });
      const young = await insert("young", {
        state: "retrying",
        attempts: 2,
        createdAt: at(-50),
        nextAttemptAt: at(-1),
      });
      const failedOld = await insert("failedold", {
        kind: "alert",
        state: "failed",
        attempts: 1,
        createdAt: at(-61),
        nextAttemptAt: at(-61),
        backupAt: at(-46),
      });
      await runCycle();
      const rows = await deliveriesOf(org.orgId);
      const byId = (id: string) => rows.find((d) => d.id === id);
      expect(byId(old)?.state).toBe("skipped");
      expect(byId(old)?.lastError).toBe(SKIP_REASON.stale);
      expect(byId(young)?.state).toBe("delivered");
      expect(byId(failedOld)?.backupSentAt).not.toBeNull();
      expect(rows.filter((d) => d.isBackup)).toHaveLength(0);
    });
  });

  describe("old records", { timeout: SUITE_TIMEOUT }, () => {
    it("keeps a grouped alert while one of its incidents is open, and prunes the rest", async () => {
      const { pruneOldRecords } = await import(
        "@/lib/notifications/failure-alerts/outbox"
      );
      const org = await makeOrg("prune");
      const wf = await makeWorkflow(org, "Long open");
      const [open] = await db
        .insert(workflowFailureIncidents)
        .values({
          organizationId: org.orgId,
          workflowId: wf,
          openedBy: "count",
          threshold: 5,
          failureCount: 5,
          firstFailedAt: at(-200 * 24 * 60),
          lastFailedAt: at(-6),
          openedAt: at(-100 * 24 * 60),
        })
        .returning();
      const grouped = async (tag: string, incidentIds: string[]) => {
        const id = nextId("delivery_");
        await db.insert(failureAlertDeliveries).values({
          id,
          organizationId: org.orgId,
          kind: "alert",
          sequence: 0,
          channel: "email",
          recipient: org.email,
          dedupKey: `${id}-${tag}`,
          state: "delivered",
          context: { incidentIds },
          createdAt: at(-100 * 24 * 60),
        });
        return id;
      };
      const kept = await grouped("open", [open?.id ?? "", "inc_closed"]);
      const pruned = await grouped("closed", ["inc_closed"]);
      await pruneOldRecords(new Date());
      const ids = (await deliveriesOf(org.orgId)).map((d) => d.id);
      expect(ids).toContain(kept);
      expect(ids).not.toContain(pruned);
    });
  });

  describe("orgs outside the rollout", { timeout: SUITE_TIMEOUT }, () => {
    let sigma: Org;
    let dead: Channel;
    let rowId: string;
    let queued: string;

    beforeAll(async () => {
      sigma = await makeOrg("sigma");
      dead = await makeChannel(sigma, "discord", "always", "dead", {
        checked: false,
      });
      queued = await makeWorkflow(sigma, "Outside Keeper");
      rowId = nextId("delivery_");
      await db.insert(failureAlertDeliveries).values({
        id: rowId,
        organizationId: sigma.orgId,
        kind: "alerts_resumed",
        sequence: 0,
        channel: "email",
        recipient: sigma.email,
        dedupKey: `${rowId}-outside`,
        state: "pending",
        nextAttemptAt: at(-1),
      });
      await db
        .insert(workflowFailureAlertQueue)
        .values({ workflowId: queued, dueAt: at(-60) })
        .onConflictDoUpdate({
          target: workflowFailureAlertQueue.workflowId,
          set: { dueAt: at(-60) },
        });
      leaveRollout(sigma);
    });

    it("sends nothing, health-checks nothing and drops its queued work", async () => {
      const staleId = nextId("delivery_");
      await db.insert(failureAlertDeliveries).values({
        id: staleId,
        organizationId: sigma.orgId,
        kind: "alerts_resumed",
        sequence: 0,
        channel: "email",
        recipient: sigma.email,
        dedupKey: `${staleId}-outside-stale`,
        state: "pending",
        createdAt: at(-61),
        nextAttemptAt: at(-1),
      });
      const before = Date.now();
      await runCycle();
      const [row] = await db
        .select()
        .from(failureAlertDeliveries)
        .where(eq(failureAlertDeliveries.id, rowId));
      // Another process may be on a wider rollout mid-deploy: the row waits, it is not dropped.
      expect(row?.state).toBe("pending");
      expect(row?.nextAttemptAt.getTime()).toBeGreaterThan(before + 30_000);
      const [stale] = await db
        .select()
        .from(failureAlertDeliveries)
        .where(eq(failureAlertDeliveries.id, staleId));
      expect(stale?.state).toBe("skipped");
      expect(stale?.lastError).toBe(
        "Failure notifications are not on for this organization."
      );
      expect(mailsTo(sigma)).toHaveLength(0);
      const channel = await channelById(dead.id);
      expect(channel?.lastHealthCheckAt).toBeNull();
      expect(channel?.stoppedAt).toBeNull();
      expect(callsTo(dead.token)).toHaveLength(0);
      const left = await db
        .select()
        .from(workflowFailureAlertQueue)
        .where(eq(workflowFailureAlertQueue.workflowId, queued));
      expect(left).toHaveLength(0);
    });

    it("while the rollout is off, clears due queue rows so no backlog waits for it", async () => {
      await db
        .insert(workflowFailureAlertQueue)
        .values({ workflowId: queued, dueAt: at(-60) })
        .onConflictDoUpdate({
          target: workflowFailureAlertQueue.workflowId,
          set: { dueAt: at(-60) },
        });
      setEnv("FAILURE_ALERTS_ROLLOUT", "off");
      try {
        const report = await runCycle();
        expect(report.disabled).toBe(true);
        expect(report.errors).toEqual([]);
      } finally {
        setEnv("FAILURE_ALERTS_ROLLOUT", `orgs:${orgIds.join(",")}`);
      }
      const left = await db
        .select()
        .from(workflowFailureAlertQueue)
        .where(eq(workflowFailureAlertQueue.workflowId, queued));
      expect(left).toHaveLength(0);
    });
  });

  // Steps run in order and share one org; each story has its own workflow.
  describe("workflow turned off at the limit, then on", {
    timeout: SUITE_TIMEOUT,
  }, () => {
    let eta: Org;
    let wf: string;
    let lateWf: string;
    let disabledIncidentId: string | undefined;
    let lateIncidentId: string | undefined;

    beforeAll(async () => {
      eta = await makeOrg("eta");
      wf = await makeWorkflow(eta, "Auto Off Keeper");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: eta.orgId,
        threshold: 2,
        disableWorkflow: true,
      });
      // Starts the org's count before any failure.
      await runCycle();
    });

    it("turns the workflow off at its limit and the alert says so", async () => {
      await addRun(eta, wf, "error", { at: at(-3) });
      await addRun(eta, wf, "error", { at: at(-2) });
      await runCycle();
      const incident = await openIncident(wf);
      disabledIncidentId = incident?.id;
      expect(await isEnabled(wf)).toBe(false);
      expect(incident?.workflowDisabledAt).toBeTruthy();
      const [alert] = mailsAbout(eta, "Auto Off Keeper");
      expect(alert?.subject).toMatch(DISABLED_WORDING);
    });

    it("writes the pause to the audit log", async () => {
      const [audit] = await db
        .select()
        .from(securityAuditLog)
        .where(
          and(
            eq(securityAuditLog.resourceId, wf),
            eq(securityAuditLog.action, "workflow.disabled_by_failure_alerts")
          )
        );
      expect(audit).toBeDefined();
    });

    it("keeps the incident open while the workflow is off", async () => {
      await runCycle();
      expect((await openIncident(wf))?.id).toBe(disabledIncidentId);
    });

    it("after turning it back on, System and unrecognised failures never pause it again", async () => {
      await setEnabled(wf, true);
      await addRun(eta, wf, "system_error", {
        at: at(0.05),
        errorType: "system",
      });
      await addRun(eta, wf, "error", { at: at(0.07), errorType: "system" });
      await runCycle();
      expect(await isEnabled(wf)).toBe(true);
    });

    it("one failure after turning it back on does not pause it again", async () => {
      await setEnabled(wf, true);
      await addRun(eta, wf, "error", { at: at(0.1) });
      await runCycle();
      expect(await isEnabled(wf)).toBe(true);
    });

    it("still failing after turning it back on: paused again, and told", async () => {
      const before = mailsAbout(eta, "Auto Off Keeper").length;
      await addRun(eta, wf, "error", { at: at(0.2) });
      await runCycle();
      expect(await isEnabled(wf)).toBe(false);
      const about = mailsAbout(eta, "Auto Off Keeper");
      expect(about).toHaveLength(before + 1);
      expect(about.at(-1)?.subject).toMatch(DISABLED_WORDING);
    });

    it("fixed and turned back on: the incident resolves as a recovery", async () => {
      await setEnabled(wf, true);
      await addRun(eta, wf, "success", { at: at(0.3) });
      await runCycle();
      expect((await incidentById(disabledIncidentId))?.resolvedReason).toBe(
        "success"
      );
    });

    it("alerts without pausing when the pause option is off", async () => {
      lateWf = await makeWorkflow(eta, "Late Off Keeper");
      for (const m of [6, 5, 4, 3, 2]) {
        await addRun(eta, lateWf, "error", { at: at(-m) });
      }
      await runCycle();
      expect(await isEnabled(lateWf)).toBe(true);
      lateIncidentId = (await openIncident(lateWf))?.id;
      expect(lateIncidentId).toBeDefined();
    });

    it("ticking pause after the alert pauses the still-failing workflow and says so", async () => {
      const before = mailsAbout(eta, "Late Off Keeper").length;
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: lateWf,
        organizationId: eta.orgId,
        disableWorkflow: true,
      });
      await addRun(eta, lateWf, "error", { at: at(0.4) });
      await runCycle();
      expect(await isEnabled(lateWf)).toBe(false);
      const about = mailsAbout(eta, "Late Off Keeper");
      expect(about).toHaveLength(before + 1);
      expect(about.at(-1)?.subject).toMatch(DISABLED_WORDING);
    });

    it("records turning it back on in the database", async () => {
      await setEnabled(lateWf, true);
      expect(
        (await incidentById(lateIncidentId))?.workflowReenabledAt
      ).toBeTruthy();
    });

    it("turned back on, then off by hand: the incident closes like any turned-off workflow", async () => {
      await setEnabled(lateWf, false);
      await runCycle();
      expect((await incidentById(lateIncidentId))?.resolvedReason).toBe(
        "disabled"
      );
    });
  });

  // Steps run in order and share one org.
  describe("org-wide pause", { timeout: SUITE_TIMEOUT }, () => {
    let iota: Org;
    let wf: string;

    beforeAll(async () => {
      iota = await makeOrg("iota");
      wf = await makeWorkflow(iota, "Maintenance Keeper");
      await runCycle();
    });

    it("tells people about the pause, with the reason", async () => {
      await orgPause.pauseOrgAlerts({
        organizationId: iota.orgId,
        until: at(60).toISOString(),
        reason: "Vault upgrade",
        by: "An owner",
        now: new Date(),
      });
      await runCycle();
      expect(await sentEmails(iota, "alerts_paused")).toHaveLength(1);
      expect(mailsTo(iota).some((m) => m.text.includes("Vault upgrade"))).toBe(
        true
      );
    });

    it("alerts nothing while paused", async () => {
      for (const m of [5, 4, 3, 2, 1]) {
        await addRun(iota, wf, "error", { at: at(-m) });
      }
      await runCycle();
      expect(await sentEmails(iota, "alert")).toHaveLength(0);
      expect(await openIncident(wf)).toBeUndefined();
    });

    it("on resume says so and reports what kept failing", async () => {
      await orgPause.resumeOrgAlerts({
        organizationId: iota.orgId,
        by: "An owner",
        now: new Date(),
      });
      await runCycle();
      expect(await sentEmails(iota, "alerts_resumed")).toHaveLength(1);
      expect(await openIncident(wf)).toBeDefined();
      expect(await sentEmails(iota, "alert")).toHaveLength(1);
      expect(mailsAbout(iota, "Maintenance Keeper").length).toBeGreaterThan(0);
    });

    it("shows the account a pause came from, a wallet as its address", async () => {
      const org = await makeOrg("pauseacct");
      const walletId = nextId("user_pauseacct_wallet_");
      const address = `0x${"7".repeat(40)}`;
      await db.insert(users).values({
        id: walletId,
        name: "Wallet admin",
        email: `${address}@wallet.keeperhub.com`,
        emailVerified: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await db.insert(member).values({
        id: nextId("member_"),
        organizationId: org.orgId,
        userId: walletId,
        role: "admin",
        createdAt: new Date(),
      });
      await orgPause.pauseOrgAlerts({
        organizationId: org.orgId,
        until: at(60).toISOString(),
        reason: null,
        by: "Wallet admin",
        byUserId: walletId,
        now: new Date(),
      });
      await orgPause.resumeOrgAlerts({
        organizationId: org.orgId,
        by: "Owner",
        byUserId: org.userId,
        now: new Date(),
      });
      const { entries } = await settings.loadHistory(org.orgId, { page: 1 });
      const paused = entries.find((e) => e.kind === "alerts_paused");
      const resumed = entries.find((e) => e.kind === "alerts_resumed");
      expect(paused?.by).toBe("Wallet admin");
      expect(paused?.byAccount).toBe(address);
      expect(resumed?.byAccount).toBe(org.email);
    });

    it("stores the reason as one line without control or bidi characters", async () => {
      const org = await makeOrg("reasonclean");
      await orgPause.pauseOrgAlerts({
        organizationId: org.orgId,
        until: at(60).toISOString(),
        reason: "Vault\u202e upgrade\n\tnow",
        by: null,
        now: new Date(),
      });
      const [row] = await db
        .select({ reason: orgFailureAlertSettings.pauseReason })
        .from(orgFailureAlertSettings)
        .where(eq(orgFailureAlertSettings.organizationId, org.orgId));
      expect(row?.reason).toBe("Vault upgrade now");
    });

    it("allows 5 pauses an hour, then refuses more but still resumes", async () => {
      const org = await makeOrg("pauselimit");
      const pause = () =>
        orgPause.pauseOrgAlerts({
          organizationId: org.orgId,
          until: at(60).toISOString(),
          reason: null,
          by: null,
          now: new Date(),
        });
      for (let i = 0; i < 5; i++) {
        await pause();
      }
      const error = await settingsError(pause);
      expect(error.status).toBe(429);
      expect(error.message).toContain("5 times in the last hour");
      await orgPause.resumeOrgAlerts({
        organizationId: org.orgId,
        by: null,
        now: new Date(),
      });
      const [row] = await db
        .select({ until: orgFailureAlertSettings.pausedUntil })
        .from(orgFailureAlertSettings)
        .where(eq(orgFailureAlertSettings.organizationId, org.orgId));
      expect(row?.until).toBeNull();
    });

    it("pauses sent at once still stop at 5 an hour", async () => {
      const org = await makeOrg("pauserace");
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, () =>
          orgPause.pauseOrgAlerts({
            organizationId: org.orgId,
            until: at(60).toISOString(),
            reason: null,
            by: null,
            now: new Date(),
          })
        )
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    });

    it("refuses a pause longer than 7 days", async () => {
      const error = await settingsError(() =>
        orgPause.pauseOrgAlerts({
          organizationId: iota.orgId,
          until: at(8 * 24 * 60).toISOString(),
          reason: null,
          by: null,
          now: new Date(),
        })
      );
      expect(error.status).toBe(400);
      expect(error.message).toContain("7 days");
    });
  });

  // Steps run in order and share one org; its workflow turns off at its limit.
  describe("messages held by an org pause", { timeout: SUITE_TIMEOUT }, () => {
    let lambda: Org;
    let wf: string;
    let until: Date;
    let incidentId: string | undefined;

    const heldRows = async () =>
      (await deliveriesOf(lambda.orgId)).filter(
        (d) => d.incidentId === incidentId && !d.isBackup
      );

    beforeAll(async () => {
      lambda = await makeOrg("lambda");
      wf = await makeWorkflow(lambda, "Held Keeper");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: lambda.orgId,
        threshold: 2,
        disableWorkflow: true,
      });
      until = at(60);
      await orgPause.pauseOrgAlerts({
        organizationId: lambda.orgId,
        until: until.toISOString(),
        reason: null,
        by: "An owner",
        now: new Date(),
      });
    });

    afterAll(() => {
      emailStatus = 202;
    });

    it("turns the workflow off and holds its message until the pause ends", async () => {
      await addRun(lambda, wf, "error", { at: at(-2) });
      await addRun(lambda, wf, "error", { at: at(-1) });
      await runCycle();
      incidentId = (await openIncident(wf))?.id;
      expect(await isEnabled(wf)).toBe(false);
      const rows = await heldRows();
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row.state).toBe("pending");
        expect(row.nextAttemptAt.getTime()).toBe(until.getTime());
      }
    });

    it("the pause notice counts the workflows set to turn off", async () => {
      const notice = (await deliveriesOf(lambda.orgId)).find(
        (d) => d.kind === "alerts_paused"
      );
      expect(notice?.context?.disablingWorkflows).toBe(1);
    });

    it("extending the pause keeps them held until the new end", async () => {
      until = at(120);
      await orgPause.pauseOrgAlerts({
        organizationId: lambda.orgId,
        until: until.toISOString(),
        reason: null,
        by: "An owner",
        now: new Date(),
      });
      await runCycle();
      expect(await sentEmails(lambda, "alert")).toHaveLength(0);
      for (const row of await heldRows()) {
        expect(row.nextAttemptAt.getTime()).toBe(until.getTime());
        expect(row.backupAt?.getTime()).toBe(until.getTime() + 15 * MINUTE);
      }
    });

    it("refuses an extension past 7 days from when the pause began", async () => {
      const [settingsRow] = await db
        .select()
        .from(orgFailureAlertSettings)
        .where(eq(orgFailureAlertSettings.organizationId, lambda.orgId));
      const began = settingsRow?.pausedAt?.getTime() ?? 0;
      expect(began).toBeGreaterThan(0);
      const error = await settingsError(() =>
        orgPause.pauseOrgAlerts({
          organizationId: lambda.orgId,
          until: new Date(
            began + 7 * 24 * 60 * MINUTE + 30 * MINUTE
          ).toISOString(),
          reason: null,
          by: null,
          now: at(90),
        })
      );
      expect(error.status).toBe(400);
      expect(error.message).toContain("7 days");
    });

    it("resumed early, they go now, retry a passing error, and backups wait their usual time", async () => {
      // As if the pause had held them for over a day.
      await db
        .update(failureAlertDeliveries)
        .set({ createdAt: at(-25 * 60) })
        .where(eq(failureAlertDeliveries.incidentId, incidentId ?? ""));
      await orgPause.resumeOrgAlerts({
        organizationId: lambda.orgId,
        by: "An owner",
        now: new Date(),
      });
      emailStatus = 503;
      await runCycle();
      const email = (await heldRows()).find((d) => d.channel === "email");
      expect(email?.state, email?.lastError ?? "").toBe("retrying");
      expect(email?.backupSentAt).toBeNull();
      expect(email?.backupAt?.getTime()).toBeGreaterThan(at(10).getTime());
    });
  });

  // Independent cases, each with its own paused org.
  describe("nothing leaks out of an org pause", {
    timeout: SUITE_TIMEOUT,
  }, () => {
    const pause = async (org: Org, until: Date): Promise<void> => {
      await orgPause.pauseOrgAlerts({
        organizationId: org.orgId,
        until: until.toISOString(),
        reason: null,
        by: null,
        now: new Date(),
      });
    };

    it("an alert re-queued after a crash waits for the pause to end", async () => {
      const nu = await makeOrg("nu_requeue");
      const until = at(60);
      await pause(nu, until);
      const lostWf = await makeWorkflow(nu, "Lost during pause");
      const [lost] = await db
        .insert(workflowFailureIncidents)
        .values({
          organizationId: nu.orgId,
          workflowId: lostWf,
          openedBy: "count",
          threshold: 5,
          failureCount: 5,
          firstFailedAt: at(-30),
          lastFailedAt: at(-6),
          openedAt: at(-5),
        })
        .returning();
      await runCycle();
      expect((await incidentById(lost?.id))?.alertQueuedAt).toBeTruthy();
      const rows = (await deliveriesOf(nu.orgId)).filter(
        (d) => d.incidentId === lost?.id
      );
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row.nextAttemptAt.getTime()).toBe(until.getTime());
      }
      expect(await sentEmails(nu, "alert")).toHaveLength(0);
    });

    it("with nobody to email, backups wait for the pause to end", async () => {
      const xi = await makeOrg("xi", { walletOnly: true });
      const discord = await makeChannel(xi, "discord", "backup", "live");
      const wf = await makeWorkflow(xi, "Unreachable during pause");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: xi.orgId,
        threshold: 2,
        disableWorkflow: true,
      });
      await pause(xi, at(60));
      await addRun(xi, wf, "error", { at: at(-2) });
      await addRun(xi, wf, "error", { at: at(-1) });
      await runCycle();
      const incidentId = (await openIncident(wf))?.id;
      expect(incidentId).toBeTruthy();
      const forIncident = async () =>
        (await deliveriesOf(xi.orgId)).filter(
          (d) => d.incidentId === incidentId
        );
      const nobody = (await forIncident()).find(
        (d) => d.recipient === "(nobody reachable)"
      );
      expect(nobody?.backupSentAt).toBeNull();
      expect((await forIncident()).some((d) => d.isBackup)).toBe(false);

      await orgPause.resumeOrgAlerts({
        organizationId: xi.orgId,
        by: null,
        now: new Date(),
      });
      await runCycle();
      const backup = (await forIncident()).find(
        (d) => d.isBackup && d.channelId === discord.id
      );
      expect(backup?.state, backup?.lastError ?? "").toBe("delivered");
    });
  });

  // Each case builds its own body against one org.
  describe("settings save rules", { timeout: SUITE_TIMEOUT }, () => {
    let zeta: Org;
    let orphan: Channel;
    let base: Record<string, unknown>;

    beforeAll(async () => {
      zeta = await makeOrg("zeta");
      orphan = await makeChannel(zeta, "telegram", "always", "live");
      await db
        .delete(integrations)
        .where(eq(integrations.id, orphan.integrationId));
      base = {
        threshold: 4,
        recipientUserIds: [zeta.userId],
        channels: [
          {
            id: orphan.id,
            integrationId: orphan.integrationId,
            destination: orphan.destination,
            role: "always",
          },
        ],
      };
    });

    it("a method whose connection was deleted does not block other changes", async () => {
      await settings.saveOrgSettings(
        zeta.orgId,
        await settings.parseOrgSettings(base, zeta.orgId),
        zeta.userId
      );
      const [row] = await db
        .select()
        .from(orgFailureAlertSettings)
        .where(eq(orgFailureAlertSettings.organizationId, zeta.orgId));
      expect(row?.threshold).toBe(4);
      expect(await channelById(orphan.id)).toBeDefined();
    });

    it("refuses a new target that cannot receive notifications", async () => {
      const integrationId = await makeConnection(zeta, "telegram", "dead");
      const error = await settingsError(() =>
        settings.parseOrgSettings(
          {
            ...base,
            channels: [
              ...(base.channels as unknown[]),
              { integrationId, destination: "-100777", role: "always" },
            ],
          },
          zeta.orgId
        )
      );
      expect(error.status).toBe(400);
      expect(error.message).toBeTruthy();
    });

    it("accepts a new target whose silent check passes", async () => {
      const integrationId = await makeConnection(zeta, "discord", "live");
      const parsed = await settings.parseOrgSettings(
        {
          ...base,
          channels: [
            ...(base.channels as unknown[]),
            { integrationId, destination: "", role: "backup" },
          ],
        },
        zeta.orgId
      );
      expect(parsed.channels?.map((c) => c.kind)).toContain("discord");
    });

    it("refuses an empty recipient list", async () => {
      const error = await settingsError(() =>
        settings.parseOrgSettings({ ...base, recipientUserIds: [] }, zeta.orgId)
      );
      expect(error.status).toBe(400);
    });

    it("refuses an org save made from a stale copy with 409", async () => {
      const [row] = await db
        .select({ version: orgFailureAlertSettings.version })
        .from(orgFailureAlertSettings)
        .where(eq(orgFailureAlertSettings.organizationId, zeta.orgId));
      const loaded = row?.version ?? 0;
      await settings.saveOrgSettings(
        zeta.orgId,
        await settings.parseOrgSettings(
          { ...base, version: loaded },
          zeta.orgId
        ),
        zeta.userId
      );
      const error = await settingsError(async () =>
        settings.saveOrgSettings(
          zeta.orgId,
          await settings.parseOrgSettings(
            { ...base, threshold: 6, version: loaded },
            zeta.orgId
          ),
          zeta.userId
        )
      );
      expect(error.status).toBe(409);
      const [after] = await db
        .select()
        .from(orgFailureAlertSettings)
        .where(eq(orgFailureAlertSettings.organizationId, zeta.orgId));
      expect(after?.threshold).toBe(4);
    });

    it("refuses a workflow override saved from a stale copy with 409", async () => {
      const wf = await makeWorkflow(zeta, "Override keeper");
      await workflowSettings.saveWorkflowOverride({
        workflowId: wf,
        organizationId: zeta.orgId,
        userId: zeta.userId,
        body: { threshold: 3, version: 0 },
      });
      const error = await settingsError(() =>
        workflowSettings.saveWorkflowOverride({
          workflowId: wf,
          organizationId: zeta.orgId,
          userId: zeta.userId,
          body: { threshold: 8, version: 0 },
        })
      );
      expect(error.status).toBe(409);
      const [row] = await db
        .select()
        .from(workflowFailureAlertOverrides)
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      expect(row?.threshold).toBe(3);
    });

    it("says a workflow save changed its rules only when the evaluator reads the change", async () => {
      const wf = await makeWorkflow(zeta, "Requeue keeper");
      let version = 0;
      const save = async (body: Record<string, unknown>) => {
        const result = await workflowSettings.saveWorkflowOverride({
          workflowId: wf,
          organizationId: zeta.orgId,
          userId: zeta.userId,
          body: { ...body, version },
        });
        version += 1;
        return result.rulesChanged;
      };
      expect(await save({ threshold: 3 })).toBe(true);
      expect(
        await save({ threshold: 3, recipientUserIds: [zeta.userId] })
      ).toBe(false);
      expect(
        await save({ threshold: 4, recipientUserIds: [zeta.userId] })
      ).toBe(true);
      expect(
        await save({
          threshold: 4,
          recipientUserIds: [zeta.userId],
          disableWorkflow: true,
        })
      ).toBe(true);
    });

    it("keeps a rules edit made while the workflow's alerts are paused", async () => {
      const wf = await makeWorkflow(zeta, "Paused rules edit");
      const until = new Date(Math.floor(at(120).getTime() / 1000) * 1000);
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: zeta.orgId,
        threshold: 3,
        pausedUntil: until,
        pauseReason: "Maintenance window",
        pausedByUserId: zeta.userId,
        pausedAt: at(-10),
        version: 1,
      });
      const result = await workflowSettings.saveWorkflowOverride({
        workflowId: wf,
        organizationId: zeta.orgId,
        userId: zeta.userId,
        // The panel sends the pause back as it was.
        body: {
          threshold: 5,
          timeLimitMinutes: 60,
          recipientUserIds: [zeta.userId],
          pausedUntil: until.toISOString(),
          pauseUntilSuccess: false,
          pauseReason: "Maintenance window",
          version: 1,
        },
      });
      expect(result.rulesChanged).toBe(true);
      expect(result.pauseChange).toBeNull();
      const [row] = await db
        .select()
        .from(workflowFailureAlertOverrides)
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      expect(row?.threshold).toBe(5);
      expect(row?.timeLimitMinutes).toBe(60);
      expect(row?.recipientUserIds).toEqual([zeta.userId]);
      expect(row?.pausedUntil?.getTime()).toBe(until.getTime());
      expect(row?.pauseReason).toBe("Maintenance window");
    });

    it("saves edits after a pause ended while the panel was open, but refuses a new past end", async () => {
      const wf = await makeWorkflow(zeta, "Ended pause edit");
      const ended = new Date(Math.floor(at(-1).getTime() / 1000) * 1000);
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: zeta.orgId,
        threshold: 3,
        pausedUntil: ended,
        pauseReason: "Maintenance window",
        pausedByUserId: zeta.userId,
        pausedAt: at(-60),
        version: 1,
      });
      const save = (body: Record<string, unknown>) =>
        workflowSettings.saveWorkflowOverride({
          workflowId: wf,
          organizationId: zeta.orgId,
          userId: zeta.userId,
          body,
        });
      await save({
        threshold: 6,
        pausedUntil: ended.toISOString(),
        pauseUntilSuccess: false,
        pauseReason: "Maintenance window",
        version: 1,
      });
      const [row] = await db
        .select()
        .from(workflowFailureAlertOverrides)
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      expect(row?.threshold).toBe(6);
      // Left for the cycle, which ends it and tells everyone.
      expect(row?.pausedUntil?.getTime()).toBe(ended.getTime());

      const error = await settingsError(() =>
        save({
          threshold: 6,
          pausedUntil: at(-5).toISOString(),
          pauseReason: "Another window",
          version: 2,
        })
      );
      expect(error.status).toBe(400);
    });

    it("refuses a save from a tab older than a reset with 409", async () => {
      const wf = await makeWorkflow(zeta, "Reset keeper");
      const save = (body: Record<string, unknown>) =>
        workflowSettings.saveWorkflowOverride({
          workflowId: wf,
          organizationId: zeta.orgId,
          userId: zeta.userId,
          body,
        });
      await save({ threshold: 3, version: 0 });
      await save({ version: 1 });
      const error = await settingsError(() =>
        save({ threshold: 8, version: 1 })
      );
      expect(error.status).toBe(409);
      const [row] = await db
        .select()
        .from(workflowFailureAlertOverrides)
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      expect(row?.threshold).toBeNull();
      expect(row?.version).toBe(2);
      const view = await settings.loadOrgSettingsView(zeta.orgId, zeta.userId);
      expect(view.customWorkflows.some((w) => w.id === wf)).toBe(false);
    });

    it("ends a pause until it works once it works, as a new version", async () => {
      const wf = await makeWorkflow(zeta, "Pause until works");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: zeta.orgId,
        pauseUntilSuccess: true,
        pausedUntil: at(6 * 24 * 60),
        pausedByUserId: zeta.userId,
        // Paused an hour ago, so the success below clearly comes after it.
        pausedAt: at(-60),
        updatedAt: at(-60),
        version: 3,
      });
      await addRun(zeta, wf, "success");
      await runCycle();
      const [row] = await db
        .select()
        .from(workflowFailureAlertOverrides)
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      expect(row?.pauseUntilSuccess).toBe(false);
      expect(row?.pausedUntil).toBeNull();
      expect(row?.version).toBe(4);
    });

    it("a save without channels keeps them; only an explicit [] clears them", async () => {
      const org = await makeOrg("keepchannels");
      const kept = await makeChannel(org, "discord", "always", "live");
      const body = { threshold: 3, recipientUserIds: [org.userId] };
      await settings.saveOrgSettings(
        org.orgId,
        await settings.parseOrgSettings(body, org.orgId),
        org.userId
      );
      expect(await channelById(kept.id)).toBeDefined();
      await settings.saveOrgSettings(
        org.orgId,
        await settings.parseOrgSettings({ ...body, channels: [] }, org.orgId),
        org.userId
      );
      expect(await channelById(kept.id)).toBeUndefined();
    });

    it("a workflow save with its own channels but no list keeps that list", async () => {
      const org = await makeOrg("keepwfchannels");
      const wf = await makeWorkflow(org, "Own channels");
      const integrationId = await makeConnection(org, "discord", "live");
      const save = (body: Record<string, unknown>) =>
        workflowSettings.saveWorkflowOverride({
          workflowId: wf,
          organizationId: org.orgId,
          userId: org.userId,
          body,
        });
      await save({
        customChannels: true,
        channels: [{ integrationId, destination: "", role: "always" }],
      });
      await save({ customChannels: true, threshold: 2 });
      const rows = await db
        .select()
        .from(failureAlertChannels)
        .where(eq(failureAlertChannels.workflowId, wf));
      expect(rows).toHaveLength(1);
    });

    it("a workflow copy of an org method keeps its health, stopped included", async () => {
      const org = await makeOrg("copyorg");
      const failing = await makeChannel(org, "discord", "always", "live");
      const failedAt = at(-90);
      const deliveredAt = at(-30);
      await db
        .update(failureAlertChannels)
        .set({
          lastFailedAt: failedAt,
          lastError: "HTTP 500",
          lastDeliveredAt: deliveredAt,
        })
        .where(eq(failureAlertChannels.id, failing.id));
      const dead = await makeChannel(org, "telegram", "backup", "dead", {
        destination: "-1001234567890",
      });
      const stoppedAt = at(-3 * 24 * 60);
      await db
        .update(failureAlertChannels)
        .set({ stoppedAt, stoppedReason: "Telegram said: chat not found" })
        .where(eq(failureAlertChannels.id, dead.id));
      const wf = await makeWorkflow(org, "Copy keeper");
      // The saved rows decide: a stale browser stoppedReason on a working one, none on the stopped one.
      const payload = (c: Channel, stoppedReason?: string): ChannelPayload => ({
        id: c.id,
        kind: c.kind,
        integrationId: c.integrationId,
        destination: c.destination,
        role: c.role,
        stoppedReason,
      });
      const before = providers.calls.length;
      await workflowSettings.saveWorkflowOverride({
        workflowId: wf,
        organizationId: org.orgId,
        userId: org.userId,
        body: {
          threshold: 5,
          customChannels: true,
          channels: [payload(failing, "It stopped working."), payload(dead)],
          version: 0,
        },
      });
      // Checked when the org saved them, so not checked again.
      expect(providers.calls.length).toBe(before);
      const own = await db
        .select()
        .from(failureAlertChannels)
        .where(eq(failureAlertChannels.workflowId, wf));
      expect(own).toHaveLength(2);
      expect(own.map((c) => c.id)).not.toContain(failing.id);
      const discord = own.find((c) => c.kind === "discord");
      expect(discord?.lastError).toBe("HTTP 500");
      expect(discord?.lastFailedAt?.getTime()).toBe(failedAt.getTime());
      expect(discord?.stoppedAt).toBeNull();
      expect(discord?.lastDeliveredAt?.getTime()).toBe(deliveredAt.getTime());
      const telegram = own.find((c) => c.kind === "telegram");
      expect(telegram?.stoppedAt?.getTime()).toBe(stoppedAt.getTime());
      expect(telegram?.stoppedReason).toBe("Telegram said: chat not found");
      expect((await channelById(failing.id))?.workflowId).toBeNull();
    });

    it("says nobody is reachable when the email cap is hit and the methods it uses are stopped", async () => {
      const org = await makeOrg("wfcap");
      const wf = await makeWorkflow(org, "Capped keeper");
      const view = async (): Promise<WorkflowAlertView> => {
        const loaded = await workflowSettings.loadWorkflowForAlerts(wf);
        if (!loaded) {
          throw new Error("workflow not found");
        }
        return workflowSettings.loadWorkflowAlertView(loaded, org.userId);
      };
      // On the org rules it matches the org.
      const onOrg = await view();
      expect(onOrg.effective.unreachable).toBe(false);
      expect(onOrg.effective.unreachable).toBe(onOrg.org.unreachable);

      // Its own people, the org's one method stopped, the email cap reached.
      const orgSlack = await makeChannel(org, "slack", "always", "live");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: org.orgId,
        threshold: 3,
        recipientUserIds: [org.userId],
      });
      await db
        .update(failureAlertChannels)
        .set({ stoppedAt: new Date() })
        .where(eq(failureAlertChannels.id, orgSlack.id));
      await db.execute(sql`
        INSERT INTO alert_email_usage (organization_id, period_start, sent)
        VALUES (${org.orgId}, date_trunc('month', now() AT TIME ZONE 'UTC'), 1000000)
        ON CONFLICT DO NOTHING`);
      expect((await view()).effective.unreachable).toBe(true);

      // The org's method working again reaches someone.
      await db
        .update(failureAlertChannels)
        .set({ stoppedAt: null })
        .where(eq(failureAlertChannels.id, orgSlack.id));
      expect((await view()).effective.unreachable).toBe(false);
    });

    it("says nobody is reachable from the workflow's own people and methods", async () => {
      const wallet = await makeOrg("wfreach", { walletOnly: true });
      const wf = await makeWorkflow(wallet, "Custom keeper");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: wallet.orgId,
        threshold: 3,
      });
      const view = async (): Promise<WorkflowAlertView> => {
        const loaded = await workflowSettings.loadWorkflowForAlerts(wf);
        if (!loaded) {
          throw new Error("workflow not found");
        }
        return workflowSettings.loadWorkflowAlertView(loaded, wallet.userId);
      };
      // Following the org, it reaches nobody, like the org.
      expect((await view()).effective.unreachable).toBe(true);

      // Its own working method reaches someone; the org still reaches nobody.
      const own = await makeChannel(wallet, "slack", "always", "live");
      await db
        .update(failureAlertChannels)
        .set({ workflowId: wf })
        .where(eq(failureAlertChannels.id, own.id));
      await db
        .update(workflowFailureAlertOverrides)
        .set({ customChannels: true })
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      const withOwn = await view();
      expect(withOwn.org.unreachable).toBe(true);
      expect(withOwn.effective.unreachable).toBe(false);

      // Once that method stops, nobody again.
      await db
        .update(failureAlertChannels)
        .set({ stoppedAt: new Date() })
        .where(eq(failureAlertChannels.id, own.id));
      expect((await view()).effective.unreachable).toBe(true);
    });

    it("checks another workflow's method as a new one, not a copy", async () => {
      const org = await makeOrg("copyother");
      const other = await makeWorkflow(org, "Other keeper");
      const theirs = await makeChannel(org, "discord", "always", "dead");
      await db
        .update(failureAlertChannels)
        .set({ workflowId: other })
        .where(eq(failureAlertChannels.id, theirs.id));
      const wf = await makeWorkflow(org, "Copy keeper 2");
      const before = providers.calls.length;
      const error = await settingsError(() =>
        workflowSettings.saveWorkflowOverride({
          workflowId: wf,
          organizationId: org.orgId,
          userId: org.userId,
          body: {
            customChannels: true,
            channels: [
              {
                id: theirs.id,
                kind: theirs.kind,
                integrationId: theirs.integrationId,
                destination: theirs.destination,
                role: theirs.role,
              },
            ],
            version: 0,
          },
        })
      );
      expect(error.status).toBe(400);
      expect(providers.calls.length).toBeGreaterThan(before);
    });

    it("starts a stopped org method's copy live once its new target passes the check", async () => {
      const org = await makeOrg("copymoved");
      const dead = await makeChannel(org, "telegram", "always", "live", {
        destination: "-1001234567890",
      });
      await db
        .update(failureAlertChannels)
        .set({ stoppedAt: at(-60), stoppedReason: "Telegram said: blocked" })
        .where(eq(failureAlertChannels.id, dead.id));
      const wf = await makeWorkflow(org, "Moved keeper");
      const before = providers.calls.length;
      await workflowSettings.saveWorkflowOverride({
        workflowId: wf,
        organizationId: org.orgId,
        userId: org.userId,
        body: {
          threshold: 5,
          customChannels: true,
          channels: [
            {
              id: dead.id,
              kind: dead.kind,
              integrationId: dead.integrationId,
              destination: "-1009876543210",
              role: dead.role,
              stoppedReason: "It stopped working.",
            },
          ],
          version: 0,
        },
      });
      expect(providers.calls.length).toBeGreaterThan(before);
      const [own] = await db
        .select()
        .from(failureAlertChannels)
        .where(eq(failureAlertChannels.workflowId, wf));
      expect(own?.destination).toBe("-1009876543210");
      expect(own?.stoppedAt).toBeNull();
      expect(own?.stoppedReason).toBeNull();
    });

    it("checks a method id from another organization as a new method", async () => {
      const org = await makeOrg("copymine");
      const stranger = await makeOrg("copytheirs");
      const theirs = await makeChannel(stranger, "telegram", "always", "live", {
        destination: "-1001234567890",
      });
      const mine = await makeConnection(org, "telegram", "live");
      const wf = await makeWorkflow(org, "Foreign keeper");
      const before = providers.calls.length;
      await workflowSettings.saveWorkflowOverride({
        workflowId: wf,
        organizationId: org.orgId,
        userId: org.userId,
        body: {
          threshold: 5,
          customChannels: true,
          channels: [
            {
              id: theirs.id,
              kind: "telegram",
              integrationId: mine,
              destination: theirs.destination,
              role: "always",
            },
          ],
          version: 0,
        },
      });
      expect(providers.calls.length).toBeGreaterThan(before);
      const own = await db
        .select()
        .from(failureAlertChannels)
        .where(eq(failureAlertChannels.workflowId, wf));
      expect(own).toHaveLength(1);
      expect(own[0]?.id).not.toBe(theirs.id);
      const untouched = await channelById(theirs.id);
      expect(untouched?.organizationId).toBe(stranger.orgId);
      expect(untouched?.workflowId).toBeNull();
    });

    it("treats an unknown id like none: a method put back stopped is not checked", async () => {
      const org = await makeOrg("copyghost");
      const integrationId = await makeConnection(org, "telegram", "dead");
      const wf = await makeWorkflow(org, "Ghost keeper");
      const before = providers.calls.length;
      await workflowSettings.saveWorkflowOverride({
        workflowId: wf,
        organizationId: org.orgId,
        userId: org.userId,
        body: {
          threshold: 5,
          customChannels: true,
          channels: [
            {
              id: crypto.randomUUID(),
              kind: "telegram",
              integrationId,
              destination: "-1001234567890",
              role: "always",
              stoppedReason: "It stopped working.",
            },
          ],
          version: 0,
        },
      });
      expect(providers.calls.length).toBe(before);
      const [own] = await db
        .select()
        .from(failureAlertChannels)
        .where(eq(failureAlertChannels.workflowId, wf));
      expect(own?.stoppedAt).not.toBeNull();
    });

    it("treats another workflow's method id like none when it comes back stopped", async () => {
      const org = await makeOrg("copyghost2");
      const other = await makeWorkflow(org, "Other keeper 2");
      const theirs = await makeChannel(org, "telegram", "always", "dead", {
        destination: "-1001234567890",
      });
      await db
        .update(failureAlertChannels)
        .set({ workflowId: other })
        .where(eq(failureAlertChannels.id, theirs.id));
      const wf = await makeWorkflow(org, "Ghost keeper 2");
      const before = providers.calls.length;
      await workflowSettings.saveWorkflowOverride({
        workflowId: wf,
        organizationId: org.orgId,
        userId: org.userId,
        body: {
          threshold: 5,
          customChannels: true,
          channels: [
            {
              id: theirs.id,
              kind: theirs.kind,
              integrationId: theirs.integrationId,
              destination: theirs.destination,
              role: theirs.role,
              stoppedReason: "It stopped working.",
            },
          ],
          version: 0,
        },
      });
      expect(providers.calls.length).toBe(before);
      const [own] = await db
        .select()
        .from(failureAlertChannels)
        .where(eq(failureAlertChannels.workflowId, wf));
      expect(own?.id).not.toBe(theirs.id);
      expect(own?.stoppedAt).not.toBeNull();
      expect((await channelById(theirs.id))?.workflowId).toBe(other);
    });

    it("refuses a stale version before checking any method", async () => {
      const org = await makeOrg("copystale");
      const integrationId = await makeConnection(org, "telegram", "live");
      const wf = await makeWorkflow(org, "Stale keeper");
      const before = providers.calls.length;
      const error = await settingsError(() =>
        workflowSettings.saveWorkflowOverride({
          workflowId: wf,
          organizationId: org.orgId,
          userId: org.userId,
          body: {
            customChannels: true,
            channels: [
              { integrationId, destination: "-1005550001", role: "always" },
            ],
            version: 7,
          },
        })
      );
      expect(error.status).toBe(409);
      expect(providers.calls.length).toBe(before);
    });

    it("refuses more than 20 channels before checking any of them", async () => {
      const integrationId = await makeConnection(zeta, "telegram", "live");
      const before = providers.calls.length;
      const error = await settingsError(() =>
        settings.parseOrgSettings(
          {
            ...base,
            channels: Array.from({ length: 21 }, (_, i) => ({
              integrationId,
              destination: `-100${String(i).padStart(4, "0")}`,
              role: "always",
            })),
          },
          zeta.orgId
        )
      );
      expect(error.status).toBe(400);
      expect(providers.calls.length).toBe(before);
    });

    it("leaves deactivated accounts out of members and default recipients", async () => {
      // The owner is the default recipient; deactivating that account must drop it.
      const org = await makeOrg("deactivated");
      const adminId = nextId("user_admin_");
      await db.insert(users).values({
        id: adminId,
        name: "active admin",
        email: `admin-${RUN}@failure-alerts.test`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await db.insert(member).values({
        id: nextId("member_"),
        organizationId: org.orgId,
        userId: adminId,
        role: "admin",
        createdAt: new Date(),
      });
      await db
        .update(users)
        .set({ deactivatedAt: new Date() })
        .where(eq(users.id, org.userId));
      const view = await settings.loadOrgSettingsView(org.orgId, adminId);
      expect(view.members.map((m) => m.userId)).toEqual([adminId]);
      expect(view.recipientUserIds).not.toContain(org.userId);
    });
  });

  describe("Undo pause", { timeout: SUITE_TIMEOUT }, () => {
    it("a paused method put back by Undo comes back paused, without a new check", async () => {
      const org = await makeOrg("undo");
      const integrationId = await makeConnection(org, "discord", "dead");
      const reason = "Discord said the webhook is gone.";
      await settings.saveOrgSettings(
        org.orgId,
        await settings.parseOrgSettings(
          {
            threshold: 5,
            recipientUserIds: [org.userId],
            channels: [
              {
                integrationId,
                destination: "",
                role: "always",
                stoppedReason: reason,
              },
            ],
          },
          org.orgId
        ),
        org.userId
      );
      const [restored] = await db
        .select()
        .from(failureAlertChannels)
        .where(
          and(
            eq(failureAlertChannels.organizationId, org.orgId),
            eq(failureAlertChannels.integrationId, integrationId)
          )
        );
      expect(restored?.stoppedAt).toBeTruthy();
      // The browser's text is not stored: it could say anything.
      expect(restored?.stoppedReason).toBe(
        "It had stopped working before it was put back"
      );
    });

    it("shows a wallet member's step-up inbox only to that member", async () => {
      const org = await makeOrg("stepup");
      const walletId = nextId("user_stepup_wallet_");
      const walletLogin = `0x${"5".repeat(40)}@wallet.keeperhub.com`;
      const inbox = `stepup-private-${RUN}@failure-alerts.test`;
      await db.insert(users).values({
        id: walletId,
        name: "wallet member",
        email: walletLogin,
        emailVerified: false,
        stepUpEmail: inbox,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await db.insert(member).values({
        id: nextId("member_"),
        organizationId: org.orgId,
        userId: walletId,
        role: "member",
        createdAt: new Date(),
      });
      const asOwner = await settings.loadOrgSettingsView(org.orgId, org.userId);
      const seen = asOwner.members.find((m) => m.userId === walletId);
      expect(seen?.email).toBe(walletLogin);
      expect(seen?.reachable).toBe(true);
      expect(JSON.stringify(asOwner)).not.toContain(inbox);
      const asSelf = await settings.loadOrgSettingsView(org.orgId, walletId);
      expect(asSelf.members.find((m) => m.userId === walletId)?.email).toBe(
        inbox
      );
    });

    it("never lets the Sent alerts To filter or a Test reveal a step-up inbox", async () => {
      const org = await makeOrg("stepupfilter");
      const walletId = nextId("user_stepupf_wallet_");
      const walletLogin = `0x${"6".repeat(40)}@wallet.keeperhub.com`;
      const inbox = `stepupf-private-${RUN}@failure-alerts.test`;
      await db.insert(users).values({
        id: walletId,
        name: "wallet member",
        email: walletLogin,
        emailVerified: false,
        stepUpEmail: inbox,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await db.insert(member).values({
        id: nextId("member_"),
        organizationId: org.orgId,
        userId: walletId,
        role: "member",
        createdAt: new Date(),
      });
      const deliveryId = nextId("delivery_");
      await db.insert(failureAlertDeliveries).values({
        id: deliveryId,
        organizationId: org.orgId,
        kind: "alert",
        channel: "email",
        recipient: inbox,
        dedupKey: `${deliveryId}-stepup`,
        state: "failed",
        // Provider text that echoes the address, in another case.
        lastError: `Mailbox ${inbox.toUpperCase()} is full`,
      });
      const [logged] = (
        await settings.loadHistory(org.orgId, { page: 1, limit: 50 })
      ).entries.filter((e) => e.id === deliveryId);
      expect(logged?.lastError).toBe(`Mailbox ${walletLogin} is full`);
      const to = async (term: string) =>
        (await settings.loadHistory(org.orgId, { page: 1, to: term })).entries;
      expect(await to("stepupf-private")).toHaveLength(0);
      expect(await to(inbox)).toHaveLength(0);
      const byLogin = await to(walletLogin.slice(0, 12));
      expect(byLogin.map((e) => e.id)).toEqual([deliveryId]);
      expect(byLogin[0]?.recipient).toBe(walletLogin);

      const result = await testSend.sendTest({
        organizationId: org.orgId,
        userId: org.userId,
        request: {
          channel: "email",
          to: "recipients",
          recipientUserIds: [walletId],
        },
      });
      expect(result.recipients).toEqual([walletLogin]);
      expect(JSON.stringify(result)).not.toContain(inbox);
    });

    async function addPerson(
      org: Org,
      role: "admin" | "member",
      label: string
    ): Promise<string> {
      const id = nextId(`user_${label}_`);
      await db.insert(users).values({
        id,
        name: label,
        email: `${label}-${RUN}@failure-alerts.test`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await db.insert(member).values({
        id: nextId("member_"),
        organizationId: org.orgId,
        userId: id,
        role,
        createdAt: new Date(),
      });
      return id;
    }

    it("starts a new org at 3 failed runs, emailing the owner", async () => {
      const org = await makeOrg("defaults");
      const view = await settings.loadOrgSettingsView(org.orgId, org.userId);
      expect(view.threshold).toBe(3);
      expect(view.recipientUserIds).toEqual([org.userId]);
      expect(view.recipientsAreDefault).toBe(true);
      // A settings row created later gets the same default.
      await orgPause.pauseOrgAlerts({
        organizationId: org.orgId,
        until: new Date(Date.now() + 3_600_000).toISOString(),
        reason: null,
        by: "defaults owner",
        byUserId: org.userId,
        now: new Date(),
      });
      const [row] = await db
        .select({ threshold: orgFailureAlertSettings.threshold })
        .from(orgFailureAlertSettings)
        .where(eq(orgFailureAlertSettings.organizationId, org.orgId));
      expect(row?.threshold).toBe(3);
    });

    it("keeps an owner or admin on the email list, for the org and a workflow", async () => {
      const org = await makeOrg("managers");
      const adminId = await addPerson(org, "admin", "mgradmin");
      const memberId = await addPerson(org, "member", "mgrmember");
      const parse = (ids: string[]) =>
        settings.parseOrgSettings(
          { threshold: 3, recipientUserIds: ids, version: 0 },
          org.orgId
        );
      const onlyMember = await settingsError(() => parse([memberId]));
      expect(onlyMember.status).toBe(400);
      expect(onlyMember.message).toContain("owner or admin");
      // The owner can be taken off as long as an admin stays.
      expect((await parse([adminId, memberId])).recipientUserIds).toEqual([
        adminId,
        memberId,
      ]);
      const wf = await makeWorkflow(org, "Manager keeper");
      const ownList = await settingsError(() =>
        workflowSettings.saveWorkflowOverride({
          workflowId: wf,
          organizationId: org.orgId,
          userId: org.userId,
          body: { recipientUserIds: [memberId], version: 0 },
        })
      );
      expect(ownList.message).toContain("owner or admin");
    });

    it("gives alerts back to the owners when the chosen people leave", async () => {
      const org = await makeOrg("leavers");
      const adminId = await addPerson(org, "admin", "leaveadmin");
      const memberId = await addPerson(org, "member", "leavemember");
      const save = async (ids: string[]) => {
        const [row] = await db
          .select({ version: orgFailureAlertSettings.version })
          .from(orgFailureAlertSettings)
          .where(eq(orgFailureAlertSettings.organizationId, org.orgId));
        await settings.saveOrgSettings(
          org.orgId,
          await settings.parseOrgSettings(
            { threshold: 3, recipientUserIds: ids, version: row?.version ?? 0 },
            org.orgId
          ),
          org.userId
        );
      };
      const leave = (userId: string) =>
        db
          .delete(member)
          .where(
            and(eq(member.organizationId, org.orgId), eq(member.userId, userId))
          );
      // The only recipient leaves: the owner gets them again.
      await save([adminId]);
      await leave(adminId);
      let view = await settings.loadOrgSettingsView(org.orgId, org.userId);
      expect(view.recipientUserIds).toEqual([org.userId]);
      expect(view.recipientsAreDefault).toBe(true);
      expect(
        policy.resolveRecipientEmails(
          [adminId],
          await orgRecipients.loadOrgMembers(org.orgId)
        )
      ).toEqual([org.email]);

      // The admin leaves a mixed list: the member stays and the owner joins.
      const adminTwo = await addPerson(org, "admin", "leaveadmintwo");
      await save([adminTwo, memberId]);
      await leave(adminTwo);
      view = await settings.loadOrgSettingsView(org.orgId, org.userId);
      expect([...view.recipientUserIds].sort()).toEqual(
        [memberId, org.userId].sort()
      );
      expect(
        policy
          .resolveRecipientEmails(
            [adminTwo, memberId],
            await orgRecipients.loadOrgMembers(org.orgId)
          )
          .sort()
      ).toEqual([`leavemember-${RUN}@failure-alerts.test`, org.email].sort());
    });

    it("gives a workflow's own list back to the owners when everyone on it leaves", async () => {
      const org = await makeOrg("wfleavers");
      const orgAdmin = await addPerson(org, "admin", "wforgadmin");
      const ownAdmin = await addPerson(org, "admin", "wfownadmin");
      const [row] = await db
        .select({ version: orgFailureAlertSettings.version })
        .from(orgFailureAlertSettings)
        .where(eq(orgFailureAlertSettings.organizationId, org.orgId));
      await settings.saveOrgSettings(
        org.orgId,
        await settings.parseOrgSettings(
          {
            threshold: 3,
            recipientUserIds: [orgAdmin],
            version: row?.version ?? 0,
          },
          org.orgId
        ),
        org.userId
      );
      const wf = await makeWorkflow(org, "Own list keeper");
      await workflowSettings.saveWorkflowOverride({
        workflowId: wf,
        organizationId: org.orgId,
        userId: org.userId,
        body: { recipientUserIds: [ownAdmin], version: 0 },
      });
      await db
        .delete(member)
        .where(
          and(eq(member.organizationId, org.orgId), eq(member.userId, ownAdmin))
        );
      // The panel and delivery agree: the owners, not the org's admin.
      const loaded = await workflowSettings.loadWorkflowForAlerts(wf);
      if (!loaded) {
        throw new Error("workflow not found");
      }
      const view = await workflowSettings.loadWorkflowAlertView(
        loaded,
        org.userId
      );
      expect(view.override.recipientUserIds).toEqual([org.userId]);
      const effective = await policy.loadEffectivePolicy(org.orgId, wf);
      expect(
        policy.resolveRecipientEmails(
          effective.recipientUserIds,
          await orgRecipients.loadOrgMembers(org.orgId)
        )
      ).toEqual([org.email]);
    });

    it("refuses a list whose only owner or admin cannot get email", async () => {
      const org = await makeOrg("unreachablemgr");
      const memberId = await addPerson(org, "member", "reachmember");
      const walletAdmin = nextId("user_walletadmin_");
      await db.insert(users).values({
        id: walletAdmin,
        name: "wallet admin",
        // A fresh wallet each run: users.email is unique.
        email: `0x${Array.from({ length: 40 }, () => Math.floor(Math.random() * 16).toString(16)).join("")}@wallet.keeperhub.com`,
        emailVerified: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await db.insert(member).values({
        id: nextId("member_"),
        organizationId: org.orgId,
        userId: walletAdmin,
        role: "admin",
        createdAt: new Date(),
      });
      const error = await settingsError(async () =>
        settings.parseOrgSettings(
          { threshold: 3, recipientUserIds: [walletAdmin, memberId] },
          org.orgId
        )
      );
      expect(error.message).toBe(settings.MANAGER_REQUIRED);
    });

    it("shows the account of whoever paused, and forgets it on resume", async () => {
      const org = await makeOrg("pauser");
      await orgPause.pauseOrgAlerts({
        organizationId: org.orgId,
        until: new Date(Date.now() + 3_600_000).toISOString(),
        reason: "Maintenance",
        by: "pauser owner",
        byUserId: org.userId,
        now: new Date(),
      });
      let view = await settings.loadOrgSettingsView(org.orgId, org.userId);
      expect(view.pause).toMatchObject({
        by: "pauser owner",
        byAccount: org.email,
      });
      await orgPause.resumeOrgAlerts({
        organizationId: org.orgId,
        by: "pauser owner",
        byUserId: org.userId,
        now: new Date(),
      });
      view = await settings.loadOrgSettingsView(org.orgId, org.userId);
      expect(view.pause).toBeNull();
      const [row] = await db
        .select({ by: orgFailureAlertSettings.pausedByUserId })
        .from(orgFailureAlertSettings)
        .where(eq(orgFailureAlertSettings.organizationId, org.orgId));
      expect(row?.by).toBeNull();
    });

    it("re-queues the org's workflows only when a rule changes", async () => {
      const org = await makeOrg("requeue");
      const body = {
        threshold: 5,
        timeLimitMinutes: 360,
        recipientUserIds: [org.userId],
      };
      const save = async (patch: Record<string, unknown>) => {
        const [row] = await db
          .select({ version: orgFailureAlertSettings.version })
          .from(orgFailureAlertSettings)
          .where(eq(orgFailureAlertSettings.organizationId, org.orgId));
        return await settings.saveOrgSettings(
          org.orgId,
          await settings.parseOrgSettings(
            { ...body, ...patch, version: row?.version ?? 0 },
            org.orgId
          ),
          org.userId
        );
      };
      expect((await save({})).rulesChanged).toBe(true);
      expect((await save({ remindDaily: false })).rulesChanged).toBe(false);
      expect((await save({ threshold: 4 })).rulesChanged).toBe(true);
      // Left out of a save, the reminder setting stays as it was.
      const [kept] = await db
        .select({ remindDaily: orgFailureAlertSettings.remindDaily })
        .from(orgFailureAlertSettings)
        .where(eq(orgFailureAlertSettings.organizationId, org.orgId));
      expect(kept?.remindDaily).toBe(false);
      expect(
        (await save({ threshold: 4, timeLimitMinutes: 60 })).rulesChanged
      ).toBe(true);
    });

    it("lists only the user's orgs that have alerts on, for the settings menu", async () => {
      const { alertsOrgIdsForUser } = await import(
        "@/lib/notifications/failure-alerts/user-orgs"
      );
      const on = await makeOrg("menuon");
      const off = await makeOrg("menuoff");
      await db.insert(member).values({
        id: nextId("member_"),
        organizationId: off.orgId,
        userId: on.userId,
        role: "admin",
        createdAt: new Date(),
      });
      leaveRollout(off);
      expect(await alertsOrgIdsForUser(on.userId)).toEqual([on.orgId]);
    });

    it("refuses a Slack channel with spaces or over 80 characters", async () => {
      const org = await makeOrg("slackname");
      const integrationId = await makeConnection(org, "slack", "live");
      for (const destination of ["#ops alerts", `#${"a".repeat(81)}`]) {
        const error = await settingsError(() =>
          settings.parseOrgSettings(
            {
              threshold: 5,
              recipientUserIds: [org.userId],
              channels: [{ integrationId, destination, role: "always" }],
            },
            org.orgId
          )
        );
        expect(error.status).toBe(400);
        expect(error.message).toContain("not a Slack channel");
      }
    });
  });

  // One story in beforeAll: launch, alert, failed page with backup, reminder, recovery.
  describe("history", { timeout: SUITE_TIMEOUT }, () => {
    let org: Org;
    let wf: string;

    beforeAll(async () => {
      org = await makeOrg("history");
      wf = await makeWorkflow(org, "History keeper");
      await addRun(org, wf, "success", { at: at(-120) });
      await makeChannel(org, "pagerduty", "always", "dead");
      await runCycle();
      await addFailures(org, wf, 5);
      await runCycle();
      await runCycle();
      await db
        .update(workflowFailureIncidents)
        .set({ lastNotifiedAt: at(-25 * 60) })
        .where(eq(workflowFailureIncidents.workflowId, wf));
      await runCycle();
      await addRun(org, wf, "success");
      await runCycle();
    }, SUITE_TIMEOUT);

    it("lists alerts, reminders, recoveries, backups and notices with workflow names", async () => {
      const { entries: history } = await settings.loadHistory(org.orgId, {
        limit: 50,
      });
      const kinds = new Set(history.map((h) => h.kind));
      for (const kind of [
        "alert",
        "reminder",
        "recovery",
        "channel_stopped",
        "launch_notice",
      ]) {
        expect(kinds, [...kinds].join(" ")).toContain(kind);
      }
      expect(history.some((h) => h.isBackup)).toBe(true);
      expect(
        history.some((h) =>
          h.workflows.some((w) => w.name === wfName("History keeper"))
        )
      ).toBe(true);
    });

    it("filters by workflow", async () => {
      const { entries: all } = await settings.loadHistory(org.orgId, {
        limit: 50,
      });
      const { entries: filtered } = await settings.loadHistory(org.orgId, {
        workflowId: wf,
      });
      expect(filtered.length).toBeGreaterThan(0);
      expect(filtered.length).toBeLessThan(all.length);
      expect(filtered.every((h) => h.workflows.some((w) => w.id === wf))).toBe(
        true
      );
    });

    it("pages with totals and filters by every column", async () => {
      const all = await settings.loadHistory(org.orgId, { page: 1, limit: 2 });
      expect(all.total).toBeGreaterThan(2);
      expect(all.pages).toBe(Math.ceil(all.total / 2));
      expect(all.byOptions[0]).toBe("KeeperHub");
      const second = await settings.loadHistory(org.orgId, {
        page: 2,
        limit: 2,
      });
      const firstIds = new Set(all.entries.map((e) => e.id));
      expect(second.entries.some((e) => firstIds.has(e.id))).toBe(false);

      const every = async (
        filter: Parameters<typeof settings.loadHistory>[1]
      ) =>
        (
          await settings.loadHistory(org.orgId, {
            page: 1,
            limit: 500,
            ...filter,
          })
        ).entries;
      const emails = await every({ channel: "email" });
      expect(emails.length).toBeGreaterThan(0);
      expect(emails.every((e) => e.channel === "email")).toBe(true);
      const alerts = await every({ kind: "alert" });
      expect(alerts.every((e) => e.kind === "alert")).toBe(true);
      const delivered = await every({ result: "delivered" });
      expect(delivered.every((e) => e.state === "delivered")).toBe(true);
      const automatic = await every({ by: "KeeperHub" });
      expect(automatic.every((e) => e.by === "KeeperHub")).toBe(true);
      const toOwner = await every({ to: org.email.slice(0, 8) });
      expect(toOwner.length).toBeGreaterThan(0);
      expect(
        toOwner.every((e) => e.recipient.includes(org.email.slice(0, 8)))
      ).toBe(true);
      expect((await every({ to: "nobody-like-this%" })).length).toBe(0);
      expect((await every({ since: "24h" })).length).toBe(
        (await every({})).length
      );
    });

    it("lists alerts only under scope alerts, and counts the undelivered", async () => {
      const scoped = await settings.loadHistory(org.orgId, {
        page: 1,
        limit: 500,
        scope: "alerts",
      });
      const alertKinds: string[] = [...settings.HISTORY_ALERT_KINDS];
      expect(scoped.entries.length).toBeGreaterThan(0);
      expect(scoped.entries.every((e) => alertKinds.includes(e.kind))).toBe(
        true
      );
      const everything = await settings.loadHistory(org.orgId, {
        page: 1,
        limit: 500,
      });
      expect(everything.total).toBeGreaterThan(scoped.total);
      // The dead PagerDuty service never took a message.
      const undelivered = everything.entries.filter((e) =>
        ["failed", "capped"].includes(e.state)
      ).length;
      expect(undelivered).toBeGreaterThan(0);
      expect(everything.notDelivered).toBe(undelivered);
    });

    it("marks only the failed run that set off the alert", async () => {
      const { attachAlertsSent } = await import("@/lib/analytics/alert-sent");
      const [incident] = await db
        .select({ opening: workflowFailureIncidents.openingExecutionId })
        .from(workflowFailureIncidents)
        .where(eq(workflowFailureIncidents.workflowId, wf));
      const executions = await db
        .select({
          id: workflowExecutions.id,
          status: workflowExecutions.status,
          startedAt: workflowExecutions.startedAt,
          completedAt: workflowExecutions.completedAt,
        })
        .from(workflowExecutions)
        .where(eq(workflowExecutions.workflowId, wf));
      const runs = executions.map(
        (e) =>
          ({
            id: e.id,
            source: "workflow",
            status: e.status === "error" ? "error" : "success",
            workflowId: wf,
            startedAt: e.startedAt.toISOString(),
            completedAt: e.completedAt?.toISOString() ?? null,
          }) as Parameters<typeof attachAlertsSent>[1][number]
      );
      const newestFailure = executions
        .filter((e) => e.status === "error")
        .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0];
      expect(incident.opening).toBe(newestFailure.id);
      const marked = (await attachAlertsSent(org.orgId, runs)).filter(
        (r) => r.alert
      );
      expect(marked.map((r) => r.id)).toEqual([incident.opening]);
      expect(marked[0].alert?.channels).toContain("pagerduty");
      // Another org sees nothing of this one's alerts.
      const other = await makeOrg("historyother");
      expect(
        (await attachAlertsSent(other.orgId, runs)).some((r) => r.alert)
      ).toBe(false);
    });

    it("puts the chip on the scheduled failure that opened the alert, not a manual run after it", async () => {
      const { attachAlertsSent } = await import("@/lib/analytics/alert-sent");
      const chip = await makeOrg("chipmanual");
      const chipWf = await makeWorkflow(chip, "Chip keeper");
      await addRun(chip, chipWf, "success", { at: at(-120) });
      await runCycle();
      await addFailures(chip, chipWf, 5, -10);
      await addRun(chip, chipWf, "error", {
        at: at(-1),
        source: "manual",
        credential: "session",
      });
      await runCycle();
      const incident = await openIncident(chipWf);
      expect(incident?.openingExecutionId).toBeTruthy();
      const executions = await db
        .select({
          id: workflowExecutions.id,
          startedAt: workflowExecutions.startedAt,
          triggerSource: workflowExecutions.triggerSource,
        })
        .from(workflowExecutions)
        .where(
          and(
            eq(workflowExecutions.workflowId, chipWf),
            eq(workflowExecutions.status, "error")
          )
        );
      const manual = executions.find((e) => e.triggerSource === "manual");
      const newestScheduled = executions
        .filter((e) => e.triggerSource === "schedule")
        .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0];
      expect(incident?.openingExecutionId).toBe(newestScheduled?.id);
      const runs = executions.map(
        (e) =>
          ({
            id: e.id,
            source: "workflow",
            status: "error",
            workflowId: chipWf,
            startedAt: e.startedAt.toISOString(),
            completedAt: e.startedAt.toISOString(),
          }) as Parameters<typeof attachAlertsSent>[1][number]
      );
      const marked = (await attachAlertsSent(chip.orgId, runs)).filter(
        (r) => r.alert
      );
      expect(marked.map((r) => r.id)).toEqual([newestScheduled?.id]);
      expect(marked.some((r) => r.id === manual?.id)).toBe(false);
    });

    it("records a test with who sent it, and filters by that person", async () => {
      const tester = await makeOrg("testrec");
      const result = await testSend.sendTest({
        organizationId: tester.orgId,
        userId: tester.userId,
        request: { channel: "email", to: "me" },
      });
      expect(result.delivered, result.message).toBe(true);
      const page = await settings.loadHistory(tester.orgId, { page: 1 });
      const test = page.entries.find((e) => e.kind === "test");
      expect(test?.by).toBe("testrec owner");
      // The account they signed in with sits beside the name.
      expect(test?.byAccount).toBe(tester.email);
      expect(test?.recipient).toBe(tester.email);
      expect(test?.state).toBe("delivered");
      expect(page.byOptions).toContain("testrec owner");
      const byTester = await settings.loadHistory(tester.orgId, {
        page: 1,
        by: "testrec owner",
      });
      expect(byTester.entries.map((e) => e.kind)).toEqual(["test"]);
    });

    it("exports CSV with a header and one row per entry", async () => {
      const { entries: history } = await settings.loadHistory(org.orgId, {
        limit: 50,
      });
      const csv = settings.historyToCsv(history);
      expect(csv.trim().split("\n")).toHaveLength(history.length + 1);
    });

    it("pages through rows that share one created time without skipping any", async () => {
      const paged = await makeOrg("historypage");
      const sameTime = at(-5);
      const ids = Array.from({ length: 8 }, () => nextId("delivery_"));
      await db.insert(failureAlertDeliveries).values(
        ids.map((id, i) => ({
          id,
          organizationId: paged.orgId,
          kind: "alert" as const,
          sequence: i,
          channel: "email" as const,
          recipient: `page-${i}-${RUN}@failure-alerts.test`,
          dedupKey: `${id}-page`,
          state: "delivered" as const,
          createdAt: sameTime,
        }))
      );
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page = await settings.loadHistory(paged.orgId, {
          limit: 3,
          cursor: parseHistoryCursor(cursor),
        });
        seen.push(...page.entries.map((e) => e.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toHaveLength(ids.length);
      expect(new Set(seen)).toEqual(new Set(ids));
    });
  });

  describe("watchdog", { timeout: SUITE_TIMEOUT }, () => {
    it("sees an outbox that stalled for more than 10 minutes", async () => {
      const org = await makeOrg("watchdog");
      const id = nextId("delivery_");
      await db.insert(failureAlertDeliveries).values({
        id,
        organizationId: org.orgId,
        kind: "alert",
        sequence: 98,
        channel: "email",
        recipient: `stale-${RUN}@failure-alerts.test`,
        dedupKey: `${id}-watchdog`,
        state: "pending",
        nextAttemptAt: at(-30),
      });
      try {
        const lag = await watchdog.checkFailureAlertsRunning();
        expect(lag.outboxLagMs).toBeGreaterThan(10 * MINUTE);
      } finally {
        await db
          .delete(failureAlertDeliveries)
          .where(eq(failureAlertDeliveries.id, id));
      }
    });

    it("a cycle reports no failed stages", async () => {
      const report = await runCycle();
      expect(report.errors).toEqual([]);
    });

    it("sees a disabled run trigger", async () => {
      await db.execute(
        sql`ALTER TABLE workflow_executions DISABLE TRIGGER queue_alert_check`
      );
      try {
        const report = await watchdog.checkFailureAlertsRunning();
        expect(report.triggersOff).toEqual([
          "workflow_executions.queue_alert_check",
        ]);
      } finally {
        await db.execute(
          sql`ALTER TABLE workflow_executions ENABLE TRIGGER queue_alert_check`
        );
      }
      const after = await watchdog.checkFailureAlertsRunning();
      expect(after.triggersOff).toEqual([]);
    });

    it("queues the alert check on a not landed run through its own trigger", async () => {
      const org = await makeOrg("notlandedtrigger");
      const inserted = await makeWorkflow(org, "notlandedtrigger-insert");
      const updated = await makeWorkflow(org, "notlandedtrigger-update");
      const queued = async (workflowId: string): Promise<boolean> => {
        const [row] = await db
          .select({ fedAt: workflowFailureAlertQueue.fedAt })
          .from(workflowFailureAlertQueue)
          .where(eq(workflowFailureAlertQueue.workflowId, workflowId));
        return row?.fedAt != null;
      };
      // The original trigger keeps its old condition; the new one has only not_landed.
      const defs = [
        ...(await db.execute<{ name: string; def: string }>(
          sql`SELECT tgname AS name, pg_get_triggerdef(oid) AS def FROM pg_trigger
            WHERE tgrelid = 'public.workflow_executions'::regclass
              AND tgname IN ('queue_alert_check', 'queue_alert_check_not_landed',
                'queue_alert_check_system_error')
            ORDER BY tgname`
        )),
      ];
      expect(defs.map((d) => d.name)).toEqual([
        "queue_alert_check",
        "queue_alert_check_not_landed",
        "queue_alert_check_system_error",
      ]);
      expect(defs[2]?.def).toContain(
        "WHEN ((new.status = 'system_error'::text))"
      );
      expect(defs[0]?.def).toContain(
        "WHEN ((new.status = ANY (ARRAY['success'::text, 'error'::text, 'skipped'::text])))"
      );
      expect(defs[1]?.def).toContain(
        "WHEN ((new.status = 'not_landed'::text))"
      );

      await addRun(org, inserted, "not_landed");
      expect(await queued(inserted)).toBe(true);

      await addRun(org, updated, "pending");
      expect(await queued(updated)).toBe(false);
      await db
        .update(workflowExecutions)
        .set({ status: "not_landed" })
        .where(eq(workflowExecutions.workflowId, updated));
      expect(await queued(updated)).toBe(true);

      await db.execute(
        sql`ALTER TABLE workflow_executions DISABLE TRIGGER queue_alert_check_not_landed`
      );
      try {
        const report = await watchdog.checkFailureAlertsRunning();
        expect(report.triggersOff).toEqual([
          "workflow_executions.queue_alert_check_not_landed",
        ]);
      } finally {
        await db.execute(
          sql`ALTER TABLE workflow_executions ENABLE TRIGGER queue_alert_check_not_landed`
        );
      }
    });

    it("sees the system_error trigger turned off", async () => {
      await db.execute(
        sql`ALTER TABLE workflow_executions DISABLE TRIGGER queue_alert_check_system_error`
      );
      try {
        const report = await watchdog.checkFailureAlertsRunning();
        expect(report.triggersOff).toEqual([
          "workflow_executions.queue_alert_check_system_error",
        ]);
      } finally {
        await db.execute(
          sql`ALTER TABLE workflow_executions ENABLE TRIGGER queue_alert_check_system_error`
        );
      }
    });

    it("sees a run trigger that stopped feeding the queue, even while other rows are claimed", async () => {
      const org = await makeOrg("heartbeat");
      const workflowId = await makeWorkflow(org, "heartbeat");
      const recheck = await makeWorkflow(org, "heartbeat-recheck");
      const [fn] = [
        ...(await db.execute<{ def: string }>(
          sql`SELECT pg_get_functiondef('public.queue_alert_check'::regproc) AS def`
        )),
      ];
      // Older feeds from other tests must not count as fresh proof.
      await db.execute(sql`UPDATE alert_queue SET fed_at = NULL`);
      await db
        .update(failureAlertHeartbeat)
        .set({ fedAt: at(-30) })
        .where(eq(failureAlertHeartbeat.name, "evaluate"));
      // The documented off switch: the trigger stays enabled but queues nothing.
      await db.execute(
        sql.raw(`CREATE OR REPLACE FUNCTION public.queue_alert_check()
          RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$`)
      );
      try {
        await addRun(org, workflowId, "success", { at: at(-10) });
        // App code still queues (a recheck), and the cycle takes it.
        await db
          .insert(workflowFailureAlertQueue)
          .values({ workflowId: recheck, dueAt: at(-1) });
        await runCycle();
        const report = await watchdog.checkFailureAlertsRunning();
        expect(report.triggersOff).toEqual([]);
        expect(report.queueSilent).toBe(true);
      } finally {
        await db.execute(sql.raw(fn?.def ?? ""));
      }

      await addRun(org, workflowId, "success");
      await runCycle();
      const [beat] = await db
        .select()
        .from(failureAlertHeartbeat)
        .where(eq(failureAlertHeartbeat.name, "evaluate"));
      expect(beat?.claimed).toBeGreaterThanOrEqual(1);
      expect((await watchdog.checkFailureAlertsRunning()).queueSilent).toBe(
        false
      );
    });
  });

  describe("streak runs", { timeout: SUITE_TIMEOUT }, () => {
    it("reads old runs too (monthly schedules), refusals left out", async () => {
      const org = await makeOrg("streakruns");
      const workflowId = await makeWorkflow(org, "streakruns");
      await addRun(org, workflowId, "error", { at: at(-62 * 24 * 60) });
      await addRun(org, workflowId, "error", { at: at(-31 * 24 * 60) });
      await addRun(org, workflowId, "skipped", { at: at(-60) });
      await addRun(org, workflowId, "error", { at: at(-30) });
      const { loadStreakRuns } = await import(
        "@/lib/notifications/failure-alerts/streak-runs"
      );
      const { COUNT_ALL_FAILURES } = await import(
        "@/lib/notifications/failure-alerts/constants"
      );
      const runs = await loadStreakRuns(workflowId, 10, COUNT_ALL_FAILURES);
      expect(runs.map((run) => run.status)).toEqual([
        "error",
        "error",
        "error",
      ]);
    });
  });

  describe("reopened incidents, funds, halts and late deliveries", {
    timeout: SUITE_TIMEOUT,
  }, () => {
    type Evaluator =
      typeof import("@/lib/notifications/failure-alerts/evaluator");
    let ev: Evaluator;

    const fundsFailure = async (org: Org, wf: string, minutes: number) => {
      const startedAt = at(minutes);
      await db.insert(workflowExecutions).values({
        id: nextId("run_"),
        workflowId: wf,
        userId: org.userId,
        organizationId: org.orgId,
        status: "error",
        triggerSource: "schedule",
        startedAt,
        completedAt: new Date(startedAt.getTime() + 1000),
        error: "Insufficient ETH balance to cover gas",
      });
    };

    const countingOrg = async (tag: string, patch = {}): Promise<Org> => {
      const org = await makeOrg(tag);
      await db.insert(orgFailureAlertSettings).values({
        organizationId: org.orgId,
        countingSince: at(-24 * 60),
        ...patch,
      });
      return org;
    };

    beforeAll(async () => {
      ev = await import("@/lib/notifications/failure-alerts/evaluator");
    });

    afterAll(() => {
      emailStatus = 202;
    });

    it("a reopened incident sends the alert its success withdrew before delivery", async () => {
      const org = await countingOrg("reopenqueued");
      const wf = await makeWorkflow(org, "Reopen queued");
      await addFailures(org, wf, 5, -20);
      // Evaluate only: the alert is queued but not yet sent.
      await ev.evaluateQueuedWorkflows(new Date(), ev.emptyStats());
      const first = await openIncident(wf);
      await addRun(org, wf, "success", { at: at(-10) });
      await ev.evaluateQueuedWorkflows(new Date(), ev.emptyStats());
      expect(await openIncident(wf)).toBeUndefined();
      await addRun(org, wf, "error", { at: at(-5) });
      await runCycle();
      expect((await openIncident(wf))?.id).toBe(first?.id);
      expect(await sentEmails(org, "alert")).toHaveLength(1);
    });

    it("a reopened incident sends an alert that was still retrying at the success", async () => {
      const org = await countingOrg("reopenretry");
      const wf = await makeWorkflow(org, "Reopen retrying");
      await addFailures(org, wf, 5, -20);
      emailStatus = 503;
      await runCycle();
      emailStatus = 202;
      const alert = (await deliveriesOf(org.orgId)).find(
        (d) => d.kind === "alert" && d.channel === "email"
      );
      expect(alert?.state).toBe("retrying");
      await addRun(org, wf, "success", { at: at(-10) });
      await runCycle();
      await addRun(org, wf, "error", { at: at(-5) });
      await runCycle();
      expect(await openIncident(wf)).toBeDefined();
      expect(await sentEmails(org, "alert")).toHaveLength(1);
    });

    it("a reopened incident's alert held by an org pause waits for the pause to end", async () => {
      const org = await countingOrg("reopenheld");
      const wf = await makeWorkflow(org, "Reopen held");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: org.orgId,
        disableWorkflow: true,
      });
      const until = at(120);
      await orgPause.pauseOrgAlerts({
        organizationId: org.orgId,
        until: until.toISOString(),
        reason: null,
        by: "An owner",
        now: new Date(),
      });
      await addFailures(org, wf, 5, -20);
      await runCycle();
      expect(await isEnabled(wf)).toBe(false);
      // Turned back on by hand, works once, then fails inside the recovery hold.
      await setEnabled(wf, true);
      await addRun(org, wf, "success", { at: at(-10) });
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
      await addRun(org, wf, "error", { at: at(-5) });
      await runCycle();
      expect(await openIncident(wf)).toBeDefined();
      const held = (await deliveriesOf(org.orgId)).find(
        (d) => d.kind === "alert" && d.channel === "email"
      );
      expect(held?.state).toBe("pending");
      expect(held?.nextAttemptAt.getTime()).toBe(until.getTime());
      expect(await sentEmails(org, "alert")).toHaveLength(0);

      await orgPause.resumeOrgAlerts({
        organizationId: org.orgId,
        by: "An owner",
        now: new Date(),
      });
      await runCycle();
      expect(await sentEmails(org, "alert")).toHaveLength(1);
    });

    it("out of funds after a time-rule incident still turns the workflow off", async () => {
      const org = await countingOrg("oofafter", {
        threshold: 5,
        timeLimitMinutes: 60,
      });
      const wf = await makeWorkflow(org, "Dry after time rule");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: org.orgId,
        disableWorkflow: true,
      });
      await addRun(org, wf, "error", { at: at(-120) });
      await addRun(org, wf, "error", { at: at(-90) });
      await runCycle();
      expect((await openIncident(wf))?.openedBy).toBe("time");
      expect(await isEnabled(wf)).toBe(true);
      await fundsFailure(org, wf, -3);
      await fundsFailure(org, wf, -2);
      await runCycle();
      expect(await isEnabled(wf)).toBe(false);
      expect(await sentEmails(org, "reminder")).toHaveLength(1);
      const turnedOff = mailsAbout(org, "Dry after time rule").at(-1);
      expect(turnedOff?.text).toMatch(/funds/i);
    });

    it("two out-of-funds failures with no incident turn it off", async () => {
      const org = await countingOrg("oofnew", {
        threshold: 5,
        timeLimitMinutes: 60,
      });
      const wf = await makeWorkflow(org, "Dry wallet");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: org.orgId,
        disableWorkflow: true,
      });
      await fundsFailure(org, wf, -3);
      await fundsFailure(org, wf, -2);
      await runCycle();
      expect((await openIncident(wf))?.openedBy).toBe("funding");
      expect(await isEnabled(wf)).toBe(false);
    });

    it("keeps retrying a recovery for an hour after the hold, and a PagerDuty resolve for longer", async () => {
      const org = await countingOrg("latefix");
      const pd = await makeChannel(org, "pagerduty", "always", "live");
      const wf = await makeWorkflow(org, "Late recovery");
      await addFailures(org, wf, 5, -200);
      await runCycle();
      await addRun(org, wf, "success", { at: at(-190) });
      await runCycle();
      const incidentId = (await deliveriesOf(org.orgId)).find(
        (d) => d.kind === "recovery"
      )?.incidentId;
      // Recovery email due 55 minutes ago; PagerDuty resolve due 170 minutes ago (5xx since).
      await db
        .update(failureAlertDeliveries)
        .set({
          state: "retrying",
          attempts: 4,
          createdAt: at(-100),
          nextAttemptAt: at(-1),
          backupAt: at(-55 + 15),
        })
        .where(
          and(
            eq(failureAlertDeliveries.organizationId, org.orgId),
            eq(failureAlertDeliveries.kind, "recovery"),
            eq(failureAlertDeliveries.channel, "email")
          )
        );
      await db
        .update(failureAlertDeliveries)
        .set({
          state: "retrying",
          attempts: 6,
          createdAt: at(-200),
          nextAttemptAt: at(-1),
          backupAt: at(-170 + 2),
        })
        .where(
          and(
            eq(failureAlertDeliveries.organizationId, org.orgId),
            eq(failureAlertDeliveries.kind, "recovery"),
            eq(failureAlertDeliveries.channelId, pd.id)
          )
        );
      await runCycle();
      const rows = (await deliveriesOf(org.orgId)).filter(
        (d) => d.kind === "recovery" && d.incidentId === incidentId
      );
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.state, row.lastError ?? "").toBe("delivered");
      }
    });

    it("sends a halted org nothing it queued before the halt, nor after it is lifted", async () => {
      const org = await countingOrg("haltedqueue");
      const wf = await makeWorkflow(org, "Halted with queue");
      await addFailures(org, wf, 5, -20);
      await ev.evaluateQueuedWorkflows(new Date(), ev.emptyStats());
      await db
        .update(organization)
        .set({ haltedAt: new Date() })
        .where(eq(organization.id, org.orgId));
      await runCycle();
      const alert = (await deliveriesOf(org.orgId)).find(
        (d) => d.kind === "alert" && d.channel === "email"
      );
      expect(alert?.state).toBe("skipped");
      expect(alert?.lastError).toBe(SKIP_REASON.halted);
      const reset = await resetOrgCircuitBreaker({
        organizationId: org.orgId,
        requestedByUserId: org.userId,
      });
      expect(reset).toEqual({ reset: true, wasHalted: true });
      await runCycle();
      expect(await sentEmails(org, "alert")).toHaveLength(0);
      expect((await openIncident(wf))?.resolvedAt).toBeNull();
    });

    it("lifting a halt restarts the reminder clock", async () => {
      const org = await countingOrg("haltclock");
      const wf = await makeWorkflow(org, "Halt clock");
      await addFailures(org, wf, 5, -20);
      await runCycle();
      const incident = await openIncident(wf);
      await db
        .update(organization)
        .set({ haltedAt: new Date() })
        .where(eq(organization.id, org.orgId));
      await db
        .update(workflowFailureIncidents)
        .set({ lastNotifiedAt: at(-25 * 60) })
        .where(eq(workflowFailureIncidents.id, incident?.id ?? ""));
      await resetOrgCircuitBreaker({
        organizationId: org.orgId,
        requestedByUserId: org.userId,
      });
      const after = await incidentById(incident?.id);
      expect(after?.lastNotifiedAt.getTime()).toBeGreaterThan(
        Date.now() - MINUTE
      );
      await runCycle();
      expect(await sentEmails(org, "reminder")).toHaveLength(0);
    });

    it("a not-running incident ends with any run that started; the recovery says it failed, whatever kinds are counted, unless KeeperHub's side", async () => {
      const cases = [
        {
          tag: "missedusr",
          status: "error",
          type: "user",
          patch: {},
          failed: true,
        },
        {
          tag: "missedextoff",
          status: "error",
          type: "external",
          patch: { countExternal: false },
          failed: true,
        },
        // KeeperHub's side (System or unrecognised): it started again, nothing more.
        {
          tag: "missedunknown",
          status: "error",
          type: "system",
          patch: {},
          failed: false,
        },
        {
          tag: "missedsys",
          status: "system_error",
          type: "system",
          patch: {},
          failed: false,
        },
      ] as const;
      for (const c of cases) {
        const org = await countingOrg(c.tag, {
          kindsCountedSince: at(-24 * 60),
          ...c.patch,
        });
        const wf = await makeWorkflow(org, `Missed then ${c.tag}`);
        await addSchedule(wf);
        await runCycle();
        const incident = await openIncident(wf);
        expect(incident?.openedBy).toBe("missed");
        await addRun(org, wf, c.status, { at: at(-1), errorType: c.type });
        await runCycle();
        expect((await incidentById(incident?.id))?.resolvedReason).toBe("ran");
        const recovery = (await deliveriesOf(org.orgId)).find(
          (d) => d.kind === "recovery"
        );
        if (c.failed) {
          expect(recovery?.context).toMatchObject({ ranButFailed: true });
        } else {
          expect(recovery?.context).not.toHaveProperty("ranButFailed");
        }
      }
    });

    it("a queued or placeholder row does not end a not-running incident; a run that starts does", async () => {
      const org = await countingOrg("missedqueued");
      const wf = await makeWorkflow(org, "Missed then queued");
      await addSchedule(wf);
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.openedBy).toBe("missed");
      await addRun(org, wf, "pending", { at: at(-2) });
      await addRun(org, wf, "phantom", { at: at(-1) });
      await runCycle();
      expect((await incidentById(incident?.id))?.resolvedAt).toBeNull();
      await addRun(org, wf, "success");
      await runCycle();
      expect((await incidentById(incident?.id))?.resolvedReason).toBe("ran");
    });

    it("a stuck queued row does not hide a schedule that stopped starting runs", async () => {
      const org = await countingOrg("stuckqueued");
      const wf = await makeWorkflow(org, "Stuck in the queue");
      await addSchedule(wf);
      for (const minutes of [-60, -30, -11, -6, -1]) {
        await addRun(org, wf, "pending", { at: at(minutes) });
      }
      await runCycle();
      expect((await openIncident(wf))?.openedBy).toBe("missed");
    });

    it("a run refused before it started does not end a not-running incident", async () => {
      const org = await countingOrg("missedrefused");
      const wf = await makeWorkflow(org, "Missed then refused");
      await addSchedule(wf);
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.openedBy).toBe("missed");
      await addRun(org, wf, "skipped", { at: at(-1) });
      await runCycle();
      expect((await incidentById(incident?.id))?.resolvedAt).toBeNull();
    });

    it("a schedule whose every run was refused still opens a not-running incident", async () => {
      const org = await countingOrg("allrefused");
      const wf = await makeWorkflow(org, "All refused");
      await addSchedule(wf);
      for (const minutes of [-60, -30, -11, -6, -1]) {
        await addRun(org, wf, "skipped", { at: at(minutes) });
      }
      await runCycle();
      expect((await openIncident(wf))?.openedBy).toBe("missed");
    });

    it("a reopened incident revives its withdrawn alerts but not their backups", async () => {
      const org = await countingOrg("reopenbackup");
      const wf = await makeWorkflow(org, "Reopen backup");
      await addFailures(org, wf, 5, -20);
      await ev.evaluateQueuedWorkflows(new Date(), ev.emptyStats());
      const first = await openIncident(wf);
      const backupId = nextId("dl_");
      await db.insert(failureAlertDeliveries).values({
        id: backupId,
        dedupKey: `incident:${first?.id}|alert|0|email|backup@x.dev|backup`,
        organizationId: org.orgId,
        incidentId: first?.id,
        kind: "alert",
        channel: "email",
        recipient: "backup@x.dev",
        isBackup: true,
      });
      await addRun(org, wf, "success", { at: at(-10) });
      await ev.evaluateQueuedWorkflows(new Date(), ev.emptyStats());
      expect(
        (await deliveriesOf(org.orgId)).find((d) => d.id === backupId)?.state
      ).toBe("skipped");
      await addRun(org, wf, "error", { at: at(-5) });
      await ev.evaluateQueuedWorkflows(new Date(), ev.emptyStats());
      expect((await openIncident(wf))?.id).toBe(first?.id);
      const rows = await deliveriesOf(org.orgId);
      const backup = rows.find((d) => d.id === backupId);
      expect(backup?.state).toBe("skipped");
      // Renamed, so a backup for the revived alert can be queued again.
      expect(backup?.dedupKey).toContain("|withdrawn:");
      const primary = rows.find((d) => d.kind === "alert" && !d.isBackup);
      expect(primary?.state).toBe("pending");
      expect(primary?.backupSentAt).toBeNull();
    });

    it("a reopened incident owes a failed alert a fresh backup when its backup was withdrawn", async () => {
      const org = await countingOrg("reopenfailed");
      const backupChannel = await makeChannel(org, "discord", "backup", "live");
      const wf = await makeWorkflow(org, "Reopen failed");
      await addFailures(org, wf, 5, -20);
      await ev.evaluateQueuedWorkflows(new Date(), ev.emptyStats());
      const first = await openIncident(wf);
      const primary = (await deliveriesOf(org.orgId)).find(
        (d) => d.kind === "alert" && !d.isBackup && d.channel === "email"
      );
      // The email failed for good and its backup was queued.
      await db
        .update(failureAlertDeliveries)
        .set({ state: "failed", attempts: 1, backupSentAt: at(-5) })
        .where(eq(failureAlertDeliveries.id, primary?.id ?? ""));
      const backupKey = `i:${first?.id}|alert|0|discord|${backupChannel.id}|discord|backup`;
      await db.insert(failureAlertDeliveries).values({
        id: nextId("dl_"),
        dedupKey: backupKey,
        organizationId: org.orgId,
        incidentId: first?.id,
        kind: "alert",
        channel: "discord",
        channelId: backupChannel.id,
        recipient: "discord",
        isBackup: true,
      });
      await addRun(org, wf, "success", { at: at(-10) });
      await ev.evaluateQueuedWorkflows(new Date(), ev.emptyStats());
      await addRun(org, wf, "error", { at: at(-5) });
      await ev.evaluateQueuedWorkflows(new Date(), ev.emptyStats());
      expect((await openIncident(wf))?.id).toBe(first?.id);
      const rearmed = (await deliveriesOf(org.orgId)).find(
        (d) => d.id === primary?.id
      );
      expect(rearmed?.backupSentAt).toBeNull();
      expect(rearmed?.backupAt?.getTime()).toBeGreaterThan(Date.now() - MINUTE);
      const { fireBackups, emptyDrainStats } = await import(
        "@/lib/notifications/failure-alerts/outbox"
      );
      await fireBackups(new Date(), emptyDrainStats());
      const fresh = (await deliveriesOf(org.orgId)).find(
        (d) => d.dedupKey === backupKey
      );
      expect(fresh?.state).toBe("pending");
    });

    it("a backup re-queued for a reopened incident waits for an org pause to end", async () => {
      const org = await countingOrg("reopenpaused");
      const backupChannel = await makeChannel(org, "discord", "backup", "live");
      const wf = await makeWorkflow(org, "Reopen paused");
      await addFailures(org, wf, 5, -20);
      await ev.evaluateQueuedWorkflows(new Date(), ev.emptyStats());
      const until = at(120);
      await orgPause.pauseOrgAlerts({
        organizationId: org.orgId,
        until: until.toISOString(),
        reason: null,
        by: "An owner",
        now: new Date(),
      });
      const primary = (await deliveriesOf(org.orgId)).find(
        (d) => d.kind === "alert" && !d.isBackup && d.channel === "email"
      );
      await db
        .update(failureAlertDeliveries)
        .set({ state: "failed", attempts: 1 })
        .where(eq(failureAlertDeliveries.id, primary?.id ?? ""));
      await addRun(org, wf, "success", { at: at(-10) });
      await ev.evaluateQueuedWorkflows(new Date(), ev.emptyStats());
      await addRun(org, wf, "error", { at: at(-5) });
      await ev.evaluateQueuedWorkflows(new Date(), ev.emptyStats());
      expect(await openIncident(wf)).toBeDefined();
      const { fireBackups, emptyDrainStats } = await import(
        "@/lib/notifications/failure-alerts/outbox"
      );
      await fireBackups(new Date(), emptyDrainStats());
      const backups = (await deliveriesOf(org.orgId)).filter(
        (d) => d.isBackup && d.state !== "skipped"
      );
      expect(backups.map((d) => d.channelId)).toContain(backupChannel.id);
      for (const backup of backups) {
        expect(backup.nextAttemptAt.getTime()).toBe(until.getTime());
      }
    });

    const refusedRun = async (
      org: Org,
      wf: string,
      minutes: number,
      fields: Partial<typeof workflowExecutions.$inferInsert> = {}
    ) => {
      const startedAt = at(minutes);
      await db.insert(workflowExecutions).values({
        id: nextId("run_"),
        workflowId: wf,
        userId: org.userId,
        organizationId: org.orgId,
        status: "skipped",
        billable: false,
        error: EXECUTION_LIMIT_REFUSAL,
        errorCategory: "billing",
        errorType: "user",
        triggerSource: "schedule",
        startedAt,
        completedAt: startedAt,
        ...fields,
      });
    };

    it("an org at its run limit hears its runs are refused, not a scheduling problem", async () => {
      const org = await countingOrg("runlimit");
      const wf = await makeWorkflow(org, "Run limit keeper");
      await addSchedule(wf);
      await refusedRun(org, wf, -1);
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.openedBy).toBe("missed");
      expect(incident?.lastError).toBe(EXECUTION_LIMIT_REFUSAL);
      expect(incident?.lastFailedExecutionId).toBeTruthy();
      const [mail] = mailsAbout(org, "Run limit keeper");
      expect(mail?.text).toContain("refused before they start");
      const shown = "your plan's monthly execution limit has been reached";
      expect(mail?.text).toContain(`before they start: ${shown}.`);
      expect(mail?.text).not.toContain("Execution skipped");
      expect(mail?.text).toContain("/plans");
      expect(mail?.text).not.toMatch(/scheduling problem|our team|by hand/i);
      const loaded = await workflowSettings.loadWorkflowForAlerts(wf);
      if (!loaded) {
        throw new Error("workflow not found");
      }
      const view = await workflowSettings.loadWorkflowAlertView(
        loaded,
        org.userId
      );
      expect(view.status.incident?.refused).toBe(true);
      expect(view.status.incident?.refusedReason).toBe(`${shown}.`);
    });

    it("a refusal over an hour old does not label a later miss as refused", async () => {
      const org = await countingOrg("stalerefusal");
      const wf = await makeWorkflow(org, "Stale refusal");
      await addSchedule(wf);
      await refusedRun(org, wf, -90);
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.openedBy).toBe("missed");
      expect(incident?.lastFailedExecutionId).toBeNull();
      expect(incident?.lastError).toBeNull();
    });

    it("a skip with no category (expired signal, previous run still running) is not a refusal", async () => {
      const org = await countingOrg("uncategorisedskip");
      const wf = await makeWorkflow(org, "Uncategorised skip");
      await addSchedule(wf);
      await refusedRun(org, wf, -1, {
        error:
          "Pyth signal expired or its trigger configuration changed before dispatch.",
        errorCategory: null,
        errorType: null,
      });
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.openedBy).toBe("missed");
      expect(incident?.lastFailedExecutionId).toBeNull();
      expect(incident?.lastError).toBeNull();
    });

    it("an open not-running incident takes the newest refusal, and a plain one becomes refused", async () => {
      const org = await countingOrg("newrefusal");
      const wf = await makeWorkflow(org, "Newer refusal");
      await addSchedule(wf);
      await runCycle();
      const plain = await openIncident(wf);
      expect(plain?.lastFailedExecutionId).toBeNull();
      await refusedRun(org, wf, -2);
      await runCycle();
      const refused = await openIncident(wf);
      expect(refused?.id).toBe(plain?.id);
      expect(refused?.lastError).toBe(EXECUTION_LIMIT_REFUSAL);
      const unpaid = "Insufficient credit balance to pay for this execution.";
      await refusedRun(org, wf, -1, { error: unpaid });
      await runCycle();
      const latest = await openIncident(wf);
      expect(latest?.lastError).toBe(unpaid);
      expect(latest?.lastFailedExecutionId).not.toBe(
        refused?.lastFailedExecutionId
      );
    });

    it("refused schedules across orgs do not look like a scheduler outage, so a real miss still alerts", async () => {
      const refusedWorkflows: string[] = [];
      for (const tag of ["limA", "limB", "limC", "limD"]) {
        const org = await makeOrg(tag);
        leaveRollout(org);
        for (let i = 0; i < 7 && refusedWorkflows.length < 25; i++) {
          const id = await makeWorkflow(org, `Refused ${tag} ${i}`);
          await addSchedule(id);
          await refusedRun(org, id, -1);
          refusedWorkflows.push(id);
        }
      }
      const org = await countingOrg("realmiss");
      const wf = await makeWorkflow(org, "Real miss");
      await addSchedule(wf);
      // A fresh miss: a platform-wide outage would hold it for 30 minutes.
      await addRun(org, wf, "success", { at: at(-20) });
      try {
        await runCycle();
        expect(refusedWorkflows).toHaveLength(25);
        const incident = await openIncident(wf);
        expect(incident?.openedBy).toBe("missed");
        expect(incident?.lastFailedExecutionId).toBeNull();
      } finally {
        for (const id of refusedWorkflows) {
          await setEnabled(id, false);
        }
      }
    });

    it("five unpaid webhook refusals open a refused incident and do not turn the workflow off", async () => {
      const org = await countingOrg("unpaid");
      const wf = await makeWorkflow(org, "Unpaid webhook", "Webhook");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: org.orgId,
        threshold: 2,
        disableWorkflow: true,
      });
      for (const minutes of [-5, -4, -3, -2, -1]) {
        await refusedRun(org, wf, minutes, {
          status: "error",
          error: "Insufficient credit balance to pay for this execution.",
          triggerSource: "webhook",
        });
      }
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.openedBy).toBe("refused");
      expect(incident?.failureCount).toBe(0);
      expect(incident?.workflowDisabledAt).toBeNull();
      expect(await isEnabled(wf)).toBe(true);
    });

    const unpaid = (
      org: Org,
      wf: string,
      minutes: number
    ): ReturnType<typeof refusedRun> =>
      refusedRun(org, wf, minutes, {
        error: "Insufficient credit balance to pay for this execution.",
        triggerSource: "webhook",
      });

    it("a refused incident steps over System and unrecognised failures, and ends with the workflow's own failure", async () => {
      const org = await countingOrg("refusedunknown", {
        kindsCountedSince: at(-24 * 60),
      });
      const wf = await makeWorkflow(org, "Refused then unknown", "Webhook");
      await unpaid(org, wf, -6);
      await unpaid(org, wf, -5);
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.openedBy).toBe("refused");
      await addRun(org, wf, "error", {
        at: at(-3),
        errorType: "system",
        source: "webhook",
      });
      await addRun(org, wf, "system_error", {
        at: at(-2),
        errorType: "system",
        source: "webhook",
      });
      await runCycle();
      expect((await incidentById(incident?.id))?.resolvedAt).toBeNull();
      await addRun(org, wf, "error", {
        at: at(-1),
        errorType: "user",
        source: "webhook",
      });
      await runCycle();
      expect((await incidentById(incident?.id))?.resolvedReason).toBe("ran");
      const recovery = (await deliveriesOf(org.orgId)).find(
        (d) => d.kind === "recovery"
      );
      expect(recovery?.context).toMatchObject({ ranButFailed: true });
    });

    it("a System or unrecognised failure between refusals does not break the refused streak", async () => {
      const org = await countingOrg("refusedsysmid", {
        kindsCountedSince: at(-24 * 60),
      });
      const wf = await makeWorkflow(org, "Refused around System", "Webhook");
      await unpaid(org, wf, -5);
      await addRun(org, wf, "system_error", {
        at: at(-4),
        errorType: "system",
        source: "webhook",
      });
      await addRun(org, wf, "error", {
        at: at(-3),
        errorType: "system",
        source: "webhook",
      });
      await unpaid(org, wf, -2);
      await runCycle();
      expect((await openIncident(wf))?.openedBy).toBe("refused");
    });

    it("with External unchecked, an External failure between refusals still breaks the refused streak", async () => {
      const org = await countingOrg("refusedextoff", { countExternal: false });
      const wf = await makeWorkflow(org, "Refused around External", "Webhook");
      await unpaid(org, wf, -4);
      await addRun(org, wf, "error", {
        at: at(-3),
        errorType: "external",
        source: "webhook",
      });
      await unpaid(org, wf, -2);
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
    });

    it("two refused webhook runs in a row open a refused incident with the newest reason", async () => {
      const org = await countingOrg("refusedtwo");
      const wf = await makeWorkflow(org, "Refused twice", "Webhook");
      await unpaid(org, wf, -3);
      await unpaid(org, wf, -2);
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.openedBy).toBe("refused");
      expect(incident?.lastError).toBe(
        "Insufficient credit balance to pay for this execution."
      );
      const runs = await db
        .select({
          id: workflowExecutions.id,
          startedAt: workflowExecutions.startedAt,
        })
        .from(workflowExecutions)
        .where(eq(workflowExecutions.workflowId, wf))
        .orderBy(workflowExecutions.startedAt);
      expect(incident?.firstFailedAt).toEqual(runs[0]?.startedAt);
      expect(incident?.lastFailedExecutionId).toBe(runs.at(-1)?.id);
      const [mail] = mailsAbout(org, "Refused twice");
      expect(mail?.text).toContain(
        "Its runs are being refused before they start: insufficient credit balance"
      );
      expect(mail?.text).toContain("/plans");
      expect(mail?.text).not.toMatch(/scheduled|wallet out of funds/i);
      const loaded = await workflowSettings.loadWorkflowForAlerts(wf);
      if (!loaded) {
        throw new Error("workflow not found");
      }
      const view = await workflowSettings.loadWorkflowAlertView(
        loaded,
        org.userId
      );
      expect(view.status.incident?.refused).toBe(true);
    });

    it("one refused run opens nothing, and an accepted run in between breaks the pair", async () => {
      const org = await countingOrg("refusedone");
      const wf = await makeWorkflow(org, "Refused once", "Webhook");
      await unpaid(org, wf, -4);
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
      await addRun(org, wf, "success", { at: at(-3), source: "webhook" });
      await unpaid(org, wf, -2);
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
    });

    it("not landed runs take no slot in the streak window: errors around more of them than the window still open an incident", async () => {
      const org = await countingOrg("notlandedwindow");
      const wf = await makeWorkflow(org, "Mostly not landed");
      await addRun(org, wf, "error", { at: at(-30) });
      for (let i = 0; i < 13; i++) {
        await addRun(org, wf, "not_landed", { at: at(-29 + i) });
      }
      await addRun(org, wf, "error", { at: at(-10) });
      for (let i = 0; i < 13; i++) {
        await addRun(org, wf, "not_landed", { at: at(-9 + i * 0.5) });
      }
      await addRun(org, wf, "error", { at: at(-1) });
      await runCycle();
      expect((await openIncident(wf))?.failureCount).toBe(3);
    });

    it("a not landed run between two refusals breaks the pair: it was accepted", async () => {
      const org = await countingOrg("refusednotlanded");
      const wf = await makeWorkflow(
        org,
        "Refused around not landed",
        "Webhook"
      );
      await unpaid(org, wf, -4);
      await addRun(org, wf, "not_landed", { at: at(-3), source: "webhook" });
      await unpaid(org, wf, -2);
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
    });

    it("accepted again with every run not landed: the refused incident closes once, and no new one opens and closes in a loop", async () => {
      const org = await countingOrg("refusedthennotlanded");
      const wf = await makeWorkflow(org, "Refused then missing", "Webhook");
      await unpaid(org, wf, -10);
      await unpaid(org, wf, -9);
      await runCycle();
      const first = await openIncident(wf);
      expect(first?.openedBy).toBe("refused");

      await addRun(org, wf, "not_landed", { at: at(-5), source: "webhook" });
      await runCycle();
      await addRun(org, wf, "not_landed", { at: at(-4), source: "webhook" });
      await runCycle();
      await runCycle();

      expect(await openIncident(wf)).toBeUndefined();
      expect((await incidentById(first?.id))?.resolvedReason).toBe("ran");
      const all = await db
        .select({ id: workflowFailureIncidents.id })
        .from(workflowFailureIncidents)
        .where(eq(workflowFailureIncidents.workflowId, wf));
      expect(all).toHaveLength(1);
      expect(await sentEmails(org, "alert")).toHaveLength(1);
    });

    it("an accepted run closes it; the recovery waits out the hold and says runs are accepted again", async () => {
      const org = await countingOrg("refusedok");
      const wf = await makeWorkflow(org, "Refused then ok", "Webhook");
      await unpaid(org, wf, -10);
      await unpaid(org, wf, -9);
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.openedBy).toBe("refused");
      await addRun(org, wf, "success", { at: at(-1), source: "webhook" });
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
      expect((await incidentById(incident?.id))?.resolvedReason).toBe("ran");
      const held = (await deliveriesOf(org.orgId)).filter(
        (d) => d.kind === "recovery" && d.channel === "email"
      );
      expect(held).toHaveLength(1);
      expect(held[0]?.nextAttemptAt.getTime()).toBeGreaterThan(
        at(25).getTime()
      );
      expect(await sentEmails(org, "recovery")).toHaveLength(0);
      await endRecoveryHold(org.orgId);
      await runCycle();
      expect(await sentEmails(org, "recovery")).toHaveLength(1);
      const recovery = mailsAbout(org, "Refused then ok").at(-1);
      expect(recovery?.text).toContain("Its runs are being accepted again");
    });

    it("a phantom, pending or platform-failed row does not close it; an accepted run does", async () => {
      const org = await countingOrg("refusedphantom");
      const wf = await makeWorkflow(org, "Refused phantom", "Webhook");
      await unpaid(org, wf, -10);
      await unpaid(org, wf, -9);
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.openedBy).toBe("refused");
      await addRun(org, wf, "phantom", { at: at(-3), source: "webhook" });
      await addRun(org, wf, "pending", { at: at(-2.5), source: "webhook" });
      await addRun(org, wf, "system_error", { at: at(-2), source: "webhook" });
      await addRun(org, wf, "error", {
        at: at(-1.5),
        source: "webhook",
        errorType: "system",
      });
      await runCycle();
      expect((await openIncident(wf))?.id).toBe(incident?.id);
      await addRun(org, wf, "success", { at: at(-1), source: "webhook" });
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
      expect((await incidentById(incident?.id))?.resolvedReason).toBe("ran");
    });

    it("refused again inside the hold continues the same incident and withdraws its recovery", async () => {
      const org = await countingOrg("refusedflap");
      const wf = await makeWorkflow(org, "Refused flap", "Webhook");
      await unpaid(org, wf, -10);
      await unpaid(org, wf, -9);
      await runCycle();
      const first = await openIncident(wf);
      await addRun(org, wf, "success", { at: at(-5), source: "webhook" });
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
      await unpaid(org, wf, -0.5);
      await unpaid(org, wf, -0.2);
      await runCycle();
      const again = await openIncident(wf);
      expect(again?.id).toBe(first?.id);
      expect(again?.openedBy).toBe("refused");
      const recoveries = (await deliveriesOf(org.orgId)).filter(
        (d) => d.kind === "recovery"
      );
      expect(recoveries.every((d) => d.state === "skipped")).toBe(true);
      expect(await sentEmails(org, "alert")).toHaveLength(1);
    });

    it("refusals during an org pause open nothing until the pause ends", async () => {
      const org = await countingOrg("refusedpause", { pausedUntil: at(60) });
      const wf = await makeWorkflow(org, "Refused paused", "Webhook");
      await unpaid(org, wf, -3);
      await unpaid(org, wf, -2);
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
    });

    /** at() moves with the clock: times a few seconds apart are the same minute mark. */
    const expectNear = (actual: Date | undefined, expected: Date): void => {
      expect(
        Math.abs((actual?.getTime() ?? 0) - expected.getTime())
      ).toBeLessThan(5000);
    };

    /** One hourly refused row as recordRefusedRun writes it (lib/workflow/refused-runs.ts). */
    const refusalBucket = async (
      org: Org,
      wf: string,
      fields: {
        firstAt: number;
        lastAt: number;
        refusals: number;
        error?: string;
      }
    ): Promise<string> => {
      const id = nextId("run_");
      await db.insert(workflowExecutions).values({
        id,
        workflowId: wf,
        userId: org.userId,
        organizationId: org.orgId,
        status: "skipped",
        billable: false,
        error: fields.error ?? EXECUTION_LIMIT_REFUSAL,
        errorCategory: "billing",
        errorType: "user",
        triggerSource: "webhook",
        output: { refusals: fields.refusals },
        dispatchKey: `refused:${wf}:execution_limit:${id}`,
        startedAt: at(fields.firstAt),
        completedAt: at(fields.lastAt),
      });
      return id;
    };

    /** Another refusal in the same hour: what recordRefusedRun's conflict update does. */
    const refuseAgain = async (runId: string, minutes: number) => {
      await db
        .update(workflowExecutions)
        .set({
          completedAt: at(minutes),
          output: sql`jsonb_build_object('refusals', coalesce((${workflowExecutions.output}->>'refusals')::int, 1) + 1)`,
        })
        .where(eq(workflowExecutions.id, runId));
      await db
        .insert(workflowFailureAlertQueue)
        .values({
          workflowId: (await workflowOfRun(runId)) ?? "",
          dueAt: new Date(),
        })
        .onConflictDoUpdate({
          target: workflowFailureAlertQueue.workflowId,
          set: { dueAt: new Date() },
        });
    };

    const workflowOfRun = async (
      runId: string
    ): Promise<string | undefined> => {
      const [row] = await db
        .select({ workflowId: workflowExecutions.workflowId })
        .from(workflowExecutions)
        .where(eq(workflowExecutions.id, runId));
      return row?.workflowId;
    };

    it("one hourly row holding two refusals opens a refused incident; one holding one does not", async () => {
      const org = await countingOrg("bucketpair");
      const wf = await makeWorkflow(org, "Bucket pair", "Webhook");
      const run = await refusalBucket(org, wf, {
        firstAt: -20,
        lastAt: -20,
        refusals: 1,
      });
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
      await refuseAgain(run, -5);
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.openedBy).toBe("refused");
      expectNear(incident?.firstFailedAt, at(-20));
      // Refused at = the row's newest refusal.
      expectNear(incident?.lastFailedAt, at(-5));
    });

    it("an accepted run older than the newest refusal in the hour does not close it", async () => {
      const org = await countingOrg("bucketlate");
      const wf = await makeWorkflow(org, "Bucket late", "Webhook");
      const run = await refusalBucket(org, wf, {
        firstAt: -40,
        lastAt: -30,
        refusals: 2,
      });
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.openedBy).toBe("refused");
      await addRun(org, wf, "success", { at: at(-10), source: "webhook" });
      // Refused again after that run, in the same hourly row.
      await refuseAgain(run, -2);
      await runCycle();
      expect((await openIncident(wf))?.id).toBe(incident?.id);
      expectNear((await openIncident(wf))?.lastFailedAt, at(-2));
      await addRun(org, wf, "success", { at: at(-1), source: "webhook" });
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
      expect((await incidentById(incident?.id))?.resolvedReason).toBe("ran");
    });

    it("one refusal after the close, inside the hold, reopens it and withdraws the recovery", async () => {
      const org = await countingOrg("bucketflap");
      const wf = await makeWorkflow(org, "Bucket flap", "Webhook");
      const run = await refusalBucket(org, wf, {
        firstAt: -40,
        lastAt: -30,
        refusals: 2,
      });
      await runCycle();
      const first = await openIncident(wf);
      await addRun(org, wf, "success", { at: at(-10), source: "webhook" });
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
      await refuseAgain(run, -1);
      await runCycle();
      expect((await openIncident(wf))?.id).toBe(first?.id);
      const recoveries = (await deliveriesOf(org.orgId)).filter(
        (d) => d.kind === "recovery"
      );
      expect(recoveries.every((d) => d.state === "skipped")).toBe(true);
    });

    it("an hourly row split by an accepted run counts only the refusal after it", async () => {
      const org = await countingOrg("bucketsplit");
      const wf = await makeWorkflow(org, "Bucket split", "Webhook");
      const run = await refusalBucket(org, wf, {
        firstAt: -40,
        lastAt: -40,
        refusals: 1,
      });
      await addRun(org, wf, "success", { at: at(-25), source: "webhook" });
      await refuseAgain(run, -5);
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
      await endRecoveryHold(org.orgId);
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
    });

    it("40 webhook workflows at the run limit each get one alert and one page, then their own recovery", async () => {
      const org = await countingOrg("runlimit40");
      const channel = await makeChannel(org, "pagerduty", "always", "live");
      const ids: string[] = [];
      for (let i = 0; i < 40; i++) {
        const wf = await makeWorkflow(org, `Limited ${i}`, "Webhook");
        await refusalBucket(org, wf, { firstAt: -20, lastAt: -5, refusals: 3 });
        ids.push(wf);
      }
      await runCycle();
      const open = await db
        .select()
        .from(workflowFailureIncidents)
        .where(
          and(
            eq(workflowFailureIncidents.organizationId, org.orgId),
            isNull(workflowFailureIncidents.resolvedAt)
          )
        );
      expect(open).toHaveLength(40);
      const alertsOf = async () =>
        (await deliveriesOf(org.orgId)).filter((d) => d.kind === "alert");
      const alerts = await alertsOf();
      // Never in a grouped message: every alert row belongs to one incident.
      expect(alerts.every((d) => d.incidentId !== null)).toBe(true);
      for (const incident of open) {
        const own = alerts.filter((d) => d.incidentId === incident.id);
        expect(own.filter((d) => d.channel === "email")).toHaveLength(1);
        const pages = own.filter((d) => d.channelId === channel.id);
        expect(pages).toHaveLength(1);
        expect(pages[0]?.state, pages[0]?.lastError ?? "").toBe("delivered");
      }
      expect(alerts).toHaveLength(80);
      const mails = mailsTo(org).filter((m) =>
        m.subject.includes("is not running")
      );
      expect(mails).toHaveLength(40);
      expect(mails[0]?.text).toContain(
        "Raise the plan's run limit under Plans"
      );
      expect(
        mailsTo(org).some((m) =>
          m.subject.includes("workflows are not running")
        )
      ).toBe(false);
      // All queued: nothing is re-queued as lost.
      await db
        .update(workflowFailureIncidents)
        .set({ openedAt: at(-10) })
        .where(eq(workflowFailureIncidents.organizationId, org.orgId));
      await runCycle();
      expect(await alertsOf()).toHaveLength(80);

      // Accepted again: each recovers and resolves its own page.
      for (const wf of ids) {
        await addRun(org, wf, "success", { at: at(-1), source: "webhook" });
      }
      await runCycle();
      await endRecoveryHold(org.orgId);
      await runCycle();
      const recoveries = (await deliveriesOf(org.orgId)).filter(
        (d) => d.kind === "recovery" && d.state !== "skipped"
      );
      for (const incident of open) {
        const own = recoveries.filter((d) => d.incidentId === incident.id);
        expect(own.filter((d) => d.channel === "email")).toHaveLength(1);
        const resolves = own.filter((d) => d.channelId === channel.id);
        expect(resolves).toHaveLength(1);
        expect(resolves[0]?.state, resolves[0]?.lastError ?? "").toBe(
          "delivered"
        );
      }
      expect(recoveries).toHaveLength(80);
      expect((await incidentById(open[0]?.id))?.resolvedReason).toBe("ran");
    });

    it("stops reminding a refused incident once nothing was refused for a day, without a recovery", async () => {
      const org = await countingOrg("refusedquiet");
      const wf = await makeWorkflow(org, "Refused quiet", "Webhook");
      await refusalBucket(org, wf, { firstAt: -40, lastAt: -30, refusals: 2 });
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.openedBy).toBe("refused");
      const { queueReminders, emptyStats } = await import(
        "@/lib/notifications/failure-alerts/evaluator"
      );
      await db
        .update(workflowFailureIncidents)
        .set({ lastNotifiedAt: at(-25 * 60), lastFailedAt: at(-23 * 60) })
        .where(eq(workflowFailureIncidents.id, incident?.id ?? ""));
      const stats = emptyStats();
      await queueReminders(new Date(), stats);
      expect(stats.remindersQueued).toBe(1);
      await db
        .update(workflowFailureIncidents)
        .set({ lastNotifiedAt: at(-25 * 60), lastFailedAt: at(-25 * 60) })
        .where(eq(workflowFailureIncidents.id, incident?.id ?? ""));
      const later = emptyStats();
      await queueReminders(new Date(), later);
      expect(later.remindersQueued).toBe(0);
      expect((await openIncident(wf))?.id).toBe(incident?.id);
      expect(
        (await deliveriesOf(org.orgId)).filter((d) => d.kind === "recovery")
      ).toHaveLength(0);
    });

    it("a refused schedule gets one not-running incident, never a refused one too", async () => {
      const org = await countingOrg("refusedsched");
      const wf = await makeWorkflow(org, "Refused schedule");
      await addSchedule(wf);
      await refusedRun(org, wf, -3);
      await refusedRun(org, wf, -2);
      await runCycle();
      await runCycle();
      const all = await db
        .select({ openedBy: workflowFailureIncidents.openedBy })
        .from(workflowFailureIncidents)
        .where(eq(workflowFailureIncidents.workflowId, wf));
      expect(all.map((row) => row.openedBy)).toEqual(["missed"]);
    });

    const notLanded = async (
      org: Org,
      wf: string,
      count: number,
      from: number
    ): Promise<void> => {
      for (let i = 0; i < count; i++) {
        await addRun(org, wf, "not_landed", { at: at(from + i * 0.5) });
      }
    };

    it("bundles not landing: N not landed runs in a row open their own alert, more keep counting, a success resolves it", async () => {
      const org = await countingOrg("notlanding");
      const wf = await makeWorkflow(org, "Bundles missing");
      await addRun(org, wf, "success", { at: at(-20) });
      await notLanded(org, wf, 2, -10);
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();

      await notLanded(org, wf, 1, -5);
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident).toMatchObject({
        openedBy: "not_landing",
        failureCount: 3,
      });
      const alert = mailsAbout(org, "Bundles missing").at(-1);
      expect(alert?.subject).toContain(
        "bundles have not landed in the last 3 runs"
      );
      expect(alert?.text).toContain(
        "A higher tip (Priority Fee or the tip increase) or more builders can help."
      );

      await notLanded(org, wf, 1, -3);
      const before = mailsTo(org).length;
      await runCycle();
      expect(mailsTo(org)).toHaveLength(before);
      expect((await openIncident(wf))?.failureCount).toBe(4);

      await addRun(org, wf, "success", { at: at(-1) });
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
      expect((await incidentById(incident?.id))?.resolvedReason).toBe(
        "success"
      );
      // That success sent no bundle: the recovery does not say bundles land again.
      const recovery = (await deliveriesOf(org.orgId)).find(
        (d) => d.kind === "recovery"
      );
      expect(recovery).toBeDefined();
      expect(recovery?.context?.bundleLanded).toBeUndefined();
    });

    const runsOldestFirst = async (wf: string): Promise<string[]> =>
      (
        await db
          .select({ id: workflowExecutions.id })
          .from(workflowExecutions)
          .where(eq(workflowExecutions.workflowId, wf))
          .orderBy(workflowExecutions.startedAt)
      ).map((row) => row.id);

    const resettle = async (id: string | undefined): Promise<void> => {
      await db
        .update(workflowExecutions)
        .set({ status: "success", error: null })
        .where(eq(workflowExecutions.id, id ?? ""));
    };

    it("bundles not landing: a late landing of an older run keeps it open; of the newest run, resolves it", async () => {
      const org = await countingOrg("notlandinglate");
      const wf = await makeWorkflow(org, "Bundles late");
      await notLanded(org, wf, 3, -10);
      await runCycle();
      const incident = await openIncident(wf);
      expect(incident?.openedBy).toBe("not_landing");
      const ids = await runsOldestFirst(wf);
      // The oldest is mined later; the newer two still missed.
      await resettle(ids[0]);
      await runCycle();
      expect((await openIncident(wf))?.id).toBe(incident?.id);
      // The newest is mined later too (4a's re-settle): bundles land again.
      await resettle(ids.at(-1));
      // Its own hash was mined, though a later run sent at the nonce since.
      const mined = `0x${"cd".repeat(32)}`;
      await db.insert(pendingTransactions).values({
        walletAddress: nextId("wallet_"),
        chainId: 1,
        nonce: 7,
        txHash: mined,
        executionId: nextId("later_run_"),
        workflowId: wf,
        status: "confirmed",
        lastTargetBlock: 100,
        bundleRuns: [
          { executionId: ids.at(-1) ?? "", hashes: [mined], signedAt: 1 },
        ],
      });
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
      expect((await incidentById(incident?.id))?.resolvedReason).toBe(
        "success"
      );
      const recovery = (await deliveriesOf(org.orgId)).find(
        (d) => d.kind === "recovery"
      );
      expect(recovery?.context).toMatchObject({ bundleLanded: true });
    });

    it("bundles not landing again inside the hold continues the same incident and withdraws its recovery", async () => {
      const org = await countingOrg("notlandingflap");
      const wf = await makeWorkflow(org, "Bundles flapping");
      await notLanded(org, wf, 3, -20);
      await runCycle();
      const first = await openIncident(wf);
      expect(first?.openedBy).toBe("not_landing");

      await addRun(org, wf, "success", { at: at(-8) });
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();

      await notLanded(org, wf, 3, -5);
      await runCycle();
      const again = await openIncident(wf);
      expect(again?.id).toBe(first?.id);
      expect(again?.openedBy).toBe("not_landing");
      const recoveries = (await deliveriesOf(org.orgId)).filter(
        (d) => d.kind === "recovery"
      );
      expect(recoveries.every((d) => d.state === "skipped")).toBe(true);
      expect(await sentEmails(org, "alert")).toHaveLength(1);
      expect(await sentEmails(org, "recovery")).toHaveLength(0);
    });

    it("one bundle not landing after the close, inside the hold, reopens it and withdraws the recovery", async () => {
      const org = await countingOrg("notlandingone");
      const wf = await makeWorkflow(org, "Bundles landing now and then");
      await notLanded(org, wf, 3, -20);
      await runCycle();
      const first = await openIncident(wf);
      expect(first?.openedBy).toBe("not_landing");

      await addRun(org, wf, "success", { at: at(-8) });
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();

      // One miss, under the threshold: only the hold reopens the incident.
      await notLanded(org, wf, 1, -5);
      await runCycle();
      const again = await openIncident(wf);
      expect(again?.id).toBe(first?.id);
      const recoveries = (await deliveriesOf(org.orgId)).filter(
        (d) => d.kind === "recovery"
      );
      expect(recoveries.every((d) => d.state === "skipped")).toBe(true);
      expect(await sentEmails(org, "alert")).toHaveLength(1);
      expect(await sentEmails(org, "recovery")).toHaveLength(0);
    });

    it("bundles not landing: no extra read and no alert where bundles are off", async () => {
      const org = await countingOrg("notlandingoff");
      const wf = await makeWorkflow(org, "Bundles off");
      setEnv("BUNDLE_SEND_ROLLOUT", "off");
      try {
        await notLanded(org, wf, 3, -10);
        await runCycle();
        expect(await openIncident(wf)).toBeUndefined();
      } finally {
        setEnv("BUNDLE_SEND_ROLLOUT", "all");
      }
    });

    it("bundles not landing never counts toward or resets the failure streak: errors around it still open a failure alert", async () => {
      const org = await countingOrg("notlandingerrors");
      const wf = await makeWorkflow(org, "Bundles and errors");
      await addFailures(org, wf, 2, -20);
      await notLanded(org, wf, 3, -10);
      await runCycle();
      const notLanding = await openIncident(wf);
      expect(notLanding?.openedBy).toBe("not_landing");

      // A failure ends the not-landing alert; with the two before it, the failure alert opens.
      await addRun(org, wf, "error", { at: at(-1) });
      await runCycle();
      expect((await incidentById(notLanding?.id))?.resolvedReason).toBe("ran");
      expect(await openIncident(wf)).toMatchObject({
        openedBy: "count",
        failureCount: 3,
      });
    });

    it("failures under a newer miss still alert: E, E, E, NL ending in one cycle hands over to a failure alert that turns it off", async () => {
      const org = await countingOrg("notlandingtakeover");
      const wf = await makeWorkflow(org, "Bundles then errors");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: org.orgId,
        disableWorkflow: true,
      });
      await notLanded(org, wf, 3, -20);
      await runCycle();
      const notLanding = await openIncident(wf);
      expect(notLanding?.openedBy).toBe("not_landing");

      // Several runs end before the next evaluation; the newest is a miss again.
      await addFailures(org, wf, 3, -10);
      await notLanded(org, wf, 1, -2);
      await runCycle();
      const failing = await openIncident(wf);
      expect(failing).toMatchObject({ openedBy: "count", failureCount: 3 });
      expect(failing?.workflowDisabledAt).not.toBeNull();
      expect(await isEnabled(wf)).toBe(false);
      expect((await incidentById(notLanding?.id))?.resolvedReason).toBe("ran");
      const ofFailing = (await deliveriesOf(org.orgId)).filter(
        (d) => d.incidentId === failing?.id
      );
      expect(
        ofFailing.some((d) => d.kind === "alert" && d.state === "delivered")
      ).toBe(true);
      // The failure alert says it all: no recovery for the miss.
      expect(await sentEmails(org, "recovery")).toHaveLength(0);
    });

    it("failures under a newer miss still alert when each cycle sees one error and one miss", async () => {
      const org = await countingOrg("notlandingpairs");
      const wf = await makeWorkflow(org, "Errors under misses");
      await notLanded(org, wf, 3, -30);
      await runCycle();
      const notLanding = await openIncident(wf);
      expect(notLanding?.openedBy).toBe("not_landing");
      for (const minute of [-20, -15]) {
        await addRun(org, wf, "error", { at: at(minute) });
        await notLanded(org, wf, 1, minute + 1);
        await runCycle();
        expect((await openIncident(wf))?.id).toBe(notLanding?.id);
      }
      await addRun(org, wf, "error", { at: at(-10) });
      await notLanded(org, wf, 1, -9);
      await runCycle();
      expect(await openIncident(wf)).toMatchObject({
        openedBy: "count",
        failureCount: 3,
      });
      expect(await sentEmails(org, "alert")).toHaveLength(2);
    });

    it("bundles not landing closed by a failed run is held too: NL, NL, NL, E, S repeating keeps one incident and sends no recovery", async () => {
      const org = await countingOrg("notlandingheld");
      const wf = await makeWorkflow(org, "Bundles failing between misses");
      let first: string | undefined;
      for (const start of [-40, -20]) {
        await notLanded(org, wf, 3, start);
        await runCycle();
        const incident = await openIncident(wf);
        expect(incident?.openedBy).toBe("not_landing");
        first ??= incident?.id;
        expect(incident?.id).toBe(first);
        await addRun(org, wf, "error", { at: at(start + 5) });
        await runCycle();
        expect(await openIncident(wf)).toBeUndefined();
        expect((await incidentById(first))?.resolvedReason).toBe("ran");
        await addRun(org, wf, "success", { at: at(start + 6) });
        await runCycle();
      }
      const all = await db
        .select({ id: workflowFailureIncidents.id })
        .from(workflowFailureIncidents)
        .where(eq(workflowFailureIncidents.workflowId, wf));
      expect(all).toHaveLength(1);
      expect(await sentEmails(org, "alert")).toHaveLength(1);
      expect(await sentEmails(org, "recovery")).toHaveLength(0);
    });

    const incidentsOf = async (wf: string) =>
      await db
        .select({
          id: workflowFailureIncidents.id,
          openedBy: workflowFailureIncidents.openedBy,
        })
        .from(workflowFailureIncidents)
        .where(eq(workflowFailureIncidents.workflowId, wf));

    it("a takeover inside a failure incident's hold continues that incident: its recovery is withdrawn, no second failure alert", async () => {
      const org = await countingOrg("takeoverhold");
      const wf = await makeWorkflow(org, "Failing, missing, failing");
      await addFailures(org, wf, 3, -40);
      await runCycle();
      const failing = await openIncident(wf);
      expect(failing?.openedBy).toBe("count");
      await addRun(org, wf, "success", { at: at(-35) });
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
      await notLanded(org, wf, 3, -30);
      await runCycle();
      expect((await openIncident(wf))?.openedBy).toBe("not_landing");
      await addFailures(org, wf, 3, -20);
      await notLanded(org, wf, 1, -10);
      await runCycle();
      // The held failure incident continues: same id, its recovery withdrawn.
      expect((await openIncident(wf))?.id).toBe(failing?.id);
      const ofFailing = (await deliveriesOf(org.orgId)).filter(
        (d) => d.incidentId === failing?.id
      );
      expect(
        ofFailing.filter((d) => d.kind === "alert" && d.channel === "email")
      ).toHaveLength(1);
      expect(
        ofFailing
          .filter((d) => d.kind === "recovery")
          .every((d) => d.state === "skipped")
      ).toBe(true);
      expect((await incidentsOf(wf)).map((i) => i.openedBy).sort()).toEqual([
        "count",
        "not_landing",
      ]);
      expect(await sentEmails(org, "recovery")).toHaveLength(0);
    });

    it("alternating kinds do not flap: NL, NL, NL, E, E, E, S twice keeps one incident of each kind", async () => {
      const org = await countingOrg("alternating");
      const wf = await makeWorkflow(org, "Missing then failing");
      for (const start of [-60, -30]) {
        await notLanded(org, wf, 3, start);
        await runCycle();
        for (let i = 0; i < 3; i++) {
          await addRun(org, wf, "error", { at: at(start + 5 + i) });
          await runCycle();
        }
        expect((await openIncident(wf))?.openedBy).toBe("count");
        await addRun(org, wf, "success", { at: at(start + 10) });
        await runCycle();
        expect(await openIncident(wf)).toBeUndefined();
      }
      expect((await incidentsOf(wf)).map((i) => i.openedBy).sort()).toEqual([
        "count",
        "not_landing",
      ]);
      expect(await sentEmails(org, "alert")).toHaveLength(2);
      expect(await sentEmails(org, "recovery")).toHaveLength(0);
    });

    it("a failure incident continued in its hold also withdraws the 'failed instead' recovery; its PagerDuty warning still resolves", async () => {
      const org = await countingOrg("failedinsteadcontinue");
      await makeChannel(org, "pagerduty", "always", "live");
      const wf = await makeWorkflow(org, "Failing, missing, failing again");
      await addFailures(org, wf, 3, -60);
      await runCycle();
      const failing = await openIncident(wf);
      expect(failing?.openedBy).toBe("count");
      await addRun(org, wf, "success", { at: at(-55) });
      await runCycle();
      await notLanded(org, wf, 3, -50);
      await runCycle();
      const missing = await openIncident(wf);
      expect(missing?.openedBy).toBe("not_landing");
      await addRun(org, wf, "error", { at: at(-40) });
      await runCycle();
      expect((await incidentById(missing?.id))?.resolvedReason).toBe("ran");
      await addFailures(org, wf, 2, -35);
      await runCycle();
      // The held failure incident continues, and the miss alert's email recovery is withdrawn.
      expect((await openIncident(wf))?.id).toBe(failing?.id);
      await endRecoveryHold(org.orgId);
      await runCycle();
      expect(await sentEmails(org, "recovery")).toHaveLength(0);
      const resolves = callsTo("events.pagerduty.com/v2/enqueue")
        .map(
          (c) =>
            JSON.parse(c.body) as { event_action: string; dedup_key: string }
        )
        .filter(
          (e) =>
            e.event_action === "resolve" &&
            e.dedup_key === `kh-fa-${missing?.id}`
        );
      expect(resolves).toHaveLength(1);
    });

    it("a failure alert withdraws the held 'failed instead' recovery of the miss alert a failed run closed", async () => {
      const org = await countingOrg("failedinstead");
      const wf = await makeWorkflow(org, "Missing then failing for good");
      await notLanded(org, wf, 3, -30);
      await runCycle();
      const missing = await openIncident(wf);
      expect(missing?.openedBy).toBe("not_landing");
      await addRun(org, wf, "error", { at: at(-20) });
      await runCycle();
      expect((await incidentById(missing?.id))?.resolvedReason).toBe("ran");
      await addFailures(org, wf, 2, -15);
      await runCycle();
      expect((await openIncident(wf))?.openedBy).toBe("count");
      const recoveries = (await deliveriesOf(org.orgId)).filter(
        (d) => d.incidentId === missing?.id && d.kind === "recovery"
      );
      expect(recoveries.length).toBeGreaterThan(0);
      expect(recoveries.every((d) => d.state === "skipped")).toBe(true);
      await endRecoveryHold(org.orgId);
      await runCycle();
      expect(await sentEmails(org, "recovery")).toHaveLength(0);
    });

    it("busy runs the skip_if_running switch let through never alert or turn the workflow off, billed or free, and take no window slot", async () => {
      const busyRun = async (
        org: Org,
        wf: string,
        minute: number,
        options: { free: boolean; marked?: boolean }
      ): Promise<void> => {
        const startedAt = at(minute);
        await db.insert(workflowExecutions).values({
          id: nextId("run_"),
          workflowId: wf,
          userId: org.userId,
          organizationId: org.orgId,
          status: "error",
          triggerSource: "block",
          startedAt,
          completedAt: new Date(startedAt.getTime() + 1000),
          error:
            "Wallet is busy: a run of this workflow already waits to send from 0xabc on chain 1 while a bundle step holds it, so nothing was sent.",
          errorType: "user",
          errorCategory: "configuration",
          skipSwitchOff: options.marked ?? true,
          billable: !options.free,
        });
      };
      const org = await countingOrg("switchoffbusy");
      const wf = await makeWorkflow(org, "Busy while the switch is off");
      await db.insert(workflowFailureAlertOverrides).values({
        workflowId: wf,
        organizationId: org.orgId,
        disableWorkflow: true,
      });
      // Free ones, and billed ones (a Condition and a Discord message ran first): none counts.
      for (let i = 0; i < 5; i++) {
        await busyRun(org, wf, -20 + i, { free: i % 2 === 0 });
      }
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
      expect(await isEnabled(wf)).toBe(true);
      // A marked failure with no error text is no busy refusal: it counts (SQL and JS agree).
      const blank = await makeWorkflow(org, "Marked, no error text");
      for (let i = 0; i < 3; i++) {
        const startedAt = at(-20 + i);
        await db.insert(workflowExecutions).values({
          id: nextId("run_"),
          workflowId: blank,
          userId: org.userId,
          organizationId: org.orgId,
          status: "error",
          triggerSource: "block",
          startedAt,
          completedAt: new Date(startedAt.getTime() + 1000),
          error: null,
          skipSwitchOff: true,
        });
      }
      await runCycle();
      expect((await openIncident(blank))?.openedBy).toBe("count");
      // Unmarked, the same refusal is a failure.
      const unmarked = await makeWorkflow(org, "Busy, switch on");
      for (let i = 0; i < 3; i++) {
        await busyRun(org, unmarked, -20 + i, { free: false, marked: false });
      }
      await runCycle();
      expect((await openIncident(unmarked))?.openedBy).toBe("count");
      // Three real failures under 60 newer busy runs still alert: the busy ones fill no window slot.
      const buried = await makeWorkflow(org, "Failures under busy runs");
      await addFailures(org, buried, 3, -100);
      for (let i = 0; i < 60; i++) {
        await busyRun(org, buried, -90 + i, { free: false });
      }
      await runCycle();
      expect((await openIncident(buried))?.openedBy).toBe("count");
    });

    const failRun = async (
      org: Org,
      wf: string,
      minute: number,
      error: string
    ): Promise<void> => {
      const startedAt = at(minute);
      await db.insert(workflowExecutions).values({
        id: nextId("run_"),
        workflowId: wf,
        userId: org.userId,
        organizationId: org.orgId,
        status: "error",
        triggerSource: "schedule",
        startedAt,
        completedAt: new Date(startedAt.getTime() + 1000),
        error,
      });
    };

    it("the takeover follows the time rule: two failures past the time limit under a newer miss open a time incident", async () => {
      const org = await countingOrg("takeovertime", { timeLimitMinutes: 60 });
      const wf = await makeWorkflow(org, "Slow failures under misses");
      await notLanded(org, wf, 3, -200);
      await runCycle();
      const missing = await openIncident(wf);
      expect(missing?.openedBy).toBe("not_landing");
      await addRun(org, wf, "error", { at: at(-150) });
      await addRun(org, wf, "error", { at: at(-140) });
      await notLanded(org, wf, 1, -130);
      await runCycle();
      expect((await openIncident(wf))?.openedBy).toBe("time");
      expect((await incidentById(missing?.id))?.resolvedReason).toBe("ran");
    });

    it("the takeover follows the out-of-funds rule", async () => {
      const org = await countingOrg("takeoverfunds");
      const wf = await makeWorkflow(org, "Out of funds under misses");
      await notLanded(org, wf, 3, -30);
      await runCycle();
      expect((await openIncident(wf))?.openedBy).toBe("not_landing");
      for (const minute of [-20, -15]) {
        await failRun(
          org,
          wf,
          minute,
          "Insufficient ETH balance: the wallet holds 0.001 ETH and this run needs 0.01 ETH"
        );
      }
      await notLanded(org, wf, 1, -10);
      await runCycle();
      expect((await openIncident(wf))?.openedBy).toBe("funding");
    });

    it("an org or workflow pause holds the takeover: the miss alert stays open, no failure alert, until it ends", async () => {
      for (const scope of ["org", "workflow"] as const) {
        const org = await countingOrg(`takeoverpause${scope}`);
        const wf = await makeWorkflow(org, `Paused takeover ${scope}`);
        await notLanded(org, wf, 3, -40);
        await runCycle();
        const missing = await openIncident(wf);
        expect(missing?.openedBy).toBe("not_landing");
        if (scope === "org") {
          await db
            .update(orgFailureAlertSettings)
            .set({ pausedUntil: at(60) })
            .where(eq(orgFailureAlertSettings.organizationId, org.orgId));
        } else {
          await db.insert(workflowFailureAlertOverrides).values({
            workflowId: wf,
            organizationId: org.orgId,
            pausedUntil: at(60),
          });
        }
        await addFailures(org, wf, 3, -20);
        await notLanded(org, wf, 1, -10);
        await runCycle();
        expect((await openIncident(wf))?.id, scope).toBe(missing?.id);
        expect(await sentEmails(org, "alert"), scope).toHaveLength(1);
        // The pause ends: the next evaluation hands over to the failure alert.
        if (scope === "org") {
          await db
            .update(orgFailureAlertSettings)
            .set({ pausedUntil: at(-1) })
            .where(eq(orgFailureAlertSettings.organizationId, org.orgId));
        } else {
          await db
            .update(workflowFailureAlertOverrides)
            .set({ pausedUntil: at(-1) })
            .where(eq(workflowFailureAlertOverrides.workflowId, wf));
        }
        await notLanded(org, wf, 1, -5);
        await runCycle();
        expect((await openIncident(wf))?.openedBy, scope).toBe("count");
      }
    });

    it("bundles not landing: a person's not landed runs do not count", async () => {
      const org = await countingOrg("notlandingmanual");
      const wf = await makeWorkflow(org, "Bundles by hand");
      for (let i = 0; i < 3; i++) {
        await addRun(org, wf, "not_landed", {
          at: at(-10 + i),
          source: "manual",
          credential: "session",
        });
      }
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
    });
  });
  describe("pause safeguards", { timeout: SUITE_TIMEOUT }, () => {
    async function person(
      org: Org,
      role: "admin" | "member",
      label: string
    ): Promise<{ id: string; email: string }> {
      const id = nextId(`user_${label}_`);
      const email = `${label}-${RUN}@failure-alerts.test`;
      await db.insert(users).values({
        id,
        name: label,
        email,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await db.insert(member).values({
        id: nextId("member_"),
        organizationId: org.orgId,
        userId: id,
        role,
        createdAt: new Date(),
      });
      return { id, email };
    }
    async function version(wf: string): Promise<number> {
      const [row] = await db
        .select({ version: workflowFailureAlertOverrides.version })
        .from(workflowFailureAlertOverrides)
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      return row?.version ?? 0;
    }
    async function save(
      org: Org,
      wf: string,
      body: Record<string, unknown>,
      userId = org.userId
    ) {
      return await workflowSettings.saveWorkflowOverride({
        workflowId: wf,
        organizationId: org.orgId,
        userId,
        body: { ...body, version: await version(wf) },
      });
    }
    async function notices(orgId: string, kind: string) {
      return (await deliveriesOf(orgId)).filter((d) => d.kind === kind);
    }
    const inHours = (hours: number): string =>
      new Date(Date.now() + hours * 3_600_000).toISOString();

    it("caps a pause at 7 days and asks why", async () => {
      const org = await makeOrg("wfpausecap");
      const wf = await makeWorkflow(org, "Pause cap");
      const tooLong = await settingsError(() =>
        save(org, wf, { pausedUntil: inHours(8 * 24), pauseReason: "Upgrade" })
      );
      expect(tooLong.message).toBe("A pause lasts at most 7 days.");
      // A browser clock a little ahead: "7 days" is trimmed to the cap, not refused.
      const skewed = new Date(Date.now() + 7 * 24 * 3_600_000 + 60_000);
      await save(org, wf, {
        pausedUntil: skewed.toISOString(),
        pauseReason: "Clock ahead",
      });
      const [trimmed] = await db
        .select()
        .from(workflowFailureAlertOverrides)
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      expect(trimmed?.pausedUntil?.getTime()).toBeLessThan(skewed.getTime());
      await save(org, wf, {});
      const noReason = await settingsError(() =>
        save(org, wf, { pausedUntil: inHours(24) })
      );
      expect(noReason.message).toBe(workflowSettings.PAUSE_REASON_REQUIRED);
      const shortReason = await settingsError(() =>
        save(org, wf, { pausedUntil: inHours(24), pauseReason: "ab" })
      );
      expect(shortReason.status).toBe(400);
      // "Until it works" ends after 7 days at most.
      await save(org, wf, { pauseUntilSuccess: true, pauseReason: "Upgrade" });
      const [row] = await db
        .select()
        .from(workflowFailureAlertOverrides)
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      expect(row?.pausedUntil?.getTime()).toBeLessThanOrEqual(
        Date.now() + 7 * 24 * 3_600_000 + 1000
      );
    });

    it("announces a pause to the people it silences and every owner, keeps who and why on other edits, and re-announces a change", async () => {
      const org = await makeOrg("wfpauseannounce");
      const admin = await person(org, "admin", "wfpauseadmin");
      // The org's alerts go to the admin only; the owner hears as an owner.
      await settings.saveOrgSettings(
        org.orgId,
        await settings.parseOrgSettings(
          { threshold: 3, recipientUserIds: [admin.id], version: 0 },
          org.orgId
        ),
        org.userId
      );
      const wf = await makeWorkflow(org, "Announced pause");
      const until = inHours(24);
      const first = await save(
        org,
        wf,
        { pausedUntil: until, pauseReason: "RPC migration" },
        admin.id
      );
      expect(first.pauseChange).toBe("paused");
      const paused = await notices(org.orgId, "workflow_alerts_paused");
      expect(paused.map((d) => d.recipient).sort()).toEqual(
        [admin.email, org.email].sort()
      );
      expect(paused[0]?.context).toMatchObject({
        reason: "RPC migration",
        byUserId: admin.id,
        byAccount: admin.email,
        workflowId: wf,
      });

      // A threshold edit by the owner sends the pause back unchanged: nothing new is told.
      const edit = await save(org, wf, { threshold: 4, pausedUntil: until });
      expect(edit.pauseChange).toBeNull();
      const [kept] = await db
        .select()
        .from(workflowFailureAlertOverrides)
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      expect(kept?.pausedByUserId).toBe(admin.id);
      expect(kept?.pauseReason).toBe("RPC migration");
      expect(await notices(org.orgId, "workflow_alerts_paused")).toHaveLength(
        2
      );

      // Extending is a change: told again.
      const extended = await save(org, wf, {
        threshold: 4,
        pausedUntil: inHours(48),
        pauseReason: "Still migrating",
      });
      expect(extended.pauseChange).toBe("changed");
      const after = await notices(org.orgId, "workflow_alerts_paused");
      expect(after).toHaveLength(4);
      expect(after.some((d) => d.context?.changed === true)).toBe(true);

      const view = await settings.loadOrgSettingsView(org.orgId, org.userId);
      expect(view.alertsPausedWorkflows).toEqual([
        expect.objectContaining({
          id: wf,
          by: "wfpauseannounce owner",
          byAccount: org.email,
          reason: "Still migrating",
          failing: false,
          failedRuns: 0,
        }),
      ]);

      // Resume: told, and the workflow leaves the paused list.
      const resumed = await save(org, wf, { threshold: 4 });
      expect(resumed.pauseChange).toBe("resumed");
      expect(await notices(org.orgId, "workflow_alerts_resumed")).toHaveLength(
        2
      );
      const cleared = await settings.loadOrgSettingsView(org.orgId, org.userId);
      expect(cleared.alertsPausedWorkflows).toEqual([]);
    });

    it("ends an expired pause exactly once, counts what it hid, and alerts at once when still failing", async () => {
      const org = await makeOrg("wfpauseexpire");
      const wf = await makeWorkflow(org, "Expiring pause");
      await save(org, wf, {
        pausedUntil: inHours(1),
        pauseReason: "Maintenance",
      });
      await db
        .update(workflowFailureAlertOverrides)
        .set({ pausedAt: at(-8) })
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      // Inside the org's counting window, so they would have alerted.
      await addFailures(org, wf, 4, -6);
      await runCycle();
      expect(await openIncident(wf)).toBeUndefined();
      const paused = await settings.loadOrgSettingsView(org.orgId, org.userId);
      expect(paused.alertsPausedWorkflows[0]).toMatchObject({
        failing: true,
        failedRuns: 4,
      });

      await db
        .update(workflowFailureAlertOverrides)
        .set({ pausedUntil: at(-1) })
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      await runCycle();
      await runCycle();
      const ended = await notices(org.orgId, "workflow_alerts_pause_ended");
      expect(ended).toHaveLength(1);
      expect(ended[0]?.context).toMatchObject({
        ended: "expired",
        failedRuns: 4,
        failingNow: true,
        pausedBy: "wfpauseexpire owner",
        reason: "Maintenance",
      });
      expect(typeof ended[0]?.context?.until).toBe("string");
      expect(await openIncident(wf)).toBeDefined();
      expect((await notices(org.orgId, "alert")).length).toBeGreaterThan(0);
    });

    it("counts runs as the streak does when a pause ends, and ends a deleted workflow's pause without a notice", async () => {
      const org = await makeOrg("wfpausecount");
      // Counting the new kinds from 10 minutes ago, as a row the release stamped.
      await db.insert(orgFailureAlertSettings).values({
        organizationId: org.orgId,
        countingSince: at(-60),
        kindsCountedSince: at(-10),
      });
      const wf = await makeWorkflow(org, "Platform error last");
      await save(org, wf, { pausedUntil: inHours(1), pauseReason: "Upgrade" });
      await db
        .update(workflowFailureAlertOverrides)
        .set({ pausedAt: at(-30) })
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      await addFailures(org, wf, 3, -28);
      // From before the release that counts them: stepped over, as the streak does.
      await addRun(org, wf, "system_error", { at: at(-20) });
      await addRun(org, wf, "error", { at: at(-15), errorType: "system" });
      await db
        .update(workflowFailureAlertOverrides)
        .set({ pausedUntil: at(-1) })
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      await runCycle();
      const ended = await notices(org.orgId, "workflow_alerts_pause_ended");
      expect(ended).toHaveLength(1);
      expect(ended[0]?.context).toMatchObject({
        failedRuns: 3,
        failingNow: true,
      });

      // After the release, both count, as the streak counts them; with System off, only the unrecognised one.
      const counted = await makeOrg("wfpausekinds");
      await db.insert(orgFailureAlertSettings).values({
        organizationId: counted.orgId,
        countingSince: at(-60),
        kindsCountedSince: at(-60),
      });
      const both = await makeWorkflow(counted, "Kinds counted");
      const noSystem = await makeWorkflow(counted, "System off");
      for (const id of [both, noSystem]) {
        await save(counted, id, {
          pausedUntil: inHours(1),
          pauseReason: "Upgrade",
          ...(id === noSystem ? { countSystem: false } : {}),
        });
        await db
          .update(workflowFailureAlertOverrides)
          .set({ pausedAt: at(-8) })
          .where(eq(workflowFailureAlertOverrides.workflowId, id));
        await addFailures(counted, id, 3, -6);
        await addRun(counted, id, "error", { at: at(-2), errorType: "system" });
        await addRun(counted, id, "system_error", { at: at(-1) });
        await db
          .update(workflowFailureAlertOverrides)
          .set({ pausedUntil: at(-1) })
          .where(eq(workflowFailureAlertOverrides.workflowId, id));
      }
      await runCycle();
      const kindsEnded = await notices(
        counted.orgId,
        "workflow_alerts_pause_ended"
      );
      const failedRunsOf = (id: string): unknown =>
        kindsEnded.find((n) => JSON.stringify(n.context).includes(id))?.context;
      expect(kindsEnded).toHaveLength(2);
      expect(failedRunsOf(both)).toMatchObject({
        failedRuns: 5,
        failingNow: true,
      });
      expect(failedRunsOf(noSystem)).toMatchObject({
        failedRuns: 4,
        failingNow: true,
      });

      const gone = await makeOrg("wfpausegone");
      const deleted = await makeWorkflow(gone, "Deleted while paused");
      await save(gone, deleted, {
        pausedUntil: inHours(1),
        pauseReason: "Old",
      });
      await db
        .update(workflows)
        .set({ deletedAt: new Date() })
        .where(eq(workflows.id, deleted));
      await db
        .update(workflowFailureAlertOverrides)
        .set({ pausedUntil: at(-1) })
        .where(eq(workflowFailureAlertOverrides.workflowId, deleted));
      await runCycle();
      expect(
        await notices(gone.orgId, "workflow_alerts_pause_ended")
      ).toHaveLength(0);
      const [cleared] = await db
        .select()
        .from(workflowFailureAlertOverrides)
        .where(eq(workflowFailureAlertOverrides.workflowId, deleted));
      expect(cleared?.pausedUntil).toBeNull();
    });

    it("a pause ending on a workflow whose runs are refused does not say it works", async () => {
      const org = await makeOrg("wfpauserefused");
      const wf = await makeWorkflow(org, "Refused while paused");
      await save(org, wf, { pausedUntil: inHours(1), pauseReason: "Billing" });
      await db
        .update(workflowFailureAlertOverrides)
        .set({ pausedAt: at(-8) })
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      await addFailures(org, wf, 2, -6);
      const startedAt = at(-1);
      await db.insert(workflowExecutions).values({
        id: nextId("run_"),
        workflowId: wf,
        userId: org.userId,
        organizationId: org.orgId,
        status: "skipped",
        billable: false,
        error: EXECUTION_LIMIT_REFUSAL,
        errorCategory: "billing",
        errorType: "user",
        triggerSource: "schedule",
        startedAt,
        completedAt: startedAt,
      });
      await db
        .update(workflowFailureAlertOverrides)
        .set({ pausedUntil: at(-1) })
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      await runCycle();
      const ended = await notices(org.orgId, "workflow_alerts_pause_ended");
      expect(ended).toHaveLength(1);
      expect(ended[0]?.context).toMatchObject({ failingNow: true });
    });

    it("ends an until-it-works pause once when it works", async () => {
      const org = await makeOrg("wfpauseworks");
      const wf = await makeWorkflow(org, "Works again");
      await save(org, wf, {
        pauseUntilSuccess: true,
        pauseReason: "Flaky RPC",
      });
      // Started a little earlier, so the success below clearly comes after it.
      await db
        .update(workflowFailureAlertOverrides)
        .set({ pausedAt: at(-5) })
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      await addRun(org, wf, "success");
      await runCycle();
      await addRun(org, wf, "success");
      await runCycle();
      const ended = await notices(org.orgId, "workflow_alerts_pause_ended");
      expect(ended).toHaveLength(1);
      expect(ended[0]?.context).toMatchObject({
        ended: "worked",
        failingNow: false,
      });
      const view = await settings.loadOrgSettingsView(org.orgId, org.userId);
      expect(view.alertsPausedWorkflows).toEqual([]);
    });

    it("tells people taken off a list, and owners; adding people removes nobody", async () => {
      const org = await makeOrg("removed");
      const admin = await person(org, "admin", "removedadmin");
      const helper = await person(org, "member", "removedhelper");
      const wf = await makeWorkflow(org, "Own list");
      // From the org's list (the owner) to a longer one: nobody was removed.
      await save(org, wf, {
        recipientUserIds: [org.userId, admin.id, helper.id],
      });
      expect(await notices(org.orgId, "recipients_removed")).toHaveLength(0);
      await save(org, wf, { recipientUserIds: [org.userId, admin.id] });
      const removed = await notices(org.orgId, "recipients_removed");
      expect(removed.map((d) => d.recipient).sort()).toEqual(
        [helper.email, org.email].sort()
      );
      expect(removed[0]?.context).toMatchObject({
        removed: ["removedhelper"],
        workflowId: wf,
      });

      // The org's own list: same rule.
      await settings.saveOrgSettings(
        org.orgId,
        await settings.parseOrgSettings(
          {
            threshold: 3,
            recipientUserIds: [org.userId, admin.id],
            version: 0,
          },
          org.orgId
        ),
        org.userId
      );
      const [row] = await db
        .select({ version: orgFailureAlertSettings.version })
        .from(orgFailureAlertSettings)
        .where(eq(orgFailureAlertSettings.organizationId, org.orgId));
      await settings.saveOrgSettings(
        org.orgId,
        await settings.parseOrgSettings(
          {
            threshold: 3,
            recipientUserIds: [org.userId],
            version: row?.version ?? 0,
          },
          org.orgId
        ),
        org.userId
      );
      const orgRemoved = (
        await notices(org.orgId, "recipients_removed")
      ).filter((d) => d.context?.workflowId === undefined);
      expect(orgRemoved.map((d) => d.recipient).sort()).toEqual(
        [admin.email, org.email].sort()
      );
    });

    it("tells the owners when an admin narrows the default list to themselves, org-wide or on a workflow", async () => {
      const org = await makeOrg("narrowed");
      const admin = await person(org, "admin", "narrowadmin");
      await settings.saveOrgSettings(
        org.orgId,
        await settings.parseOrgSettings(
          { threshold: 3, recipientUserIds: [admin.id], version: 0 },
          org.orgId
        ),
        admin.id
      );
      const orgRemoved = await notices(org.orgId, "recipients_removed");
      expect(orgRemoved.map((d) => d.recipient)).toContain(org.email);
      expect(orgRemoved[0]?.context).toMatchObject({
        removed: ["narrowed owner"],
      });

      // A workflow following the org's list (owner + admin) gets its own list of one.
      const [row] = await db
        .select({ version: orgFailureAlertSettings.version })
        .from(orgFailureAlertSettings)
        .where(eq(orgFailureAlertSettings.organizationId, org.orgId));
      await settings.saveOrgSettings(
        org.orgId,
        await settings.parseOrgSettings(
          {
            threshold: 3,
            recipientUserIds: [org.userId, admin.id],
            version: row?.version ?? 0,
          },
          org.orgId
        ),
        org.userId
      );
      const wf = await makeWorkflow(org, "Narrowed workflow");
      await save(org, wf, { recipientUserIds: [admin.id] }, admin.id);
      const wfRemoved = (await notices(org.orgId, "recipients_removed")).filter(
        (d) => d.context?.workflowId === wf
      );
      expect(wfRemoved.map((d) => d.recipient)).toContain(org.email);
    });

    it("keeps an expired pause for the cycle to end and announce, whatever is saved meanwhile", async () => {
      const org = await makeOrg("wfpauseexpiredsave");
      const wf = await makeWorkflow(org, "Expired then saved");
      await save(org, wf, { pausedUntil: inHours(1), pauseReason: "Upgrade" });
      await db
        .update(workflowFailureAlertOverrides)
        .set({ pausedUntil: at(-1) })
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      const loaded = await workflowSettings.loadWorkflowForAlerts(wf);
      if (!loaded) {
        throw new Error("workflow not found");
      }
      const view = await workflowSettings.loadWorkflowAlertView(
        loaded,
        org.userId
      );
      // Shown as not paused, so saving the view back cannot re-pause.
      expect(view.override.pausedUntil).toBeNull();
      expect(view.override.pauseUntilSuccess).toBe(false);
      const edit = await save(org, wf, { threshold: 4 });
      expect(edit.pauseChange).toBeNull();
      await runCycle();
      expect(
        await notices(org.orgId, "workflow_alerts_pause_ended")
      ).toHaveLength(1);
    });

    it("sends a reminder at once when a pause ends on an incident still open from before it", async () => {
      const org = await makeOrg("wfpausereminder");
      const wf = await makeWorkflow(org, "Paused after its alert");
      await addRun(org, wf, "success", { at: at(-120) });
      await addFailures(org, wf, 3);
      await runCycle();
      expect(await openIncident(wf)).toBeDefined();
      await save(org, wf, { pausedUntil: inHours(1), pauseReason: "Looking" });
      await addFailures(org, wf, 2, -2);
      await runCycle();
      const before = (await notices(org.orgId, "reminder")).length;
      await db
        .update(workflowFailureAlertOverrides)
        .set({ pausedUntil: at(-1) })
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      await runCycle();
      await runCycle();
      expect((await notices(org.orgId, "reminder")).length).toBeGreaterThan(
        before
      );
    });

    it("ends an until-it-works pause only on a success after it began", async () => {
      const org = await makeOrg("wfpauseearly");
      const wf = await makeWorkflow(org, "Old success");
      await addRun(org, wf, "success", { at: at(-30) });
      await save(org, wf, { pauseUntilSuccess: true, pauseReason: "Watching" });
      // Started a little earlier, so the success below clearly comes after it.
      await db
        .update(workflowFailureAlertOverrides)
        .set({ pausedAt: at(-5) })
        .where(eq(workflowFailureAlertOverrides.workflowId, wf));
      await runCycle();
      expect(
        await notices(org.orgId, "workflow_alerts_pause_ended")
      ).toHaveLength(0);
      await addRun(org, wf, "success");
      await runCycle();
      expect(
        await notices(org.orgId, "workflow_alerts_pause_ended")
      ).toHaveLength(1);
    });

    it("refuses a seventh pause change in an hour, and announces a reason-only change", async () => {
      const org = await makeOrg("wfpauselimit");
      const wf = await makeWorkflow(org, "Toggled");
      const until = inHours(3);
      await save(org, wf, { pausedUntil: until, pauseReason: "First reason" });
      const reworded = await save(org, wf, {
        pausedUntil: until,
        pauseReason: "Second reason",
      });
      expect(reworded.pauseChange).toBe("changed");
      for (const i of [1, 2]) {
        await save(org, wf, {});
        await save(org, wf, { pausedUntil: until, pauseReason: `Again ${i}` });
      }
      const tooMany = await settingsError(() => save(org, wf, {}));
      expect(tooMany.status).toBe(429);
    });

    it("tells reachable admins when no owner can get email", async () => {
      const org = await makeOrg("walletowner");
      const adminA = await person(org, "admin", "walletadmina");
      const adminB = await person(org, "admin", "walletadminb");
      await db
        .update(users)
        .set({
          email: `0x${Array.from({ length: 40 }, () => Math.floor(Math.random() * 16).toString(16)).join("")}@wallet.keeperhub.com`,
        })
        .where(eq(users.id, org.userId));
      await settings.saveOrgSettings(
        org.orgId,
        await settings.parseOrgSettings(
          { threshold: 3, recipientUserIds: [adminA.id], version: 0 },
          org.orgId
        ),
        adminA.id
      );
      const wf = await makeWorkflow(org, "Quiet admin");
      await save(
        org,
        wf,
        { pausedUntil: inHours(2), pauseReason: "Mine" },
        adminA.id
      );
      const told = (await notices(org.orgId, "workflow_alerts_paused")).map(
        (d) => d.recipient
      );
      expect(told).toContain(adminB.email);
    });

    it("lists pause notices in Sent alerts and finds a workflow by id or its current name", async () => {
      const org = await makeOrg("wfilter");
      const wf = await makeWorkflow(org, "Old name");
      await addRun(org, wf, "success", { at: at(-120) });
      await addFailures(org, wf, 3);
      await runCycle();
      await save(org, wf, { pausedUntil: inHours(2), pauseReason: "Checking" });
      await db
        .update(workflows)
        .set({ name: wfName("Brand new name") })
        .where(eq(workflows.id, wf));
      const kinds = async (filter: Record<string, string>) =>
        (
          await settings.loadHistory(org.orgId, {
            page: 1,
            limit: 100,
            ...filter,
          })
        ).entries.map((e) => e.kind);
      const byName = await kinds({ workflow: "brand new" });
      expect(byName).toContain("alert");
      expect(byName).toContain("workflow_alerts_paused");
      expect(await kinds({ workflow: wf })).toEqual(byName);
      expect(await kinds({ workflow: "Old name" })).toEqual([]);
      const paused = (
        await settings.loadHistory(org.orgId, {
          page: 1,
          kind: "workflow_alerts_paused",
        })
      ).entries[0];
      expect(paused?.by).toBe("wfilter owner");
      expect(paused?.byAccount).toBe(org.email);
      expect(paused?.note).toBe("Reason: Checking");
      // The end time goes to the page as a timestamp, shown in the viewer's time.
      expect(paused?.pauseUntil?.at).toBeTruthy();
      expect(paused?.workflows[0]?.id).toBe(wf);
      // Shown by default with the alerts, and under People's actions.
      expect(await kinds({ scope: "alerts" })).toContain(
        "workflow_alerts_paused"
      );
      const people = await kinds({ scope: "people" });
      expect(people).toContain("workflow_alerts_paused");
      expect(people).not.toContain("alert");
    });
  });
});
