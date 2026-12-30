import { eq } from "drizzle-orm";
import type { PlanName } from "@/lib/billing/plans";
import { db } from "@/lib/db";
import { chains, explorerConfigs } from "@/lib/db/schema";
import { resolveActionFeature } from "@/lib/features/action-egress";
import { requiresCredentialsFor } from "@/lib/integration-helpers";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { synthesizeOutputSchema } from "@/lib/mcp/output-schema";
import {
  SYSTEM_ACTIONS,
  TEMPLATE_SYNTAX,
  TRIGGERS,
} from "@/lib/mcp/workflow-schema-constants";
import { isPythPriceTriggerEnabled } from "@/lib/pyth/feature-flag";
import {
  BUILTIN_NODE_ID,
  BUILTIN_NODE_LABEL,
} from "@/lib/workflow/editor/builtin-variables";
import { RPC_SELECTION_TYPE_TEXT } from "@/lib/workflow/rpc-selection-field";
import { isDirectExecutionSupported } from "@/plugins/protocol/steps/resolve-protocol-meta";
import {
  type ActionConfigFieldBase,
  computeActionId,
  fieldEnumValues,
  fieldJsonType,
  flattenConfigFields,
  getAllIntegrations,
  type IntegrationPlugin,
  isDisplayOnlyField,
  type PluginAction,
} from "@/plugins/registry";

/**
 * Shared payload builder for plugin action schemas. Used by both the
 * internal MCP schemas route (/api/mcp/schemas) and the public REST
 * /api/action-schemas endpoint so the two never drift.
 */

type ChainInfo = {
  chainId: number;
  name: string;
  symbol: string;
  chainType: string;
  isTestnet: boolean;
  // Support maturity: "stable" | "experimental" | "deprecated". Agents
  // should avoid experimental/deprecated chains for production writes.
  status: string;
  explorerUrl: string | null;
};

export type ActionSchema = {
  actionType: string;
  label: string;
  description: string;
  category: string;
  integration: string;
  requiresCredentials: boolean;
  requiredFields: Record<string, string>;
  optionalFields: Record<string, string>;
  outputFields: Record<string, string>;
  outputSchema?: Record<string, unknown>;
  /**
   * The plan an organization must be on to run this action, or null when the
   * action is not plan-gated. Emits the static requirement (never the
   * caller's plan) so /api/mcp/schemas stays anonymous and publicly
   * cacheable. Resolved via resolveActionFeature so the egress-derived
   * catch-all gate (action.external-request) is included, not just the
   * explicit FEATURES registry entries.
   */
  requiredPlan: PlanName | null;
  /**
   * True when the gating feature's master switch is on. A feature with
   * `enabled: false` is treated as gated for every plan (the rollback
   * switch), so an action can carry a `requiredPlan` and still be
   * unavailable to an org on that plan until the feature is re-enabled.
   * Always true when `requiredPlan` is null. Latent today - every feature
   * is enabled - but it is the half of the gate that `requiredPlan` alone
   * cannot express.
   */
  featureEnabled: boolean;
  /**
   * True when the action is routable through execute_protocol_action.
   * Other actions may still be executable through a sibling tool or workflow.
   */
  protocolDirectExecution: boolean;
};

export type BuildActionSchemasOptions = {
  /**
   * Filter by plugin type / category (e.g. "web3", "discord", "system",
   * "triggers"). Pass undefined to return everything.
   */
  category?: string;
  /**
   * Pass false to skip the chains DB lookup. Default true.
   */
  includeChains?: boolean;
  /**
   * Restrict the returned `actions` map to a single actionType key
   * (e.g. "web3.read-contract"). System actions are still considered if
   * the type matches. Other top-level fields are returned unchanged.
   */
  type?: string;
};

// Steps and direct execution also take the two strings; only a workflow step
// resolves a template.
const PROTOCOL_BOOL_TYPE_TEXT =
  'boolean (true or false, or the lowercase strings "true" and "false"; a {{@nodeId:Label.field}} template resolving to one of these works in a workflow step but not in execute_protocol_action)';

function quoteOptions(values: string[]): string {
  return values.map((value) => `"${value}"`).join(" | ") || "select";
}

