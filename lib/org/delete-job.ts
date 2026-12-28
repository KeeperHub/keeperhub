import "server-only";

import { and, asc, eq, inArray, isNotNull, isNull, lte, or } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  organization,
  organizationDeleteRequest,
  users,
} from "@/lib/db/schema";
import {
  HALTED_BY_DELETE,
  releaseAnyDeleteHalt,
} from "@/lib/execute/org-circuit-breaker";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { readContents } from "@/lib/org/delete-contents";
import {
  sendEndedEmail,
  sendGivenUpEmail,
  sendRequestedEmail,
  sendWaitingEmail,
  stillInTheWay,
} from "@/lib/org/delete-emails";
import {
  type DeleteRequest,
  endDeleteRequest,
  givesUpAt,
} from "@/lib/org/delete-request";
import { requestHours, waitMs } from "@/lib/org/delete-settings";
import { continueDelete, type StepResult } from "@/lib/org/delete-steps";
import { OrgRoles } from "@/lib/organization/role-label";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { recordAuditEvent } from "@/lib/security/audit-log";
import { getOrgRole } from "@/lib/security/org-role";
import { MINUTE_MS } from "@/lib/utils/duration";

const REMIND_HOURS = 24;
// With less than this left after the reminder, the end moves.
const MIN_REMIND_HOURS = 23;
// How long after its first end a request waits for a reminder to get out.
const LATEST_REMINDER_HOURS = 7 * 24;
// Between two tries; the longer one after a try that stopped runs.
const TRY_AGAIN_HOURS = 1;
const TRY_AGAIN_AFTER_STOP_HOURS = 24;
// Longer than one step can take: after it, the job that had it has crashed.
const CLAIM_MS = 15 * MINUTE_MS;
// A request whose first email never went out is a start that crashed.
const START_MS = 10 * MINUTE_MS;
// The next job continues where this one stopped.
const MAX_RUNTIME_MS = 4 * MINUTE_MS;

const JOB = { userId: null, authMethod: "internal", actorLabel: "KeeperHub" };

const later = (from: Date, hours: number): Date =>
  new Date(from.getTime() + requestHours(hours));

const isOpen = eq(organizationDeleteRequest.status, "open");

const unclaimed = (now: Date) =>
  or(
    isNull(organizationDeleteRequest.claimedUntil),
    lte(organizationDeleteRequest.claimedUntil, now)
  );

/** Takes the request for this job; null when another one has it. */
async function claim(id: string, now: Date): Promise<DeleteRequest | null> {
  const [row] = await db
    .update(organizationDeleteRequest)
    .set({ claimedUntil: new Date(now.getTime() + CLAIM_MS) })
    .where(and(eq(organizationDeleteRequest.id, id), isOpen, unclaimed(now)))
    .returning();
  return row ?? null;
}

type Changes = Partial<typeof organizationDeleteRequest.$inferInsert>;

/** False when the request was cancelled meanwhile: then nobody is told more. */
async function save(id: string, changes: Changes): Promise<boolean> {
  const rows = await db
    .update(organizationDeleteRequest)
    .set({ ...changes, claimedUntil: null })
    .where(and(eq(organizationDeleteRequest.id, id), isOpen))
    .returning({ id: organizationDeleteRequest.id });
  return rows.length > 0;
}

async function readOrganization(
  organizationId: string
): Promise<{ name: string; closed: boolean }> {
  const [row] = await db
    .select({
      name: organization.name,
      deactivatedAt: organization.deactivatedAt,
    })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1);
  return { name: row?.name ?? "", closed: !row || row.deactivatedAt !== null };
}

/** Why the request cannot go on at all, or null. */
async function whyEnded(
  request: DeleteRequest,
  closed: boolean
): Promise<string | null> {
  if (closed) {
    return "KeeperHub closed the organization";
  }
  const [person] = await db
    .select({ deactivatedAt: users.deactivatedAt })
    .from(users)
    .where(eq(users.id, request.requestedBy))
    .limit(1);
  const role = await getOrgRole(request.requestedBy, request.organizationId);
  return person?.deactivatedAt === null && role === OrgRoles.OWNER
    ? null
    : "the person who asked for it is not the Owner any more";
}

