import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { member, workflowExecutionDigestSettings } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import type { AuthMethod } from "@/lib/middleware/auth-helpers";
import { getDualAuthContext } from "@/lib/middleware/auth-helpers";
import { isCrossOrgTokenCaller } from "@/lib/middleware/org-binding";
import { requireScope } from "@/lib/middleware/require-scope";
import {
  DIGEST_REQUIRES_CADENCE_ERROR,
  DIGEST_REQUIRES_SUBSCRIBER_ERROR,
} from "@/lib/notifications/digest-messages";
import {
  digestPeople,
  planIncludesDigest,
} from "@/lib/notifications/digest-recipients";
import type { DigestCadence } from "@/lib/notifications/execution-digest";
import { DIGEST_CADENCES } from "@/lib/notifications/execution-digest";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";

type ManagerOk = {
  ok: true;
  userId: string;
  authMethod: AuthMethod;
  apiKeyId: string | null;
  scope?: string;
};
type ManagerErr = { ok: false; status: number; error: string };

// Owners and admins may view/manage the digest settings (matches who manages
// org membership). API-key callers are hard-scoped to their own org.
async function requireOrgManager(
  request: Request,
  organizationId: string
): Promise<ManagerOk | ManagerErr> {
  const authContext = await getDualAuthContext(request);
  if ("error" in authContext) {
    return { ok: false, status: authContext.status, error: authContext.error };
  }
  const { userId, organizationId: callerOrgId, authMethod } = authContext;
  if (!userId) {
    return { ok: false, status: 400, error: "Auth context missing user" };
  }
  if (isCrossOrgTokenCaller(authMethod, callerOrgId, organizationId)) {
    return { ok: false, status: 403, error: "Forbidden" };
  }

  const [membership] = await db
    .select({ role: member.role })
    .from(member)
    .where(
      and(eq(member.organizationId, organizationId), eq(member.userId, userId))
    )
    .limit(1);

  if (
    !(
      membership &&
      (membership.role === "owner" || membership.role === "admin")
    )
  ) {
    return { ok: false, status: 403, error: "Forbidden" };
  }
  return {
    ok: true,
    userId,
    authMethod,
    apiKeyId: authContext.apiKeyId,
    scope: authContext.scope,
  };
}

/** What an organization has until its first save. */
const NO_SETTINGS = {
  enabled: false,
  cadences: ["weekly"] as DigestCadence[],
  subscriberUserIds: [] as string[],
};

const settingsQuery = (executor: typeof db | Tx, organizationId: string) =>
  executor
    .select({
      enabled: workflowExecutionDigestSettings.enabled,
      cadences: workflowExecutionDigestSettings.cadences,
      subscriberUserIds: workflowExecutionDigestSettings.subscriberUserIds,
    })
    .from(workflowExecutionDigestSettings)
    .where(eq(workflowExecutionDigestSettings.organizationId, organizationId));