function mapFieldType(field: ActionConfigFieldBase): string {
  // The JSON type comes from the same function the pin schema uses.
  const jsonType = fieldJsonType(field.type);
  if (jsonType === "boolean") {
    if (field.type === "protocol-bool") {
      return PROTOCOL_BOOL_TYPE_TEXT;
    }
    // A plain switch refuses a template at save; the other toggles do not yet.
    return field.type === "switch"
      ? "boolean (true or false, not a template)"
      : "boolean";
  }
  if (jsonType === "number") {
    return "number";
  }
  if (jsonType === "array") {
    return field.max === undefined
      ? "array of strings (duplicates are dropped, no templates)"
      : `array of strings (up to ${field.max} names, duplicates are dropped, no templates)`;
  }
  switch (field.type) {
    case "chain-select":
      return "string (chain ID)";
    case "rpc-config-select":
      return RPC_SELECTION_TYPE_TEXT;
    case "token-select":
      return 'string (JSON) - Token selection config. Use: {"mode":"custom","customToken":{"address":"0x...","symbol":"USDC"}} for a known token address. On Solana actions the address is the base58 mint, not a 0x address';
    case "abi-function-select":
      return "string (function name from ABI)";
    case "abi-function-args":
      return "string (JSON array of function arguments)";
    case "abi-with-auto-fetch":
      return "string (JSON ABI - auto-fetched for verified contracts)";
    case "abi-event-select":
      return "string (event name from ABI)";
    case "abi-event-args":
      return 'string (JSON object of indexed event parameter name to value, e.g. {"from":"0x..."}) - omit a parameter to match any value for it; only indexed parameters can be filtered';
    case "args-list-builder":
      return 'string (JSON array of argument arrays, one per call, in the function\'s parameter order, e.g. [["0xabc..."],["0xdef..."]])';
    case "call-list-builder":
      // A write batch is single-chain, so its rows carry no network.
      return `string (JSON array of calls, each {${field.hideNetworkColumn ? "" : '"network":"1",'}"contractAddress":"0x...","abi":"<JSON ABI string>","abiFunction":"balanceOf","args":["0x..."]})`;
    case "event-list-builder":
      return 'string (JSON array of up to 20 entries, each {"contractAddress":"0x...","abi":"<JSON ABI string>","eventName":"Transfer","eventArgs":{"from":"0x..."}}) - eventArgs is optional and takes the same indexed-argument filter as a single event';
    case "select": {
      // A closed list here is the pin schema's enum: both use fieldEnumValues.
      const closed = fieldEnumValues(field);
      if (closed !== undefined) {
        return `string (${quoteOptions(closed)})`;
      }
      // Only a template-taking select, or one with no options, gets here. A
      // field that takes a template says so, or an agent reads a closed enum
      // and never offers the capability the field's help text does.
      const options = quoteOptions(field.options?.map((o) => o.value) ?? []);
      return field.allowTemplate
        ? `string (${options}, or a {{@nodeId:Label.field}} template)`
        : `string (${options})`;
    }
    case "template-input":
    case "template-textarea":
      return field.acceptsJsonArray
        ? "string holding a JSON array, or the array itself (supports {{@nodeId:Label.field}} templates)"
        : "string (supports {{@nodeId:Label.field}} templates)";
    case "protocol-array":
    case "protocol-tuple-array":
      return 'string (JSON array, e.g. ["0x...","0x..."], or a {{@nodeId:Label.field}} template resolving to the whole array)';
    default:
      return "string";
  }
}

/**
 * The disclosed plan gate for an action: the plan its gating feature requires
 * (null when ungated) plus whether the feature's master switch is on. Both
 * halves come from resolveActionFeature so the egress-derived catch-all is
 * included, and both are static - never the caller's plan - so the schema
 * stays anonymous and publicly cacheable.
 */
function resolveDisclosedGate(actionType: string): {
  requiredPlan: PlanName | null;
  featureEnabled: boolean;
} {
  const feature = resolveActionFeature(actionType);
  if (!feature) {
    return { requiredPlan: null, featureEnabled: true };
  }
  return {
    requiredPlan: feature.requiredPlan,
    featureEnabled: feature.enabled,
  };
}