/** Whether this try got as far as stopping the organization. */
async function wasStopped(id: string): Promise<boolean> {
  const [row] = await db
    .select({ haltedAt: organizationDeleteRequest.haltedAt })
    .from(organizationDeleteRequest)
    .where(eq(organizationDeleteRequest.id, id));
  return row?.haltedAt != null;
}

/** A try failed: waits for the next one, or gives up after the last. */
async function afterFailedTry(
  request: DeleteRequest,
  organizationName: string,
  result: Extract<StepResult, { state: "blocked" | "changed" }> | null,
  now: Date
): Promise<string> {
  const firstTriedAt = request.firstTriedAt ?? now;
  const tried = { ...request, firstTriedAt };
  const about = { request: tried, organizationName };
  const lines =
    result?.state === "blocked"
      ? stillInTheWay(result.contents, request.accepted)
      : [];
  const lastTry = givesUpAt(tried);
  if (lastTry && now >= lastTry) {
    const ended = await endDeleteRequest(request.id, {
      status: "given_up",
      actor: JOB,
      metadata: {
        inTheWay: result?.state === "blocked" ? result.blockers : [],
      },
    });
    if (ended) {
      await sendGivenUpEmail(about, lines);
    }
    return "given up";
  }
  const stoppedRuns =
    result?.state === "blocked"
      ? result.stoppedRuns
      : await wasStopped(request.id);
  const next = later(
    now,
    stoppedRuns ? TRY_AGAIN_AFTER_STOP_HOURS : TRY_AGAIN_HOURS
  );
  // What is in the way is told once, and so is a first try that just failed.
  const tellNow =
    lines.length > 0 ? !request.blockedToldAt : !request.nextTryAt;
  const saved = await save(request.id, {
    firstTriedAt,
    haltedAt: null,
    haltStartedAt: null,
    nextTryAt: lastTry && next > lastTry ? lastTry : next,
    ...(tellNow && lines.length > 0 ? { blockedToldAt: now } : {}),
  });
  if (!saved) {
    return "ended meanwhile";
  }
  if (tellNow) {
    await recordAuditEvent({
      actor: { ...JOB, organizationId: request.organizationId },
      action: AUDIT_ACTIONS.orgDeleteHeldBack,
      resourceType: AUDIT_RESOURCE_TYPES.organization,
      resourceId: request.organizationId,
      metadata: {
        inTheWay: result?.state === "blocked" ? result.blockers : [],
      },
    });
    await sendWaitingEmail(about, lines);
  }
  return "waiting";
}

async function runStep(request: DeleteRequest, now: Date): Promise<string> {
  const { organizationId } = request;
  const { name } = await readOrganization(organizationId);
  const [user] = await db
    .select({ id: users.id, email: users.email, name: users.name })
    .from(users)
    .where(eq(users.id, request.requestedBy))
    .limit(1);
  const stop =
    request.haltedAt && request.haltStartedAt
      ? { haltedAt: request.haltedAt, startedAt: request.haltStartedAt }
      : null;
  let result: StepResult;
  try {
    result = await continueDelete(
      {
        organizationId,
        user,
        metadata: { requestId: request.id },
        requestId: request.id,
        accepted: request.accepted,
        alsoTell: request.emails,
      },
      stop
    );
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[Delete organization] A try failed",
      error,
      { organization_id: organizationId }
    );
    await releaseAnyDeleteHalt(organizationId);
    return await afterFailedTry(request, name, null, now);
  }
  if (result.state === "deleted") {
    return "deleted";
  }
  if (result.state === "waiting") {
    const saved = await save(request.id, {
      firstTriedAt: request.firstTriedAt ?? now,
      haltedAt: result.stop.haltedAt,
      haltStartedAt: result.stop.startedAt,
    });
    return saved ? "stopping" : "ended meanwhile";
  }
  return await afterFailedTry(request, name, result, now);
}

/**
 * Tells the Owner once more, a day before the end. When it is late, the end
 * moves, so that a day is left after it. While nobody gets it, it is sent again
 * every hour, but not for ever: the first email did arrive.
 */
