import { describe, expect, it } from "vitest";
import { TRIGGERS } from "@/lib/mcp/workflow-schema-constants";
import { getTriggerOutputFields } from "@/lib/workflow/editor/trigger-output-fields";

// The executor builds a webhook trigger's output as triggeredAt plus the
// top-level keys of the request body; nothing wraps the request.
const NOT_PRODUCED = ["body", "headers", "method", "query"];

describe("webhook trigger declared outputs", () => {
  it("offers only triggeredAt in the editor when no schema is set", () => {
    const fields = getTriggerOutputFields("Webhook", {}).map(
      (entry) => entry.field
    );
    expect(fields).toEqual(["triggeredAt"]);
  });

  it("declares no wrapper outputs in the MCP trigger schema", () => {
    const declared = Object.keys(TRIGGERS.Webhook.outputFields);
    expect(declared).toEqual(["triggeredAt"]);
    for (const wrapper of NOT_PRODUCED) {
      expect(declared).not.toContain(wrapper);
    }
  });

  it("tells MCP clients that body keys are top-level outputs", () => {
    expect(TRIGGERS.Webhook.description).toContain("top-level key");
  });
});
