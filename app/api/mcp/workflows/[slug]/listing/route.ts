import { NextResponse } from "next/server";
import { logAnonymousExecutionBlock } from "@/lib/auth-anonymous-guard";
import { HttpStatus } from "@/lib/http-status";
import {
  getWorkflowExposure,
  getWorkflowListingPublic,
  type ListingErrorDetails,
  type ListWorkflowMetadata,
  listWorkflow,
  type UpdateWorkflowPatch,
  unlistWorkflow,
  updateWorkflowListing,
} from "@/lib/mcp/listing";
import { INVALID_PRICE_MESSAGE } from "@/lib/mcp/listing-validators";
import { SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import { checkIpRateLimit, getClientIp } from "@/lib/mcp/rate-limit";
import { getDualAuthContext } from "@/lib/middleware/auth-helpers";
import { requireScope } from "@/lib/middleware/require-scope";
import { applyRateLimitHeaders } from "@/lib/rate-limit-headers";
import { sanitizeDescription } from "@/lib/sanitize-description";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";
import { formatActionConfigValidationResponse } from "@/lib/workflow/validation/action-config";
import { validateEoaExposureLock } from "@/lib/workflow/validation/eoa-workflow-lock";

const LISTING_RATE_LIMIT = 60;
const LISTING_RATE_WINDOW_MS = 60_000;

type RouteContext = { params: Promise<{ slug: string }> };

// An API key or OAuth caller cannot list, or widen the listing of, a workflow
// with a step that sends from the EOA.
async function eoaListingRefusal(
  authMethod: string,
  workflowId: string,
  organizationId: string,
  change: Record<string, unknown>
): Promise<NextResponse | null> {
  if (authMethod === "session") {
    return null;
  }
  const stored = await getWorkflowExposure(workflowId, organizationId);
  if (!stored) {
    return null;
  }
  const lock = validateEoaExposureLock(stored, change);
  return lock.valid
    ? null
    : NextResponse.json(formatActionConfigValidationResponse(lock), {
        status: HttpStatus.UNPROCESSABLE_ENTITY,
      });
}

function mapListingError(
  error: string,
  details?: ListingErrorDetails
): NextResponse {
  if (error === "NOT_FOUND") {
    return NextResponse.json(
      { error: "Workflow not found" },
      { status: HttpStatus.NOT_FOUND }
    );
  }
  if (error === "SLUG_CONFLICT") {
    return NextResponse.json(
      {
        error: "SLUG_CONFLICT",
        message: "This slug is already in use by another listed workflow.",
      },
      { status: HttpStatus.CONFLICT }
    );
  }
  if (error === "PRICE_CHANGE_WHILE_LISTED") {
    return NextResponse.json(
      {
        error: "PRICE_CHANGE_WHILE_LISTED",
        message: "Unlist the workflow before changing the price.",
      },
      { status: HttpStatus.CONFLICT }
    );
  }
  if (error === "INVALID_PRICE") {
    return NextResponse.json(
      { error: "INVALID_PRICE", message: INVALID_PRICE_MESSAGE },
      { status: HttpStatus.UNPROCESSABLE_ENTITY }
    );
  }
  if (error === "SLUG_REQUIRED") {
    return NextResponse.json(
      {
        error: "SLUG_REQUIRED",
        message:
          "Listed workflows must have a slug. Provide a non-empty `slug` (lowercase letters, numbers, and hyphens) to list this workflow.",
      },
      { status: HttpStatus.UNPROCESSABLE_ENTITY }
    );
  }
  if (error === "MISSING_WRITE_ACTION") {
    return NextResponse.json(
      {
        error: "MISSING_WRITE_ACTION",
        message:
          "Workflows listed as workflowType='write' must contain at least one write-contract, protocol-write, or batch-write-contract action node. Add the action to the workflow before listing it.",
      },
      { status: HttpStatus.UNPROCESSABLE_ENTITY }
    );
  }
  if (error === "WALLET_STEP_IN_READ_LISTING") {
    return NextResponse.json(
      {
        error: "WALLET_STEP_IN_READ_LISTING",
        message:
          `${details?.reason ?? ""} Remove that step before listing the workflow.`.trim(),
      },
      { status: HttpStatus.UNPROCESSABLE_ENTITY }
    );
  }
  if (error === "INVALID_TEMPLATE_LITERALS") {
    return NextResponse.json(
      {
        error: "INVALID_TEMPLATE_LITERALS",
        message:
          "One or more node config fields contain a bare `@<word>` literal outside a `{{...}}` template wrapper. This usually means the editor's `@` autocomplete was dismissed before the reference was completed. Re-open the workflow, replace the literal with a proper `{{@nodeId:Label.field}}` reference, and try listing again.",
        ...(details?.literals && details.literals.length > 0
          ? { literals: details.literals }
          : {}),
      },
      { status: HttpStatus.UNPROCESSABLE_ENTITY }
    );
  }
  if (error === "INPUT_SCHEMA_REQUIRED") {
    return NextResponse.json(
      {
        error: "INPUT_SCHEMA_REQUIRED",
        message:
          'Listed workflows must declare an `inputSchema`. Set it to a JSON-schema-shaped object (`{"type": "object"}` is fine for workflows that take no inputs).',
      },
      { status: HttpStatus.UNPROCESSABLE_ENTITY }
    );
  }
  if (error === "SHARE_REQUIRES_PUBLIC_VISIBILITY") {
    return NextResponse.json(
      {
        error: "SHARE_REQUIRES_PUBLIC_VISIBILITY",
        message:
          "Execution status can only be shared on a public or unlisted workflow. Listing a workflow does not change its visibility - set the workflow to public or unlisted first.",
      },
      { status: HttpStatus.UNPROCESSABLE_ENTITY }
    );
  }
  if (error === "INVALID_CHAIN") {
    return NextResponse.json(
      {
        error: "INVALID_CHAIN",
        message: `Chain "${details?.chain}" is not a recognised payment or data chain. Use a supported chain id, its slug (e.g. "ethereum", "polygon"), "base", "tempo", or an explicit multi-chain tag (e.g. "multi-chain").`,
      },
      { status: HttpStatus.UNPROCESSABLE_ENTITY }
    );
  }
  return NextResponse.json(
    { error: "INVALID_INPUT", message: "Invalid request." },
    { status: HttpStatus.BAD_REQUEST }
  );
}

// GET — public read by listedSlug. The `slug` URL segment is the listed slug.
export async function GET(
  request: Request,
  { params }: RouteContext
): Promise<NextResponse> {
  try {
    const clientIp = getClientIp(request);
    const rateCheck = checkIpRateLimit(
      clientIp,
      LISTING_RATE_LIMIT,
      LISTING_RATE_WINDOW_MS
    );
    if (!rateCheck.allowed) {
      return applyRateLimitHeaders(
        NextResponse.json(
          { error: "Too many requests" },
          { status: HttpStatus.TOO_MANY_REQUESTS }
        ),
        rateCheck
      );
    }

    const { slug } = await params;
    // Public, unauthenticated read: project the nodes-free listing so workflow
    // internals (contract addresses, webhook URLs, calldata) never leak.
    const result = await getWorkflowListingPublic(slug);

    if (!result.ok) {
      return NextResponse.json(
        { error: "Listing not found" },
        { status: HttpStatus.NOT_FOUND }
      );
    }

    const listing = {
      ...result.listing,
      description: result.listing.description
        ? sanitizeDescription(result.listing.description)
        : null,
    };

    return applyRateLimitHeaders(
      NextResponse.json(listing, {
        headers: {
          "Cache-Control": "public, max-age=60",
        },
      }),
      rateCheck
    );
  } catch {
    return NextResponse.json(
      { error: "Internal server error" },
      { status: HttpStatus.INTERNAL_SERVER_ERROR }
    );
  }
}

// POST/PATCH/DELETE — curator mutations. The `slug` URL segment is the workflowId.
// Named `slug` in the route file because the parent directory `[slug]` must use
// a single param name across siblings (Next.js constraint, shared with [slug]/call).

export async function POST(
  request: Request,
  { params }: RouteContext
): Promise<NextResponse> {
  const authContext = await getDualAuthContext(request);
  if ("error" in authContext) {
    return NextResponse.json(
      { error: authContext.error },
      { status: authContext.status }
    );
  }

  if (authContext.isAnonymous) {
    logAnonymousExecutionBlock("workflow_listing", authContext.userId);
    return NextResponse.json(
      { error: "Sign up to list workflows" },
      { status: HttpStatus.FORBIDDEN }
    );
  }

  const scopeError = requireScope(authContext.scope, SCOPE_MCP_WRITE, {
    credentialType: authContext.authMethod,
  });
  if (scopeError) {
    return scopeError;
  }

  const { organizationId } = authContext;
  if (!organizationId) {
    return NextResponse.json(
      { error: "Organization required" },
      { status: HttpStatus.UNAUTHORIZED }
    );
  }

  const { slug: workflowId } = await params;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON body" },
      { status: HttpStatus.BAD_REQUEST }
    );
  }

  const rawBody = body as Record<string, unknown>;
  const metadata: ListWorkflowMetadata = {
    slug: typeof rawBody.slug === "string" ? rawBody.slug : undefined,
    category:
      typeof rawBody.category === "string" ? rawBody.category : undefined,
    chain: typeof rawBody.chain === "string" ? rawBody.chain : undefined,
    inputSchema:
      rawBody.inputSchema !== null && typeof rawBody.inputSchema === "object"
        ? (rawBody.inputSchema as Record<string, unknown>)
        : undefined,
    outputMapping:
      rawBody.outputMapping !== null &&
      typeof rawBody.outputMapping === "object"
        ? (rawBody.outputMapping as Record<string, unknown>)
        : undefined,
    workflowType:
      typeof rawBody.workflowType === "string"
        ? rawBody.workflowType
        : undefined,
    shareExecutionStatus:
      typeof rawBody.shareExecutionStatus === "boolean"
        ? rawBody.shareExecutionStatus
        : undefined,
  };

  const eoaRefusal = await eoaListingRefusal(
    authContext.authMethod,
    workflowId,
    organizationId,
    {
      isListed: true,
      inputSchema: metadata.inputSchema,
      outputMapping: metadata.outputMapping,
    }
  );
  if (eoaRefusal) {
    return eoaRefusal;
  }

  const result = await listWorkflow(workflowId, organizationId, metadata);
  if (!result.ok) {
    return mapListingError(result.error, result.details);
  }

  await recordAuditEvent({
    actor: {
      userId: authContext.userId,
      organizationId,
      authMethod: authContext.authMethod,
      apiKeyId: authContext.apiKeyId,
    },
    action: AUDIT_ACTIONS.workflowListed,
    resourceType: AUDIT_RESOURCE_TYPES.workflow,
    resourceId: workflowId,
    after: { slug: result.listing.listedSlug },
    metadata: buildAuditMetadata(request),
  });

  return NextResponse.json(result.listing, { status: HttpStatus.OK });
}

