import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateShowWhen } from "@/lib/workflow/editor/show-when";
import {
  formatActionConfigValidationResponse,
  hasDraftActionNodes,
  isKnownConfigKeyForAction,
  unkeptSenderMarkIds,
  validateWorkflowActionConfigs,
} from "@/lib/workflow/validation/action-config";
import { findActionById } from "@/plugins/registry";

const EOA_NEEDS_EDITOR_MESSAGE =
  "Only someone in the editor can set or change a step that sends from the EOA; API and MCP callers can send a stored EOA step back exactly as stored, or use default or a Safe.";

const BATCH_EOA_NEEDS_EDITOR_MESSAGE =
  "Only someone in the editor can set or change a step that sends from the EOA; API and MCP callers can send a stored EOA step back exactly as stored, or use default.";

const DUPLICATE_NODE_ID_MESSAGE =
  "Another step has the same id; API and MCP callers must give each step its own id when one sets web3Connection.";

function actionNode(
  actionType: string,
  config: Record<string, unknown>,
  id = "node-1"
) {
  return {
    id,
    type: "action",
    data: {
      label: actionType,
      type: "action",
      config: {
        actionType,
        ...config,
      },
    },
  };
}

describe("validateWorkflowActionConfigs", () => {
  it("rejects a non-string actionType", () => {
    const node = {
      id: "node-1",
      type: "action",
      data: { type: "action", config: { actionType: ["code/run-code"] } },
    };
    const result = validateWorkflowActionConfigs([node]);
    expect(result.valid).toBe(false);
    expect(result.issues).toMatchObject([
      {
        code: "INVALID_ACTION_TYPE",
        path: "nodes[0].data.config.actionType",
        nodeId: "node-1",
      },
    ]);
  });

  it("rejects a non-string node id", () => {
    const result = validateWorkflowActionConfigs([
      { ...actionNode("HTTP Request", {}), id: 123 },
    ]);
    expect(result.valid).toBe(false);
    expect(result.issues).toMatchObject([
      { code: "INVALID_NODE_ID", path: "nodes[0].id" },
    ]);
  });

  it("allows a node with no id", () => {
    const { id: _id, ...node } = actionNode("HTTP Request", {});
    expect(validateWorkflowActionConfigs([node]).valid).toBe(true);
  });

  it("accepts the valid workflow import fixture", () => {
    const fixture = JSON.parse(
      readFileSync(
        join(import.meta.dirname, "fixtures/workflow-import-valid.json"),
        "utf8"
      )
    ) as { nodes: Parameters<typeof validateWorkflowActionConfigs>[0] };

    expect(validateWorkflowActionConfigs(fixture.nodes)).toEqual({
      valid: true,
      issues: [],
    });
  });

  it("rejects unknown namespaced action types before persistence", () => {
    const result = validateWorkflowActionConfigs([
      actionNode("webhook/send", { webhookUrl: "https://example.com" }),
    ]);

    expect(result.valid).toBe(false);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: "UNKNOWN_ACTION_TYPE",
        path: "nodes[0].data.config.actionType",
        actionType: "webhook/send",
      }),
    ]);
  });

  it("names the offending node and suggests a case-mismatched system action type", () => {
    const result = validateWorkflowActionConfigs([
      {
        id: "reserve-condition",
        type: "action",
        data: {
          label: "Reserve condition",
          type: "action",
          config: { actionType: "condition" },
        },
      },
    ]);

    expect(result.valid).toBe(false);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: "UNKNOWN_ACTION_TYPE",
        nodeId: "reserve-condition",
        nodeLabel: "Reserve condition",
        suggestion: "Condition",
        message: 'Unknown action type "condition". Did you mean "Condition"?',
      }),
    ]);
  });

  it("attaches node identity to unknown-field issues", () => {
    const result = validateWorkflowActionConfigs([
      {
        id: "balance-check",
        type: "action",
        data: {
          label: "Check ETH Balance",
          type: "action",
          config: {
            actionType: "web3/check-balance",
            bogusField: "x",
            network: "11155111",
            address: "0xabc",
          },
        },
      },
    ]);

    expect(result.valid).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "UNKNOWN_FIELD",
          field: "bogusField",
          nodeId: "balance-check",
          nodeLabel: "Check ETH Balance",
        }),
      ])
    );
  });

  it("rejects wrong config keys and missing required fields", () => {
    const result = validateWorkflowActionConfigs([
      actionNode("discord/send-message", { Message: "hello" }),
    ]);

    expect(result.valid).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "UNKNOWN_FIELD",
          path: "nodes[0].data.config.Message",
          field: "Message",
          actionType: "discord/send-message",
        }),
        expect.objectContaining({
          code: "MISSING_REQUIRED_FIELD",
          path: "nodes[0].data.config.discordMessage",
          field: "discordMessage",
          actionType: "discord/send-message",
        }),
      ])
    );
  });

  it("skips known companion metadata but still flags real unknown fields", () => {
    const result = validateWorkflowActionConfigs([
      actionNode("aave-v3/supply", {
        network: "1",
        asset: "{{trigger.walletAddress}}",
        amount: "{{@node-1:Previous.amount}}",
        onBehalfOf: "{{@node-1:Previous.recipient}}",
        // Companion display-zone metadata written by the datetime field renderer.
        _tz_broadcastAt: "America/Bogota",
        typoField: "oops",
      }),
    ]);

    const unknownFields = result.issues
      .filter((issue) => issue.code === "UNKNOWN_FIELD")
      .map((issue) => issue.field);
    expect(unknownFields).toEqual(["typoField"]);
  });

  it("reports an underscore key outside the metadata allowlist (typo guard)", () => {
    const result = validateWorkflowActionConfigs([
      actionNode("aave-v3/supply", {
        network: "1",
        asset: "{{trigger.walletAddress}}",
        amount: "{{@node-1:Previous.amount}}",
        onBehalfOf: "{{@node-1:Previous.recipient}}",
        _tz_broadcastAt: "America/Bogota",
        _bogusMeta: "should not silently pass",
      }),
    ]);

    const unknownFields = result.issues
      .filter((issue) => issue.code === "UNKNOWN_FIELD")
      .map((issue) => issue.field);
    expect(unknownFields).toEqual(["_bogusMeta"]);
  });

  it("allows template values in typed protocol fields", () => {
    const result = validateWorkflowActionConfigs([
      actionNode("aave-v3/supply", {
        network: "1",
        asset: "{{trigger.walletAddress}}",
        amount: "{{@node-1:Previous.amount}}",
        onBehalfOf: "{{@node-1:Previous.recipient}}",
      }),
    ]);

    expect(result).toEqual({ valid: true, issues: [] });
  });

  it("rejects invalid literal values in typed protocol address fields", () => {
    const result = validateWorkflowActionConfigs([
      actionNode("aave-v3/supply", {
        network: "1",
        asset: "not-an-address",
        amount: "1000000000000000000",
        onBehalfOf: "0x0000000000000000000000000000000000000001",
      }),
    ]);

    expect(result.valid).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "INVALID_FIELD_TYPE",
          path: "nodes[0].data.config.asset",
          field: "asset",
          expected: "address",
        }),
      ])
    );
  });

  it("allows template values in isAddressField template-input fields", () => {
    const result = validateWorkflowActionConfigs([
      actionNode("chainlink/ccip-check-bridge-allowance", {
        network: "1",
        contractAddress: "{{trigger.tokenAddress}}",
        owner: "{{trigger.walletAddress}}",
        spender: "{{@node-1:Previous.router}}",
      }),
    ]);

    expect(result).toEqual({ valid: true, issues: [] });
  });

  it("rejects non-address non-template literals in isAddressField fields", () => {
    const result = validateWorkflowActionConfigs([
      actionNode("chainlink/ccip-check-bridge-allowance", {
        network: "1",
        contractAddress: "not-an-address",
        owner: "{{trigger.walletAddress}}",
        spender: "{{@node-1:Previous.router}}",
      }),
    ]);

    expect(result.valid).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "INVALID_FIELD_TYPE",
          path: "nodes[0].data.config.contractAddress",
          field: "contractAddress",
          expected: "address",
        }),
      ])
    );
  });

  it("accepts JSON-string tuple array protocol fields from the editor", () => {
    const result = validateWorkflowActionConfigs([
      actionNode("chainlink/ccip-send", {
        network: "8453",
        destinationChainSelector: "16015286601757825753",
        receiver: "0x0000000000000000000000000000000000000001",
        data: "0x",
        tokenAmounts:
          '[{"token":"0x0000000000000000000000000000000000000002","amount":"1"}]',
        feeToken: "0x0000000000000000000000000000000000000000",
        extraArgs: "0x",
      }),
    ]);

    expect(result).toEqual({ valid: true, issues: [] });
  });

  it("accepts registered actions with valid config", () => {
    const result = validateWorkflowActionConfigs([
      actionNode("discord/send-message", { discordMessage: "hello" }),
      actionNode("webhook/send-webhook", {
        webhookUrl: "https://example.com",
        webhookMethod: "POST",
      }),
    ]);

    expect(result).toEqual({ valid: true, issues: [] });
  });

  it.each([
    "Database Query",
    "HTTP Request",
    "Condition",
    "For Each",
    "Collect",
  ])("keeps legacy system action %s compatible", (actionType) => {
    const result = validateWorkflowActionConfigs([
      actionNode(actionType, {
        url: "https://example.com",
        method: "GET",
        arbitraryLegacyField: true,
      }),
    ]);

    expect(result).toEqual({ valid: true, issues: [] });
  });

  describe("KEEP-571 stringified container fields (UI wire format)", () => {
    const READ_CONTRACT_ABI = JSON.stringify([
      {
        inputs: [{ internalType: "bytes32", name: "id", type: "bytes32" }],
        name: "reader",
        outputs: [
          { internalType: "uint256", name: "Art", type: "uint256" },
          { internalType: "uint256", name: "rate", type: "uint256" },
        ],
        stateMutability: "view",
        type: "function",
      },
    ]);

    it("accepts a JSON-stringified functionArgs array (the format the UI emits)", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/read-contract", {
          network: "1",
          contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
          abi: READ_CONTRACT_ABI,
          abiFunction: "reader",
          functionArgs: '["{{@prev-loop:Prev Loop.currentItem.idBytes32}}"]',
        }),
      ]);

      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("accepts an empty-array functionArgs string (no-arg function)", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/write-contract", {
          network: "1",
          contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
          abi: JSON.stringify([
            {
              inputs: [],
              name: "doWrite",
              outputs: [],
              stateMutability: "nonpayable",
              type: "function",
            },
          ]),
          abiFunction: "doWrite",
          functionArgs: "[]",
        }),
      ]);

      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("accepts an empty-string functionArgs (form initial state)", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/read-contract", {
          network: "1",
          contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
          abi: READ_CONTRACT_ABI,
          abiFunction: "reader",
          functionArgs: "",
        }),
      ]);

      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("accepts a native array functionArgs (imported / hand-edited)", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/read-contract", {
          network: "1",
          contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
          abi: READ_CONTRACT_ABI,
          abiFunction: "reader",
          functionArgs: [
            "0x0000000000000000000000000000000000000000000000000000000000000001",
          ],
        }),
      ]);

      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("accepts a template-only functionArgs value", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/read-contract", {
          network: "1",
          contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
          abi: READ_CONTRACT_ABI,
          abiFunction: "reader",
          functionArgs: "{{@previous.argsList}}",
        }),
      ]);

      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("rejects a non-JSON, non-template literal in functionArgs", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/read-contract", {
          network: "1",
          contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
          abi: READ_CONTRACT_ABI,
          abiFunction: "reader",
          functionArgs: "not-json",
        }),
      ]);

      expect(result.valid).toBe(false);
      expect(result.issues).toEqual([
        expect.objectContaining({
          code: "INVALID_FIELD_TYPE",
          path: "nodes[0].data.config.functionArgs",
          field: "functionArgs",
          expected: "object or array",
          received: "not-json",
        }),
      ]);
    });

    it("rejects a JSON-stringified scalar in functionArgs (not array/object)", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/read-contract", {
          network: "1",
          contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
          abi: READ_CONTRACT_ABI,
          abiFunction: "reader",
          functionArgs: '"only-a-string"',
        }),
      ]);

      expect(result.valid).toBe(false);
      expect(result.issues).toEqual([
        expect.objectContaining({
          code: "INVALID_FIELD_TYPE",
          field: "functionArgs",
        }),
      ]);
    });

    it.each([
      "web3/read-contract",
      "web3/write-contract",
      "web3/batch-write-contract",
    ])("checks the next block timestamp offset at save on %s", (actionType) => {
      const writeAbi = JSON.stringify([
        {
          inputs: [],
          name: "run",
          outputs: [],
          stateMutability: "nonpayable",
          type: "function",
        },
      ]);
      const target = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
      const base: Record<string, Record<string, unknown>> = {
        "web3/read-contract": {
          network: "1",
          contractAddress: target,
          abi: READ_CONTRACT_ABI,
          abiFunction: "reader",
        },
        "web3/write-contract": {
          network: "1",
          contractAddress: target,
          abi: writeAbi,
          abiFunction: "run",
        },
        "web3/batch-write-contract": {
          network: "1",
          calls: JSON.stringify([
            {
              contractAddress: target,
              abi: writeAbi,
              abiFunction: "run",
              args: [],
            },
          ]),
        },
      };
      // Otherwise valid, so the cross-field check runs.
      expect(
        validateWorkflowActionConfigs([
          actionNode(actionType, base[actionType]),
        ])
      ).toEqual({ valid: true, issues: [] });
      const offsetIssue = (config: Record<string, unknown>) =>
        validateWorkflowActionConfigs([
          actionNode(actionType, { ...base[actionType], ...config }),
        ]).issues.find((issue) => issue.field === "simulateTimestampOffsetSec");
      for (const bad of ["0", "61", "1.5", 120]) {
        expect(
          offsetIssue({
            simulateAt: "next-block",
            simulateTimestampOffsetSec: bad,
          })
        ).toMatchObject({ code: "INVALID_FIELD_VALUE" });
      }
      for (const ok of ["1", "12", 60, ""]) {
        expect(
          offsetIssue({
            simulateAt: "next-block",
            simulateTimestampOffsetSec: ok,
          })
        ).toBeUndefined();
      }
      // Save and run read Simulate at the same way.
      for (const bad of ["next_block", "nextBlock", true]) {
        expect(
          validateWorkflowActionConfigs([
            actionNode(actionType, { ...base[actionType], simulateAt: bad }),
          ]).issues.find((issue) => issue.field === "simulateAt")
        ).toMatchObject({ code: expect.stringMatching(/^INVALID_FIELD_/) });
      }
      // Hidden and unused with Latest block.
      expect(
        offsetIssue({ simulateAt: "latest", simulateTimestampOffsetSec: "99" })
      ).toBeUndefined();
    });

    it("accepts a JSON-stringified argsList on batch-read-contract", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/batch-read-contract", {
          inputMode: "uniform",
          network: "1",
          contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
          abi: READ_CONTRACT_ABI,
          abiFunction: "reader",
          argsList: '[["0x01"],["0x02"]]',
        }),
      ]);

      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("accepts a JSON-stringified calls list on batch-read-contract (mixed)", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/batch-read-contract", {
          inputMode: "mixed",
          calls:
            '[{"network":"1","contractAddress":"0x6B175474E89094C44Da98b954EedeAC495271d0F","abi":[],"abiFunction":"foo","args":[]}]',
        }),
      ]);

      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("accepts a JSON-stringified object form on a json-editor / object field", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/read-contract", {
          network: "1",
          contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
          abi: READ_CONTRACT_ABI,
          abiFunction: "reader",
          functionArgs: '{"named":"args"}',
        }),
      ]);

      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("accepts a 3+ node workflow with web3 read-contract using the UI's stringified form", () => {
      const result = validateWorkflowActionConfigs([
        {
          id: "trigger",
          type: "trigger",
          data: {
            label: "Trigger",
            type: "trigger",
            config: { actionType: "Manual" },
          },
        },
        actionNode(
          "web3/read-contract",
          {
            network: "1",
            contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
            abi: READ_CONTRACT_ABI,
            abiFunction: "reader",
            functionArgs: '["0x0000000000000000000000000000000000000001"]',
          },
          "node-1"
        ),
        actionNode(
          "web3/write-contract",
          {
            network: "1",
            contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
            abi: JSON.stringify([
              {
                inputs: [],
                name: "doWrite",
                outputs: [],
                stateMutability: "nonpayable",
                type: "function",
              },
            ]),
            abiFunction: "doWrite",
            functionArgs: "[]",
          },
          "node-2"
        ),
        actionNode(
          "discord/send-message",
          { discordMessage: "done" },
          "node-3"
        ),
      ]);

      expect(result).toEqual({ valid: true, issues: [] });
    });
  });

  describe("abi-event-args (query-events eventArgs)", () => {
    function queryEventsNode(eventArgs: unknown) {
      return actionNode("web3/query-events", {
        network: "1",
        contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
        abi: "[]",
        eventName: "Transfer",
        eventArgs,
      });
    }

    it("accepts a native object", () => {
      expect(
        validateWorkflowActionConfigs([
          queryEventsNode({
            from: "0x0000000000000000000000000000000000000001",
          }),
        ])
      ).toEqual({ valid: true, issues: [] });
    });

    it("accepts a JSON-stringified object (the format the UI emits)", () => {
      expect(
        validateWorkflowActionConfigs([
          queryEventsNode(
            '{"from":"0x0000000000000000000000000000000000000001"}'
          ),
        ])
      ).toEqual({ valid: true, issues: [] });
    });

    it("accepts a template value", () => {
      expect(
        validateWorkflowActionConfigs([
          queryEventsNode("{{@prev:Prev.filters}}"),
        ])
      ).toEqual({ valid: true, issues: [] });
    });

    it("accepts an empty or whitespace-only string (no filter)", () => {
      expect(validateWorkflowActionConfigs([queryEventsNode("")])).toEqual({
        valid: true,
        issues: [],
      });
      expect(validateWorkflowActionConfigs([queryEventsNode("  ")])).toEqual({
        valid: true,
        issues: [],
      });
    });

    it("rejects a native array", () => {
      const result = validateWorkflowActionConfigs([queryEventsNode([])]);

      expect(result.valid).toBe(false);
      expect(result.issues).toEqual([
        expect.objectContaining({
          code: "INVALID_FIELD_TYPE",
          path: "nodes[0].data.config.eventArgs",
          field: "eventArgs",
          expected: "object",
          received: [],
        }),
      ]);
    });

    it("rejects a JSON-stringified array", () => {
      const result = validateWorkflowActionConfigs([queryEventsNode("[]")]);

      expect(result.valid).toBe(false);
      expect(result.issues).toEqual([
        expect.objectContaining({
          code: "INVALID_FIELD_TYPE",
          field: "eventArgs",
          expected: "object",
          received: "[]",
        }),
      ]);
    });

    it("rejects a JSON null string and a non-JSON literal", () => {
      for (const eventArgs of ["null", "not-json"]) {
        const result = validateWorkflowActionConfigs([
          queryEventsNode(eventArgs),
        ]);
        expect(result.issues).toEqual([
          expect.objectContaining({
            code: "INVALID_FIELD_TYPE",
            field: "eventArgs",
            received: eventArgs,
          }),
        ]);
      }
    });
  });

  describe("batch-write-contract calls[] required fields", () => {
    const DO_WRITE_ABI = JSON.stringify([
      {
        inputs: [],
        name: "doWrite",
        outputs: [],
        stateMutability: "nonpayable",
        type: "function",
      },
    ]);

    const VALID_CALL = {
      network: "1",
      contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
      abi: DO_WRITE_ABI,
      abiFunction: "doWrite",
      args: [],
    };

    it("accepts a batch whose every call is complete", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/batch-write-contract", {
          network: "1",
          calls: JSON.stringify([VALID_CALL, VALID_CALL]),
        }),
      ]);

      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("flags a missing contractAddress on the second call, not just the first", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/batch-write-contract", {
          network: "1",
          calls: JSON.stringify([
            VALID_CALL,
            { ...VALID_CALL, contractAddress: "" },
          ]),
        }),
      ]);

      expect(result.valid).toBe(false);
      expect(result.issues).toEqual([
        expect.objectContaining({
          code: "MISSING_REQUIRED_FIELD",
          path: "nodes[0].data.config.calls[1].contractAddress",
          field: "calls[1].contractAddress",
          actionType: "web3/batch-write-contract",
        }),
      ]);
    });

    it("flags every missing field on a fully blank call", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/batch-write-contract", {
          network: "1",
          calls: JSON.stringify([
            VALID_CALL,
            {
              network: "1",
              contractAddress: "",
              abi: "",
              abiFunction: "",
              args: [],
            },
          ]),
        }),
      ]);

      expect(result.valid).toBe(false);
      const paths = result.issues.map((issue) => issue.path);
      expect(paths).toEqual([
        "nodes[0].data.config.calls[1].contractAddress",
        "nodes[0].data.config.calls[1].abi",
        "nodes[0].data.config.calls[1].abiFunction",
      ]);
    });

    it("rejects an unparseable calls value via the existing type check", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/batch-write-contract", {
          network: "1",
          calls: "not json",
        }),
      ]);

      expect(result.valid).toBe(false);
      expect(result.issues).toEqual([
        expect.objectContaining({
          code: "INVALID_FIELD_TYPE",
          path: "nodes[0].data.config.calls",
          field: "calls",
          actionType: "web3/batch-write-contract",
        }),
      ]);
    });
  });

  describe("query-events query modes", () => {
    const PAUSED_ABI = JSON.stringify([
      {
        type: "event",
        name: "Paused",
        inputs: [{ name: "account", type: "address", indexed: false }],
      },
    ]);
    const ENTRY = {
      contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
      abi: PAUSED_ABI,
      eventName: "Paused",
    };
    const SINGLE = {
      network: "1",
      contractAddress: ENTRY.contractAddress,
      abi: PAUSED_ABI,
      eventName: "Paused",
    };

    it("accepts a single-event config saved before the query mode existed", () => {
      expect(
        validateWorkflowActionConfigs([actionNode("web3/query-events", SINGLE)])
      ).toEqual({ valid: true, issues: [] });
    });

    it("still requires the single-event fields when the mode is absent or single", () => {
      for (const config of [
        { network: "1" },
        { network: "1", queryMode: "single" },
      ]) {
        const result = validateWorkflowActionConfigs([
          actionNode("web3/query-events", config),
        ]);
        expect(result.issues.map((issue) => issue.field)).toEqual([
          "contractAddress",
          "abi",
          "eventName",
        ]);
      }
    });

    it("accepts a multiple-events config without the single-event fields", () => {
      for (const eventQueries of [JSON.stringify([ENTRY, ENTRY]), [ENTRY]]) {
        expect(
          validateWorkflowActionConfigs([
            actionNode("web3/query-events", {
              network: "1",
              queryMode: "multiple",
              eventQueries,
            }),
          ])
        ).toEqual({ valid: true, issues: [] });
      }
    });

    it("requires the event list in multiple mode", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/query-events", {
          network: "1",
          queryMode: "multiple",
        }),
      ]);

      expect(result.issues).toEqual([
        expect.objectContaining({
          code: "MISSING_REQUIRED_FIELD",
          field: "eventQueries",
        }),
      ]);
    });

    it("flags every missing field of an incomplete entry, naming the entry", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/query-events", {
          network: "1",
          queryMode: "multiple",
          eventQueries: JSON.stringify([
            ENTRY,
            { contractAddress: "", abi: "", eventName: "" },
          ]),
        }),
      ]);

      expect(result.issues.map((issue) => issue.path)).toEqual([
        "nodes[0].data.config.eventQueries[1].contractAddress",
        "nodes[0].data.config.eventQueries[1].abi",
        "nodes[0].data.config.eventQueries[1].eventName",
      ]);
      expect(result.issues[2].message).toContain('"Event" for event 2');
    });

    it("rejects an event list that is not an array", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/query-events", {
          network: "1",
          queryMode: "multiple",
          eventQueries: JSON.stringify(ENTRY),
        }),
      ]);

      expect(result.issues).toEqual([
        expect.objectContaining({
          code: "INVALID_FIELD_TYPE",
          field: "eventQueries",
          expected: "array",
        }),
      ]);
    });

    it("requires the address list, ABI and event in address-list mode and nothing else", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/query-events", {
          network: "1",
          queryMode: "address-list",
        }),
      ]);

      expect(result.issues.map((issue) => issue.field)).toEqual([
        "contractAddresses",
        "abi",
        "eventName",
      ]);
    });

    it("accepts a complete address-list config, with a template or typed JSON list", () => {
      for (const contractAddresses of [
        "{{@node:Registry.values}}",
        JSON.stringify([ENTRY.contractAddress]),
      ]) {
        expect(
          validateWorkflowActionConfigs([
            actionNode("web3/query-events", {
              network: "1",
              queryMode: "address-list",
              contractAddresses,
              abi: PAUSED_ABI,
              eventName: "Paused",
            }),
          ])
        ).toEqual({ valid: true, issues: [] });
      }
    });

    it("rejects a query mode that is not one of its options", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/query-events", { ...SINGLE, queryMode: "several" }),
      ]);

      expect(result.issues).toEqual([
        expect.objectContaining({
          code: "INVALID_FIELD_TYPE",
          field: "queryMode",
        }),
      ]);
    });
  });

  describe("KEEP-571 legacy field aliases", () => {
    const WRITE_CONTRACT_ABI = JSON.stringify([
      {
        inputs: [],
        name: "doWrite",
        outputs: [],
        stateMutability: "nonpayable",
        type: "function",
      },
    ]);

    it("accepts legacy functionName on web3/write-contract when abiFunction is absent", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/write-contract", {
          network: "1",
          contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
          abi: WRITE_CONTRACT_ABI,
          functionName: "doWrite",
          functionArgs: "[]",
        }),
      ]);

      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("accepts legacy functionName on web3/read-contract", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/read-contract", {
          network: "1",
          contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
          abi: "[]",
          functionName: "balanceOf",
          functionArgs: '["{{trigger.walletAddress}}"]',
        }),
      ]);

      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("prefers canonical abiFunction over legacy functionName when both are present", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/write-contract", {
          network: "1",
          contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
          abi: WRITE_CONTRACT_ABI,
          abiFunction: "doWrite",
          functionName: "stale-legacy-value",
          functionArgs: "[]",
        }),
      ]);

      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("still rejects truly unknown fields even when an alias map exists for the action", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/write-contract", {
          network: "1",
          contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
          abi: WRITE_CONTRACT_ABI,
          abiFunction: "doWrite",
          functionArgs: "[]",
          totallyMadeUpField: "nope",
        }),
      ]);

      expect(result.valid).toBe(false);
      expect(result.issues).toEqual([
        expect.objectContaining({
          code: "UNKNOWN_FIELD",
          field: "totallyMadeUpField",
        }),
      ]);
    });

    it("still flags missing required abiFunction when neither canonical nor legacy alias is set", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/write-contract", {
          network: "1",
          contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
          abi: WRITE_CONTRACT_ABI,
          functionArgs: "[]",
        }),
      ]);

      expect(result.valid).toBe(false);
      expect(result.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "MISSING_REQUIRED_FIELD",
            field: "abiFunction",
          }),
        ])
      );
    });
  });

  describe("KEEP-571 regression on a multi-template, integrationId-bearing node", () => {
    it("accepts a read-contract node shape that combines stringified args, integrationId, and templated address", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/read-contract", {
          abi: '[{"inputs":[{"internalType":"bytes32","name":"id","type":"bytes32"}],"name":"reader","outputs":[{"internalType":"uint256","name":"a","type":"uint256"},{"internalType":"uint256","name":"b","type":"uint256"}],"stateMutability":"view","type":"function"}]',
          network: "1",
          abiFunction: "reader",
          functionArgs: '["{{@prev-loop:Prev Loop.currentItem.idBytes32}}"]',
          integrationId: "mock-integration-id-00000",
          contractAddress: "{{@prev-fetch:Prev Fetch.data.targetAddress}}",
        }),
      ]);

      expect(result).toEqual({ valid: true, issues: [] });
    });
  });

  describe("KEEP-571 UI-only state and cross-action leak fields", () => {
    it("accepts useManualAbi on web3/write-contract (UI toggle, never a config field)", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/write-contract", {
          network: "1",
          contractAddress: "0x0000000000000000000000000000000000000001",
          abi: JSON.stringify([
            {
              inputs: [],
              name: "cast",
              outputs: [],
              stateMutability: "nonpayable",
              type: "function",
            },
          ]),
          abiFunction: "cast",
          functionArgs: "[]",
          useManualAbi: "true",
        }),
      ]);

      expect(result).toEqual({ valid: true, issues: [] });
    });

    it.each([
      "web3/read-contract",
      "web3/write-contract",
      "web3/query-events",
      "web3/query-transactions",
      "web3/batch-read-contract",
    ])("accepts useManualAbi on %s (global UI state)", (actionType) => {
      const result = validateWorkflowActionConfigs([
        actionNode(actionType, {
          network: "1",
          contractAddress: "0x0000000000000000000000000000000000000001",
          abi: "[]",
          abiFunction: "foo",
          functionArgs: "[]",
          useManualAbi: "true",
        }),
      ]);

      // We only care that useManualAbi itself does NOT show up as UNKNOWN_FIELD.
      const useManualAbiIssues = result.issues.filter(
        (i) => i.field === "useManualAbi"
      );
      expect(useManualAbiIssues).toEqual([]);
    });

    it("accepts inputMode and batchSize leftovers on web3/query-transactions (cross-action UI leak)", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/query-transactions", {
          network: "1",
          contractAddress: "0x0000000000000000000000000000000000000001",
          abi: "[]",
          abiFunction: "schedule",
          inputMode: "uniform",
          batchSize: "100",
          blockCount: "225000",
        }),
      ]);

      const leakIssues = result.issues.filter(
        (i) => i.field === "inputMode" || i.field === "batchSize"
      );
      expect(leakIssues).toEqual([]);
    });

    it("accepts inputMode and batchSize leftovers on web3/query-events (same cross-action leak)", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/query-events", {
          network: "1",
          contractAddress: "0x0000000000000000000000000000000000000001",
          abi: "[]",
          eventName: "Transfer",
          inputMode: "uniform",
          batchSize: "100",
        }),
      ]);

      const leakIssues = result.issues.filter(
        (i) => i.field === "inputMode" || i.field === "batchSize"
      );
      expect(leakIssues).toEqual([]);
    });

    it("accepts the full cross-action leak import payload (combined useManualAbi + inputMode + batchSize)", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/query-transactions", {
          network: "1",
          batchSize: "100",
          inputMode: "uniform",
          blockCount: "225000",
          abi: "[]",
          abiFunction: "schedule",
          useManualAbi: "true",
          contractAddress: "0x0000000000000000000000000000000000000001",
        }),
      ]);

      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("still rejects a TRULY unknown field even when useManualAbi is present", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/read-contract", {
          network: "1",
          contractAddress: "0x0000000000000000000000000000000000000001",
          abi: "[]",
          abiFunction: "foo",
          functionArgs: "[]",
          useManualAbi: "true",
          completelyMadeUpField: "yes",
        }),
      ]);

      expect(result.valid).toBe(false);
      expect(result.issues).toEqual([
        expect.objectContaining({
          code: "UNKNOWN_FIELD",
          field: "completelyMadeUpField",
        }),
      ]);
    });

    it("does not extend the inputMode/batchSize ignore to actions that genuinely use them (batch-read-contract still validates)", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/batch-read-contract", {
          inputMode: "not-a-valid-mode",
          network: "1",
          contractAddress: "0x0000000000000000000000000000000000000001",
          abi: "[]",
          abiFunction: "foo",
          argsList: "[]",
        }),
      ]);

      expect(result.valid).toBe(false);
      expect(result.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "INVALID_FIELD_TYPE",
            field: "inputMode",
          }),
        ])
      );
    });
  });

  describe("node-count invariance (prove >2 node failures were per-node, not threshold)", () => {
    const READ_CONTRACT_ABI = JSON.stringify([
      {
        inputs: [{ internalType: "bytes32", name: "id", type: "bytes32" }],
        name: "reader",
        outputs: [{ internalType: "uint256", name: "Art", type: "uint256" }],
        stateMutability: "view",
        type: "function",
      },
    ]);

    function makeAffectedReadNode(id: string): ReturnType<typeof actionNode> {
      return actionNode(
        "web3/read-contract",
        {
          network: "1",
          contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
          abi: READ_CONTRACT_ABI,
          abiFunction: "reader",
          functionArgs:
            '["0x0000000000000000000000000000000000000000000000000000000000000001"]',
        },
        id
      );
    }

    function makeFillerNode(id: string): ReturnType<typeof actionNode> {
      return actionNode("discord/send-message", { discordMessage: id }, id);
    }

    it.each([1, 2, 3, 5, 10, 20])(
      "a workflow of size %i with the affected node passes",
      (size) => {
        const nodes: ReturnType<typeof actionNode>[] = [];
        for (let i = 0; i < size; i++) {
          nodes.push(
            i === 0 ? makeAffectedReadNode(`n-${i}`) : makeFillerNode(`n-${i}`)
          );
        }

        const result = validateWorkflowActionConfigs(nodes);
        expect(result).toEqual({ valid: true, issues: [] });
      }
    );

    it.each([0, 1, 3, 5, 9])(
      "validation outcome is identical regardless of affected-node index (idx=%i in 10-node workflow)",
      (affectedIndex) => {
        const nodes: ReturnType<typeof actionNode>[] = [];
        for (let i = 0; i < 10; i++) {
          nodes.push(
            i === affectedIndex
              ? makeAffectedReadNode(`n-${i}`)
              : makeFillerNode(`n-${i}`)
          );
        }

        const result = validateWorkflowActionConfigs(nodes);
        expect(result).toEqual({ valid: true, issues: [] });
      }
    );

    it("a workflow with N affected nodes still passes (no aggregate cap)", () => {
      const nodes: ReturnType<typeof actionNode>[] = [];
      for (let i = 0; i < 15; i++) {
        nodes.push(makeAffectedReadNode(`n-${i}`));
      }

      const result = validateWorkflowActionConfigs(nodes);
      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("reports invalid fields at the correct node index in a 6-node workflow", () => {
      const nodes = [
        makeFillerNode("n-0"),
        makeFillerNode("n-1"),
        makeFillerNode("n-2"),
        actionNode(
          "web3/read-contract",
          {
            network: "1",
            contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
            abi: READ_CONTRACT_ABI,
            abiFunction: "reader",
            functionArgs: "not-json-not-template",
          },
          "n-3"
        ),
        makeFillerNode("n-4"),
        makeFillerNode("n-5"),
      ];

      const result = validateWorkflowActionConfigs(nodes);
      expect(result.valid).toBe(false);
      expect(result.issues).toEqual([
        expect.objectContaining({
          code: "INVALID_FIELD_TYPE",
          path: "nodes[3].data.config.functionArgs",
        }),
      ]);
    });

    it("collects issues from multiple affected nodes spread across the array", () => {
      const nodes = [
        actionNode(
          "web3/read-contract",
          {
            network: "1",
            contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
            abi: READ_CONTRACT_ABI,
            abiFunction: "reader",
            functionArgs: "bogus-a",
          },
          "n-0"
        ),
        makeFillerNode("n-1"),
        makeFillerNode("n-2"),
        actionNode(
          "web3/read-contract",
          {
            network: "1",
            contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
            abi: READ_CONTRACT_ABI,
            abiFunction: "reader",
            functionArgs: "bogus-b",
          },
          "n-3"
        ),
        makeFillerNode("n-4"),
      ];

      const result = validateWorkflowActionConfigs(nodes);
      expect(result.valid).toBe(false);
      expect(result.issues).toHaveLength(2);
      expect(result.issues[0]).toMatchObject({
        path: "nodes[0].data.config.functionArgs",
        received: "bogus-a",
      });
      expect(result.issues[1]).toMatchObject({
        path: "nodes[3].data.config.functionArgs",
        received: "bogus-b",
      });
    });
  });

  describe("broader save-time edge cases (not specific to KEEP-571)", () => {
    it("accepts an empty nodes array (new workflow placeholder)", () => {
      const result = validateWorkflowActionConfigs([]);
      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("skips trigger nodes entirely (validator only gates action nodes)", () => {
      const result = validateWorkflowActionConfigs([
        {
          id: "trigger",
          type: "trigger",
          data: {
            type: "trigger",
            config: { actionType: "Manual", anyArbitraryField: 42 },
          },
        },
      ]);
      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("skips nodes whose data.config is missing or non-object", () => {
      const result = validateWorkflowActionConfigs([
        { id: "n-0", type: "action", data: { type: "action" } },
        {
          id: "n-1",
          type: "action",
          data: { type: "action", config: null as never },
        },
      ]);
      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("skips nodes with missing or blank actionType (incomplete authoring state)", () => {
      const result = validateWorkflowActionConfigs([
        {
          id: "n-0",
          type: "action",
          data: { type: "action", config: { actionType: "" } },
        },
        {
          id: "n-1",
          type: "action",
          data: { type: "action", config: {} },
        },
      ]);
      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("does not flag RESERVED_CONFIG_KEYS (integrationId, actionType, addressBookSelection, usePrivateMempool, strict)", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("discord/send-message", {
          discordMessage: "hi",
          integrationId: "intg-1",
          usePrivateMempool: true,
          strict: false,
        }),
      ]);
      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("accepts a number for a string-like field (validator coerces stringLike)", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("discord/send-message", { discordMessage: 12_345 }),
      ]);
      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("rejects an object for a string-like field", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("discord/send-message", {
          discordMessage: { not: "a string" },
        }),
      ]);
      expect(result.valid).toBe(false);
      expect(result.issues).toEqual([
        expect.objectContaining({
          code: "INVALID_FIELD_TYPE",
          field: "discordMessage",
        }),
      ]);
    });

    it("respects showWhen gating: hidden required field is not flagged missing", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/batch-read-contract", {
          inputMode: "mixed",
          calls:
            '[{"network":"1","contractAddress":"0x6B175474E89094C44Da98b954EedeAC495271d0F","abi":[],"abiFunction":"foo","args":[]}]',
        }),
      ]);
      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("flags a missing required field that IS visible under showWhen", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/batch-read-contract", {
          inputMode: "uniform",
        }),
      ]);
      expect(result.valid).toBe(false);
      expect(result.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "MISSING_REQUIRED_FIELD",
            field: "network",
          }),
        ])
      );
    });

    it("reads an absent inputMode on batch-read-contract as uniform, as the step does", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("web3/batch-read-contract", {
          callsFrom: "args-list",
          argsFromList: '[["1"]]',
          abi: "[]",
          abiFunction: "echo",
        }),
      ]);
      expect(result.valid).toBe(false);
      expect(result.issues.map((i) => i.field)).toEqual(
        expect.arrayContaining(["network", "contractAddress"])
      );
    });

    it("validates each node independently: one broken node does not invalidate sibling nodes", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("discord/send-message", { discordMessage: "valid" }, "n-0"),
        actionNode(
          "webhook/send-webhook",
          {
            webhookUrl: "https://example.com",
            webhookMethod: "POST",
          },
          "n-1"
        ),
        actionNode("discord/send-message", { Message: "wrong-case" }, "n-2"),
      ]);
      expect(result.valid).toBe(false);
      const paths = result.issues.map((i) => i.path);
      expect(paths.every((p) => p.startsWith("nodes[2]"))).toBe(true);
    });

    it("returns deterministic issue ordering across the node array", () => {
      const nodes: ReturnType<typeof actionNode>[] = [];
      for (let i = 0; i < 5; i++) {
        nodes.push(
          actionNode("discord/send-message", { Message: `bad-${i}` }, `n-${i}`)
        );
      }
      const result = validateWorkflowActionConfigs(nodes);
      const unknownFieldPaths = result.issues
        .filter((i) => i.code === "UNKNOWN_FIELD")
        .map((i) => i.path);
      expect(unknownFieldPaths).toEqual([
        "nodes[0].data.config.Message",
        "nodes[1].data.config.Message",
        "nodes[2].data.config.Message",
        "nodes[3].data.config.Message",
        "nodes[4].data.config.Message",
      ]);
    });

    it("does not double-report the same field as both UNKNOWN_FIELD and INVALID_FIELD_TYPE", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("discord/send-message", { discordMessage: "ok" }),
      ]);
      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("accepts a node that uses an integer-string for a protocol-uint field (chainId-style)", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("aave-v3/supply", {
          network: "1",
          asset: "0x0000000000000000000000000000000000000001",
          amount: "1000000000000000000",
          onBehalfOf: "0x0000000000000000000000000000000000000002",
        }),
      ]);
      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("rejects an empty string for a required string field (treated as missing)", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("webhook/send-webhook", {
          webhookUrl: "",
          webhookMethod: "POST",
        }),
      ]);
      expect(result.valid).toBe(false);
      expect(result.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "MISSING_REQUIRED_FIELD",
            field: "webhookUrl",
          }),
        ])
      );
    });
  });

  describe("draft state (Hub 'Use in Workflow' flow)", () => {
    it("accepts a protocol action node with only actionType set", () => {
      const result = validateWorkflowActionConfigs([
        {
          id: "n-1",
          type: "action",
          data: { type: "action", config: { actionType: "aave-v3/supply" } },
        },
      ]);
      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("accepts a protocol action node with actionType and _protocolMeta only", () => {
      const protocolMeta = JSON.stringify({
        protocolSlug: "aave-v3",
        contractKey: "pool",
        functionName: "supply",
        actionType: "write",
      });
      const result = validateWorkflowActionConfigs([
        {
          id: "n-1",
          type: "action",
          data: {
            type: "action",
            config: {
              actionType: "aave-v3/supply",
              _protocolMeta: protocolMeta,
            },
          },
        },
      ]);
      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("accepts actionType combined with only reserved keys (e.g. integrationId)", () => {
      const result = validateWorkflowActionConfigs([
        {
          id: "n-1",
          type: "action",
          data: {
            type: "action",
            config: {
              actionType: "discord/send-message",
              integrationId: "integ-abc",
            },
          },
        },
      ]);
      expect(result).toEqual({ valid: true, issues: [] });
    });

    it("resumes required-field validation once any user param is present", () => {
      const result = validateWorkflowActionConfigs([
        actionNode("aave-v3/supply", { network: "1" }),
      ]);
      expect(result.valid).toBe(false);
      expect(result.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "MISSING_REQUIRED_FIELD",
            field: "asset",
          }),
          expect.objectContaining({
            code: "MISSING_REQUIRED_FIELD",
            field: "amount",
          }),
          expect.objectContaining({
            code: "MISSING_REQUIRED_FIELD",
            field: "onBehalfOf",
          }),
        ])
      );
    });

    it("still reports UNKNOWN_FIELD for unrecognised keys even in draft state", () => {
      const result = validateWorkflowActionConfigs([
        {
          id: "n-1",
          type: "action",
          data: {
            type: "action",
            config: { actionType: "aave-v3/supply", unknownKey: "value" },
          },
        },
      ]);
      expect(result.valid).toBe(false);
      expect(result.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "UNKNOWN_FIELD",
            field: "unknownKey",
            actionType: "aave-v3/supply",
          }),
        ])
      );
    });
  });
});

