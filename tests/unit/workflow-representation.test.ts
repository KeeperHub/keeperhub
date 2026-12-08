import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockSelect } = vi.hoisted(() => ({ mockSelect: vi.fn() }));

vi.mock("@/lib/db", () => ({ db: { select: mockSelect } }));
const { mockLogWarn } = vi.hoisted(() => ({ mockLogWarn: vi.fn() }));
vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logSystemWarn: mockLogWarn,
}));

import type { workflows } from "@/lib/db/schema";
import { hashWorkflowDefinition } from "@/lib/workflow/content-hash";
import {
  attachWorkflowMeta,
  attachWorkflowMetaToList,
  serializeWorkflowRow,
  workflowEtag,
} from "@/lib/workflow/representation";

type Row = typeof workflows.$inferSelect;

const UPDATED = new Date("2026-01-02T03:04:05.678Z");

function row(overrides: Partial<Row> = {}): Row {
  return {
    id: "wf-1",
    organizationId: "org-1",
    enabled: true,
    nodes: [{ id: "a", type: "action", data: { config: {} } }],
    edges: [],
    workflowType: "read",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: UPDATED,
    deactivatedAt: null,
    deletedAt: null,
    ...overrides,
  } as Row;
}

function heldIs(ids: string[]): void {
  mockSelect.mockReturnValue({
    from: () => ({
      where: () => Promise.resolve(ids.map((workflowId) => ({ workflowId }))),
    }),
  });
}

describe("workflow meta", () => {
  beforeEach(() => {
    mockSelect.mockReset();
    mockLogWarn.mockReset();
    heldIs([]);
  });

  it("builds the etag from the first 16 hex of the hash and the update time in ms", () => {
    expect(workflowEtag("0123456789abcdef0123", UPDATED)).toBe(
      `"0123456789abcdef-${UPDATED.getTime()}"`
    );
  });

  it("carries the etag, dates and the deactivated and deleted times", async () => {
    const deactivatedAt = new Date("2026-02-01T00:00:00.000Z");
    const deletedAt = new Date("2026-03-01T00:00:00.000Z");
    const workflow = row({ deactivatedAt, deletedAt });
    const { meta } = await attachWorkflowMeta(workflow, {});
    const hash = hashWorkflowDefinition(workflow.nodes, workflow.edges);
    expect(meta).toEqual({
      id: "wf-1",
      organizationId: "org-1",
      etag: `"${hash.slice(0, 16)}-${UPDATED.getTime()}"`,
      contentHash: hash,
      workflowType: "read",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: UPDATED.toISOString(),
      deactivatedAt: deactivatedAt.toISOString(),
      deletedAt: deletedAt.toISOString(),
      disabledReason: null,
    });
  });

  describe("disabledReason lookup", () => {
    it("runs for a disabled row and reports a held one", async () => {
      heldIs(["wf-1"]);
      const { meta } = await attachWorkflowMeta(row({ enabled: false }), {});
      expect(mockSelect).toHaveBeenCalledTimes(1);
      expect(meta.disabledReason).toBe("failure_alert");
    });

    it("is skipped for an enabled row", async () => {
      await attachWorkflowMeta(row({ enabled: true }), {});
      expect(mockSelect).not.toHaveBeenCalled();
    });

    it("is skipped when the caller knows the row is not held", async () => {
      heldIs(["wf-1"]);
      const { meta } = await attachWorkflowMeta(
        row({ enabled: false }),
        {},
        { skipDisabledLookup: true }
      );
      expect(mockSelect).not.toHaveBeenCalled();
      expect(meta.disabledReason).toBeNull();
    });

    it("is skipped, and the private fields are null, for a reader outside the org", async () => {
      heldIs(["wf-1"]);
      const { meta } = await attachWorkflowMeta(
        row({ enabled: false }),
        {},
        { redactPrivate: true }
      );
      expect(mockSelect).not.toHaveBeenCalled();
      expect(meta.contentHash).toBeNull();
      expect(meta.etag).toBeNull();
      expect(meta.disabledReason).toBeNull();
      expect(meta.organizationId).toBe("org-1");
    });

    it("reports no reason, and warns, when the lookup fails", async () => {
      mockSelect.mockReturnValue({
        from: () => ({ where: () => Promise.reject(new Error("db down")) }),
      });
      const { meta } = await attachWorkflowMeta(row({ enabled: false }), {});
      expect(meta.disabledReason).toBeNull();
      expect(meta.id).toBe("wf-1");
      expect(mockLogWarn).toHaveBeenCalledTimes(1);
    });

    it("runs once for a list, only for the disabled rows", async () => {
      heldIs(["b"]);
      const items = await attachWorkflowMetaToList([
        { workflow: row({ id: "a", enabled: true }), body: {} },
        { workflow: row({ id: "b", enabled: false }), body: {} },
        { workflow: row({ id: "c", enabled: false }), body: {} },
      ]);
      expect(mockSelect).toHaveBeenCalledTimes(1);
      expect(items.map((item) => item.meta.disabledReason)).toEqual([
        null,
        "failure_alert",
        null,
      ]);
    });
  });

  it("never throws for a definition nested too deeply to hash", async () => {
    let deep: unknown = "leaf";
    for (let i = 0; i < 200_000; i++) {
      deep = [deep];
    }
    const workflow = row({
      nodes: [{ id: "a", type: "action", data: { config: { deep } } }],
    });
    const { meta } = await attachWorkflowMeta(workflow, {});
    expect(meta.contentHash).toBeNull();
    expect(meta.etag).toBeNull();
    expect(meta.id).toBe("wf-1");
    const [item] = await attachWorkflowMetaToList([{ workflow, body: {} }]);
    expect(item.meta.contentHash).toBeNull();
  });
});

describe("serializeWorkflowRow", () => {
  it("turns the two dates into ISO strings and keeps every other column", () => {
    const stored = row({ createdAt: new Date("2026-01-01T00:00:00.000Z") });
    const body = serializeWorkflowRow(stored);
    expect(body.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(body.updatedAt).toBe(UPDATED.toISOString());
    expect(body).toEqual({
      ...stored,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: UPDATED.toISOString(),
    });
  });

  it("does not change the row it is given", () => {
    const stored = row();
    serializeWorkflowRow(stored);
    expect(stored.updatedAt).toBe(UPDATED);
  });
});