export async function GET(
  request: Request,
  context: { params: Promise<{ organizationId: string }> }
): Promise<NextResponse> {
  try {
    const { organizationId } = await context.params;
    const manager = await requireOrgManager(request, organizationId);
    if (!manager.ok) {
      return NextResponse.json(
        { error: manager.error },
        { status: manager.status }
      );
    }

    const [[stored], eligible] = await Promise.all([
      settingsQuery(db, organizationId),
      planIncludesDigest(organizationId),
    ]);
    const settings = stored ?? NO_SETTINGS;
    const { members, recipients } = await digestPeople(
      organizationId,
      settings.subscriberUserIds
    );
    const noRecipients = settings.enabled && recipients.length === 0;

    return NextResponse.json({
      enabled: settings.enabled && !noRecipients,
      cadences: settings.cadences,
      subscriberUserIds: recipients.map((m) => m.userId),
      noRecipients,
      eligible,
      // `deliverable` stays here: a wallet account's confirmed email is private.
      members: members.map(({ userId, role, email, name, deliverable }) => ({
        userId,
        role,
        email,
        name,
        reachable: deliverable !== null,
      })),
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "Failed to load execution-digest settings",
      error,
      { endpoint: "/api/organizations/[organizationId]/execution-digest" }
    );
    return NextResponse.json(
      { error: "Failed to load settings" },
      { status: 500 }
    );
  }
}

type PutBody = {
  enabled?: boolean;
  cadences?: string[];
  subscriberUserIds?: string[];
};

function parseCadences(raw: unknown): DigestCadence[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  // Keep the canonical order and drop anything unknown or duplicated.
  return DIGEST_CADENCES.filter((c) => raw.includes(c));
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ organizationId: string }> }
): Promise<NextResponse> {
  try {
    const { organizationId } = await context.params;
    const manager = await requireOrgManager(request, organizationId);
    if (!manager.ok) {
      return NextResponse.json(
        { error: manager.error },
        { status: manager.status }
      );
    }

    const scopeError = requireScope(manager.scope, SCOPE_MCP_WRITE, {
      credentialType: manager.authMethod,
    });
    if (scopeError) {
      return scopeError;
    }

    if (!(await planIncludesDigest(organizationId))) {
      return NextResponse.json(
        {
          error: "Execution digests require a paid plan.",
          code: "upgrade_required",
        },
        { status: 402 }
      );
    }

    const body = (await request.json()) as PutBody;
    const enabled = Boolean(body.enabled);
    const cadences = parseCadences(body.cadences);
    const requested = Array.isArray(body.subscriberUserIds)
      ? body.subscriberUserIds.filter(
          (id): id is string => typeof id === "string"
        )
      : [];

    // Keep only ids that can receive it now.
    const { recipients } = await digestPeople(organizationId, requested);
    const reachable = new Set(recipients.map((m) => m.userId));
    // In the order sent, so the audit trail shows only real changes.
    const subscriberUserIds = [...new Set(requested)].filter((id) =>
      reachable.has(id)
    );

    // A digest with no frequency would never send; require at least one when
    // enabling.
    if (enabled && cadences.length === 0) {
      return NextResponse.json(
        { error: DIGEST_REQUIRES_CADENCE_ERROR },
        { status: 400 }
      );
    }

    // A digest with no recipients would send to nobody; require at least one
    // valid subscriber when enabling.
    if (enabled && subscriberUserIds.length === 0) {
      return NextResponse.json(
        { error: DIGEST_REQUIRES_SUBSCRIBER_ERROR },
        { status: 400 }
      );
    }

    // Fall back to weekly when disabled with no selection, so the stored row
    // stays valid for the next time the org turns the digest on.
    const persistedCadences: DigestCadence[] =
      cadences.length > 0 ? cadences : ["weekly"];

    const now = new Date();
    const after = {
      enabled,
      cadences: persistedCadences,
      subscriberUserIds,
    };
    // Locked, so `before` is what this save really replaces.
    const before = await db.transaction(async (tx) => {
      const [previous] = await settingsQuery(tx, organizationId).for("update");
      await tx
        .insert(workflowExecutionDigestSettings)
        .values({ organizationId, ...after, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: workflowExecutionDigestSettings.organizationId,
          set: { ...after, updatedAt: now },
        });
      return previous ?? NO_SETTINGS;
    });

    await recordAuditEvent({
      actor: {
        userId: manager.userId,
        organizationId,
        authMethod: manager.authMethod,
        apiKeyId: manager.apiKeyId,
      },
      action: AUDIT_ACTIONS.orgDigestSettingsChanged,
      resourceType: AUDIT_RESOURCE_TYPES.organization,
      resourceId: organizationId,
      before,
      after,
      metadata: buildAuditMetadata(request),
    });

    return NextResponse.json(after);
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "Failed to save execution-digest settings",
      error,
      { endpoint: "/api/organizations/[organizationId]/execution-digest" }
    );
    return NextResponse.json(
      { error: "Failed to save settings" },
      { status: 500 }
    );
  }
}