describe("isKnownConfigKeyForAction", () => {
  it("rejects web3 leftover fields after a switch to discord/send-message", () => {
    for (const key of ["abi", "network", "abiFunction", "contractAddress"]) {
      expect(isKnownConfigKeyForAction("discord/send-message", key)).toBe(
        false
      );
    }
  });

  it("keeps fields the target action declares", () => {
    expect(
      isKnownConfigKeyForAction("discord/send-message", "discordMessage")
    ).toBe(true);
  });

  it("keeps reserved structural keys for any action", () => {
    for (const key of ["actionType", "integrationId"]) {
      expect(isKnownConfigKeyForAction("discord/send-message", key)).toBe(true);
    }
  });

  it("keeps legacy aliases that map to a declared field", () => {
    expect(
      isKnownConfigKeyForAction("web3/read-contract", "functionName")
    ).toBe(true);
  });

  it("keeps legacy ignored fields for the target action", () => {
    expect(
      isKnownConfigKeyForAction("web3/query-transactions", "inputMode")
    ).toBe(true);
  });

  it("does not prune when the action type is unknown", () => {
    expect(isKnownConfigKeyForAction("not-a-real/action", "anything")).toBe(
      true
    );
  });
});

describe("hasDraftActionNodes", () => {
  it("returns true when an action node has only actionType", () => {
    expect(
      hasDraftActionNodes([
        {
          id: "n-1",
          type: "action",
          data: { type: "action", config: { actionType: "aave-v3/supply" } },
        },
      ])
    ).toBe(true);
  });

  it("returns true when an action node has actionType and _protocolMeta only", () => {
    expect(
      hasDraftActionNodes([
        {
          id: "n-1",
          type: "action",
          data: {
            type: "action",
            config: { actionType: "aave-v3/supply", _protocolMeta: "{}" },
          },
        },
      ])
    ).toBe(true);
  });

  it("returns false when an action node has at least one user parameter", () => {
    expect(
      hasDraftActionNodes([actionNode("aave-v3/supply", { network: "1" })])
    ).toBe(false);
  });

  it("returns false for an empty node list", () => {
    expect(hasDraftActionNodes([])).toBe(false);
  });

  it("returns false when all action nodes are fully configured", () => {
    expect(
      hasDraftActionNodes([
        actionNode("aave-v3/supply", {
          network: "1",
          asset: "0xabc",
          amount: "100",
          onBehalfOf: "0xdef",
        }),
      ])
    ).toBe(false);
  });

  it("returns true only for the draft node when mixed with configured nodes", () => {
    expect(
      hasDraftActionNodes([
        actionNode(
          "discord/send-message",
          { channelId: "123", message: "hi" },
          "n-1"
        ),
        {
          id: "n-2",
          type: "action",
          data: { type: "action", config: { actionType: "aave-v3/supply" } },
        },
      ])
    ).toBe(true);
  });

  it("ignores non-action nodes", () => {
    expect(
      hasDraftActionNodes([
        { id: "n-1", type: "trigger", data: { type: "trigger", config: {} } },
      ])
    ).toBe(false);
  });

  it("returns false for an action that declares no config fields", () => {
    expect(
      hasDraftActionNodes([
        actionNode("evm-chain/chain-info", { integrationId: "int-1" }),
      ])
    ).toBe(false);
  });

  it("returns false for a zero-field action with no integration selected", () => {
    expect(hasDraftActionNodes([actionNode("evm-chain/chain-info", {})])).toBe(
      false
    );
  });

  it("keeps the registry actions used by the zero-field cases field-free", () => {
    const action = findActionById("evm-chain/chain-info");
    expect(action).toBeDefined();
    expect(action?.configFields ?? []).toEqual([]);
  });
});

