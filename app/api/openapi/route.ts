import { and, eq } from "drizzle-orm";
import { API_VERSION, DEPRECATION_NOTICE_DAYS } from "@/lib/api-versioning";
import { db } from "@/lib/db";
import { workflows } from "@/lib/db/schema";
import { sanitizeDescription } from "@/lib/sanitize-description";
import { docsUrl } from "@/lib/site/identity";
import { stripTrailingSlashes } from "@/lib/utils/url";
import { workflowNotDeleted } from "@/lib/workflow/soft-delete";
import { STRICT_HEADER } from "@/lib/workflow/strict-mode";

export const dynamic = "force-dynamic";

function deriveBaseUrl(request: Request): string {
  const envUrl = process.env.NEXT_PUBLIC_APP_URL ?? process.env.BETTER_AUTH_URL;
  if (envUrl) {
    return stripTrailingSlashes(envUrl);
  }
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}

const DISCOVERY_COLUMNS = {
  id: workflows.id,
  name: workflows.name,
  description: workflows.description,
  listedSlug: workflows.listedSlug,
  inputSchema: workflows.inputSchema,
  priceUsdcPerCall: workflows.priceUsdcPerCall,
  workflowType: workflows.workflowType,
  category: workflows.category,
  chain: workflows.chain,
} as const;

type DiscoveryWorkflow = {
  id: string;
  name: string;
  description: string | null;
  listedSlug: string | null;
  inputSchema: Record<string, unknown> | null;
  priceUsdcPerCall: string | null;
  workflowType: "read" | "write";
  category: string | null;
  chain: string | null;
};

// ---------------------------------------------------------------------------
// Versioning, errors, and rate limits
//
// These three blocks are what turns the document from "here are some URLs" into
// something an agent can integrate against unattended: it can pin a version,
// parse a failure without regex-matching prose, and self-throttle before it is
// refused. All three describe behaviour that already ships - the envelope is
// lib/errors/api-envelope.ts, the headers are lib/rate-limit-headers.ts - they
// were simply never written down where a machine could read them.
// ---------------------------------------------------------------------------

// API_VERSION and DEPRECATION_NOTICE_DAYS come from lib/api-versioning.ts,
// which is also what the endpoints emitting Deprecation headers build against.
// This document publishes the contract; that module is the contract.

const VERSION_PARAMETER = {
  name: "KeeperHub-Version",
  in: "header",
  required: false,
  description:
    "Pins the request to a major version of the REST surface. Omit to use the current version. A breaking change ships as a new version rather than in place, so a pinned caller keeps its behaviour.",
  schema: { type: "string", enum: [API_VERSION], default: API_VERSION },
} as const;

/**
 * The error envelope every REST endpoint returns, defined in
 * lib/errors/api-envelope.ts. `error` is the stable machine-readable code -
 * clients branch on it; `detail` is prose and may be reworded at any time.
 */
const ERROR_SCHEMA = {
  type: "object",
  required: ["error", "detail"],
  properties: {
    error: {
      type: "string",
      description:
        "Stable snake_case error code. Branch on this value; it does not change across releases.",
      examples: ["rate_limited"],
    },
    detail: {
      type: "string",
      description:
        "Human-readable explanation. Wording is not stable - never parse it.",
    },
    hint: {
      type: "string",
      description: "Suggested next step for the caller, when one exists.",
    },
    docs: {
      type: "string",
      format: "uri",
      description: "Deep link to the relevant documentation, when one exists.",
    },
    request_id: {
      type: "string",
      description:
        "Correlation id, echoed on the x-request-id response header. Quote it in support requests.",
    },
  },
} as const;

/** The canonical codes. Route-specific codes exist; these are the shared set. */
const ERROR_CODES: readonly string[] = [
  "unauthorized",
  "insufficient_scope",
  "not_found",
  "invalid_input",
  "conflict",
  "rate_limited",
  "internal_error",
];

const RATE_LIMIT_HEADERS = {
  "RateLimit-Limit": {
    description: "Requests permitted in the current window.",
    schema: { type: "integer" },
  },
  "RateLimit-Remaining": {
    description: "Requests left in the current window.",
    schema: { type: "integer" },
  },
  "RateLimit-Reset": {
    description: "Seconds until the current window resets.",
    schema: { type: "integer" },
  },
  "X-RateLimit-Limit": {
    description: "Legacy spelling of RateLimit-Limit.",
    schema: { type: "integer" },
  },
  "X-RateLimit-Remaining": {
    description: "Legacy spelling of RateLimit-Remaining.",
    schema: { type: "integer" },
  },
  "X-RateLimit-Reset": {
    description:
      "Legacy spelling. Unix epoch seconds at which the window resets - an absolute time, not a delta.",
    schema: { type: "integer" },
  },
} as const;

const RETRY_AFTER_HEADER = {
  description: "Seconds to wait before retrying.",
  schema: { type: "integer" },
} as const;

function errorResponse(
  description: string,
  extraHeaders?: Record<string, unknown>
): Record<string, unknown> {
  return {
    description,
    headers: {
      "x-request-id": {
        description: "Correlation id, matching request_id in the body.",
        schema: { type: "string" },
      },
      ...extraHeaders,
    },
    content: {
      "application/json": { schema: { $ref: "#/components/schemas/Error" } },
    },
  };
}

/** Error responses attached to every operation in the document. */
const COMMON_ERROR_RESPONSES: Record<string, unknown> = {
  400: { $ref: "#/components/responses/InvalidInput" },
  401: { $ref: "#/components/responses/Unauthorized" },
  403: { $ref: "#/components/responses/InsufficientScope" },
  404: { $ref: "#/components/responses/NotFound" },
  429: { $ref: "#/components/responses/RateLimited" },
  500: { $ref: "#/components/responses/InternalError" },
};

/**
 * Example 200 body for a write-type workflow call.
 *
 * Structurally exact, deliberately not broadcastable. The shape and encoding
 * match what the handler emits (lib/mcp/calldata.ts): `data` is full
 * `encodeFunctionData` output - the `transfer(address,uint256)` selector plus
 * two 32-byte ABI words - and `value` is wei as a decimal string.
 *
 * The addresses are placeholders on purpose. A live token address would be
 * wrong twice over: this response carries no chain identifier, so an address
 * that only has code on one chain silently no-ops when broadcast anywhere
 * else, and calldata a reader could sign turns the obvious smoke test - paste
 * the documented body into a signer - into an irreversible transfer. `to` is a
 * plainly fictitious contract and the recipient is the burn address, so the
 * bytes decode correctly and mean nothing.
 *
 * `to` is the target the caller broadcasts to on the workflow's own chain: the
 * workflow's contract for a single write, MULTICALL3 for a batch write
 * (lib/mcp/calldata.ts:352). It is unrelated to x-payment-info, which says
 * where the caller pays KeeperHub.
 *
 * Plural `examples` because this is an OpenAPI 3.1 document: singular
 * `example` is deprecated inside Schema Objects, and ERROR_SCHEMA already uses
 * the plural form.
 */
const WRITE_CALL_EXAMPLE = {
  type: "calldata",
  to: "0x1111111111111111111111111111111111111111",
  data: "0xa9059cbb000000000000000000000000000000000000000000000000000000000000dead00000000000000000000000000000000000000000000000000000000000f4240",
  value: "0",
};

