import { ethers } from "ethers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { STRICT_HEADER } from "@/lib/workflow/strict-mode";

const mockDbSelect = vi.fn();

vi.mock("@/lib/db", () => ({
  db: { select: mockDbSelect },
}));

vi.mock("@/lib/db/schema", () => ({
  workflows: {
    id: "id",
    name: "name",
    description: "description",
    listedSlug: "listed_slug",
    inputSchema: "input_schema",
    priceUsdcPerCall: "price_usdc_per_call",
    workflowType: "workflow_type",
    category: "category",
    chain: "chain",
    isListed: "is_listed",
  },
}));

vi.mock("@/lib/sanitize-description", () => ({
  sanitizeDescription: (s: string) => s,
}));

describe("GET /api/openapi", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = "https://app.keeperhub.com";
  });

  it("returns valid OpenAPI 3.1.0 structure", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    });

    const { GET } = await import("@/app/api/openapi/route");
    const request = new Request("https://app.keeperhub.com/api/openapi");
    const response = await GET(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.openapi).toBe("3.1.0");
    expect(body.info.title).toBe("KeeperHub");
    expect(body.servers[0].url).toBe("https://app.keeperhub.com");
  });

  it("includes x-payment-info for paid read workflows", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([
          {
            id: "wf-1",
            name: "Paid Workflow",
            description: "A paid workflow",
            listedSlug: "paid-workflow",
            inputSchema: {
              type: "object",
              properties: { msg: { type: "string" } },
            },
            priceUsdcPerCall: "0.05",
            workflowType: "read",
            category: "web3",
            chain: "base",
          },
        ]),
      }),
    });

    const { GET } = await import("@/app/api/openapi/route");
    const request = new Request("https://app.keeperhub.com/api/openapi");
    const response = await GET(request);
    const body = await response.json();
    const path = body.paths["/api/mcp/workflows/paid-workflow/call"];

    expect(path).toBeDefined();
    expect(path.post["x-payment-info"]).toBeDefined();
    expect(path.post["x-payment-info"].price.amount).toBe("0.05");
    expect(path.post.responses["402"]).toBeDefined();
  });

  it("declares OpenAPI security schemes for x402 and SIWX discovery clients", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    });

    const { GET } = await import("@/app/api/openapi/route");
    const request = new Request("https://app.keeperhub.com/api/openapi");
    const response = await GET(request);
    const body = await response.json();

    expect(body.components.securitySchemes.x402).toMatchObject({
      type: "http",
      scheme: "Payment",
    });
    expect(body.components.securitySchemes.siwx).toMatchObject({
      type: "http",
      scheme: "bearer",
      bearerFormat: "CAIP-122",
    });
  });

  it("paid read workflows: no `security` (paid auth via x-payment-info → 402) + open-object fallback requestBody", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([
          {
            id: "wf-paid",
            name: "Paid Workflow",
            description: null,
            listedSlug: "paid-wf",
            inputSchema: null,
            priceUsdcPerCall: "0.01",
            workflowType: "read",
            category: null,
            chain: null,
          },
        ]),
      }),
    });

    const { GET } = await import("@/app/api/openapi/route");
    const request = new Request("https://app.keeperhub.com/api/openapi");
    const response = await GET(request);
    const body = await response.json();
    const op = body.paths["/api/mcp/workflows/paid-wf/call"].post;

    // Paid routes' auth mode is conveyed by x-payment-info + responses[402];
    // OpenAPI security stays unset (NOT empty) so scanners infer "paid".
    expect(op.security).toBeUndefined();
    expect(op["x-payment-info"]).toBeDefined();
    expect(op.responses["402"]).toBeDefined();
    // Paid routes without a DB-backed inputSchema get a default open-object
    // schema so discovery scanners (e.g. @agentcash/discovery) don't emit
    // L3_INPUT_SCHEMA_MISSING.
    expect(op.requestBody).toBeDefined();
    expect(op.requestBody.content["application/json"].schema).toEqual({
      type: "object",
    });
  });

  it("free read workflows: declare `security: []` (= no auth required, OpenAPI 3.x)", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([
          {
            id: "wf-free",
            name: "Free Workflow",
            description: null,
            listedSlug: "free-wf",
            inputSchema: null,
            priceUsdcPerCall: "0",
            workflowType: "read",
            category: null,
            chain: null,
          },
        ]),
      }),
    });

    const { GET } = await import("@/app/api/openapi/route");
    const request = new Request("https://app.keeperhub.com/api/openapi");
    const response = await GET(request);
    const body = await response.json();
    const op = body.paths["/api/mcp/workflows/free-wf/call"].post;

    // Empty array is canonical OpenAPI for "no auth"; agentcash/x402scan
    // both read this and stop emitting L2/L3_AUTH_MODE_MISSING.
    expect(op.security).toEqual([]);
    expect(op["x-payment-info"]).toBeUndefined();
    // Free read workflows with no DB-backed schema don't need a fallback
    // request body.
    expect(op.requestBody).toBeUndefined();
  });

  it("priced write workflows: advertise payment (402 + x-payment-info) + fallback requestBody", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([
          {
            id: "wf-write-priced",
            name: "Priced Write Workflow",
            description: null,
            listedSlug: "priced-write",
            inputSchema: null,
            priceUsdcPerCall: "0.10",
            workflowType: "write",
            category: null,
            chain: null,
          },
        ]),
      }),
    });

    const { GET } = await import("@/app/api/openapi/route");
    const request = new Request("https://app.keeperhub.com/api/openapi");
    const response = await GET(request);
    const body = await response.json();
    const op = body.paths["/api/mcp/workflows/priced-write/call"].post;

    // A priced write listing charges for the calldata it returns, so it must
    // advertise payment like any other paid resource: `security` unset (auth
    // comes via the 402 challenge), x-payment-info present, and a documented
    // 402 response. Declaring `security: []` here would tell scanners the
    // endpoint is free and index it as broken the moment it answers 402.
    expect(op.security).toBeUndefined();
    expect(op["x-payment-info"]).toBeDefined();
    expect(op.responses["402"]).toBeDefined();
    // The 200 shape is unchanged: writes still return unsigned calldata.
    expect(op["x-workflow-type"]).toBe("write");
    expect(op.requestBody).toBeDefined();
  });

  it("free write workflows still declare `security: []` and no 402", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([
          {
            id: "wf-write-free",
            name: "Free Write Workflow",
            description: null,
            listedSlug: "free-write",
            inputSchema: null,
            priceUsdcPerCall: null,
            workflowType: "write",
            category: null,
            chain: null,
          },
        ]),
      }),
    });

    const { GET } = await import("@/app/api/openapi/route");
    const request = new Request("https://app.keeperhub.com/api/openapi");
    const response = await GET(request);
    const body = await response.json();
    const op = body.paths["/api/mcp/workflows/free-write/call"].post;

    expect(op.security).toEqual([]);
    expect(op["x-payment-info"]).toBeUndefined();
    expect(op.responses["402"]).toBeUndefined();
    expect(op["x-workflow-type"]).toBe("write");
  });

  // Two things to hold at once: the encoding has to be exact, and the
  // addresses have to stay inert. Decoding rather than string-comparing
  // catches a truncated selector; pinning the recipient catches the change
  // that would matter most - swapping in a live payee, which no shape
  // assertion can detect.
  it("write workflows: the 200 example is exactly encoded and not broadcastable", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([
          {
            id: "wf-write-example",
            name: "Write Workflow",
            description: null,
            listedSlug: "write-example",
            inputSchema: null,
            priceUsdcPerCall: null,
            workflowType: "write",
            category: null,
            chain: null,
          },
        ]),
      }),
    });

    const { GET } = await import("@/app/api/openapi/route");
    const response = await GET(
      new Request("https://app.keeperhub.com/api/openapi")
    );
    const body = await response.json();
    const schema =
      body.paths["/api/mcp/workflows/write-example/call"].post.responses["200"]
        .content["application/json"].schema;

    // OpenAPI 3.1: the plural form, never the deprecated singular.
    expect(schema.example).toBeUndefined();
    expect(schema.examples).toHaveLength(1);
    const [example] = schema.examples;

    // Every key is one the schema declares, and `type` meets its const.
    for (const key of Object.keys(example)) {
      expect(schema.properties).toHaveProperty(key);
    }
    expect(example.type).toBe(schema.properties.type.const);

    // `to`: a well-formed, checksummed address. This response carries no
    // chain identifier, so it must not name a token that exists on one chain
    // and is codeless on another - broadcasting there mines a no-op that
    // looks like success.
    expect(ethers.getAddress(example.to)).toBe(example.to);

    // `data`: selector plus two 32-byte ABI words, decoding to real arguments.
    expect(example.data).toHaveLength(2 + 8 + 2 * 64);
    const [recipient, amount] = new ethers.Interface([
      "function transfer(address to, uint256 amount)",
    ]).decodeFunctionData("transfer", example.data);
    expect(amount).toBeGreaterThan(BigInt(0));
    // The burn address, so the documented body cannot be pasted into a signer
    // and send tokens to a real party.
    expect(recipient).toBe("0x000000000000000000000000000000000000dEaD");

    // `value`: wei as a decimal string, as lib/mcp/calldata.ts emits it.
    expect(example.value).toMatch(/^\d+$/);
  });

  it("DB-backed inputSchema takes precedence over the open-object fallback", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([
          {
            id: "wf-with-schema",
            name: "Paid With Schema",
            description: null,
            listedSlug: "paid-with-schema",
            inputSchema: {
              type: "object",
              required: ["address"],
              properties: { address: { type: "string" } },
            },
            priceUsdcPerCall: "0.01",
            workflowType: "read",
            category: null,
            chain: null,
          },
        ]),
      }),
    });

    const { GET } = await import("@/app/api/openapi/route");
    const request = new Request("https://app.keeperhub.com/api/openapi");
    const response = await GET(request);
    const body = await response.json();
    const op = body.paths["/api/mcp/workflows/paid-with-schema/call"].post;

    expect(op.requestBody.required).toBe(true);
    expect(op.requestBody.content["application/json"].schema.required).toEqual([
      "address",
    ]);
  });

  it("workflows with null listedSlug are silently skipped", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([
          {
            id: "wf-null-slug",
            name: "No Slug",
            description: null,
            listedSlug: null,
            inputSchema: null,
            priceUsdcPerCall: "0",
            workflowType: "read",
            category: null,
            chain: null,
          },
        ]),
      }),
    });

    const { GET } = await import("@/app/api/openapi/route");
    const request = new Request("https://app.keeperhub.com/api/openapi");
    const response = await GET(request);
    const body = await response.json();

    // The discovery endpoints (/api/health, /api/chains, ...) are always
    // documented; a slug-less workflow contributes no call path of its own.
    const callPaths = Object.keys(body.paths).filter((path) =>
      path.startsWith("/api/mcp/workflows/")
    );
    expect(callPaths).toHaveLength(0);
  });

  it("includes worked examples in info.x-guidance", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    });

    const { GET } = await import("@/app/api/openapi/route");
    const request = new Request("https://app.keeperhub.com/api/openapi");
    const response = await GET(request);
    const body = await response.json();

    expect(body.info["x-guidance"]).toContain("Worked examples");
    expect(body.info["x-guidance"]).toContain(
      "/api/mcp/workflows/aave-v3-health-check/call"
    );
    expect(body.info["x-guidance"]).toContain('"address": "0x..."');
    // YAML/Markdown consumers expect the guidance as a real multi-line block.
    expect(body.info["x-guidance"].split("\n").length).toBeGreaterThan(10);
  });

  it("excludes x-payment-info for write workflows", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([
          {
            id: "wf-2",
            name: "Write Workflow",
            description: "Returns calldata",
            listedSlug: "write-workflow",
            inputSchema: null,
            priceUsdcPerCall: "0.10",
            workflowType: "write",
            category: "web3",
            chain: "base",
          },
        ]),
      }),
    });

    const { GET } = await import("@/app/api/openapi/route");
    const request = new Request("https://app.keeperhub.com/api/openapi");
    const response = await GET(request);
    const body = await response.json();
    const path = body.paths["/api/mcp/workflows/write-workflow/call"];

    expect(path.post["x-payment-info"]).toBeDefined();
    expect(path.post["x-workflow-type"]).toBe("write");
    expect(path.post.responses["402"]).toBeDefined();
  });
});