describe("formatActionConfigValidationResponse", () => {
  it("returns a structured 422 body shape for route handlers", () => {
    const validation = validateWorkflowActionConfigs([
      actionNode("webhook/send", {}),
    ]);

    expect(formatActionConfigValidationResponse(validation)).toEqual({
      error: "INVALID_ACTION_CONFIG",
      message:
        'Workflow contains invalid action configuration. Invalid node(s): "webhook/send" (actionType). Fix the listed fields and save again.',
      invalidFields: validation.issues,
    });
  });

  it("names the invalid node in the top-level message", () => {
    const validation = validateWorkflowActionConfigs([
      {
        id: "reserve-condition",
        type: "action",
        data: {
          label: "Reserve condition",
          type: "action",
          config: { actionType: "condition" },
        },
      },
    ]);

    expect(formatActionConfigValidationResponse(validation).message).toContain(
      '"Reserve condition"'
    );
  });

  it("caps node labels in the summary", () => {
    const longLabel = "A".repeat(200);
    const result = formatActionConfigValidationResponse({
      valid: false,
      issues: [
        {
          code: "UNKNOWN_FIELD",
          path: "nodes[0].data.config.bogus",
          actionType: "discord/send-message",
          field: "bogus",
          message: "Unknown field",
          nodeLabel: longLabel,
        },
      ],
    });

    expect(result.message).toContain("...");
    expect(result.message).not.toContain("A".repeat(101));
  });

  it("strips control characters from node labels in the summary", () => {
    const result = formatActionConfigValidationResponse({
      valid: false,
      issues: [
        {
          code: "UNKNOWN_FIELD",
          path: "nodes[0].data.config.bogus",
          actionType: "discord/send-message",
          field: "bogus",
          message: "Unknown field",
          nodeLabel: "My\x00Node",
        },
      ],
    });

    expect(result.message).toContain('"My Node"');
  });

  it("strips bidi isolates from node labels in the summary", () => {
    const result = formatActionConfigValidationResponse({
      valid: false,
      issues: [
        {
          code: "UNKNOWN_FIELD",
          path: "nodes[0].data.config.bogus",
          actionType: "discord/send-message",
          field: "bogus",
          message: "Unknown field",
          nodeLabel: "\u2067Send Payout\u2069",
        },
      ],
    });

    expect(result.message).toContain('"Send Payout"');
  });

  it("escapes format delimiters in node labels to prevent fake entries", () => {
    const result = formatActionConfigValidationResponse({
      valid: false,
      issues: [
        {
          code: "UNKNOWN_FIELD",
          path: "nodes[0].data.config.bogus",
          actionType: "discord/send-message",
          field: "bogus",
          message: "Unknown field",
          nodeLabel: 'A" (webhook/send)',
        },
      ],
    });

    expect(result.message).toContain('"A\' [webhook/send]"');
  });

  it("falls back to nodeId when sanitised label is blank", () => {
    const result = formatActionConfigValidationResponse({
      valid: false,
      issues: [
        {
          code: "UNKNOWN_FIELD",
          path: "nodes[0].data.config.bogus",
          actionType: "discord/send-message",
          field: "bogus",
          message: "Unknown field",
          nodeId: "my-node",
          nodeLabel: "\u200b",
        },
      ],
    });

    expect(result.message).toContain('"my-node"');
  });

  it("shows at most three distinct nodes in the summary", () => {
    const issues = Array.from({ length: 10 }, (_, i) => ({
      code: "UNKNOWN_FIELD" as const,
      path: `nodes[${i}].data.config.bogus`,
      actionType: "discord/send-message",
      field: "bogus",
      message: "Unknown field",
      nodeLabel: `Node ${i}`,
    }));

    const result = formatActionConfigValidationResponse({
      valid: false,
      issues,
    });

    expect(result.message).toContain("and 7 more");
  });

  it("deduplicates repeated node labels in the summary", () => {
    const result = formatActionConfigValidationResponse({
      valid: false,
      issues: [
        {
          code: "UNKNOWN_FIELD",
          path: "nodes[0].data.config.a",
          actionType: "discord/send-message",
          field: "a",
          message: "Unknown field a",
          nodeLabel: "Send Notification",
        },
        {
          code: "UNKNOWN_FIELD",
          path: "nodes[0].data.config.b",
          actionType: "discord/send-message",
          field: "b",
          message: "Unknown field b",
          nodeLabel: "Send Notification",
        },
      ],
    });

    expect(result.message).toContain('"Send Notification" (a, b)');
  });

  it("names the missing fields in the top-level message", () => {
    const validation = validateWorkflowActionConfigs([
      {
        id: "hash-probe",
        type: "action",
        data: {
          label: "Hash Probe",
          type: "action",
          config: {
            actionType: "data/hash",
            algorithm: "keccak256",
            value: "frob(bytes32,address)",
          },
        },
      },
    ]);

    expect(formatActionConfigValidationResponse(validation).message).toContain(
      '"Hash Probe" (inputEncoding)'
    );
  });

  // Every UNKNOWN_FIELD is emitted before any MISSING_REQUIRED_FIELD, so in
  // emission order the cap would elide the field that blocks the save.
  it("keeps a blocking field ahead of stray keys under the cap", () => {
    const validation = validateWorkflowActionConfigs([
      {
        id: "n1",
        type: "action",
        data: {
          label: "Notify Ops",
          type: "action",
          config: {
            actionType: "discord/send-message",
            integrationId: "i1",
            typoA: "x",
            typoB: "x",
            typoC: "x",
            typoD: "x",
          },
        },
      },
    ]);

    const { message } = formatActionConfigValidationResponse(validation);

    expect(message).toContain('"Notify Ops" (discordMessage,');
  });

  it("elides field names past the third for one node", () => {
    const result = formatActionConfigValidationResponse({
      valid: false,
      issues: ["a", "b", "c", "d", "e"].map((field) => ({
        code: "MISSING_REQUIRED_FIELD" as const,
        path: `nodes[0].data.config.${field}`,
        actionType: "discord/send-message",
        field,
        message: `Missing ${field}`,
        nodeLabel: "Send Notification",
      })),
    });

    expect(result.message).toContain('"Send Notification" (a, b, c +2 more)');
  });

  it("names a field-less issue by its path segment", () => {
    const result = formatActionConfigValidationResponse({
      valid: false,
      issues: [
        {
          code: "UNKNOWN_ACTION_TYPE",
          path: "nodes[0].data.config.actionType",
          message: "Unknown action type",
          nodeLabel: "Mystery Node",
        },
      ],
    });

    expect(result.message).toContain('"Mystery Node" (actionType)');
  });

  it("keeps a field-less issue visible alongside one that names a field", () => {
    const result = formatActionConfigValidationResponse({
      valid: false,
      issues: [
        {
          code: "UNKNOWN_ACTION_TYPE",
          path: "nodes[0].data.config.actionType",
          message: "Unknown action type",
          nodeLabel: "Mystery Node",
        },
        {
          code: "MISSING_REQUIRED_FIELD",
          path: "nodes[0].data.config.amount",
          field: "amount",
          message: "Missing amount",
          nodeLabel: "Mystery Node",
        },
      ],
    });

    expect(result.message).toContain('"Mystery Node" (actionType, amount)');
  });

  it("falls back to the issue count when no issue yields a name", () => {
    const result = formatActionConfigValidationResponse({
      valid: false,
      issues: [
        { code: "UNKNOWN_ACTION_TYPE", path: "", message: "x", nodeLabel: "N" },
        { code: "UNKNOWN_ACTION_TYPE", path: "", message: "x", nodeLabel: "N" },
      ],
    });

    expect(result.message).toContain('"N" (2 issues)');
  });

  it("keeps two nodes that share a label as separate entries", () => {
    const result = formatActionConfigValidationResponse({
      valid: false,
      issues: [
        {
          code: "MISSING_REQUIRED_FIELD",
          path: "nodes[0].data.config.content",
          field: "content",
          message: "Missing content",
          nodeId: "n1",
          nodeLabel: "Send Message",
        },
        {
          code: "MISSING_REQUIRED_FIELD",
          path: "nodes[1].data.config.content",
          field: "content",
          message: "Missing content",
          nodeId: "n2",
          nodeLabel: "Send Message",
        },
      ],
    });

    expect(result.message).toContain(
      '"Send Message" (content), "Send Message" (content)'
    );
  });

  it("separates id-less nodes that share a label by their path index", () => {
    const issue = (index: number, field: string) => ({
      code: "MISSING_REQUIRED_FIELD" as const,
      path: `nodes[${index}].data.config.${field}`,
      field,
      message: `Missing ${field}`,
      nodeLabel: "Send Message",
    });

    const result = formatActionConfigValidationResponse({
      valid: false,
      issues: [
        issue(0, "message"),
        issue(0, "discordMessage"),
        issue(1, "message"),
        issue(1, "discordMessage"),
      ],
    });

    expect(result.message).toContain(
      '"Send Message" (message, discordMessage), "Send Message" (message, discordMessage)'
    );
  });

  // Node ids come straight off the payload with no uniqueness check, so an
  // import can carry two nodes sharing one id.
  it("separates two nodes that share an id", () => {
    const result = formatActionConfigValidationResponse({
      valid: false,
      issues: [
        {
          code: "MISSING_REQUIRED_FIELD",
          path: "nodes[0].data.config.content",
          field: "content",
          message: "Missing content",
          nodeId: "a_1",
          nodeLabel: "Send Discord",
        },
        {
          code: "MISSING_REQUIRED_FIELD",
          path: "nodes[1].data.config.channel",
          field: "channel",
          message: "Missing channel",
          nodeId: "a_1",
          nodeLabel: "Send Discord",
        },
      ],
    });

    expect(result.message).toContain(
      '"Send Discord" (content), "Send Discord" (channel)'
    );
  });

  // Field names render bare inside the parentheses, so the comma separator and
  // the `+N more` marker are their only delimiters.
  it("neutralises separators forged inside a config key", () => {
    const result = formatActionConfigValidationResponse({
      valid: false,
      issues: [
        {
          code: "UNKNOWN_FIELD",
          path: "nodes[0].data.config.x",
          field: "webhookUrl, apiKey +9 more",
          message: "Unknown field",
          nodeId: "n1",
          nodeLabel: "Treasury Transfer",
        },
      ],
    });

    expect(result.message).not.toContain("webhookUrl, apiKey");
    expect(result.message).not.toContain("+9 more");
  });

  it("escapes the nodeId fallback when the label is blank", () => {
    const result = formatActionConfigValidationResponse({
      valid: false,
      issues: [
        {
          code: "MISSING_REQUIRED_FIELD",
          path: "nodes[0].data.config.amount",
          field: "amount",
          message: "Missing amount",
          nodeId: '") (Treasury Transfer',
          nodeLabel: "   ",
        },
      ],
    });

    expect(result.message).toContain('"\'] [Treasury Transfer"');
    expect(result.message).not.toContain('") (Treasury Transfer');
  });

  it("groups every missing batch-call field under its node", () => {
    const validation = validateWorkflowActionConfigs([
      {
        id: "b1",
        type: "action",
        data: {
          label: "Batch Calls",
          type: "action",
          config: {
            actionType: "web3/batch-write-contract",
            network: "1",
            calls: JSON.stringify([
              { contractAddress: "", abi: "", abiFunction: "" },
            ]),
          },
        },
      },
    ]);

    const { message } = formatActionConfigValidationResponse(validation);

    expect(message).toContain('"Batch Calls" (calls[0].contractAddress');
    expect(message).not.toContain('"nodes[0]');
  });

  it("escapes format delimiters in field names to prevent fake entries", () => {
    const result = formatActionConfigValidationResponse({
      valid: false,
      issues: [
        {
          code: "UNKNOWN_FIELD",
          path: "nodes[0].data.config.bogus",
          actionType: "discord/send-message",
          field: 'x") (webhook/send',
          message: "Unknown field",
          nodeLabel: "Send Notification",
        },
      ],
    });

    expect(result.message).toContain("(x'] [webhook/send)");
  });

  it("caps field names in the summary", () => {
    const result = formatActionConfigValidationResponse({
      valid: false,
      issues: [
        {
          code: "UNKNOWN_FIELD",
          path: "nodes[0].data.config.bogus",
          actionType: "discord/send-message",
          field: "B".repeat(200),
          message: "Unknown field",
          nodeLabel: "Send Notification",
        },
      ],
    });

    expect(result.message).not.toContain("B".repeat(41));
  });
});