function buildPathEntry(workflow: DiscoveryWorkflow): Record<string, unknown> {
  const isPaid = Number(workflow.priceUsdcPerCall ?? "0") > 0;
  const isWrite = workflow.workflowType === "write";

  const operation: Record<string, unknown> = {
    operationId: `call-${workflow.listedSlug}`,
    summary: workflow.name,
    description: workflow.description
      ? sanitizeDescription(workflow.description)
      : undefined,
  };

  // Canonical OpenAPI 3.x auth declaration. Paid routes leave `security`
  // unset (their auth comes via x-payment-info → 402); non-paid routes
  // declare `security: []` which OpenAPI defines as "no authentication
  // required". Discovery scanners (agentcash, x402scan, CDP Bazaar) read
  // the standard fields, not custom x-auth-mode extensions.
  // Both read and write listings can be paid: a priced write listing charges
  // for the unsigned calldata it returns, so it must not advertise
  // `security: []` on an endpoint that answers 402.
  if (!isPaid) {
    operation.security = [];
  }

  if (isWrite) {
    operation["x-workflow-type"] = "write";
  }

  if (isPaid) {
    operation["x-payment-info"] = {
      price: {
        mode: "fixed",
        amount: workflow.priceUsdcPerCall,
        currency: "USD",
      },
      protocols: [
        { x402: { network: "eip155:8453" } },
        { mpp: { method: "tempo", intent: "charge", currency: "USDC" } },
      ],
    };
  }

  // Always declare a request body for paid routes so scanners get a clean
  // input schema (validator complains: L3_INPUT_SCHEMA_MISSING). For
  // workflows whose owners haven't backfilled inputSchema in the DB, fall
  // back to an open object — better than nothing.
  if (workflow.inputSchema && "properties" in workflow.inputSchema) {
    operation.requestBody = {
      required: true,
      content: {
        "application/json": { schema: workflow.inputSchema },
      },
    };
  } else if (isPaid || isWrite) {
    // Fallback so paid+write routes always declare a body schema. Validators
    // (e.g. @agentcash/discovery) flag L3_INPUT_SCHEMA_MISSING when paid
    // routes have no requestBody at all. `type: object` already permits any
    // properties; no `additionalProperties: true` needed.
    operation.requestBody = {
      required: false,
      content: {
        "application/json": { schema: { type: "object" } },
      },
    };
  }

  const responses: Record<string, unknown> = {};

  if (isWrite) {
    responses["200"] = {
      description:
        "Unsigned transaction calldata, to be signed and broadcast on the workflow's own chain. The example is illustrative: its addresses are placeholders, and its `value` of 0 refers to native currency only - an ERC-20 transfer in `data` still moves tokens.",
      headers: RATE_LIMIT_HEADERS,
      content: {
        "application/json": {
          schema: {
            type: "object",
            properties: {
              type: { type: "string", const: "calldata" },
              to: { type: "string" },
              data: { type: "string" },
              value: { type: "string" },
            },
            examples: [WRITE_CALL_EXAMPLE],
          },
        },
      },
    };
  } else {
    responses["200"] = {
      description: "Workflow execution started",
      headers: RATE_LIMIT_HEADERS,
      content: {
        "application/json": {
          schema: {
            type: "object",
            properties: {
              executionId: { type: "string" },
              status: { type: "string", const: "running" },
            },
          },
        },
      },
    };
  }

  if (isPaid) {
    responses["402"] = {
      description:
        "Payment Required. The body carries the payment challenge described in x-payment-info; settle it and replay the request.",
      content: {
        "application/json": { schema: { $ref: "#/components/schemas/Error" } },
      },
    };
  }

  operation.responses = { ...responses, ...COMMON_ERROR_RESPONSES };
  operation.parameters = [VERSION_PARAMETER];

  return { post: operation };
}

/**
 * The endpoints an integrator reaches for before any workflow call: is the
 * service up, which chains does it support, what can I call, and does my
 * credential work. Documented here so the OpenAPI document describes a
 * verifiable API surface on its own, rather than only the marketplace listings
 * that happen to exist in the database at the moment it is generated.
 */
function discoveryPaths(): Record<string, Record<string, unknown>> {
  const listResponse = {
    description: "Listed workflows with their pricing and input schemas.",
    headers: RATE_LIMIT_HEADERS,
    content: { "application/json": { schema: { type: "object" } } },
  };
  return {
    "/api/health": {
      get: {
        operationId: "get-health",
        summary: "Service health",
        description:
          "Liveness probe. Answers without authentication and without touching the database.",
        security: [],
        parameters: [VERSION_PARAMETER],
        responses: {
          200: {
            description: "The service is up.",
            content: { "application/json": { schema: { type: "object" } } },
          },
          ...COMMON_ERROR_RESPONSES,
        },
      },
    },
    "/api/chains": {
      get: {
        operationId: "list-chains",
        summary: "Supported chains",
        description:
          "The live source of truth for supported chains, including each chain's support status. Public: answers whether or not a credential is supplied, so it tests reachability rather than a credential.",
        security: [],
        parameters: [VERSION_PARAMETER],
        responses: {
          200: {
            description: "Supported chains and their status.",
            content: { "application/json": { schema: { type: "object" } } },
          },
          ...COMMON_ERROR_RESPONSES,
        },
      },
    },
    "/api/mcp/workflows": {
      get: {
        operationId: "list-listed-workflows",
        summary: "Discover callable workflows",
        description:
          "Every listed marketplace workflow with its slug, price, and input schema. Enumerate slugs from here rather than guessing call paths.",
        security: [],
        parameters: [VERSION_PARAMETER],
        responses: { 200: listResponse, ...COMMON_ERROR_RESPONSES },
      },
    },
    "/api/keys": {
      get: {
        operationId: "verify-credential",
        summary: "Verify an organization API key",
        description:
          "The auth probe. 200 means the credential is valid and scoped to an organization; 401 means it is not. Point first-run scripts and health checks here.",
        security: [{ bearerAuth: [] }],
        parameters: [VERSION_PARAMETER],
        responses: {
          200: {
            description: "The credential is valid.",
            content: { "application/json": { schema: { type: "object" } } },
          },
          ...COMMON_ERROR_RESPONSES,
        },
      },
    },
  };
}

const STRICT_PARAMETER = {
  name: STRICT_HEADER,
  in: "header",
  required: false,
  description:
    "Set to `1` to reject, with 422 `NON_CANONICAL_DEFINITION`, any definition the server would rewrite on save. Omit to keep the lenient behaviour.",
  schema: { type: "string", enum: ["1"] },
} as const;

const WORKFLOW_META_SCHEMA = {
  type: "object",
  description: "Server-owned, read-only fields of a workflow.",
  required: [
    "id",
    "organizationId",
    "etag",
    "contentHash",
    "workflowType",
    "createdAt",
    "updatedAt",
    "deactivatedAt",
    "deletedAt",
    "disabledReason",
  ],
  properties: {
    id: { type: "string" },
    organizationId: { type: ["string", "null"] },
    etag: {
      type: ["string", "null"],
      description:
        'Strong ETag: `"<contentHash first 16 hex>-<updatedAt epoch ms>"`, quotes included.',
    },
    contentHash: {
      type: ["string", "null"],
      description:
        "Null for a reader outside the organization, or when the definition nests too deeply to hash. sha256 of the server's canonical serialization. A server-side value; compare definitions structurally instead.",
    },
    workflowType: { type: ["string", "null"], enum: ["read", "write", null] },
    createdAt: { type: "string", format: "date-time" },
    updatedAt: { type: "string", format: "date-time" },
    deactivatedAt: { type: ["string", "null"], format: "date-time" },
    deletedAt: { type: ["string", "null"], format: "date-time" },
    disabledReason: { type: ["string", "null"], enum: ["failure_alert", null] },
  },
} as const;