export function transformPluginAction(
  plugin: IntegrationPlugin,
  action: PluginAction
): ActionSchema {
  const actionType = computeActionId(plugin.type, action.slug);
  const flatFields = flattenConfigFields(action.configFields);

  const requiredFields: Record<string, string> = {};
  const optionalFields: Record<string, string> = {};

  for (const field of flatFields) {
    // A field that renders rather than collects has no value to publish, and
    // the pin schema rejects a key set against one.
    if (isDisplayOnlyField(field.type)) {
      continue;
    }
    // The label is where an author states the unit - "Amount (wei)" - and
    // protocol inputs carry no placeholder, so without it an agent sees
    // "string" for a value that is wei on one action and whole tokens on the
    // next. The type prefix and placeholder keep their positions.
    const fieldDesc = [mapFieldType(field), field.label, field.placeholder]
      .filter(Boolean)
      .join(" - ");
    if (field.required) {
      requiredFields[field.key] = fieldDesc;
    } else {
      optionalFields[field.key] = fieldDesc;
    }
  }

  const outputFields: Record<string, string> = {};
  if (action.outputFields) {
    for (const output of action.outputFields) {
      outputFields[output.field] = output.description;
    }
  }

  const outputSchema = synthesizeOutputSchema(action);
  const gate = resolveDisclosedGate(actionType);

  return {
    actionType,
    label: action.label,
    description: action.description,
    category: action.category,
    integration: plugin.type,
    requiresCredentials: requiresCredentialsFor(action, plugin),
    requiredPlan: gate.requiredPlan,
    featureEnabled: gate.featureEnabled,
    protocolDirectExecution: isDirectExecutionSupported(actionType),
    requiredFields,
    optionalFields,
    outputFields,
    ...(outputSchema ? { outputSchema } : {}),
  };
}

function pluginHasAbiAutoFetch(plugin: IntegrationPlugin): boolean {
  for (const action of plugin.actions) {
    const flatFields = flattenConfigFields(action.configFields);
    if (flatFields.some((field) => field.type === "abi-with-auto-fetch")) {
      return true;
    }
  }
  return false;
}

function derivePlatformCapabilities(plugins: IntegrationPlugin[]) {
  const web3Plugin = plugins.find((p) => p.type === "web3");
  const hasAbiAutoFetch = web3Plugin
    ? pluginHasAbiAutoFetch(web3Plugin)
    : false;

  return {
    wallet: web3Plugin
      ? {
          provider: "Turnkey",
          features: ["secure-enclave", "non-custodial", "hosted"],
          description:
            "Turnkey wallet backed by hardware secure enclaves; KeeperHub signs transactions on the user's behalf via the Turnkey API",
        }
      : null,
    proxyContracts: hasAbiAutoFetch
      ? {
          supported: true,
          autoDetectImplementation: true,
          supportedPatterns: ["EIP-1967", "EIP-1822", "Diamond (EIP-2535)"],
          description:
            "Proxy contracts are automatically detected and implementation ABIs fetched",
        }
      : { supported: false },
    abiHandling: hasAbiAutoFetch
      ? {
          autoFetchVerified: true,
          manualAbiSupported: true,
          description:
            "ABIs auto-fetched from block explorers for verified contracts. Manual ABI input available for unverified contracts.",
        }
      : null,
  };
}

async function fetchEnabledChains(endpointLabel: string): Promise<ChainInfo[]> {
  try {
    const results = await db
      .select({ chain: chains, explorer: explorerConfigs })
      .from(chains)
      .leftJoin(explorerConfigs, eq(chains.chainId, explorerConfigs.chainId))
      .where(eq(chains.isEnabled, true));

    return results.map(({ chain, explorer }) => ({
      chainId: chain.chainId,
      name: chain.name,
      symbol: chain.symbol,
      chainType: chain.chainType,
      isTestnet: chain.isTestnet ?? false,
      status: chain.status,
      explorerUrl: explorer?.explorerUrl ?? null,
    }));
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[ActionSchemas] Failed to fetch chains",
      error,
      { endpoint: endpointLabel, operation: "get" }
    );
    return [];
  }
}