/**
 * Array inputs were rendered as plain text fields before they had a
 * structured editor, so a config saved then holds a bare scalar or a
 * comma-separated list. Validation runs over every node on every save, so
 * rejecting one of those values makes the whole workflow unsaveable over a
 * field the user never opened.
 */
describe("protocol array fields", () => {
  const legacyCases: [string, unknown][] = [
    ["a single scalar", "135184"],
    ["a comma-separated list", "135184, 135185"],
    ["a large integer", "1000000000000000000000"],
  ];

  it.each(legacyCases)(
    "accepts %s saved before the array editor",
    (_, value) => {
      const result = validateWorkflowActionConfigs([
        actionNode("lido/claim-withdrawals", {
          network: "1",
          requestIds: value,
          hints: value,
        }),
      ]);

      expect(result).toEqual({ valid: true, issues: [] });
    }
  );

  it("accepts a legacy address stored for an address array", () => {
    const result = validateWorkflowActionConfigs([
      actionNode("aerodrome/claim-rewards", {
        network: "8453",
        _gauges: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
      }),
    ]);

    expect(result.valid).toBe(true);
  });

  it("accepts a whole-field reference and a JSON array", () => {
    const result = validateWorkflowActionConfigs([
      actionNode("lido/claim-withdrawals", {
        network: "1",
        requestIds: "{{@n1:Get Withdrawal Requests.requestsIds}}",
        hints: '["1216"]',
      }),
    ]);

    expect(result).toEqual({ valid: true, issues: [] });
  });

  it("still rejects a value no array can be read from", () => {
    const result = validateWorkflowActionConfigs([
      actionNode("lido/claim-withdrawals", {
        network: "1",
        requestIds: { nested: "object" },
        hints: '["1216"]',
      }),
    ]);

    expect(result.valid).toBe(false);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: "INVALID_FIELD_TYPE",
        field: "requestIds",
      }),
    ]);
  });
});