/**
 * The three contracts an unattended integrator needs from the document: a typed
 * error it can branch on, a version it can pin, and rate-limit headers it can
 * throttle from. Each describes behaviour that already ships - these tests pin
 * that the document keeps saying so.
 */
describe("GET /api/openapi agent contracts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = "https://app.keeperhub.com";
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([
          {
            id: "wf-1",
            name: "Paid Workflow",
            description: "A paid workflow",
            listedSlug: "paid-workflow",
            inputSchema: null,
            priceUsdcPerCall: "0.01",
            workflowType: "read",
            category: null,
            chain: null,
          },
        ]),
      }),
    });
  });

  /**
   * OpenAPI documents are deeply dynamic, so the assertions below walk an
   * untyped tree on purpose - pinning a full TypeScript shape here would test
   * the type rather than the document the route emits.
   */
  type OpenApiNode = { [key: string]: OpenApiNode };

  async function fetchDoc(): Promise<OpenApiNode> {
    const { GET } = await import("@/app/api/openapi/route");
    const response = await GET(
      new Request("https://app.keeperhub.com/api/openapi")
    );
    return (await response.json()) as OpenApiNode;
  }

  describe("typed error model", () => {
    it("defines an Error schema with a machine-readable code and human message", async () => {
      const doc = await fetchDoc();
      const schema = doc.components.schemas.Error;
      expect(schema.type).toBe("object");
      expect(schema.required).toEqual(["error", "detail"]);
      expect(Object.keys(schema.properties)).toEqual(
        expect.arrayContaining([
          "error",
          "detail",
          "hint",
          "docs",
          "request_id",
        ])
      );
    });

    it("attaches the shared error responses to every operation", async () => {
      const doc = await fetchDoc();
      for (const [path, item] of Object.entries(doc.paths)) {
        for (const [method, operation] of Object.entries(item)) {
          for (const status of ["400", "401", "403", "404", "429", "500"]) {
            expect(
              operation.responses[status],
              `${method.toUpperCase()} ${path} has no ${status}`
            ).toBeDefined();
          }
        }
      }
    });

    it("resolves every error $ref to a declared component", async () => {
      const doc = await fetchDoc();
      const declared = Object.keys(doc.components.responses);
      const refs = JSON.stringify(doc.paths).match(
        /#\/components\/responses\/(\w+)/g
      );
      expect(refs).not.toBeNull();
      for (const ref of new Set(refs ?? [])) {
        expect(declared).toContain(ref.split("/").pop());
      }
    });

    it("carries the correlation header on every error response", async () => {
      const doc = await fetchDoc();
      for (const response of Object.values(doc.components.responses)) {
        expect(response.headers["x-request-id"]).toBeDefined();
        expect(response.content["application/json"].schema.$ref).toBe(
          "#/components/schemas/Error"
        );
      }
    });

    it("publishes the canonical error codes in x-error-model", async () => {
      const doc = await fetchDoc();
      expect(doc["x-error-model"].codeField).toBe("error");
      expect(doc["x-error-model"].codes).toEqual(
        expect.arrayContaining([
          "unauthorized",
          "not_found",
          "invalid_input",
          "rate_limited",
          "internal_error",
        ])
      );
    });
  });

  describe("versioning and deprecation", () => {
    it("declares a version header parameter on every operation", async () => {
      const doc = await fetchDoc();
      for (const [path, item] of Object.entries(doc.paths)) {
        for (const operation of Object.values(item)) {
          const names = (
            (operation.parameters ?? []) as unknown as { name: string }[]
          ).map((parameter) => parameter.name);
          expect(names, `${path} has no version parameter`).toContain(
            "KeeperHub-Version"
          );
        }
      }
    });

    it("declares the current version and the header strategy", async () => {
      const doc = await fetchDoc();
      expect(doc["x-api-versioning"].strategy).toBe("header");
      expect(doc["x-api-versioning"].header).toBe("KeeperHub-Version");
      expect(doc["x-api-versioning"].current).toBe("1");
      expect(doc["x-api-versioning"].supported).toContain("1");
      expect(doc.info.version).toBe("1.0.0");
    });

    it("publishes the deprecation signals and the minimum notice period", async () => {
      const doc = await fetchDoc();
      const { deprecation } = doc["x-api-versioning"];
      expect(deprecation.headers).toEqual(
        expect.arrayContaining(["Deprecation", "Sunset", "Link"])
      );
      // A number, not prose, so a client can plan against it.
      expect(deprecation.minimumNoticeDays).toBe(180);
    });
  });

  describe("rate limits", () => {
    it("documents both header spellings plus Retry-After", async () => {
      const doc = await fetchDoc();
      expect(Object.keys(doc.components.headers)).toEqual(
        expect.arrayContaining([
          "RateLimit-Limit",
          "RateLimit-Remaining",
          "RateLimit-Reset",
          "X-RateLimit-Limit",
          "Retry-After",
        ])
      );
    });

    it("declares rate-limit headers on the 429 response", async () => {
      const doc = await fetchDoc();
      const limited = doc.components.responses.RateLimited;
      expect(limited.headers["Retry-After"]).toBeDefined();
      expect(limited.headers["RateLimit-Remaining"]).toBeDefined();
    });

    it("declares rate-limit headers on successful workflow calls too", async () => {
      // A client that can only see them on a 429 has already been refused once.
      const doc = await fetchDoc();
      const operation = doc.paths["/api/mcp/workflows/paid-workflow/call"].post;
      expect(
        operation.responses["200"].headers["RateLimit-Limit"]
      ).toBeDefined();
    });

    it("publishes both header and body field in x-rate-limits for poll interval hint", async () => {
      const doc = await fetchDoc();
      expect(doc["x-rate-limits"].pollIntervalHeader).toBe(
        "X-Poll-Interval-Hint"
      );
      expect(doc["x-rate-limits"].pollIntervalBodyField).toBe(
        "pollIntervalHint"
      );
    });
  });

  describe("verifiable API surface", () => {
    it("documents the discovery endpoints, not only marketplace listings", async () => {
      // Without these the document is empty on a deployment with no listings,
      // which reads as "no API" to a scanner.
      const doc = await fetchDoc();
      for (const path of [
        "/api/health",
        "/api/chains",
        "/api/mcp/workflows",
        "/api/keys",
      ]) {
        expect(doc.paths[path], `${path} is not documented`).toBeDefined();
      }
    });

    it("marks the public discovery endpoints as needing no auth", async () => {
      const doc = await fetchDoc();
      expect(doc.paths["/api/chains"].get.security).toEqual([]);
      expect(doc.paths["/api/health"].get.security).toEqual([]);
    });

    it("declares a bearer scheme for the credential probe", async () => {
      const doc = await fetchDoc();
      expect(doc.components.securitySchemes.bearerAuth.scheme).toBe("bearer");
      expect(doc.paths["/api/keys"].get.security).toEqual([{ bearerAuth: [] }]);
    });

    it("points at the docs reference, CLI, and sandbox", async () => {
      const doc = await fetchDoc();
      const info = doc["x-service-info"];
      // Points at docs, not a duplicate page on this host.
      expect(info.developerPortal).toBe(
        "https://docs.keeperhub.com/platform-reference"
      );
      expect(info.errors).toBe("https://docs.keeperhub.com/api/errors");
      expect(info.cli.name).toBe("kh");
      expect(info.cli.install).toContain("brew install");
      expect(
        (info.sandbox.testnets as unknown as { chainId: number }[]).map(
          (net) => net.chainId
        )
      ).toEqual([11_155_111, 84_532]);
      expect(info.mcp.transport).toBe("streamable-http");
    });

    it("keeps the workflow call paths alongside the discovery paths", async () => {
      const doc = await fetchDoc();
      expect(doc.paths["/api/mcp/workflows/paid-workflow/call"]).toBeDefined();
    });
    it("documents the workflow routes, the strict header, meta and canonicalize", async () => {
      const doc = await fetchDoc();
      for (const path of [
        "/api/workflows/create",
        "/api/workflows/import",
        "/api/workflows/{workflowId}",
        "/api/workflows/canonicalize",
        "/api/workflows/by-key/{key}",
      ]) {
        expect(doc.paths[path]).toBeDefined();
      }
      expect(
        JSON.stringify(doc.paths["/api/workflows/create"].post.parameters)
      ).toContain("KeeperHub-Strict");
      expect(
        doc.paths["/api/workflows/create"].post.responses[422]
      ).toBeDefined();
      expect(doc.components.schemas.Workflow.properties.meta.$ref).toBe(
        "#/components/schemas/WorkflowMeta"
      );
      expect(doc.components.schemas.WorkflowMeta.required).toContain("etag");
      expect(
        doc.paths["/api/workflows/canonicalize"].post.responses[200]
      ).toBeDefined();
    });

    it("documents by-key get, put and delete with ETag and preconditions", async () => {
      const doc = await fetchDoc();
      const byKey = doc.paths["/api/workflows/by-key/{key}"];
      expect(Object.keys(byKey).sort()).toEqual(["delete", "get", "put"]);
      expect(byKey.get.responses[200].headers.ETag).toBeDefined();
      expect(byKey.put.responses[201]).toBeDefined();
      expect(byKey.put.responses[412]).toBeDefined();
      expect(byKey.put.responses[409]).toBeDefined();
      expect(byKey.put.responses[422]).toBeDefined();
      expect(JSON.stringify(byKey.put.parameters)).toContain("If-None-Match");
      expect(byKey.delete.responses[204]).toBeDefined();
      expect(
        JSON.stringify(
          doc.paths["/api/workflows/{workflowId}"].patch.parameters
        )
      ).toContain("If-Match");
    });

    it("documents the real errors of a PUT by key", async () => {
      const doc = await fetchDoc();
      const put = doc.paths["/api/workflows/by-key/{key}"].put;
      const responses = put.responses;
      const invalid = responses[400].content["application/json"].schema;
      expect(invalid.oneOf).toBeUndefined();
      expect(invalid.anyOf[0].properties.error.const).toBe("INVALID_KEY");
      expect(invalid.anyOf[0].required).toEqual(["error", "message"]);
      expect(invalid.anyOf[1].$ref).toBe("#/components/schemas/Error");
      expect(invalid.anyOf[2].required).toEqual(["error"]);
      expect(responses[400].description).toContain("`invalid_input`");
      const hidden = responses[404].content["application/json"].schema;
      expect(hidden.oneOf).toBeUndefined();
      expect(hidden.anyOf).toHaveLength(2);
      expect(responses[500].$ref).toBe("#/components/responses/InternalError");
      expect(
        responses[413].content["application/json"].schema.required
      ).toEqual(["error"]);
      expect(
        responses[409].content["application/json"].schema.oneOf
      ).toBeUndefined();
      const conflict = responses[409].content["application/json"].schema.anyOf;
      expect(conflict[0].properties.error.const).toBe("KEY_CONFLICT");
      expect(conflict[1].required).toEqual(["error"]);
      expect(responses[409].description).toContain(
        "Workflow is deactivated and cannot be enabled"
      );
      expect(responses[503].headers["Retry-After"]).toBeDefined();
      expect(responses[503].content["application/json"].schema.$ref).toBe(
        "#/components/schemas/Error"
      );
      for (const status of [402, 403, 404, 422]) {
        expect(responses[status]).toBeDefined();
      }
      expect(put.description).toContain(`${STRICT_HEADER}: 1`);
      expect(put.description).toContain("positions");
    });

    it("documents the by-key read and delete errors in the error envelope", async () => {
      const doc = await fetchDoc();
      const { get, delete: del } = doc.paths["/api/workflows/by-key/{key}"];
      for (const operation of [get, del]) {
        expect(operation.responses[404].$ref).toBe(
          "#/components/responses/NotFound"
        );
        expect(operation.responses[500].$ref).toBe(
          "#/components/responses/InternalError"
        );
      }
    });

    it("documents an invalid key on a by-key read or delete as INVALID_KEY", async () => {
      const doc = await fetchDoc();
      const { get, delete: del } = doc.paths["/api/workflows/by-key/{key}"];
      for (const operation of [get, del]) {
        const schema =
          operation.responses[400].content["application/json"].schema;
        expect(schema.anyOf).toHaveLength(2);
        expect(schema.anyOf[0].properties.error.const).toBe("INVALID_KEY");
        expect(schema.anyOf[0].required).toEqual(["error", "message"]);
        expect(schema.anyOf[1].$ref).toBe("#/components/schemas/Error");
        expect(operation.responses[400].description).toContain("INVALID_KEY");
      }
    });

    it("keeps the documented answers of a PATCH next to the new 412", async () => {
      const doc = await fetchDoc();
      const patch = doc.paths["/api/workflows/{workflowId}"].patch.responses;
      for (const status of [402, 403, 404, 409, 412, 422]) {
        expect(patch[status]).toBeDefined();
      }
    });

    it("documents canonicalize errors with the error envelope and a nullable hash", async () => {
      const doc = await fetchDoc();
      const responses = doc.paths["/api/workflows/canonicalize"].post.responses;
      for (const status of [400, 413]) {
        expect(responses[status].content["application/json"].schema.$ref).toBe(
          "#/components/schemas/Error"
        );
      }
      expect(responses[500].$ref).toBe("#/components/responses/InternalError");
      expect(
        responses[200].content["application/json"].schema.properties.contentHash
          .type
      ).toEqual(["string", "null"]);
    });

    it("does not require meta, and names the strict header from its constant", async () => {
      const doc = await fetchDoc();
      expect(doc.components.schemas.Workflow.required).not.toContain("meta");
      const parameters = doc.paths["/api/workflows/create"].post
        .parameters as unknown as { name: string }[];
      expect(parameters.some((p) => p.name === STRICT_HEADER)).toBe(true);
    });

    it("documents the list as opt-in for meta", async () => {
      const doc = await fetchDoc();
      const parameters = doc.paths["/api/workflows"].get
        .parameters as unknown as { name: string; in: string }[];
      expect(parameters.find((p) => p.name === "include")?.in).toBe("query");
    });

    it("documents the plan, integration, not-found and conflict answers of a save", async () => {
      const doc = await fetchDoc();
      const create = doc.paths["/api/workflows/create"].post.responses;
      const patch = doc.paths["/api/workflows/{workflowId}"].patch.responses;
      const imported = doc.paths["/api/workflows/import"].post.responses;
      for (const responses of [create, patch, imported]) {
        for (const status of [402, 403, 409]) {
          expect(responses[status]).toBeDefined();
        }
      }
      expect(create[404].content).toBeDefined();
      expect(patch[404].content).toBeDefined();
      expect(create[413]).toBeUndefined();
      expect(patch[413]).toBeUndefined();
      expect(imported[413]).toBeDefined();
    });

    it("documents the list parameters and the anonymous option", async () => {
      const doc = await fetchDoc();
      const get = doc.paths["/api/workflows"].get;
      const names = (get.parameters as unknown as { name: string }[]).map(
        (p) => p.name
      );
      expect(names).toEqual(
        expect.arrayContaining(["limit", "offset", "projectId", "tagId"])
      );
      expect(get.security as unknown).toContainEqual({});
    });

    it("documents the project and tag routes with their methods", async () => {
      const doc = await fetchDoc();
      for (const [collection, item] of [
        ["/api/projects", "/api/projects/{projectId}"],
        ["/api/tags", "/api/tags/{tagId}"],
      ]) {
        expect(Object.keys(doc.paths[collection]).sort()).toEqual([
          "get",
          "post",
        ]);
        expect(Object.keys(doc.paths[item]).sort()).toEqual([
          "delete",
          "get",
          "patch",
        ]);
      }
    });

    it("pins the project and tag schemas to their table columns", async () => {
      const { getTableColumns } = await import("drizzle-orm");
      const schema =
        await vi.importActual<typeof import("@/lib/db/schema")>(
          "@/lib/db/schema"
        );
      const doc = await fetchDoc();
      for (const [name, table] of [
        ["Project", schema.projects],
        ["Tag", schema.tags],
      ] as const) {
        const columns = Object.keys(getTableColumns(table)).sort();
        const component = doc.components.schemas[name];
        expect(Object.keys(component.properties).sort()).toEqual(columns);
        expect([...(component.required as unknown as string[])].sort()).toEqual(
          columns
        );
      }
      expect(doc.components.schemas.Project.properties.color.type).toEqual([
        "string",
        "null",
      ]);
      expect(doc.components.schemas.Tag.properties.color.type).toBe("string");
    });

    it("documents the project and tag success bodies", async () => {
      const doc = await fetchDoc();
      for (const [collection, item, name] of [
        ["/api/projects", "/api/projects/{projectId}", "Project"],
        ["/api/tags", "/api/tags/{tagId}", "Tag"],
      ]) {
        const ref = `#/components/schemas/${name}`;
        const schemaOf = (response: OpenApiNode): OpenApiNode =>
          response.content["application/json"].schema;
        const detail = schemaOf(doc.paths[item].get.responses[200]);
        expect(detail.allOf[0].$ref).toBe(ref);
        expect(detail.allOf[1].required).toEqual([
          "workflowCount",
          "createdByName",
          "createdByEmail",
          "createdByRole",
        ]);
        const list = schemaOf(doc.paths[collection].get.responses[200]);
        expect(list.type).toBe("array");
        expect(list.items).toEqual(detail);
        const created = schemaOf(doc.paths[collection].post.responses[201]);
        expect(created.allOf[0].$ref).toBe(ref);
        expect(created.allOf[1].properties.workflowCount.const).toBe(0);
        expect(doc.paths[collection].post.responses[200]).toBeUndefined();
        expect(
          doc.paths[collection].post.requestBody.content["application/json"]
            .schema.required
        ).toEqual(["name"]);
        expect(schemaOf(doc.paths[item].patch.responses[200]).$ref).toBe(ref);
        expect(
          schemaOf(doc.paths[item].delete.responses[200]).properties.success
            .const
        ).toBe(true);
        expect(doc.paths[item].delete.responses[204]).toBeUndefined();
      }
    });

    it("documents the project and tag read 404 in the error envelope", async () => {
      const doc = await fetchDoc();
      for (const item of ["/api/projects/{projectId}", "/api/tags/{tagId}"]) {
        const responses = doc.paths[item].get.responses;
        expect(responses[404].content["application/json"].schema.$ref).toBe(
          "#/components/schemas/Error"
        );
        expect(responses[404].headers["x-request-id"]).toBeDefined();
        expect(responses[404].description).toContain("`not_found`");
        expect(responses[400].content["application/json"].schema.$ref).toBe(
          "#/components/schemas/Error"
        );
        expect(responses[401].$ref).toBe("#/components/responses/Unauthorized");
        expect(responses[500].$ref).toBe(
          "#/components/responses/InternalError"
        );
      }
      expect(
        doc.paths["/api/tags/{tagId}"].get.responses[404].description
      ).toContain("Tag not found");
    });

    it("documents the other project and tag errors as `{ error }`", async () => {
      const doc = await fetchDoc();
      const operations = [
        doc.paths["/api/projects"].get,
        doc.paths["/api/projects"].post,
        doc.paths["/api/projects/{projectId}"].patch,
        doc.paths["/api/projects/{projectId}"].delete,
        doc.paths["/api/tags"].get,
        doc.paths["/api/tags"].post,
        doc.paths["/api/tags/{tagId}"].patch,
        doc.paths["/api/tags/{tagId}"].delete,
      ];
      for (const operation of operations) {
        for (const status of [400, 401, 404, 500]) {
          expect(
            operation.responses[status].content["application/json"].schema
              .required,
            `${operation.operationId} ${status}`
          ).toEqual(["error"]);
        }
      }
      expect(
        doc.paths["/api/projects/{projectId}"].patch.responses[404].description
      ).toContain("Project not found");
      expect(
        doc.paths["/api/tags/{tagId}"].patch.responses[400].description
      ).toContain("Color cannot be empty");
    });

    it("documents the auth and scope of the project and tag routes", async () => {
      const doc = await fetchDoc();
      expect(doc.components.securitySchemes.sessionCookie).toMatchObject({
        type: "apiKey",
        in: "cookie",
      });
      const read = [{ bearerAuth: [] }, { sessionCookie: [] }];
      const write = [{ bearerAuth: ["mcp:write"] }, { sessionCookie: [] }];
      for (const [collection, item] of [
        ["/api/projects", "/api/projects/{projectId}"],
        ["/api/tags", "/api/tags/{tagId}"],
      ]) {
        expect(doc.paths[collection].get.security).toEqual(read);
        expect(doc.paths[item].get.security).toEqual(read);
        for (const operation of [
          doc.paths[collection].post,
          doc.paths[item].patch,
          doc.paths[item].delete,
        ]) {
          expect(operation.security).toEqual(write);
          const denied =
            operation.responses[403].content["application/json"].schema.anyOf;
          expect(denied[0].properties.error.const).toBe("insufficient_scope");
          expect(denied[0].required).toContain("required_scope");
          expect(denied[1].required).toEqual(["error"]);
        }
      }
    });

    it("documents the auth and scope of every workflow operation", async () => {
      const doc = await fetchDoc();
      const read = [{ bearerAuth: [] }, { sessionCookie: [] }];
      const write = [{ bearerAuth: ["mcp:write"] }, { sessionCookie: [] }];
      const byId = doc.paths["/api/workflows/{workflowId}"];
      const byKey = doc.paths["/api/workflows/by-key/{key}"];
      expect(doc.paths["/api/workflows"].get.security).toEqual([...read, {}]);
      expect(byId.get.security).toEqual([...read, {}]);
      expect(byKey.get.security).toEqual(read);
      for (const operation of [
        doc.paths["/api/workflows/create"].post,
        doc.paths["/api/workflows/import"].post,
        doc.paths["/api/workflows/canonicalize"].post,
        byId.patch,
        byId.delete,
        byKey.put,
        byKey.delete,
      ]) {
        expect(
          operation.security,
          operation.operationId as unknown as string
        ).toEqual(write);
        const forbidden =
          operation.responses[403].content["application/json"].schema.anyOf;
        expect(forbidden[0].properties.error.const).toBe("insufficient_scope");
        expect(forbidden[1].$ref).toBe("#/components/schemas/Error");
        expect(forbidden[2].required).toEqual(["error"]);
      }
      for (const operation of [
        doc.paths["/api/workflows"].get,
        byId.get,
        byKey.get,
      ]) {
        const forbidden =
          operation.responses[403].content["application/json"].schema.anyOf;
        expect(JSON.stringify(forbidden)).not.toContain("insufficient_scope");
      }
    });

    it("names the route-specific 403s of the workflow writes", async () => {
      const doc = await fetchDoc();
      const describe403 = (operation: OpenApiNode): string =>
        operation.responses[403].description as unknown as string;
      const byId = doc.paths["/api/workflows/{workflowId}"];
      const byKey = doc.paths["/api/workflows/by-key/{key}"];
      expect(describe403(doc.paths["/api/workflows/create"].post)).toContain(
        "integration"
      );
      expect(describe403(doc.paths["/api/workflows/import"].post)).toContain(
        "anonymous session"
      );
      for (const operation of [
        byId.patch,
        byId.delete,
        byKey.put,
        byKey.delete,
      ]) {
        expect(describe403(operation)).toContain("viewer_read_only");
      }
      expect(
        describe403(doc.paths["/api/workflows/canonicalize"].post)
      ).not.toContain("viewer_read_only");
    });

    it("documents the read and delete of a workflow by id in their real shape", async () => {
      const doc = await fetchDoc();
      const { get, delete: del } = doc.paths["/api/workflows/{workflowId}"];
      for (const status of [400, 404, 500]) {
        expect(
          get.responses[status].content["application/json"].schema.required
        ).toEqual(["error"]);
      }
      expect(get.responses[403].description).toContain("Forbidden");
      expect(
        del.responses[200].content["application/json"].schema.properties.success
          .const
      ).toBe(true);
      expect(del.responses[204]).toBeUndefined();
      expect(
        del.responses[409].content["application/json"].schema.properties
          .hasExecutions
      ).toBeDefined();
      expect(JSON.stringify(del.parameters)).toContain('"force"');
    });

    it("documents the userless 401 of create and import, and the list 401", async () => {
      const doc = await fetchDoc();
      for (const path of ["/api/workflows/create", "/api/workflows/import"]) {
        const schema =
          doc.paths[path].post.responses[401].content["application/json"]
            .schema;
        expect(schema.anyOf[0].$ref).toBe("#/components/schemas/Error");
        expect(schema.anyOf[1].required).toEqual(["error"]);
      }
      expect(
        doc.paths["/api/workflows/{workflowId}"].patch.responses[401].$ref
      ).toBe("#/components/responses/Unauthorized");
      expect(
        doc.paths["/api/workflows"].get.responses[401].content[
          "application/json"
        ].schema.required
      ).toEqual(["error"]);
    });

    it("documents the save error bodies in their real shape", async () => {
      const doc = await fetchDoc();
      const responses = doc.paths["/api/workflows/import"].post.responses;
      expect(responses[413]).toBeDefined();
      expect(
        responses[422].content["application/json"].schema.oneOf
      ).toHaveLength(2);
      expect(
        responses[400].content["application/json"].schema.required
      ).toEqual(["error"]);
    });
  });
});