const WORKFLOW_SCHEMA = {
  type: "object",
  description:
    "A workflow. Existing top-level fields are unchanged; `meta` carries the server-owned fields. It is on create, import, update and a read of the current version, and on a list only with `?include=meta`. A read of a past version (`?version=N`) has none.",
  required: ["id", "name", "nodes", "edges"],
  properties: {
    id: { type: "string" },
    key: {
      type: ["string", "null"],
      description:
        "Optional org-scoped key, `^[a-z0-9][a-z0-9._/-]{0,127}$` with no empty, `.` or `..` segment.",
    },
    name: { type: "string" },
    description: { type: ["string", "null"] },
    enabled: { type: "boolean" },
    projectId: { type: ["string", "null"] },
    tagId: { type: ["string", "null"] },
    nodes: { type: "array", items: { type: "object" } },
    edges: { type: "array", items: { type: "object" } },
    meta: { $ref: "#/components/schemas/WorkflowMeta" },
  },
  additionalProperties: true,
} as const;

const DEFINITION_ISSUE_SCHEMA = {
  type: "object",
  required: ["path", "code", "message"],
  properties: {
    path: {
      type: "string",
      examples: [
        "nodes[3].data.config.conditionConfig.group.rules[0].operator",
      ],
    },
    code: {
      type: "string",
      description:
        "`NON_CANONICAL_VALUE`, `UNKNOWN_OPERATOR`, `UNSAFE_INTEGER`, `DEFINITION_TOO_DEEP`, or the code of a save gate that rejected the definition.",
    },
    message: { type: "string" },
    expected: { description: "The value the server would store instead." },
  },
} as const;

const DEFINITION_SCHEMA = {
  type: "object",
  required: ["nodes", "edges"],
  properties: {
    nodes: { type: "array", items: { type: "object" } },
    edges: { type: "array", items: { type: "object" } },
  },
} as const;

// Create, import and update keep the `{ error }` body they have always returned.
const LEGACY_ERROR_SCHEMA = {
  type: "object",
  required: ["error"],
  properties: { error: { type: "string" } },
} as const;

function jsonResponse(
  description: string,
  schema: Record<string, unknown>
): Record<string, unknown> {
  return {
    description,
    content: { "application/json": { schema } },
  };
}

const ENVELOPE_ERROR = { $ref: "#/components/schemas/Error" } as const;

const NON_CANONICAL_SCHEMA = {
  type: "object",
  required: ["error", "message", "issues"],
  properties: {
    error: { type: "string", const: "NON_CANONICAL_DEFINITION" },
    message: { type: "string" },
    issues: {
      type: "array",
      items: { $ref: "#/components/schemas/DefinitionIssue" },
    },
  },
} as const;