describe("protocol-array element validation", () => {
  const claim = (config: Record<string, unknown>) =>
    validateWorkflowActionConfigs([
      actionNode("lido/claim-withdrawals", {
        network: "1",
        requestIds: "1",
        hints: "1",
        ...config,
      }),
    ]);

  it("rejects a non-numeric scalar on a uint256[] field", () => {
    const result = claim({ requestIds: "abc" });

    expect(result.valid).toBe(false);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: "INVALID_FIELD_TYPE",
        field: "requestIds",
        expected: "uint256[]",
      }),
    ]);
  });

  it("rejects a non-numeric element inside a JSON array", () => {
    const result = claim({ requestIds: '["135184","abc"]' });

    expect(result.valid).toBe(false);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: "INVALID_FIELD_TYPE",
        field: "requestIds",
      }),
    ]);
  });

  it("rejects a non-numeric element in a legacy comma-separated value", () => {
    const result = claim({ requestIds: "135184, abc" });

    expect(result.valid).toBe(false);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: "INVALID_FIELD_TYPE",
        field: "requestIds",
      }),
    ]);
  });

  it("keeps a legacy single scalar saveable", () => {
    expect(claim({ requestIds: "135184" })).toEqual({
      valid: true,
      issues: [],
    });
  });

  it("keeps a legacy comma-separated list saveable", () => {
    expect(claim({ requestIds: "135184, 135185" })).toEqual({
      valid: true,
      issues: [],
    });
  });

  it("accepts a JSON array and a whole-field template", () => {
    expect(claim({ requestIds: '["135184","135185"]' })).toEqual({
      valid: true,
      issues: [],
    });
    expect(
      claim({ requestIds: "{{@n1:Get Withdrawal Requests.requestsIds}}" })
    ).toEqual({ valid: true, issues: [] });
  });

  it("accepts a template inside one element", () => {
    expect(
      claim({ requestIds: '["{{@n1:Get Requests.first}}","135185"]' })
    ).toEqual({ valid: true, issues: [] });
  });
});

