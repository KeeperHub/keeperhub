import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {} }));

import {
  createGates,
  draftGates,
  importGates,
  updateSaveGates,
} from "@/lib/workflow/definition-gates";

// The org plan-gate (enforceWorkflowFeatures -> 402 upgrade_required) must run
// BEFORE action-config validation (validateWorkflowNodesForSave -> 422
// INVALID_ACTION_CONFIG) in every workflow-save route, so a plan-gated action
// whose config is also incomplete reports "upgrade required" instead of a
// generic config error. workflow-create-route.test.ts proves the runtime
// behavior for `create`; this guards the same ordering across all four routes,
// by pinning the gate list each route saves through and that each route uses it.
const SAVE_ROUTES = [
  {
    route: "app/api/workflows/create/route.ts",
    builder: "createGates(",
    gates: () =>
      createGates({
        nodes: [],
        sentNodes: [],
        edges: [],
        organizationId: "org-1",
        enabled: false,
        projectId: undefined,
        tagId: undefined,
        editorSession: true,
      }),
  },
  {
    route: "app/api/workflows/current/route.ts",
    builder: "draftGates(",
    gates: () =>
      draftGates({
        nodes: [],
        organizationId: "org-1",
        actionConfigOptions: {},
      }),
  },
  {
    route: "app/api/workflows/import/route.ts",
    builder: "importGates(",
    gates: () => importGates({ nodes: [], edges: [], organizationId: "org-1" }),
  },
  {
    route: "app/api/workflows/[workflowId]/route.ts",
    builder: "updateSaveGates(",
    gates: () =>
      updateSaveGates({
        nodes: [],
        organizationId: "org-1",
        actionConfigOptions: {},
      }),
  },
];

describe("workflow-save plan-gate ordering", () => {
  it.each(SAVE_ROUTES)(
    "$route runs the plan-gate before action-config validation",
    ({ route, builder, gates }) => {
      const src = readFileSync(path.resolve(process.cwd(), route), "utf8");
      expect(src, `${route}: ${builder} call not found`).toContain(builder);

      const kinds = gates().map((gate) => gate.gate);
      const gate = kinds.indexOf("planGate");
      const config = kinds.indexOf("actionConfigs");
      expect(gate, `${route}: planGate missing`).toBeGreaterThan(-1);
      expect(config, `${route}: actionConfigs missing`).toBeGreaterThan(-1);
      expect(
        gate,
        `${route}: plan-gate must precede action-config validation`
      ).toBeLessThan(config);
      const integrations = kinds.indexOf("integrations");
      expect(
        integrations,
        `${route}: integrations must precede the plan-gate`
      ).toBeGreaterThan(-1);
      expect(integrations).toBeLessThan(gate);
    }
  );
});