const UPGRADE_REQUIRED_SCHEMA = {
  type: "object",
  required: ["error", "code", "violations"],
  properties: {
    error: { type: "string" },
    code: { type: "string", const: "upgrade_required" },
    violations: {
      type: "array",
      items: {
        type: "object",
        properties: {
          featureId: { type: "string" },
          featureName: { type: "string" },
          requiredPlan: { type: "string" },
          actionType: { type: "string" },
          nodeIds: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
} as const;

const ETAG_HEADER = {
  ETag: {
    description: "Strong ETag of the workflow, equal to `meta.etag`.",
    schema: { type: "string" },
  },
} as const;

const IF_MATCH_PARAMETER = {
  name: "If-Match",
  in: "header",
  required: false,
  description:
    "An ETag from a previous response, or `*` for a workflow that must exist. A mismatch is 412 `PRECONDITION_FAILED` with `currentEtag` and nothing is written. Omit for last-write-wins.",
  schema: { type: "string" },
} as const;

const IF_NONE_MATCH_PARAMETER = {
  name: "If-None-Match",
  in: "header",
  required: false,
  description:
    "`*` means the key must not be in use: 412 `PRECONDITION_FAILED` when a workflow already has it.",
  schema: { type: "string", enum: ["*"] },
} as const;

const PRECONDITION_FAILED_RESPONSE = {
  description:
    "An `If-Match` or `If-None-Match` precondition did not hold. Nothing was written.",
  content: {
    "application/json": {
      schema: {
        type: "object",
        required: ["error", "message"],
        properties: {
          error: { type: "string", const: "PRECONDITION_FAILED" },
          message: { type: "string" },
          currentEtag: { type: ["string", "null"] },
        },
      },
    },
  },
} as const;

const KEY_CONFLICT_RESPONSE = jsonResponse(
  '`KEY_CONFLICT`: another workflow in the organization already uses the key. Or the workflow is deactivated and cannot be enabled: the body is `{ error: "Workflow is deactivated and cannot be enabled" }`.',
  {
    anyOf: [
      {
        type: "object",
        required: ["error", "message"],
        properties: {
          error: { type: "string", const: "KEY_CONFLICT" },
          message: { type: "string" },
        },
      },
      LEGACY_ERROR_SCHEMA,
    ],
  }
);

const INVALID_KEY_SCHEMA = {
  type: "object",
  required: ["error", "message"],
  properties: {
    error: { type: "string", const: "INVALID_KEY" },
    message: { type: "string" },
  },
} as const;

const KEY_OR_CALLER_INVALID =
  "The key is invalid: `INVALID_KEY` with `message`. The credential has no user or no active organization: the error envelope.";

const WRITE_CONTENTION_RESPONSE = {
  description:
    "`WRITE_CONTENTION`: the workflow kept changing while this save was checked, so nothing was written. Retry the request.",
  headers: { "Retry-After": RETRY_AFTER_HEADER },
  content: {
    "application/json": { schema: { $ref: "#/components/schemas/Error" } },
  },
} as const;

const SAVE_422_RESPONSE = jsonResponse(
  "Strict mode: the definition differs from its canonical form and `issues` lists each rewrite, or the definition is nested too deeply (`DEFINITION_TOO_DEEP`). Otherwise an action configuration is invalid (`INVALID_ACTION_CONFIG`).",
  {
    oneOf: [
      NON_CANONICAL_SCHEMA,
      {
        type: "object",
        required: ["error", "message", "invalidFields"],
        properties: {
          error: { type: "string", const: "INVALID_ACTION_CONFIG" },
          message: { type: "string" },
          invalidFields: { type: "array", items: { type: "object" } },
        },
      },
    ],
  }
);

const INSUFFICIENT_SCOPE_SCHEMA = {
  type: "object",
  required: [
    "error",
    "message",
    "retryable",
    "required_scope",
    "granted_scope",
  ],
  properties: {
    error: { type: "string", const: "insufficient_scope" },
    message: { type: "string" },
    retryable: { type: "boolean", const: false },
    required_scope: { type: "string" },
    granted_scope: { type: "string" },
  },
} as const;

const READ_SECURITY = [{ bearerAuth: [] }, { sessionCookie: [] }] as const;
// The same, plus no credential at all.
const ANONYMOUS_READ_SECURITY = [...READ_SECURITY, {}] as const;
const WRITE_SECURITY = [
  { bearerAuth: ["mcp:write"] },
  { sessionCookie: [] },
] as const;

const SIGN_IN_CHECK =
  "the session must first finish two-factor enrollment or sign-in verification (with a `code`).";
const SIGN_IN_CHECK_403 =
  "A session must first finish two-factor enrollment or sign-in verification. The body is `{ error, code }`, not the error envelope.";

const SCOPE_DENIED =
  "The key or token lacks the `mcp:write` scope (`insufficient_scope`).";
const SESSION_REFUSED =
  "A session can be refused (a viewer, an untrusted origin, a pending sign-in check) with the error envelope or `{ error, code }`, depending on the check.";
const VIEWER_REFUSED =
  "A member who may read the workflow but not edit it gets `{ error, code }` with `viewer_read_only`.";
const INTEGRATION_REFUSED =
  "An integration the definition references is not available to the organization: `{ error }`.";

/** 403 of a workflow write, with the refusals specific to the route. */
function workflowWriteForbidden(
  routeRefusals: string[]
): Record<string, unknown> {
  return jsonResponse(
    [SCOPE_DENIED, SESSION_REFUSED, ...routeRefusals].join(" "),
    { anyOf: [INSUFFICIENT_SCOPE_SCHEMA, ENVELOPE_ERROR, LEGACY_ERROR_SCHEMA] }
  );
}

const SESSION_SIGN_IN_REFUSED =
  "A session that must first finish two-factor enrollment or sign-in verification is refused with the error envelope or `{ error, code }`, depending on the check.";

/** 403 of a workflow read: only a session with a pending sign-in check. */
const WORKFLOW_READ_FORBIDDEN = jsonResponse(SESSION_SIGN_IN_REFUSED, {
  anyOf: [ENVELOPE_ERROR, LEGACY_ERROR_SCHEMA],
});

const READ_AUTH_NOTE =
  "Authenticate with an organization API key, an OAuth access token or a session. Any scope may read.";
const WRITE_AUTH_NOTE =
  "Authenticate with an organization API key, an OAuth access token or a session. A key or token needs the `mcp:write` scope (or `mcp:admin`); a key with no scope and a non-viewer session may write.";

function workflowResponse(description: string): Record<string, unknown> {
  return {
    description,
    headers: ETAG_HEADER,
    content: {
      "application/json": {
        schema: { $ref: "#/components/schemas/Workflow" },
      },
    },
  };
}

function workflowOperation(
  summary: string,
  operationId: string,
  requestSchema: Record<string, unknown>,
  successDescription: string,
  options: {
    strict: boolean;
    maxBytes?: boolean;
    notFound?: string;
    conflict?: string;
    forbidden: string[];
    /** The route also answers `{ error: "Unauthorized" }` for a credential with no user. */
    userlessUnauthorized?: boolean;
  }
): Record<string, unknown> {
  const { strict } = options;
  return {
    operationId,
    summary,
    description: WRITE_AUTH_NOTE,
    security: WRITE_SECURITY,
    parameters: strict
      ? [VERSION_PARAMETER, STRICT_PARAMETER]
      : [VERSION_PARAMETER],
    requestBody: {
      required: true,
      content: { "application/json": { schema: requestSchema } },
    },
    responses: {
      200: workflowResponse(successDescription),
      ...COMMON_ERROR_RESPONSES,
      400: jsonResponse(
        "The request is invalid, or in lenient mode the definition is nested too deeply. The body is `{ error }`.",
        LEGACY_ERROR_SCHEMA
      ),
      402: jsonResponse(
        "The plan does not include an action in the definition. `code` is `upgrade_required` and `violations` names each feature and node.",
        UPGRADE_REQUIRED_SCHEMA
      ),
      ...(options.userlessUnauthorized
        ? {
            401: jsonResponse(
              "No valid credential (error envelope), or the credential has no user (`{ error }`).",
              { anyOf: [ENVELOPE_ERROR, LEGACY_ERROR_SCHEMA] }
            ),
          }
        : {}),
      403: workflowWriteForbidden(options.forbidden),
      ...(options.notFound
        ? { 404: jsonResponse(options.notFound, LEGACY_ERROR_SCHEMA) }
        : {}),
      409: jsonResponse(
        options.conflict ?? "No active organization. The body is `{ error }`.",
        LEGACY_ERROR_SCHEMA
      ),
      ...(options.maxBytes
        ? {
            413: jsonResponse(
              "The body is over 1 MiB. The body is `{ error }`.",
              LEGACY_ERROR_SCHEMA
            ),
          }
        : {}),
      ...(strict ? { 422: SAVE_422_RESPONSE } : {}),
      500: jsonResponse(
        "The save failed. The body is `{ error }`.",
        LEGACY_ERROR_SCHEMA
      ),
    },
  };
}

/** Get, put and delete a workflow by its org-scoped key. */
function byKeyPath(): Record<string, unknown> {
  const key = {
    name: "key",
    in: "path",
    required: true,
    description:
      "The workflow key. It may contain `/`; escape each segment and keep the slashes.",
    schema: { type: "string" },
  };
  const putResponse = (description: string): Record<string, unknown> => {
    const response = workflowResponse(description) as {
      content: Record<string, { schema: unknown }>;
    };
    return {
      ...response,
      content: {
        "application/json": {
          schema: {
            allOf: [
              response.content["application/json"].schema,
              {
                type: "object",
                required: ["changed"],
                properties: { changed: { type: "boolean" } },
              },
            ],
          },
        },
      },
    };
  };
  const saveResponses = (
    workflowOperation(
      "Create or replace a workflow by key",
      "put-workflow-by-key",
      { type: "object" },
      "The saved workflow.",
      {
        strict: true,
        maxBytes: true,
        forbidden: [INTEGRATION_REFUSED, VIEWER_REFUSED],
      }
    ) as { responses: Record<string, unknown> }
  ).responses;
  return {
    get: {
      operationId: "get-workflow-by-key",
      summary: "Read a workflow by key",
      description: READ_AUTH_NOTE,
      security: READ_SECURITY,
      parameters: [VERSION_PARAMETER, key],
      responses: {
        200: workflowResponse("The workflow."),
        ...COMMON_ERROR_RESPONSES,
        400: jsonResponse(KEY_OR_CALLER_INVALID, {
          anyOf: [INVALID_KEY_SCHEMA, ENVELOPE_ERROR],
        }),
        403: WORKFLOW_READ_FORBIDDEN,
      },
    },
    put: {
      operationId: "put-workflow-by-key",
      summary: "Create or replace a workflow by key",
      description: `Strict, as if \`${STRICT_HEADER}: 1\` were sent, and a full replace: omitted optional fields reset to their defaults. A save that changes nothing returns 200 with \`changed: false\` and writes nothing; node positions are not part of that comparison, so a save that only moves nodes changes nothing. A create also checks template syntax, as a replace does. The body is limited to 1 MiB. ${WRITE_AUTH_NOTE}`,
      security: WRITE_SECURITY,
      parameters: [
        VERSION_PARAMETER,
        IF_MATCH_PARAMETER,
        IF_NONE_MATCH_PARAMETER,
        key,
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["name", "nodes", "edges"],
              properties: {
                name: { type: "string" },
                description: { type: ["string", "null"] },
                enabled: { type: "boolean" },
                projectId: { type: ["string", "null"] },
                tagId: { type: ["string", "null"] },
                nodes: { type: "array", items: { type: "object" } },
                edges: { type: "array", items: { type: "object" } },
              },
            },
          },
        },
      },
      responses: {
        ...saveResponses,
        200: putResponse("The workflow was replaced, or already matched."),
        201: putResponse("The workflow was created."),
        400: jsonResponse(
          `${KEY_OR_CALLER_INVALID} The body or a field is invalid: the error envelope with \`invalid_input\`. A save gate rejected the definition: \`{ error }\`, with \`message\` for most.`,
          { anyOf: [INVALID_KEY_SCHEMA, ENVELOPE_ERROR, LEGACY_ERROR_SCHEMA] }
        ),
        500: { $ref: "#/components/responses/InternalError" },
        404: jsonResponse(
          "The workflow is not visible to the caller (error envelope), or the `projectId` or `tagId` is not in this organization (`{ error }`).",
          { anyOf: [ENVELOPE_ERROR, LEGACY_ERROR_SCHEMA] }
        ),
        409: KEY_CONFLICT_RESPONSE,
        412: PRECONDITION_FAILED_RESPONSE,
        503: WRITE_CONTENTION_RESPONSE,
      },
    },
    delete: {
      operationId: "delete-workflow-by-key",
      summary: "Delete a workflow by key",
      description: `Soft delete that keeps run history. With \`purgeHistory=true\` the runs are removed as well. ${WRITE_AUTH_NOTE}`,
      security: WRITE_SECURITY,
      parameters: [
        VERSION_PARAMETER,
        key,
        {
          name: "purgeHistory",
          in: "query",
          required: false,
          schema: { type: "boolean" },
        },
      ],
      responses: {
        204: { description: "The workflow was deleted." },
        ...COMMON_ERROR_RESPONSES,
        400: jsonResponse(KEY_OR_CALLER_INVALID, {
          anyOf: [INVALID_KEY_SCHEMA, ENVELOPE_ERROR],
        }),
        403: workflowWriteForbidden([VIEWER_REFUSED]),
      },
    },
  };
}

/** Workflow create, import, read, update and the canonicalize dry run. */
function workflowPaths(): Record<string, Record<string, unknown>> {
  const workflowId = {
    name: "workflowId",
    in: "path",
    required: true,
    schema: { type: "string" },
  };
  return {
    "/api/workflows": {
      get: {
        operationId: "list-workflows",
        summary: "List the organization's workflows",
        description: `Without credentials the list is empty; a bearer credential that is refused is a 401. ${READ_AUTH_NOTE}`,
        security: ANONYMOUS_READ_SECURITY,
        parameters: [
          VERSION_PARAMETER,
          {
            name: "limit",
            in: "query",
            required: false,
            description:
              "Page size, 1 to the maximum page size. A value over the maximum is a 400, not a clamp. Without it the whole list is returned.",
            schema: { type: "integer", minimum: 1 },
          },
          {
            name: "offset",
            in: "query",
            required: false,
            description: "Rows to skip, 0 or more. Requires `limit`.",
            schema: { type: "integer", minimum: 0 },
          },
          {
            name: "projectId",
            in: "query",
            required: false,
            description: "Only workflows in this project.",
            schema: { type: "string" },
          },
          {
            name: "tagId",
            in: "query",
            required: false,
            description: "Only workflows with this tag.",
            schema: { type: "string" },
          },
          {
            name: "include",
            in: "query",
            required: false,
            description:
              "Comma-separated extras. `meta` adds the server-owned `meta` object to each item; without it the items carry the same fields as before.",
            schema: { type: "string", examples: ["meta"] },
          },
        ],
        responses: {
          200: {
            description: "The workflows, as a bare array.",
            content: {
              "application/json": {
                schema: {
                  type: "array",
                  items: { $ref: "#/components/schemas/Workflow" },
                },
              },
            },
          },
          ...COMMON_ERROR_RESPONSES,
          401: jsonResponse(
            "A bearer credential was sent and refused. The body is `{ error }`.",
            LEGACY_ERROR_SCHEMA
          ),
          403: WORKFLOW_READ_FORBIDDEN,
        },
      },
    },
    "/api/workflows/create": {
      post: workflowOperation(
        "Create a workflow",
        "create-workflow",
        {
          type: "object",
          required: ["name", "nodes", "edges"],
          properties: {
            name: { type: "string" },
            description: { type: "string" },
            enabled: { type: "boolean" },
            projectId: { type: "string" },
            tagId: { type: "string" },
            nodes: { type: "array", items: { type: "object" } },
            edges: { type: "array", items: { type: "object" } },
          },
        },
        "The created workflow.",
        {
          strict: true,
          notFound: "The `projectId` or `tagId` is not in this organization.",
          forbidden: [INTEGRATION_REFUSED],
          userlessUnauthorized: true,
        }
      ),
    },
    "/api/workflows/import": {
      post: workflowOperation(
        "Import a workflow export",
        "import-workflow",
        { type: "object", required: ["version", "workflow", "nodes", "edges"] },
        "The imported workflow.",
        {
          strict: true,
          maxBytes: true,
          forbidden: [
            INTEGRATION_REFUSED,
            "An anonymous session cannot import: `{ error }`.",
          ],
          userlessUnauthorized: true,
        }
      ),
    },
    "/api/workflows/{workflowId}": {
      get: {
        operationId: "get-workflow",
        summary: "Read a workflow",
        description: `A public or unlisted workflow is readable without credentials, with its private fields removed. ${READ_AUTH_NOTE}`,
        security: ANONYMOUS_READ_SECURITY,
        parameters: [VERSION_PARAMETER, workflowId],
        responses: {
          200: workflowResponse("The workflow."),
          ...COMMON_ERROR_RESPONSES,
          400: jsonResponse(
            "`version` is not a number. The body is `{ error }`.",
            LEGACY_ERROR_SCHEMA
          ),
          403: jsonResponse(
            `\`version\` was asked without full access to the workflow: \`{ error: "Forbidden" }\`. ${SESSION_SIGN_IN_REFUSED}`,
            { anyOf: [ENVELOPE_ERROR, LEGACY_ERROR_SCHEMA] }
          ),
          404: jsonResponse(
            "The workflow does not exist or the caller may not see it, or the version does not exist. The body is `{ error }`.",
            LEGACY_ERROR_SCHEMA
          ),
          500: jsonResponse(
            "An unexpected server fault. The body is `{ error }`.",
            LEGACY_ERROR_SCHEMA
          ),
        },
      },
      patch: (() => {
        const operation = workflowOperation(
          "Update a workflow",
          "update-workflow",
          { type: "object", additionalProperties: true },
          "The updated workflow.",
          {
            strict: true,
            notFound:
              "The workflow does not exist or is not editable, or the `projectId` or `tagId` is not in this organization.",
            conflict:
              "The workflow is deactivated and cannot be enabled, or the key is already in use (`KEY_CONFLICT`). The body is `{ error }`.",
            forbidden: [INTEGRATION_REFUSED, VIEWER_REFUSED],
          }
        ) as { responses: Record<string, unknown> };
        return {
          ...operation,
          parameters: [
            VERSION_PARAMETER,
            STRICT_PARAMETER,
            IF_MATCH_PARAMETER,
            workflowId,
          ],
          responses: {
            ...operation.responses,
            412: PRECONDITION_FAILED_RESPONSE,
          },
        };
      })(),
      delete: {
        operationId: "delete-workflow",
        summary: "Delete a workflow",
        description: `Soft delete. A workflow with run history is refused unless \`force=true\`, which also removes the runs. Returns 200, not 204. ${WRITE_AUTH_NOTE}`,
        security: WRITE_SECURITY,
        parameters: [
          VERSION_PARAMETER,
          workflowId,
          {
            name: "force",
            in: "query",
            required: false,
            schema: { type: "boolean" },
          },
        ],
        responses: {
          200: jsonResponse("The workflow was deleted.", {
            type: "object",
            required: ["success"],
            properties: { success: { type: "boolean", const: true } },
          }),
          ...COMMON_ERROR_RESPONSES,
          403: workflowWriteForbidden([VIEWER_REFUSED]),
          404: jsonResponse(
            "The workflow does not exist or the caller may not see it. The body is `{ error }`.",
            LEGACY_ERROR_SCHEMA
          ),
          409: jsonResponse(
            "The workflow has run history and `force` is not `true`. The body is `{ error }`, with `hasExecutions` when the check found the runs.",
            {
              type: "object",
              required: ["error"],
              properties: {
                error: { type: "string" },
                hasExecutions: { type: "boolean", const: true },
              },
            }
          ),
          500: jsonResponse(
            "An unexpected server fault. The body is `{ error }`.",
            LEGACY_ERROR_SCHEMA
          ),
        },
      },
    },
    "/api/workflows/by-key/{key}": byKeyPath(),
    "/api/workflows/canonicalize": {
      post: {
        operationId: "canonicalize-workflow",
        summary: "Validate a definition without saving it",
        description:
          "Runs the strict sanitizer and the gates a PUT by key runs (the create gates plus template syntax) and writes nothing. Returns 200 even when the definition is invalid; `issues` are what a real save would return. An empty `nodes` list is canonicalized to the default trigger and action; `contentHash` is then null (the default ids are random) and `warnings` carries `DEFAULT_NODES`. Edges sent with an empty `nodes` list are replaced by the default edge and reported as an issue. It writes nothing but still needs the `mcp:write` scope.",
        security: WRITE_SECURITY,
        parameters: [VERSION_PARAMETER],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                ...DEFINITION_SCHEMA,
                properties: {
                  ...DEFINITION_SCHEMA.properties,
                  enabled: { type: "boolean" },
                },
              },
            },
          },
        },
        responses: {
          ...COMMON_ERROR_RESPONSES,
          200: {
            description: "The canonical definition and any issues.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: [
                    "valid",
                    "canonical",
                    "contentHash",
                    "issues",
                    "warnings",
                  ],
                  properties: {
                    valid: { type: "boolean" },
                    canonical: DEFINITION_SCHEMA,
                    contentHash: {
                      type: ["string", "null"],
                      description:
                        "Null for an empty `nodes` list, or when the definition is too deep to hash.",
                    },
                    issues: {
                      type: "array",
                      items: { $ref: "#/components/schemas/DefinitionIssue" },
                    },
                    warnings: { type: "array", items: { type: "object" } },
                  },
                },
              },
            },
          },
          400: jsonResponse(
            "The body is not JSON, `nodes` or `edges` is not an array of objects, or `projectId` or `tagId` is not a string or null.",
            ENVELOPE_ERROR
          ),
          403: workflowWriteForbidden([]),
          413: jsonResponse(
            "The body is over 1 MiB. `error` is `payload_too_large`.",
            ENVELOPE_ERROR
          ),
        },
      },
    },
  };
}