export async function PATCH(
  request: Request,
  { params }: RouteContext
): Promise<NextResponse> {
  const authContext = await getDualAuthContext(request);
  if ("error" in authContext) {
    return NextResponse.json(
      { error: authContext.error },
      { status: authContext.status }
    );
  }

  if (authContext.isAnonymous) {
    logAnonymousExecutionBlock("workflow_listing", authContext.userId);
    return NextResponse.json(
      { error: "Sign up to list workflows" },
      { status: HttpStatus.FORBIDDEN }
    );
  }

  const scopeError = requireScope(authContext.scope, SCOPE_MCP_WRITE, {
    credentialType: authContext.authMethod,
  });
  if (scopeError) {
    return scopeError;
  }

  const { organizationId } = authContext;
  if (!organizationId) {
    return NextResponse.json(
      { error: "Organization required" },
      { status: HttpStatus.UNAUTHORIZED }
    );
  }

  const { slug: workflowId } = await params;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON body" },
      { status: HttpStatus.BAD_REQUEST }
    );
  }

  const rawBody = body as Record<string, unknown>;
  const patch: UpdateWorkflowPatch = {
    category:
      typeof rawBody.category === "string" ? rawBody.category : undefined,
    chain: typeof rawBody.chain === "string" ? rawBody.chain : undefined,
    inputSchema:
      rawBody.inputSchema !== null && typeof rawBody.inputSchema === "object"
        ? (rawBody.inputSchema as Record<string, unknown>)
        : undefined,
    outputMapping:
      rawBody.outputMapping !== null &&
      typeof rawBody.outputMapping === "object"
        ? (rawBody.outputMapping as Record<string, unknown>)
        : undefined,
    workflowType:
      typeof rawBody.workflowType === "string"
        ? rawBody.workflowType
        : undefined,
    priceUsdcPerCall:
      typeof rawBody.priceUsdcPerCall === "string"
        ? rawBody.priceUsdcPerCall
        : undefined,
  };

  const eoaRefusal = await eoaListingRefusal(
    authContext.authMethod,
    workflowId,
    organizationId,
    { ...patch }
  );
  if (eoaRefusal) {
    return eoaRefusal;
  }

  const result = await updateWorkflowListing(workflowId, organizationId, patch);
  if (!result.ok) {
    return mapListingError(result.error, result.details);
  }

  await recordAuditEvent({
    actor: {
      userId: authContext.userId,
      organizationId,
      authMethod: authContext.authMethod,
      apiKeyId: authContext.apiKeyId,
    },
    action: AUDIT_ACTIONS.workflowListingUpdated,
    resourceType: AUDIT_RESOURCE_TYPES.workflow,
    resourceId: workflowId,
    metadata: buildAuditMetadata(request),
  });

  return NextResponse.json(result.listing, { status: HttpStatus.OK });
}

