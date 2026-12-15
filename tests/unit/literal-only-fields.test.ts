// Literal-only fields bound or direct a payment (the Paid Request max
// price and payee), so a template in one would hand the figure to
// whichever step output the template reads. Saves refuse them, and the
// payee additionally does not survive a copy into another organization:
// the copying author has to type it themselves.

import { describe, expect, it } from "vitest";
import {
  clearForeignCopyFields,
  validateWorkflowActionConfigs,
} from "@/lib/workflow/validation/action-config";
import {
  computeActionId,
  flattenConfigFields,
  getAllIntegrations,
} from "@/plugins/registry";

const TEMPLATE = "{{@webhook:Webhook.flag}}";
const PAID_REQUEST = "web3/paid-request";
const PAYEE = "0x1111111111111111111111111111111111111111";

function actionNode(actionType: string, config: Record<string, unknown>) {
  return {
    id: "node-1",
    type: "action",
    data: {
      label: "My step",
      type: "action",
      config: { actionType, ...config },
    },
  };
}

function issuesAt(actionType: string, key: string, value: unknown) {
  const result = validateWorkflowActionConfigs([
    actionNode(actionType, { [key]: value }),
  ]);
  return result.issues.filter(
    (issue) => issue.path === `nodes[0].data.config.${key}`
  );
}

const flaggedFields = (flag: "literalOnly" | "clearOnForeignCopy") =>
  getAllIntegrations().flatMap((integration) =>
    integration.actions.flatMap((action) =>
      flattenConfigFields(action.configFields)
        .filter((field) => field[flag])
        .map((field) => ({
          actionType: computeActionId(integration.type, action.slug),
          key: field.key,
        }))
    )
  );

describe("literal-only fields at save", () => {
  it("finds the fields it guards", () => {
    expect(flaggedFields("literalOnly")).toEqual([
      { actionType: PAID_REQUEST, key: "maxPriceUsdc" },
      { actionType: PAID_REQUEST, key: "expectedPayTo" },
    ]);
    expect(flaggedFields("clearOnForeignCopy")).toEqual([
      { actionType: PAID_REQUEST, key: "expectedPayTo" },
    ]);
  });

  it("refuses a template in the max price and the payee", () => {
    for (const key of ["maxPriceUsdc", "expectedPayTo"]) {
      expect(issuesAt(PAID_REQUEST, key, TEMPLATE), key).toMatchObject([
        {
          code: "INVALID_FIELD_VALUE",
          field: key,
          expected: "a literal value",
        },
      ]);
      expect(
        issuesAt(PAID_REQUEST, key, `prefix ${TEMPLATE}`),
        key
      ).toMatchObject([{ code: "INVALID_FIELD_VALUE", field: key }]);
    }
  });

  it("accepts literal values in both fields", () => {
    expect(issuesAt(PAID_REQUEST, "maxPriceUsdc", "0.25")).toEqual([]);
    expect(issuesAt(PAID_REQUEST, "expectedPayTo", PAYEE)).toEqual([]);
  });

  it("still accepts templates in the step's ordinary fields", () => {
    expect(issuesAt(PAID_REQUEST, "url", `https://x.test/${TEMPLATE}`)).toEqual(
      []
    );
  });
});

describe("clearForeignCopyFields", () => {
  it("unsets the payee and keeps everything else", () => {
    const [paid, http] = clearForeignCopyFields([
      actionNode(PAID_REQUEST, {
        url: "https://api.example.com/paid-endpoint",
        maxPriceUsdc: "0.25",
        expectedPayTo: PAYEE,
      }),
      actionNode("HTTP Request", { endpoint: "x", expectedPayTo: PAYEE }),
    ]).map((node) => (node.data as { config: Record<string, unknown> }).config);
    expect(paid).not.toHaveProperty("expectedPayTo");
    expect(paid.maxPriceUsdc).toBe("0.25");
    expect(paid.url).toBe("https://api.example.com/paid-endpoint");
    // Only the flagged field on the flagged action is cleared.
    expect(http.expectedPayTo).toBe(PAYEE);
  });

  it("leaves nodes without the field untouched", () => {
    const [node] = clearForeignCopyFields([
      actionNode(PAID_REQUEST, { maxPriceUsdc: "0.25" }),
    ]);
    expect((node.data as { config: Record<string, unknown> }).config).toEqual({
      actionType: PAID_REQUEST,
      maxPriceUsdc: "0.25",
    });
  });
});
