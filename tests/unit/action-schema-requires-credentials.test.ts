import { describe, expect, it } from "vitest";

import { transformPluginAction } from "@/lib/action-schemas/builder";
import { actionRequiresCredentials } from "@/lib/integration-helpers";
import { getAllIntegrations } from "@/plugins/registry";

function allPluginSchemas(): ReturnType<typeof transformPluginAction>[] {
  return getAllIntegrations().flatMap((plugin) =>
    plugin.actions.map((action) => transformPluginAction(plugin, action))
  );
}

describe("ActionSchema requiresCredentials", () => {
  it("matches what the editor and validator require, action by action", () => {
    const schemas = allPluginSchemas();
    expect(schemas.length).toBeGreaterThan(0);
    for (const schema of schemas) {
      expect(
        { actionType: schema.actionType, value: schema.requiresCredentials },
        schema.actionType
      ).toEqual({
        actionType: schema.actionType,
        value: actionRequiresCredentials(schema.actionType),
      });
    }
  });

  it("reports true for plugins that leave the flag out", () => {
    const byType = new Map(
      allPluginSchemas().map((schema) => [schema.actionType, schema])
    );
    expect(byType.get("discord/send-message")?.requiresCredentials).toBe(true);
    expect(byType.get("slack/send-message")?.requiresCredentials).toBe(true);
  });

  it("keeps an explicit plugin-level false", () => {
    const sendEmail = allPluginSchemas().find(
      (schema) => schema.actionType === "sendgrid/send-email"
    );
    expect(sendEmail?.requiresCredentials).toBe(false);
  });
});