const TIMESTAMP = { type: "string", format: "date-time" } as const;

const PROJECT_SCHEMA = {
  type: "object",
  description: "A project as stored.",
  required: [
    "id",
    "name",
    "description",
    "color",
    "organizationId",
    "userId",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    description: { type: ["string", "null"] },
    color: { type: ["string", "null"], examples: ["#4A90D9"] },
    organizationId: { type: "string" },
    userId: { type: "string", description: "The user who created it." },
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
  },
} as const;

const TAG_SCHEMA = {
  type: "object",
  description: "An organization tag as stored.",
  required: [
    "id",
    "name",
    "color",
    "organizationId",
    "userId",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    color: { type: "string", examples: ["#4A90D9"] },
    organizationId: { type: "string" },
    userId: { type: "string", description: "The user who created it." },
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
  },
} as const;

const WORKFLOW_COUNT = {
  type: "integer",
  minimum: 0,
  description: "Workflows assigned to it, not counting deleted ones.",
} as const;

function withCountsAndCreator(ref: string): Record<string, unknown> {
  return {
    allOf: [
      { $ref: ref },
      {
        type: "object",
        required: [
          "workflowCount",
          "createdByName",
          "createdByEmail",
          "createdByRole",
        ],
        properties: {
          workflowCount: WORKFLOW_COUNT,
          createdByName: { type: ["string", "null"] },
          createdByEmail: { type: ["string", "null"] },
          createdByRole: {
            type: ["string", "null"],
            description: "The creator's role in the organization.",
          },
        },
      },
    ],
  };
}