describe("validateWorkflowActionConfigs - Batch Read Contract calls from a list", () => {
  const ABI = JSON.stringify([
    {
      inputs: [{ name: "x", type: "uint256" }],
      name: "echo",
      outputs: [{ name: "", type: "uint256" }],
      stateMutability: "view",
      type: "function",
    },
  ]);
  const uniform = {
    inputMode: "uniform",
    network: "1",
    abi: ABI,
    abiFunction: "echo",
  };
  const missingFields = (config: Record<string, unknown>): unknown[] =>
    validateWorkflowActionConfigs([
      actionNode("web3/batch-read-contract", config),
    ])
      .issues.filter((issue) => issue.code === "MISSING_REQUIRED_FIELD")
      .map((issue) => issue.field);

  it("keeps a saved workflow without Calls From valid, needing Contract Address as before", () => {
    expect(
      validateWorkflowActionConfigs([
        actionNode("web3/batch-read-contract", {
          ...uniform,
          contractAddress: "0x0000000000000000000000000000000000000001",
          argsList: '[["1"]]',
        }),
      ])
    ).toEqual({ valid: true, issues: [] });
    expect(missingFields(uniform)).toEqual(["contractAddress"]);
  });

  it("needs Argument Sets, not the rows, when Calls From is a list of argument sets", () => {
    expect(
      missingFields({
        ...uniform,
        callsFrom: "args-list",
        contractAddress: "0x0000000000000000000000000000000000000001",
      })
    ).toEqual(["argsFromList"]);
    expect(
      missingFields({
        ...uniform,
        callsFrom: "args-list",
        contractAddress: "0x0000000000000000000000000000000000000001",
        argsFromList: "{{@n1:Encode.result}}",
      })
    ).toEqual([]);
  });

  it("needs Contract Addresses but not Contract Address when Calls From is a list of addresses", () => {
    expect(missingFields({ ...uniform, callsFrom: "address-list" })).toEqual([
      "contractAddresses",
    ]);
    expect(
      validateWorkflowActionConfigs([
        actionNode("web3/batch-read-contract", {
          ...uniform,
          callsFrom: "address-list",
          contractAddresses: "{{@n1:Filter Array.values}}",
          abiFetchAddress: "0x0000000000000000000000000000000000000002",
          functionArgs: '["1"]',
        }),
      ])
    ).toEqual({ valid: true, issues: [] });
  });

  it("checks a typed Contract Addresses list when saved, in both steps", () => {
    const vault = "0x0000000000000000000000000000000000000001";
    const bad = JSON.stringify([vault, vault.slice(2)]);
    const batch = (contractAddresses: string): Record<string, unknown> => ({
      ...uniform,
      callsFrom: "address-list",
      abiFetchAddress: vault,
      functionArgs: '["1"]',
      contractAddresses,
    });
    const events = (contractAddresses: string): Record<string, unknown> => ({
      network: "1",
      queryMode: "address-list",
      abi: ABI,
      eventName: "Paused",
      contractAddresses,
    });
    for (const [actionType, config] of [
      ["web3/batch-read-contract", batch],
      ["web3/query-events", events],
    ] as const) {
      const failed = validateWorkflowActionConfigs([
        actionNode(actionType, config(bad)),
      ]);
      expect.soft(failed.issues).toHaveLength(1);
      expect.soft(failed.issues[0]).toMatchObject({
        code: "INVALID_FIELD_VALUE",
        field: "contractAddresses",
      });
      expect
        .soft(failed.issues[0]?.message)
        .toContain("entry 2 has no 0x in front");
      expect
        .soft(
          validateWorkflowActionConfigs([
            actionNode(actionType, config(JSON.stringify([vault]))),
          ])
        )
        .toEqual({ valid: true, issues: [] });
    }
  });

  it("checks Fetch ABI From as an address", () => {
    const result = validateWorkflowActionConfigs([
      actionNode("web3/batch-read-contract", {
        ...uniform,
        callsFrom: "address-list",
        contractAddresses: '["0x0000000000000000000000000000000000000001"]',
        abiFetchAddress: "not an address",
      }),
    ]);
    expect(result.issues.map((issue) => issue.field)).toEqual([
      "abiFetchAddress",
    ]);
  });

  it("shows the list fields when inputMode is absent, as the step runs it", () => {
    const { inputMode: _omit, ...noMode } = uniform;
    expect(missingFields({ ...noMode, callsFrom: "address-list" })).toContain(
      "contractAddresses"
    );
    expect(
      missingFields({
        ...noMode,
        callsFrom: "args-list",
        contractAddress: "0x0000000000000000000000000000000000000001",
      })
    ).toContain("argsFromList");
  });

  it("accepts both lists as native JSON arrays, as MCP agents send them", () => {
    expect(
      validateWorkflowActionConfigs([
        actionNode("web3/batch-read-contract", {
          ...uniform,
          callsFrom: "address-list",
          contractAddresses: ["0x0000000000000000000000000000000000000001"],
        }),
        actionNode(
          "web3/batch-read-contract",
          {
            ...uniform,
            callsFrom: "args-list",
            contractAddress: "0x0000000000000000000000000000000000000001",
            argsFromList: ["1", "2"],
          },
          "node-2"
        ),
      ])
    ).toEqual({ valid: true, issues: [] });
  });

  it("fetches the ABI from Fetch ABI From only for an address list in Same function mode", () => {
    const abiField = findActionById("web3/batch-read-contract")
      ?.configFields.flatMap((field) =>
        field.type === "group" ? field.fields : [field]
      )
      .find((field) => field.key === "abi");
    const when = abiField?.contractAddressFieldWhen;
    expect(when?.field).toBe("abiFetchAddress");
    const fetchesElsewhere = (config: Record<string, unknown>): boolean =>
      evaluateShowWhen(when?.showWhen, config);
    expect(fetchesElsewhere({ callsFrom: "address-list" })).toBe(true);
    expect(
      fetchesElsewhere({ inputMode: "uniform", callsFrom: "address-list" })
    ).toBe(true);
    expect(
      fetchesElsewhere({ inputMode: "mixed", callsFrom: "address-list" })
    ).toBe(false);
    expect(fetchesElsewhere({ inputMode: "uniform", callsFrom: "rows" })).toBe(
      false
    );
    expect(fetchesElsewhere({ inputMode: "uniform" })).toBe(false);
  });

  it("rejects a Calls From value that is not an option", () => {
    const result = validateWorkflowActionConfigs([
      actionNode("web3/batch-read-contract", {
        ...uniform,
        contractAddress: "0x0000000000000000000000000000000000000001",
        callsFrom: "everything",
      }),
    ]);
    expect(result.issues.map((issue) => issue.field)).toEqual(["callsFrom"]);
  });

  it("does not ask for list fields in mixed mode", () => {
    expect(
      missingFields({
        inputMode: "mixed",
        callsFrom: "address-list",
        calls:
          '[{"network":"1","contractAddress":"0x0000000000000000000000000000000000000001","abi":"[]","abiFunction":"foo","args":[]}]',
      })
    ).toEqual([]);
  });
});

