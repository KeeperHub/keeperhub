/**
 * POST /api/tempo/held-payments/[id]/broadcast -- release a held payment now.
 *
 * Org owner + mcp:write. OAuth and API-key callers may release without step-up
 * MFA. Interactive session callers still clear TOTP + email OTP via
 * authorizeAction before broadcast. The row is loaded org-scoped (404 for a
 * missing row or another org's), fast-rejected before MFA when it is not
 * releasable, then released through the guarded claim so it can never be
 * broadcast twice.
 */
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { orgHaltAnswer, orgHaltRefusal } from "@/lib/execute/org-halt-gate";
import {
  beginIdempotentFromRequest,
  idempotencyEarlyResponse,
  recordIdempotentResponse,
} from "@/lib/idempotency";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import { STEP_UP_ACTIONS } from "@/lib/mfa/step-up-policy";
import { resolveCreatorContext } from "@/lib/middleware/auth-helpers";
import { authorizeAction } from "@/lib/middleware/authorize-action";
import { requireScope } from "@/lib/middleware/require-scope";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import {
  buildActor,
  buildAuditMetadata,
  recordAuditEvent,
} from "@/lib/security/audit-log";
import { getOrgRole } from "@/lib/security/org-role";
import { getHeldPaymentForOrg } from "@/lib/tempo/held-payments";
import { releaseHeldPaymentNow } from "@/lib/tempo/release-held-payment";

export const dynamic = "force-dynamic";

const ENDPOINT = "/api/tempo/held-payments/[id]/broadcast";

type RouteParams = { params: Promise<{ id: string }> };

export async function POST(
  request: Request,
  { params }: RouteParams
): Promise<Response> {
  const { id } = await params;

  const resolved = await resolveCreatorContext(request);
  if ("error" in resolved) {
    return NextResponse.json(
      { error: resolved.error },
      { status: resolved.status }
    );
  }
  const scopeError = requireScope(resolved.scope, SCOPE_MCP_WRITE, {
    credentialType: resolved.authMethod,
  });
  if (scopeError) {
    return scopeError;
  }
  const role = await getOrgRole(resolved.userId, resolved.organizationId);
  if (role !== "owner") {
    return NextResponse.json(
      { error: "Only organization owners can release held payments." },
      { status: 403 }
    );
  }

  // Fast, MFA-free rejections for a row that is missing or not releasable.
  const existing = await getHeldPaymentForOrg(id, resolved.organizationId);
  if (!existing) {
    return NextResponse.json(
      { error: "Held payment not found." },
      {
        status: 404,
      }
    );
  }
  if (existing.status !== "pending") {
    return NextResponse.json(
      {
        error: `Held payment is not pending (status: ${existing.status}); it cannot be broadcast.`,
        code: "not-pending",
      },
      { status: 409 }
    );
  }
  if (existing.validBefore <= Math.floor(Date.now() / 1000)) {
    return NextResponse.json(
      {
        error:
          "This held payment's validity window has closed; it can no longer be broadcast.",
        code: "expired",
      },
      { status: 410 }
    );
  }
  const halted = await orgHaltRefusal(
    resolved.organizationId,
    "held-payment-release"
  );
  if (halted) {
    return orgHaltAnswer(halted);
  }

  // Interactive session callers still clear step-up MFA. Token callers skip it.
  if (resolved.authMethod === "session") {
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const body = (await request.json().catch(() => ({}))) as {
      code?: string;
      emailOtp?: string;
      signature?: string;
    };
    const authorized = await authorizeAction({
      session,
      action: STEP_UP_ACTIONS.tempoHeldPaymentBroadcast,
      roleFloor: "none",
      body,
      headers: request.headers,
    });
    if (!authorized.ok) {
      return authorized.response;
    }
  }

  const idemBody = { paymentId: id };
  const idem = await beginIdempotentFromRequest({
    request,
    organizationId: resolved.organizationId,
    scope: "tempo-held-payment-broadcast",
    requestBody: idemBody,
  });
  if (idem) {
    const early = idempotencyEarlyResponse(idem);
    if (early) {
      return NextResponse.json(early.body, { status: early.status });
    }
  }

  try {
    const result = await releaseHeldPaymentNow({
      paymentId: id,
      organizationId: resolved.organizationId,
    });
    if (!result.ok) {
      const status = mapReleaseFailureStatus(result.reason);
      const disposition =
        result.reason === "broadcast-pending" ? "failed" : "release";
      return recordIdempotentResponse(
        idem,
        NextResponse.json(
          {
            error: result.error,
            code: result.reason,
            ...(result.transactionHash
              ? { transactionHash: result.transactionHash }
              : {}),
            status: result.status,
          },
          { status }
        ),
        disposition
      );
    }
    await recordAuditEvent({
      actor: buildActor({
        userId: resolved.userId,
        organizationId: resolved.organizationId,
        authMethod: resolved.authMethod,
        apiKeyId: resolved.apiKeyId,
      }),
      action: AUDIT_ACTIONS.tempoHeldPaymentBroadcast,
      resourceType: AUDIT_RESOURCE_TYPES.tempoHeldPayment,
      resourceId: id,
      metadata: buildAuditMetadata(request),
    });
    return recordIdempotentResponse(
      idem,
      NextResponse.json({
        ok: true,
        status: "confirmed",
        transactionHash: result.transactionHash,
      })
    );
  } catch (error) {
    logSystemError(
      ErrorCategory.TRANSACTION,
      "[Tempo Held] Broadcast failed",
      error,
      {
        endpoint: ENDPOINT,
        operation: "broadcast",
      }
    );
    return recordIdempotentResponse(
      idem,
      NextResponse.json(
        { error: "Failed to broadcast held payment" },
        { status: 500 }
      ),
      "failed"
    );
  }
}

function mapReleaseFailureStatus(
  reason:
    | "not-found"
    | "expired"
    | "not-pending"
    | "halted"
    | "halt-unknown"
    | "broadcast-failed"
    | "broadcast-pending"
): number {
  switch (reason) {
    case "halt-unknown":
      return 503;
    case "not-found":
      return 404;
    case "expired":
      return 410;
    case "not-pending":
      return 409;
    case "halted":
      return 403;
    case "broadcast-pending":
      return 504;
    default:
      return 502;
  }
}