type OrgResourceSpec = {
  /** Singular noun, as in the routes' messages: "project", "tag". */
  noun: string;
  /** Collection path, without the id segment. */
  path: string;
  idParameter: string;
  schemaName: string;
  createBody: Record<string, unknown>;
  updateBody: Record<string, unknown>;
  updateInvalid: string;
  deleteEffect: string;
};

/** List, create, read, update and delete for projects and organization tags. */
function orgResourcePaths(
  spec: OrgResourceSpec
): Record<string, Record<string, unknown>> {
  const { noun, idParameter } = spec;
  const ref = `#/components/schemas/${spec.schemaName}`;
  const capitalised = noun.charAt(0).toUpperCase() + noun.slice(1);
  const id = {
    name: idParameter,
    in: "path",
    required: true,
    schema: { type: "string" },
  };
  const legacy = (description: string): Record<string, unknown> =>
    jsonResponse(
      `${description} The body is \`{ error }\`.`,
      LEGACY_ERROR_SCHEMA
    );
  const orgNotFound =
    "`X-Organization-Id` names an organization the session is not a member of (`Organization not found`)";
  const notFound = `The ${noun} does not exist or belongs to another organization (\`${capitalised} not found\`), or ${orgNotFound}.`;
  const legacyAuthErrors = {
    401: legacy("No valid credential (`Unauthorized`)."),
    404: legacy(`${orgNotFound}.`),
    500: legacy("An unexpected server fault."),
  };
  const writeErrors = {
    ...COMMON_ERROR_RESPONSES,
    ...legacyAuthErrors,
    403: jsonResponse(
      `The key or token lacks the \`mcp:write\` scope (\`insufficient_scope\`). Otherwise \`{ error }\`: the caller is a viewer, a session request came from an untrusted origin, or ${SIGN_IN_CHECK}`,
      { anyOf: [INSUFFICIENT_SCOPE_SCHEMA, LEGACY_ERROR_SCHEMA] }
    ),
  };

  return {
    [spec.path]: {
      get: {
        operationId: `list-${noun}s`,
        summary: `List the organization's ${noun}s`,
        description: `Ordered by name, each with its workflow count and creator. ${READ_AUTH_NOTE}`,
        security: READ_SECURITY,
        parameters: [VERSION_PARAMETER],
        responses: {
          200: jsonResponse(`The ${noun}s, as a bare array.`, {
            type: "array",
            items: withCountsAndCreator(ref),
          }),
          ...COMMON_ERROR_RESPONSES,
          ...legacyAuthErrors,
          400: legacy("The caller has no active organization."),
          403: jsonResponse(SIGN_IN_CHECK_403, LEGACY_ERROR_SCHEMA),
        },
      },
      post: {
        operationId: `create-${noun}`,
        summary: `Create a ${noun}`,
        description: WRITE_AUTH_NOTE,
        security: WRITE_SECURITY,
        parameters: [VERSION_PARAMETER],
        requestBody: {
          required: true,
          content: { "application/json": { schema: spec.createBody } },
        },
        responses: {
          201: jsonResponse(`The created ${noun}.`, {
            allOf: [
              { $ref: ref },
              {
                type: "object",
                required: ["workflowCount"],
                properties: { workflowCount: { type: "integer", const: 0 } },
              },
            ],
          }),
          ...writeErrors,
          400: legacy(
            "`name` is missing or blank (`Name is required`), the caller has no active organization, or the API key has no creating user."
          ),
        },
      },
    },
    [`${spec.path}/{${idParameter}}`]: {
      get: {
        operationId: `get-${noun}`,
        summary: `Read a ${noun}`,
        description: `With its workflow count and creator. ${READ_AUTH_NOTE} Every error uses the error envelope.`,
        security: READ_SECURITY,
        parameters: [VERSION_PARAMETER, id],
        responses: {
          200: jsonResponse(`The ${noun}.`, withCountsAndCreator(ref)),
          ...COMMON_ERROR_RESPONSES,
          400: errorResponse(
            "The caller has no active organization. `error` is `invalid_input`."
          ),
          403: jsonResponse(SIGN_IN_CHECK_403, LEGACY_ERROR_SCHEMA),
          404: errorResponse(`${notFound} \`error\` is \`not_found\`.`),
        },
      },
      patch: {
        operationId: `update-${noun}`,
        summary: `Update a ${noun}`,
        description: `Only the fields sent change. ${WRITE_AUTH_NOTE}`,
        security: WRITE_SECURITY,
        parameters: [VERSION_PARAMETER, id],
        requestBody: {
          required: true,
          content: { "application/json": { schema: spec.updateBody } },
        },
        responses: {
          200: jsonResponse(
            `The updated ${noun}, without its workflow count or creator.`,
            { $ref: ref }
          ),
          ...writeErrors,
          400: legacy(
            `${spec.updateInvalid}, or the caller has no active organization.`
          ),
          404: legacy(notFound),
        },
      },
      delete: {
        operationId: `delete-${noun}`,
        summary: `Delete a ${noun}`,
        description: `${spec.deleteEffect} ${WRITE_AUTH_NOTE}`,
        security: WRITE_SECURITY,
        parameters: [VERSION_PARAMETER, id],
        responses: {
          200: jsonResponse(`The ${noun} was deleted.`, {
            type: "object",
            required: ["success"],
            properties: { success: { type: "boolean", const: true } },
          }),
          ...writeErrors,
          400: legacy("The caller has no active organization."),
          404: legacy(notFound),
        },
      },
    },
  };
}