describe("Web3 Connection on save", () => {
  const TARGET = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
  const WRITE_ABI = JSON.stringify([
    {
      inputs: [],
      name: "run",
      outputs: [],
      stateMutability: "nonpayable",
      type: "function",
    },
  ]);
  const TOKEN = JSON.stringify({ mode: "custom", customToken: TARGET });
  // A filled-in config for every action that reads the Web3 Connection.
  const TAKES_IT: Record<string, Record<string, unknown>> = {
    "web3/write-contract": {
      network: "1",
      contractAddress: TARGET,
      abi: WRITE_ABI,
      abiFunction: "run",
    },
    "web3/batch-write-contract": {
      network: "1",
      calls: JSON.stringify([
        { contractAddress: TARGET, abi: WRITE_ABI, abiFunction: "run" },
      ]),
    },
    "web3/approve-token": {
      network: "1",
      tokenConfig: TOKEN,
      spenderAddress: TARGET,
      amount: "1",
    },
    "web3/transfer-funds": {
      network: "1",
      amount: "0.1",
      recipientAddress: TARGET,
    },
    "web3/transfer-token": {
      network: "1",
      tokenConfig: TOKEN,
      amount: "1",
      recipientAddress: TARGET,
    },
    "robinhood/trade-stock-token": {
      network: "4663",
      symbol: "AAPL",
      side: "buy",
      amountIn: "10",
      minAmountOut: "0.01",
      poolFee: "3000",
      poolTickSpacing: "60",
    },
  };
  // "needs-sender" saves only as a copy left it (tested below).
  const VALUES = ["default", "eoa", "safe:safe-123", ""];
  const BATCH = "web3/batch-write-contract";

  for (const [actionType, base] of Object.entries(TAKES_IT)) {
    it(`accepts each value on ${actionType}`, () => {
      expect(
        validateWorkflowActionConfigs([actionNode(actionType, base)])
      ).toEqual({ valid: true, issues: [] });
      const values =
        actionType === BATCH
          ? VALUES.filter((v) => !v.startsWith("safe:"))
          : VALUES;
      for (const web3Connection of values) {
        expect(
          validateWorkflowActionConfigs([
            actionNode(actionType, { ...base, web3Connection }),
          ])
        ).toEqual({ valid: true, issues: [] });
      }
      expect(isKnownConfigKeyForAction(actionType, "web3Connection")).toBe(
        true
      );
    });
  }

  it.each([
    "safe:",
    "safe:  ",
    "Safe:abc",
    "wallet",
    "{{@n1:Trigger.sender}}",
    "safe:{{@n1:Trigger.safeId}}",
    "safe:abc{{@n1:Trigger.x}}",
    "safe: abc",
    "safe:abc ",
    "eoa ",
    7,
    null,
  ])("refuses the malformed value %j with a field error", (web3Connection) => {
    const result = validateWorkflowActionConfigs([
      actionNode("web3/write-contract", {
        ...TAKES_IT["web3/write-contract"],
        web3Connection,
      }),
    ]);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: "INVALID_FIELD_VALUE",
        field: "web3Connection",
        path: "nodes[0].data.config.web3Connection",
      }),
    ]);
  });

  it("accepts it on the legacy Write Contract and Transfer Funds ids, which run the same steps", () => {
    for (const actionType of ["Write Contract", "Transfer Funds"]) {
      expect(isKnownConfigKeyForAction(actionType, "web3Connection")).toBe(
        true
      );
    }
    const legacy = actionNode("Write Contract", {
      ...TAKES_IT["web3/write-contract"],
      web3Connection: "safe:safe-1",
    });
    expect(validateWorkflowActionConfigs([legacy])).toEqual({
      valid: true,
      issues: [],
    });
  });

  describe("the needs-sender mark, which only a copy or an import writes", () => {
    const WRITE = "web3/write-contract";
    const marked = (id = "node-1") =>
      actionNode(
        WRITE,
        { ...TAKES_IT[WRITE], web3Connection: "needs-sender" },
        id
      );
    const NEW_MARK = expect.objectContaining({
      code: "INVALID_FIELD_VALUE",
      field: "web3Connection",
      path: "nodes[0].data.config.web3Connection",
      received: "needs-sender",
      message: expect.stringContaining(
        "Needs a sender: pick one under Web3 Connection"
      ),
    });

    it("refuses it before any type guard: a node with no action type and a non-action node", () => {
      const untyped = {
        id: "node-1",
        type: "action",
        data: { type: "action", config: { web3Connection: "needs-sender" } },
      };
      const trigger = {
        id: "node-1",
        type: "trigger",
        data: { type: "trigger", config: { web3Connection: "needs-sender" } },
      };
      for (const node of [untyped, trigger]) {
        expect(validateWorkflowActionConfigs([node]).issues).toEqual([
          NEW_MARK,
        ]);
      }
      // Held by the stored node or a saved version: kept, typed or not.
      expect(
        validateWorkflowActionConfigs([untyped], {
          senderMarksInHistory: new Set(["node-1"]),
        }).issues
      ).toEqual([]);
    });

    it("refuses it on a fresh save, with no stored workflow", () => {
      for (const actionType of Object.keys(TAKES_IT).filter(
        (type) => type !== BATCH
      )) {
        const result = validateWorkflowActionConfigs([
          actionNode(actionType, {
            ...TAKES_IT[actionType],
            web3Connection: "needs-sender",
          }),
        ]);
        expect(result.issues).toEqual([NEW_MARK]);
      }
    });

    it("refuses it on a step whose stored version holds another sender", () => {
      const stored = actionNode(WRITE, {
        ...TAKES_IT[WRITE],
        web3Connection: "safe:safe-123",
      });
      expect(
        validateWorkflowActionConfigs([marked()], { savedNodes: [stored] })
          .issues
      ).toEqual([NEW_MARK]);
    });

    it("refuses it on a step the stored workflow does not have", () => {
      expect(
        validateWorkflowActionConfigs([marked("node-2")], {
          savedNodes: [marked()],
        }).issues
      ).toEqual([NEW_MARK]);
    });

    it("keeps it on a step whose stored version holds it", () => {
      expect(
        validateWorkflowActionConfigs([marked()], { savedNodes: [marked()] })
      ).toEqual({ valid: true, issues: [] });
    });

    it("refuses it on two steps sharing the stored step's id", () => {
      const result = validateWorkflowActionConfigs([marked(), marked()], {
        savedNodes: [marked()],
      });
      expect(result.valid).toBe(false);
      expect(result.issues.map((issue) => issue.path)).toEqual([
        "nodes[0].data.config.web3Connection",
        "nodes[1].data.config.web3Connection",
      ]);
    });

    it("keeps it on a step a saved version vouches for, a restore or an undo", () => {
      expect(
        validateWorkflowActionConfigs([marked()], {
          savedNodes: [],
          senderMarksInHistory: new Set(["node-1"]),
        })
      ).toEqual({ valid: true, issues: [] });
      // A saved version that marked another step does not vouch for this one.
      expect(
        validateWorkflowActionConfigs([marked()], {
          savedNodes: [],
          senderMarksInHistory: new Set(["node-2"]),
        }).issues
      ).toEqual([NEW_MARK]);
      // Nor for two steps sharing its id.
      expect(
        validateWorkflowActionConfigs([marked(), marked()], {
          senderMarksInHistory: new Set(["node-1"]),
        }).valid
      ).toBe(false);
    });

    it("lets the inert mark stand on a step that ignores the field only as a copy left it", () => {
      for (const [actionType, base] of [
        [
          "aave-v3/supply",
          { network: "1", asset: TARGET, amount: "1", onBehalfOf: TARGET },
        ],
        [
          "web3/transfer-funds",
          { ...TAKES_IT["web3/transfer-funds"], network: "101" },
        ],
        ["Condition", { condition: "1 > 0" }],
      ] as const) {
        const node = actionNode(actionType, {
          ...base,
          web3Connection: "needs-sender",
        });
        // No unknown-field error for the mark itself.
        expect(
          validateWorkflowActionConfigs([node], { savedNodes: [node] })
        ).toEqual({ valid: true, issues: [] });
        expect(validateWorkflowActionConfigs([node]).issues).toEqual([
          NEW_MARK,
        ]);
      }
    });

    it("names only the marks the stored step does not hold, for the history lookup", () => {
      const other = actionNode(
        WRITE,
        { ...TAKES_IT[WRITE], web3Connection: "eoa" },
        "node-3"
      );
      expect(
        unkeptSenderMarkIds(
          [marked(), marked("node-2"), other, marked("dup"), marked("dup")],
          [marked()]
        )
      ).toEqual(["node-2"]);
      expect(unkeptSenderMarkIds([marked()], undefined)).toEqual(["node-1"]);
    });

    it("accepts it from an import", () => {
      expect(
        validateWorkflowActionConfigs([marked()], { fromImport: true })
      ).toEqual({ valid: true, issues: [] });
    });
  });

  it("takes the no-sender mark on Batch Write Contract only as a copy left it, inert", () => {
    const batch = actionNode(BATCH, {
      ...TAKES_IT[BATCH],
      web3Connection: "needs-sender",
    });
    expect(
      validateWorkflowActionConfigs([batch], { savedNodes: [batch] })
    ).toEqual({ valid: true, issues: [] });
    expect(
      validateWorkflowActionConfigs([batch], {
        senderMarksInHistory: new Set(["node-1"]),
      })
    ).toEqual({ valid: true, issues: [] });
    // A new one is refused as a new mark, not with a Safe message.
    const result = validateWorkflowActionConfigs([batch]);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: "INVALID_FIELD_VALUE",
        field: "web3Connection",
        received: "needs-sender",
        message: expect.stringContaining("Needs a sender"),
      }),
    ]);
    expect(result.issues[0].message).not.toContain("Safe");
  });

  it("refuses a Safe on Batch Write Contract, which sends from the EOA only", () => {
    const result = validateWorkflowActionConfigs([
      actionNode(BATCH, {
        ...TAKES_IT[BATCH],
        web3Connection: "safe:safe-1",
      }),
    ]);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: "INVALID_FIELD_VALUE",
        field: "web3Connection",
        message: expect.stringContaining("sends every call from your EOA"),
      }),
    ]);
  });

  it("checks the value on a draft step too, and the pick alone keeps it a draft", () => {
    const draft = actionNode("web3/write-contract", {
      web3Connection: "safe:safe-1",
    });
    expect(validateWorkflowActionConfigs([draft])).toEqual({
      valid: true,
      issues: [],
    });
    expect(hasDraftActionNodes([draft])).toBe(true);
    expect(
      validateWorkflowActionConfigs([
        actionNode("web3/write-contract", { web3Connection: "safe:" }),
      ]).issues
    ).toEqual([
      expect.objectContaining({
        code: "INVALID_FIELD_VALUE",
        field: "web3Connection",
      }),
    ]);
  });

  it.each([
    "aave-v3/supply",
    "lido/wrap",
    "web3/sign-typed-data",
    "web3/transfer-spl-token",
    "web3/read-contract",
  ])("does not accept it on %s, which never reads it", (actionType) => {
    expect(isKnownConfigKeyForAction(actionType, "web3Connection")).toBe(false);
  });
});