async function remind(request: DeleteRequest, now: Date): Promise<string> {
  const { organizationId } = request;
  const { name } = await readOrganization(organizationId);
  // Without the list when it cannot be read: the date matters more.
  const contents = await readContents(organizationId).catch((error) => {
    logSystemError(
      ErrorCategory.DATABASE,
      "[Delete organization] No list for the reminder",
      error,
      { organization_id: organizationId }
    );
    return null;
  });
  const late = request.deleteAfter < later(now, MIN_REMIND_HOURS);
  const deleteAfter = late ? later(now, REMIND_HOURS) : request.deleteAfter;
  // First, so a crash does not send it twice.
  const saved = await save(request.id, {
    remindedAt: now,
    deleteAfter,
    nextTryAt: null,
  });
  if (!saved) {
    return "ended meanwhile";
  }
  const sent = await sendRequestedEmail(
    { request: { ...request, deleteAfter }, organizationName: name },
    contents,
    true
  );
  const firstEnd = new Date((request.toldAt ?? now).getTime() + waitMs());
  if (sent === 0 && now < later(firstEnd, LATEST_REMINDER_HOURS)) {
    await save(request.id, {
      remindedAt: null,
      nextTryAt: later(now, TRY_AGAIN_HOURS),
    });
  }
  return "reminded";
}

async function handle(request: DeleteRequest, now: Date): Promise<string> {
  const { name, closed } = await readOrganization(request.organizationId);
  const ended = request.toldAt
    ? await whyEnded(request, closed)
    : "it could not be started completely";
  if (ended) {
    const done = await endDeleteRequest(request.id, {
      status: "ended",
      actor: JOB,
      metadata: { reason: ended },
    });
    if (done) {
      await sendEndedEmail({ request, organizationName: name }, ended);
    }
    return "ended";
  }
  return request.remindedAt && now >= request.deleteAfter
    ? await runStep(request, now)
    : await remind(request, now);
}

/** Open requests with something to do now, the longest waiting first. */
function dueRequests(now: Date): Promise<{ id: string }[]> {
  const { createdAt, deleteAfter, nextTryAt, remindedAt, toldAt } =
    organizationDeleteRequest;
  return db
    .select({ id: organizationDeleteRequest.id })
    .from(organizationDeleteRequest)
    .where(
      and(
        isOpen,
        unclaimed(now),
        or(
          and(
            isNull(toldAt),
            lte(createdAt, new Date(now.getTime() - START_MS))
          ),
          and(
            isNotNull(toldAt),
            or(isNull(nextTryAt), lte(nextTryAt, now)),
            or(
              lte(deleteAfter, now),
              and(
                isNull(remindedAt),
                lte(deleteAfter, later(now, REMIND_HOURS))
              )
            )
          )
        )
      )
    )
    .orderBy(asc(deleteAfter));
}

/**
 * A job that crashed right after it stopped an organization left the stop on.
 * Takes it off where no request is open any more.
 */
async function releaseLeftHalts(): Promise<void> {
  const halted = await db
    .select({ id: organization.id })
    .from(organization)
    .where(
      and(
        eq(organization.haltedBy, HALTED_BY_DELETE),
        isNull(organization.deletedAt)
      )
    );
  if (halted.length === 0) {
    return;
  }
  const ids = halted.map(({ id }) => id);
  const open = await db
    .select({ id: organizationDeleteRequest.organizationId })
    .from(organizationDeleteRequest)
    .where(and(isOpen, inArray(organizationDeleteRequest.organizationId, ids)));
  const wanted = new Set(open.map(({ id }) => id));
  for (const id of ids) {
    if (!wanted.has(id)) {
      await releaseAnyDeleteHalt(id);
    }
  }
}

export type JobResult = { requestId: string; result: string };

/** Takes the next step of every request that has one to take now. */
export async function runDeleteRequests(
  clock: () => Date = () => new Date()
): Promise<JobResult[]> {
  const startedAt = Date.now();
  await releaseLeftHalts();
  const results: JobResult[] = [];
  for (const { id } of await dueRequests(clock())) {
    if (Date.now() - startedAt > MAX_RUNTIME_MS) {
      break;
    }
    try {
      const now = clock();
      const request = await claim(id, now);
      if (request) {
        results.push({ requestId: id, result: await handle(request, now) });
      }
    } catch (error) {
      // One request must not hold back the others.
      logSystemError(
        ErrorCategory.DATABASE,
        "[Delete organization] The job could not handle a request",
        error,
        { request_id: id }
      );
      results.push({ requestId: id, result: "failed" });
    }
  }
  return results;
}