const COLOR_INPUT = {
  type: "string",
  description:
    "A color such as `#7B61FF`. Omitted or empty, one is picked from the default palette.",
} as const;

function projectAndTagPaths(): Record<string, Record<string, unknown>> {
  return {
    ...orgResourcePaths({
      noun: "project",
      path: "/api/projects",
      idParameter: "projectId",
      schemaName: "Project",
      createBody: {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string", description: "Trimmed; must not be blank." },
          description: {
            type: "string",
            description: "Trimmed; blank is stored as null.",
          },
          color: COLOR_INPUT,
        },
      },
      updateBody: {
        type: "object",
        properties: {
          name: { type: "string", description: "Trimmed; must not be blank." },
          description: {
            type: ["string", "null"],
            description: "Trimmed; blank or null clears it.",
          },
          color: {
            type: ["string", "null"],
            description: "Empty or null clears it.",
          },
        },
      },
      updateInvalid: "`name` is blank (`Name cannot be empty`)",
      deleteEffect:
        "Its workflows are kept and lose their project. Returns 200, not 204.",
    }),
    ...orgResourcePaths({
      noun: "tag",
      path: "/api/tags",
      idParameter: "tagId",
      schemaName: "Tag",
      createBody: {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string", description: "Trimmed; must not be blank." },
          color: COLOR_INPUT,
        },
      },
      updateBody: {
        type: "object",
        properties: {
          name: { type: "string", description: "Trimmed; must not be blank." },
          color: { type: "string", description: "Must not be empty." },
        },
      },
      updateInvalid:
        "`name` is blank (`Name cannot be empty`), `color` is empty or null (`Color cannot be empty`)",
      deleteEffect:
        "Its workflows are kept and lose the tag. Returns 200, not 204.",
    }),
  };
}