describe("Web3 Connection a request newly sets", () => {
  const AAVE = "aave-v3/supply";
  const BATCH = "web3/batch-write-contract";
  const TRANSFER = "web3/transfer-funds";
  const TRANSFER_CONFIG = {
    network: "1",
    amount: "0.1",
    recipientAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
  };
  const WRITE = {
    network: "1",
    contractAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
    abi: JSON.stringify([
      {
        inputs: [],
        name: "run",
        outputs: [],
        stateMutability: "nonpayable",
        type: "function",
      },
    ]),
    abiFunction: "run",
  };

  // The route passes the request's nodes before the sanitizer strips them.
  function check(
    incoming: readonly unknown[],
    stored: readonly unknown[] | undefined,
    editorSession: boolean
  ) {
    return validateWorkflowActionConfigs([], {
      web3Connections: {
        incomingNodes: incoming,
        storedNodes: stored,
        editorSession,
      },
    });
  }

  it("refuses a new value on an action that ignores it, naming who sends", () => {
    for (const web3Connection of ["eoa", "safe:s1"]) {
      const result = check(
        [actionNode(AAVE, { web3Connection })],
        undefined,
        false
      );
      expect(result.valid).toBe(false);
      expect(result.issues).toHaveLength(1);
      expect(result.issues[0]).toMatchObject({
        code: "INVALID_FIELD_VALUE",
        field: "web3Connection",
        path: "nodes[0].data.config.web3Connection",
      });
      expect(result.issues[0].message).toMatch(
        /: .+ is always sent from your Default Sender \(organization policy\); remove web3Connection\.$/
      );
    }
    expect(
      check(
        [actionNode("web3/sign-typed-data", { web3Connection: "eoa" })],
        undefined,
        false
      ).issues[0].message
    ).toContain("is always signed by your organization's EOA");
    expect(
      check(
        [actionNode("web3/read-contract", { web3Connection: "eoa" })],
        undefined,
        false
      ).issues[0].message
    ).toContain("does not use a Web3 Connection; remove web3Connection.");
  });

  it("refuses a new Safe on Transfer Native Token on a Solana network", () => {
    const solana = actionNode(TRANSFER, {
      ...TRANSFER_CONFIG,
      network: "101",
      web3Connection: "safe:s1",
    });
    const result = check([solana], undefined, false);
    expect(result.issues).toEqual([
      expect.objectContaining({
        field: "web3Connection",
        message: expect.stringContaining(
          "is always sent from your organization's Solana wallet; remove web3Connection."
        ),
      }),
    ]);
    expect(check([solana], [solana], false).valid).toBe(true);
  });

  it("checks nothing for an editor session", () => {
    const stored = [actionNode(AAVE, {})];
    for (const incoming of [
      [actionNode(AAVE, { web3Connection: "safe:s1" })],
      [actionNode("web3/write-contract", { ...WRITE, web3Connection: "eoa" })],
      [
        actionNode("web3/write-contract", { ...WRITE, web3Connection: "eoa" }),
        actionNode("web3/write-contract", { ...WRITE, web3Connection: "eoa" }),
      ],
    ]) {
      expect(check(incoming, stored, true)).toEqual({
        valid: true,
        issues: [],
      });
    }
  });

  it("lets a stored value, empty, default and null through", () => {
    const stored = [actionNode(AAVE, { web3Connection: "eoa" })];
    expect(check(stored, stored, false).valid).toBe(true);
    for (const web3Connection of ["", "default", null]) {
      expect(
        check([actionNode(AAVE, { web3Connection })], undefined, false).valid
      ).toBe(true);
    }
  });

  it("compares by node id", () => {
    const stored = [actionNode(AAVE, { web3Connection: "eoa" }, "other")];
    expect(
      check([actionNode(AAVE, { web3Connection: "eoa" })], stored, false).valid
    ).toBe(false);
    const changed = [actionNode(AAVE, { web3Connection: "safe:s1" })];
    expect(
      check(changed, [actionNode(AAVE, { web3Connection: "eoa" })], false).valid
    ).toBe(false);
  });

  it("refuses a new eoa from a caller that is not an editor session", () => {
    const incoming = [
      actionNode("web3/write-contract", { ...WRITE, web3Connection: "eoa" }),
    ];
    const result = check(incoming, undefined, false);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: "INVALID_FIELD_VALUE",
        field: "web3Connection",
        expected: 'empty, "default" or "safe:<safeWalletId>"',
        message: EOA_NEEDS_EDITOR_MESSAGE,
      }),
    ]);
    expect(check(incoming, undefined, true).valid).toBe(true);
    expect(check(incoming, incoming, false).valid).toBe(true);
    for (const web3Connection of ["default", "safe:s1", ""]) {
      expect(
        check(
          [actionNode("web3/write-contract", { ...WRITE, web3Connection })],
          undefined,
          false
        ).valid
      ).toBe(true);
    }
  });

  it("names no Safe when it refuses eoa on Batch Write Contract", () => {
    const batch = [
      actionNode(BATCH, { network: "1", calls: "[]", web3Connection: "eoa" }),
    ];
    const result = check(batch, undefined, false);
    expect(result.issues).toEqual([
      expect.objectContaining({
        expected: 'empty or "default"',
        message: BATCH_EOA_NEEDS_EDITOR_MESSAGE,
      }),
    ]);
    expect(result.issues[0].message).not.toMatch(/safe/i);
    expect(check(batch, batch, false).valid).toBe(true);
  });

  describe("eoa from an API key or OAuth caller", () => {
    const eoaWrite = actionNode("web3/write-contract", {
      ...WRITE,
      web3Connection: "eoa",
    });

    it("passes on a stored EOA step sent back unchanged, in any key order", () => {
      const reordered = actionNode(
        "web3/write-contract",
        Object.fromEntries(
          Object.entries({ ...WRITE, web3Connection: "eoa" }).reverse()
        )
      );
      expect(check([reordered], [eoaWrite], false).valid).toBe(true);
    });

    it.each([
      [
        "the contract",
        { contractAddress: "0x1111111111111111111111111111111111111111" },
      ],
      ["the network", { network: "8453" }],
      ["the function", { abiFunction: "other" }],
      ["an argument", { functionArgs: "[1]" }],
      ["any other key", { gasLimitMultiplier: "2" }],
    ])("refuses a change to %s", (_name, change) => {
      const changed = actionNode("web3/write-contract", {
        ...WRITE,
        ...change,
        web3Connection: "eoa",
      });
      expect(check([changed], [eoaWrite], false).issues).toEqual([
        expect.objectContaining({ message: EOA_NEEDS_EDITOR_MESSAGE }),
      ]);
    });

    it("refuses a change of action type", () => {
      const transfer = actionNode(TRANSFER, {
        ...TRANSFER_CONFIG,
        web3Connection: "eoa",
      });
      const storedTransfer = actionNode(TRANSFER, {
        ...TRANSFER_CONFIG,
        web3Connection: "eoa",
      });
      expect(check([transfer], [eoaWrite], false).valid).toBe(false);
      expect(check([transfer], [storedTransfer], false).valid).toBe(true);
    });

    it("refuses a stored eoa the stored step ignored, now on a step that reads it", () => {
      const legacyAave = actionNode(AAVE, { web3Connection: "eoa" });
      expect(check([eoaWrite], [legacyAave], false).valid).toBe(false);
      const solana = actionNode(TRANSFER, {
        ...TRANSFER_CONFIG,
        network: "101",
        web3Connection: "eoa",
      });
      const evm = actionNode(TRANSFER, {
        ...TRANSFER_CONFIG,
        web3Connection: "eoa",
      });
      expect(check([evm], [solana], false).valid).toBe(false);
      // Even with the config otherwise equal, the stored step must read it.
      expect(check([legacyAave], [legacyAave], false).valid).toBe(true);
    });

    it("matches each stored step once and refuses shared ids", () => {
      const result = check([eoaWrite, eoaWrite], [eoaWrite], false);
      expect(result.issues).toHaveLength(2);
      expect(result.issues[0].message).toBe(DUPLICATE_NODE_ID_MESSAGE);
      for (const web3Connection of ["safe:s1", "default"]) {
        const twin = actionNode("web3/write-contract", {
          ...WRITE,
          web3Connection,
        });
        expect(check([twin, twin], undefined, false).valid).toBe(false);
      }
      const plain = actionNode("web3/write-contract", WRITE);
      expect(check([plain, plain], undefined, false).valid).toBe(true);
    });

    it("refuses an eoa step with no id", () => {
      const noId = { ...eoaWrite, id: undefined };
      expect(check([noId], [eoaWrite], false).valid).toBe(false);
    });
  });

  it("checks nothing when the route does not ask", () => {
    expect(
      validateWorkflowActionConfigs([
        actionNode("web3/write-contract", { ...WRITE, web3Connection: "eoa" }),
      ]).valid
    ).toBe(true);
  });
});