export async function buildActionSchemasResponse(
  opts: BuildActionSchemasOptions & { endpointLabel: string }
): Promise<Record<string, unknown>> {
  const categoryFilter = opts.category?.toLowerCase();
  const includeChains = opts.includeChains !== false;
  const typeFilter = opts.type;

  const allPlugins = getAllIntegrations();

  const pluginActions: Record<string, ActionSchema> = {};
  for (const plugin of allPlugins) {
    if (categoryFilter && plugin.type !== categoryFilter) {
      continue;
    }
    for (const action of plugin.actions) {
      const transformed = transformPluginAction(plugin, action);
      pluginActions[transformed.actionType] = transformed;
    }
  }

  const systemActions =
    !categoryFilter || categoryFilter === "system" ? SYSTEM_ACTIONS : {};
  const triggers =
    !categoryFilter || categoryFilter === "triggers"
      ? Object.fromEntries(
          Object.entries(TRIGGERS).filter(
            ([key]) => key !== "Pyth Price" || isPythPriceTriggerEnabled()
          )
        )
      : {};

  const chainList: ChainInfo[] = includeChains
    ? await fetchEnabledChains(opts.endpointLabel)
    : [];

  const platformCapabilities = derivePlatformCapabilities(allPlugins);

  // Enrich system actions with their plan gate the same way plugin actions
  // get it. SYSTEM_ACTIONS is shared with the workflow validator and the
  // builder UI, so it is not mutated in place - each entry is copied and the
  // gate resolved. Every system action's map key equals its actionType (the
  // constant is keyed by the label), so the key resolves the gate with no
  // cast. System actions with no explicit feature and no user-destination
  // egress (Condition, For Each, triggers) resolve to null.
  const enrichedSystemActions: Record<string, unknown> = {};
  for (const [key, action] of Object.entries(systemActions)) {
    const gate = resolveDisclosedGate(key);
    enrichedSystemActions[key] = {
      ...(action as Record<string, unknown>),
      requiredPlan: gate.requiredPlan,
      featureEnabled: gate.featureEnabled,
      protocolDirectExecution: false,
    };
  }

  let actions: Record<string, unknown> = {
    ...pluginActions,
    ...enrichedSystemActions,
  };

  // Whether the category matched, judged before the type filter narrows the
  // map. `triggers` counts: category=triggers fills that key and leaves
  // `actions` empty by design, so testing `actions` alone would tell a caller
  // their correct category was unrecognised. Judging it after the type filter
  // would instead blame the category whenever the actionType was the typo.
  const categoryMatched =
    Object.keys(actions).length > 0 || Object.keys(triggers).length > 0;

  if (typeFilter) {
    const matched = actions[typeFilter];
    actions = matched === undefined ? {} : { [typeFilter]: matched };
  }

  // An unrecognised category otherwise returns an empty map with a 200, which
  // reads as "this action does not exist" rather than "that is not a
  // category". Name the valid ones so the caller can correct the filter. A
  // `type` filter names an actionType, which this list would not correct, so
  // it neither triggers nor suppresses the hint on its own.
  const unmatchedFilter =
    categoryFilter && !categoryMatched
      ? {
          availableCategories: [
            ...allPlugins.map((plugin) => plugin.type),
            "system",
            "triggers",
          ].sort(),
        }
      : {};

  return {
    version: "1.0.0",
    generatedAt: new Date().toISOString(),
    actions,
    ...unmatchedFilter,
    triggers,
    chains: chainList,
    platform: platformCapabilities,
    templateSyntax: TEMPLATE_SYNTAX,
    builtinVariables: {
      description: `Built-in variables evaluated at runtime. Reference using {{@${BUILTIN_NODE_ID}:${BUILTIN_NODE_LABEL}.fieldName}} syntax.`,
      nodeId: BUILTIN_NODE_ID,
      nodeLabel: BUILTIN_NODE_LABEL,
      variables: {
        unixTimestamp: {
          type: "number",
          description:
            "Current Unix timestamp in seconds (Solidity-compatible, matches block.timestamp)",
          example: `{{@${BUILTIN_NODE_ID}:${BUILTIN_NODE_LABEL}.unixTimestamp}}`,
        },
        unixTimestampMs: {
          type: "number",
          description:
            "Current Unix timestamp in milliseconds (JavaScript Date.now())",
          example: `{{@${BUILTIN_NODE_ID}:${BUILTIN_NODE_LABEL}.unixTimestampMs}}`,
        },
        isoTimestamp: {
          type: "string",
          description: "Current time as ISO 8601 UTC string",
          example: `{{@${BUILTIN_NODE_ID}:${BUILTIN_NODE_LABEL}.isoTimestamp}}`,
        },
      },
    },
    workflowStructure: {
      nodeStructure: {
        id: "string - Unique node identifier",
        type: '"trigger" | "action"',
        position:
          "{ x: number, y: number } - Optional, auto-laid out if omitted",
        data: {
          label: "string - Human-readable node name",
          description: "string - Optional description",
          type: '"trigger" | "action"',
          config: "object - Action/trigger specific configuration",
          status: '"idle" | "running" | "success" | "error"',
        },
      },
      edgeStructure: {
        id: "string - Unique edge identifier",
        source: "string - Source node ID",
        target: "string - Target node ID",
        sourceHandle:
          "string (optional) - For Condition node edges: 'true' or 'false'. For For Each node edges: 'loop' or 'done'. Omit for all other node types.",
        note: "Do NOT use targetHandle. sourceHandle is only needed for Condition and For Each node edges.",
      },
    },
    projects: {
      description:
        "Workflows can be organized into projects. Use projectId when creating or updating workflows to assign them to a project.",
      endpoints: {
        list: "GET /api/projects - List all projects for the org (includes workflowCount)",
        create:
          "POST /api/projects - Create project with { name, description?, color? }",
        update:
          "PATCH /api/projects/:id - Update project name/description/color",
        delete:
          "DELETE /api/projects/:id - Delete project (workflows become uncategorized)",
      },
      workflowFields: {
        projectId:
          "string | null - Optional project ID to assign the workflow to. Pass null to unassign.",
      },
    },
    tags: {
      description:
        "Workflows can be labeled with a single tag per workflow. Tags are organization-scoped and have a name and color. Use tagId when creating or updating workflows to assign a tag.",
      endpoints: {
        list: "GET /api/tags - List all tags for the org (includes workflowCount)",
        create:
          "POST /api/tags - Create tag with { name, color } (color is required, e.g. '#4A90D9')",
        update: "PATCH /api/tags/:id - Update tag name/color",
        delete:
          "DELETE /api/tags/:id - Delete tag (workflows lose their tag assignment)",
      },
      workflowFields: {
        tagId:
          "string | null - Optional tag ID to assign to the workflow. Pass null to unassign. Each workflow can have at most one tag.",
      },
    },
    tips: [
      "actionType must match exactly (e.g., 'web3/check-balance', not 'Get Wallet Balance')",
      "Use {{@nodeId:Label.field}} syntax to reference outputs from previous nodes",
      "chainId is the canonical field for the target chain (e.g., 1 for Ethereum mainnet, 11155111 for Sepolia, 8453 for Base). Accepts a number or stringified number. The legacy `network` field is still accepted as a deprecated alias and also resolves common chain names (mainnet/ethereum, sepolia, base, base-sepolia, etc.).",
      "Edges need id, source, and target. For Condition nodes, also set sourceHandle to 'true' or 'false' to control which branch executes.",
      "For verified contracts, ABI is auto-fetched. For unverified contracts, provide ABI manually.",
      "Condition nodes have dual output handles ('true' and 'false'). Set sourceHandle on edges to route execution. For if/else, connect different nodes to each handle of a single Condition node.",
      "integrationId is required for actions that need credentials (discord, sendgrid, database)",
      "web3 read actions (check-balance, read-contract) don't require wallet integration",
      "web3 write actions (transfer-funds, write-contract) require wallet integration",
      'web3/query-events queries one contract event by default, and eventQueries is only read when queryMode is "multiple". To watch several events or contracts in one node, set queryMode to "multiple" and pass eventQueries instead of the top-level contractAddress, abi, eventName and eventArgs. Each returned event then carries contractAddress and eventName, ordered by block then log index. To watch one event on a list of contracts known only at run time, set queryMode to "address-list" and pass contractAddresses (a string holding a JSON array, or a {{@nodeId:Label.field}} template resolving to one; up to 5,000 addresses, each a valid address, repeats queried once) with one abi, one eventName and an optional eventArgs; contractAddress and eventQueries are not used, and abiFetchAddress is only where the editor fetches the ABI from. Returned events carry contractAddress and eventName the same way, and a missing, non-array or invalid contractAddresses fails the step even with failOnError false, while an empty array is softened like any query error.',
      'web3/batch-read-contract with inputMode "uniform" (Same function, multiple args; an absent inputMode is uniform too) reads its calls from callsFrom: "rows" (default) uses contractAddress and the argsList rows; "args-list" uses contractAddress and argsFromList, one call per entry, each entry the call\'s arguments in order or the bare value for a function with one plain argument; "address-list" calls abiFunction with the same functionArgs (every argument the function takes; only a string may be left blank) on every address in contractAddresses, and contractAddress is not used; abi is still required, and abiFetchAddress is only where the editor fetches it from and what workflow validation compares the ABI against. argsFromList is required only for "args-list" and contractAddresses only for "address-list". Arguments are read as in web3/read-contract: a tuple is an object keyed by its member names, or its members given flat (not a tuple whose first member is a tuple); an array of its members is refused. A list is a JSON array, a string holding one, or a {{@nodeId:Label.field}} template resolving to one. Only the fields of the chosen source are read. Results keep the list\'s order, up to 5,000 calls per run; an empty list or a bad entry fails the step before any call. Even with failOnError false, these fail the run: a missing network, a missing or invalid contractAddress, a contractAddresses that is blank, not an array or has a bad entry, and in inputMode "mixed" a call that is not an object or has no valid network or contractAddress. An empty contractAddresses array, a bad argsFromList entry and bad arguments are softened like other read errors. Tuples whose members have no names are not supported in the lists.',
      "web3/query-transactions queries historical transactions by function call using block explorer APIs. Use it when the contract does not emit events for the operations you need to monitor. Provide functionArgs as a JSON array where empty strings are wildcards.",
      'tokenConfig must be a JSON string with format: {"mode":"custom","customToken":{"address":"0x...","symbol":"USDC"}}. On Solana actions (get-spl-token-balance, transfer-spl-token) customToken.address is the base58 mint address. Do NOT use a flat {address, symbol, decimals} object',
      "Use projectId to organize related workflows into a project (e.g., all Sky ESM workflows in one project)",
      "Use tagId to label a workflow with a single tag (e.g., 'production', 'monitoring'). Each workflow supports one tag. Fetch available tags from GET /api/tags first.",
      `Use {{@${BUILTIN_NODE_ID}:${BUILTIN_NODE_LABEL}.unixTimestamp}} for current time comparisons in conditions (e.g., checking if a contract timestamp has passed)`,
      "All trigger types expose a 'triggeredAt' output field (ISO timestamp). Reference it with {{@triggerId:TriggerLabel.data.triggeredAt}} to include when the workflow fired.",
      "Database Query: use inline {{@nodeId:Label.field}} template refs directly in the SQL string. Do NOT use parameterized $1/$2 placeholders with a separate dbParams array. The UI does not support that format.",
      "Condition conditionConfig: every group and rule MUST have a unique 'id' field (use nanoid or UUID). Operators must be exact symbols: '===' not 'equals', '<' not 'less_than', '>' not 'greater_than'. Rule fields are 'leftOperand' and 'rightOperand', NOT 'field' and 'value'.",
    ],
  };
}

export function findActionSchemaByType(
  actionType: string
): ActionSchema | null {
  const allPlugins = getAllIntegrations();
  for (const plugin of allPlugins) {
    for (const action of plugin.actions) {
      const transformed = transformPluginAction(plugin, action);
      if (transformed.actionType === actionType) {
        return transformed;
      }
    }
  }
  return null;
}
