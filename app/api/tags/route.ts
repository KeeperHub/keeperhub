import { count, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { tags } from "@/lib/db/schema";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import {
  resolveCreatorContext,
  resolveOrganizationId,
} from "@/lib/middleware/auth-helpers";
import { requireScope } from "@/lib/middleware/require-scope";
import { COLOR_PALETTE } from "@/lib/palette";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";
import { listOrgTags } from "@/lib/tags/queries";

export async function GET(request: Request): Promise<NextResponse> {
  try {
    const authCtx = await resolveOrganizationId(request);
    if ("error" in authCtx) {
      return NextResponse.json(
        { error: authCtx.error },
        { status: authCtx.status }
      );
    }
    const { organizationId } = authCtx;

    const response = await listOrgTags(organizationId);

    return NextResponse.json(response);
  } catch (error) {
    logSystemError(ErrorCategory.DATABASE, "Failed to list tags", error, {
      endpoint: "/api/tags",
      operation: "get",
    });
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "Failed to list tags",
      },
      { status: 500 }
    );
  }
}

export async function POST(request: Request): Promise<NextResponse> {
  try {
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
    const {
      organizationId,
      userId: creatorUserId,
      authMethod,
      apiKeyId,
    } = resolved;

    const body = await request.json().catch(() => ({}));
    const name = body.name?.trim();

    if (!name) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    const existingCount = await db
      .select({ value: count() })
      .from(tags)
      .where(eq(tags.organizationId, organizationId));

    const colorIndex = (existingCount[0]?.value ?? 0) % COLOR_PALETTE.length;
    const color = body.color || COLOR_PALETTE[colorIndex];

    const [newTag] = await db
      .insert(tags)
      .values({
        name,
        color,
        organizationId,
        userId: creatorUserId,
      })
      .returning();

    await recordAuditEvent({
      actor: { userId: creatorUserId, organizationId, authMethod, apiKeyId },
      action: AUDIT_ACTIONS.tagCreated,
      resourceType: AUDIT_RESOURCE_TYPES.tag,
      resourceId: newTag.id,
      after: { name: newTag.name },
      metadata: buildAuditMetadata(request),
    });

    return NextResponse.json(
      {
        ...newTag,
        workflowCount: 0,
        createdAt: newTag.createdAt.toISOString(),
        updatedAt: newTag.updatedAt.toISOString(),
      },
      { status: 201 }
    );
  } catch (error) {
    logSystemError(ErrorCategory.DATABASE, "Failed to create tag", error, {
      endpoint: "/api/tags",
      operation: "post",
    });
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "Failed to create tag",
      },
      { status: 500 }
    );
  }
}