export async function GET(request: Request): Promise<Response> {
  const baseUrl = deriveBaseUrl(request);

  const rows = await db
    .select(DISCOVERY_COLUMNS)
    .from(workflows)
    .where(and(eq(workflows.isListed, true), workflowNotDeleted()));

  const paths: Record<string, Record<string, unknown>> = {};

  for (const row of rows as DiscoveryWorkflow[]) {
    if (!row.listedSlug) {
      continue;
    }
    paths[`/api/mcp/workflows/${row.listedSlug}/call`] = buildPathEntry(row);
  }

  const doc = {
    openapi: "3.1.0",
    info: {
      title: "KeeperHub",
      version: `${API_VERSION}.0.0`,
      description:
        "Web3 workflow automation platform. Workflows are callable by AI agents via REST or MCP.",
      "x-guidance": [
        "KeeperHub exposes workflows as REST endpoints under /api/mcp/workflows/{slug}/call.",
        "Each workflow has a slug, accepts a JSON body, and returns a JSON response with `executionId`, `status`, and `output`.",
        "Auth: paid workflows return HTTP 402 with x402/MPP payment info on the first call; pay (e.g. via agentcash, openclaw, or any x402 client) and replay. Free workflows can be called directly.",
        "Categories of workflows include: DeFi yield/risk reads (e.g. usdc-yield-rates-aave-vs-compound, aave-v3-health-check, defi-risk-snapshot), tipping primitives (microtip), and write-type workflows that return unsigned calldata for the caller to sign and broadcast.",
        "",
        "## Worked examples",
        "",
        "### Example 1: Compare USDC yield (paid, $0.01)",
        "POST /api/mcp/workflows/usdc-yield-rates-aave-vs-compound/call",
        "Body: {}",
        'Response (after payment): { executionId, status: "success", output: { result: { rates: [...], bestRate, bestProtocol } } }',
        "",
        "### Example 2: Aave v3 health check (paid, $0.01)",
        "POST /api/mcp/workflows/aave-v3-health-check/call",
        'Body: { "address": "0x..." }',
        'Response (after payment): { executionId, status: "success", output: { result: { healthFactor, totalCollateralUSD, totalDebtUSD, riskLevel } } }',
        "",
        "### Example 3: Discover available workflows (free)",
        "GET /api/mcp/workflows  (returns the list of all listed workflows + pricing)",
        "GET /openapi.json       (this document; full schema for every workflow)",
        "",
        "When in doubt, fetch /openapi.json and read the per-workflow `x-payment-info`, `security`, and `requestBody` fields.",
        "",
        "## Errors, versioning, and rate limits",
        "",
        "Every failure returns the same envelope: `{ error, detail, hint?, docs?, request_id }`. Branch on `error` (a stable snake_case code) and never on `detail`. See `components.schemas.Error` and `x-error-model`.",
        `Pin a call to a version with the \`KeeperHub-Version: ${API_VERSION}\` request header; omit it to track the current version. Breaking changes ship as a new version, announced with \`Deprecation\` and \`Sunset\` headers at least ${DEPRECATION_NOTICE_DAYS} days apart. See \`x-api-versioning\`.`,
        "Limited endpoints return `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset` (delta seconds), plus the legacy `X-RateLimit-*` spellings, and `Retry-After` on a 429. Self-throttle from those rather than backing off blindly.",
      ].join("\n"),
    },
    // Machine-readable restatement of the three contracts above, so a scanner
    // does not have to read info.description prose to find them.
    "x-api-versioning": {
      current: API_VERSION,
      strategy: "header",
      header: VERSION_PARAMETER.name,
      supported: [API_VERSION],
      policy:
        "Additive changes (new endpoints, new optional fields, new enum members) ship inside the current version. Breaking changes ship as a new version and never in place.",
      deprecation: {
        headers: ["Deprecation", "Sunset", "Link"],
        deprecationHeader:
          'RFC 9745. Present once an endpoint, a version, or one accepted request shape is deprecated; carries the date the deprecation took effect as a Structured Fields Date - an "@" sigil followed by integer seconds since the Unix epoch, e.g. "@1789516800". Not an HTTP-date; Sunset is.',
        sunsetHeader:
          "RFC 8594. The earliest date the deprecated thing may stop being accepted, as an HTTP-date. Where an endpoint or a version is deprecated, that is the date it may stop answering. Where only one accepted request shape is deprecated, the endpoint keeps answering and the shape stops being accepted; the Link target says which case applies.",
        linkHeader:
          'Link: <url>; rel="deprecation" points at the migration note.',
        minimumNoticeDays: DEPRECATION_NOTICE_DAYS,
      },
    },
    "x-error-model": {
      mediaType: "application/json",
      schema: "#/components/schemas/Error",
      codeField: "error",
      messageField: "detail",
      correlationField: "request_id",
      correlationHeader: "x-request-id",
      codes: [...ERROR_CODES],
    },
    "x-rate-limits": {
      headers: Object.keys(RATE_LIMIT_HEADERS),
      retryAfterHeader: "Retry-After",
      pollIntervalHeader: "X-Poll-Interval-Hint",
      pollIntervalBodyField: "pollIntervalHint",
      documented: `${docsUrl()}/api/errors`,
    },
    "x-service-info": {
      categories: ["web3", "automation", "blockchain"],
      docs: { homepage: docsUrl() },
      developerPortal: `${docsUrl()}/platform-reference`,
      errors: `${docsUrl()}/api/errors`,
      mcp: {
        card: `${baseUrl}/.well-known/mcp.json`,
        endpoint: `${baseUrl}/mcp`,
        publicEndpoint: `${baseUrl}/mcp/public`,
        transport: "streamable-http",
      },
      cli: {
        name: "kh",
        install: "brew install keeperhub/tap/kh",
        docs: `${docsUrl()}/cli/quickstart`,
      },
      sandbox: {
        // No separate sandbox host: the supported testnets plus preflight
        // simulation are the test environment.
        testnets: [
          { name: "Ethereum Sepolia", chainId: 11_155_111 },
          { name: "Base Sepolia", chainId: 84_532 },
        ],
        simulation:
          "Direct-execution tools accept simulate: true, which reports whether a transaction would revert without broadcasting it. EVM chains only.",
        docs: `${docsUrl()}/platform-reference`,
      },
    },
    servers: [{ url: baseUrl }],
    components: {
      schemas: {
        Error: ERROR_SCHEMA,
        Workflow: WORKFLOW_SCHEMA,
        WorkflowMeta: WORKFLOW_META_SCHEMA,
        DefinitionIssue: DEFINITION_ISSUE_SCHEMA,
        Project: PROJECT_SCHEMA,
        Tag: TAG_SCHEMA,
      },
      headers: { ...RATE_LIMIT_HEADERS, "Retry-After": RETRY_AFTER_HEADER },
      parameters: { KeeperHubVersion: VERSION_PARAMETER },
      responses: {
        InvalidInput: errorResponse(
          "The request body or query failed validation. `error` is `invalid_input`."
        ),
        Unauthorized: errorResponse(
          "The credential is missing, malformed, or revoked. `error` is `unauthorized`."
        ),
        InsufficientScope: errorResponse(
          "The credential is valid but not permitted for this operation. `error` is `insufficient_scope`."
        ),
        NotFound: errorResponse(
          "The route or the resource does not exist. `error` is `not_found`."
        ),
        Conflict: errorResponse(
          "The request contradicts current state, for example a reused idempotency key with a different body. `error` is `conflict`."
        ),
        RateLimited: errorResponse(
          "A published rate limit was exceeded. `error` is `rate_limited`. Wait for `Retry-After` seconds before retrying.",
          { ...RATE_LIMIT_HEADERS, "Retry-After": RETRY_AFTER_HEADER }
        ),
        InternalError: errorResponse(
          "An unexpected server fault. `error` is `internal_error`. Retry with backoff and quote `request_id` if it persists."
        ),
      },
      // Declared for discovery only. Paid operations deliberately leave
      // `security` unset — the HTTP 402 challenge-response conveys auth (see
      // x-payment-info). These schemes document the supported payment/identity
      // mechanisms for scanners; they are not referenced per-operation.
      securitySchemes: {
        x402: {
          type: "http",
          scheme: "Payment",
          description:
            "x402 challenge-response payment. The first unpaid call returns HTTP 402 with payment requirements; the client signs that payment and replays the request.",
        },
        siwx: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "CAIP-122",
          description:
            "Sign-In with X identity proof (CAIP-122) for compatible agent clients. KeeperHub workflow calls primarily use x402 payment discovery today.",
        },
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "An organization API key (prefix `kh_`) or an OAuth access token, sent as `Authorization: Bearer <token>`. Create an organization key from the API Keys screen; verify it with GET /api/keys. An operation that lists `mcp:write` here needs a key or token with that scope or `mcp:admin`; a key created without a scope has full access.",
        },
        sessionCookie: {
          type: "apiKey",
          in: "cookie",
          name: "better-auth.session_token",
          description:
            "The session of a user signed in to the app (`__Secure-better-auth.session_token` over HTTPS). A session carries no scope; a viewer's session can only read. State-changing requests must come from a trusted origin. `X-Organization-Id` picks one of the user's organizations.",
        },
      },
    },
    paths: {
      ...discoveryPaths(),
      ...workflowPaths(),
      ...projectAndTagPaths(),
      ...paths,
    },
  };

  return Response.json(doc, {
    headers: {
      "Cache-Control": "public, max-age=300, stale-while-revalidate=600",
    },
  });
}