export async function DELETE(
  request: Request,
  { params }: RouteContext
): Promise<NextResponse> {
  const authContext = await getDualAuthContext(request);
  if ("error" in authContext) {
    return NextResponse.json(
      { error: authContext.error },
      { status: authContext.status }
    );
  }

  const scopeError = requireScope(authContext.scope, SCOPE_MCP_WRITE, {
    credentialType: authContext.authMethod,
  });
  if (scopeError) {
    return scopeError;
  }

  const { organizationId } = authContext;
  if (!organizationId) {
    return NextResponse.json(
      { error: "Organization required" },
      { status: HttpStatus.UNAUTHORIZED }
    );
  }

  const { slug: workflowId } = await params;

  const result = await unlistWorkflow(workflowId, organizationId);
  if (!result.ok) {
    return mapListingError(result.error, result.details);
  }

  await recordAuditEvent({
    actor: {
      userId: authContext.userId,
      organizationId,
      authMethod: authContext.authMethod,
      apiKeyId: authContext.apiKeyId,
    },
    action: AUDIT_ACTIONS.workflowUnlisted,
    resourceType: AUDIT_RESOURCE_TYPES.workflow,
    resourceId: workflowId,
    metadata: buildAuditMetadata(request),
  });

  return NextResponse.json(result.listing, { status: HttpStatus.OK });
}
