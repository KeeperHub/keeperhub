import "server-only";

import { INSUFFICIENT_BALANCE_CODE } from "@/lib/execute/native-balance";
import {
  INSUFFICIENT_TOKEN_BALANCE_CODE,
  type SimulateResult,
  simulateContractCall,
  simulateNativeTransfer,
  simulateTokenTransfer,
} from "@/lib/execute/simulate";
import { simulateCallSequence } from "@/lib/execute/simulate-sequence";
import { MAX_SEQUENCE_CALLS } from "@/lib/execute/simulate-sequence-limits";
import { isMutatingActionType } from "@/lib/mcp/action-type";
import { getChainIdFromNetwork } from "@/lib/rpc/network-utils";
import { isSolanaChain } from "@/lib/rpc/provider-factory";
import {
  parseWeb3Connection,
  resolveSignerForNode,
  SIGNER_MODE,
} from "@/lib/safe/signer-resolver";
import { hasTemplateVariables } from "@/lib/utils/template";
import { resolveProtocolMeta } from "@/plugins/protocol/steps/resolve-protocol-meta";
// Protocol registration is an import side effect: each definition module calls
// registerProtocol at load. Without this barrel resolveProtocolMeta's registry
// lookup finds nothing in this module graph and every protocol node falls back
// to its cached _protocolMeta alone. lib/mcp/workflow-server.ts carries the
// same import for the same reason.
import "@/protocols";

const NON_NEGATIVE_INTEGER_PATTERN = /^\d+$/;

const SUPPORTED_ACTION_TYPES = [
  "web3/transfer-funds",
  "web3/transfer-token",
  "web3/write-contract",
] as const;

const SUPPORTED_ACTION_TYPE_SET: ReadonlySet<string> = new Set(
  SUPPORTED_ACTION_TYPES
);

type SupportedActionType = (typeof SUPPORTED_ACTION_TYPES)[number];

export type WorkflowSimulationNode = {
  id: string;
  type?: string;
  data?: {
    label?: string;
    type?: string;
    enabled?: boolean;
    actionType?: string;
    config?: Record<string, unknown>;
  };
};

export type WorkflowSimulationEdge = {
  source?: unknown;
  target?: unknown;
};

export type WorkflowSimulationIssue = {
  code: string;
  message: string;
  parameterPath: string;
  nodeId: string;
  fieldKey?: string;
};

/**
 * Preflight simulation is advisory, so every finding is a warning. There is
 * deliberately no blocking channel here.
 */
export type WorkflowSimulationResult = {
  warnings: WorkflowSimulationIssue[];
  simulatedNodeCount: number;
  skippedNodeCount: number;
};

/** The wallet the workflow signs with: steps are simulated from it. */
export type SimulationWallet = {
  address: string;
  isPrimary: boolean;
  /** Sends instead when the wallet cannot pay, so a shortfall says so. */
  fallbackAddress?: string | null;
};

type RunWorkflowSimulationInput = {
  organizationId: string;
  wallet?: SimulationWallet | null;
  /** Why the workflow's wallet cannot sign: each step warns instead of simulating. */
  walletRefusal?: string;
  nodes: WorkflowSimulationNode[];
  edges?: WorkflowSimulationEdge[];
  deadlineAt?: number;
};

export class WorkflowSimulationDeadlineError extends Error {
  constructor() {
    super("Workflow simulation exceeded its deadline");
    this.name = "WorkflowSimulationDeadlineError";
  }
}

type NodeSimulationContext = {
  node: WorkflowSimulationNode;
  nodeIndex: number;
  organizationId: string;
  wallet?: SimulationWallet | null;
  actionType: SupportedActionType;
  config: Record<string, unknown>;
  mayRunAfterAnotherWrite: boolean;
  /**
   * True when the node was simulated against the state its earlier steps
   * produced, so a revert is what the workflow would actually do and the
   * "may depend on an earlier step" hedge no longer applies.
   */
  chained?: boolean;
  /** Set when the workflow's wallet is gone: steps that would sign with it are refused. */
  walletRefusal?: string;
};

type NodeSimulationOutcome =
  | { status: "simulated" }
  | { status: "skipped"; warning?: WorkflowSimulationIssue }
  | { status: "failed"; issue: WorkflowSimulationIssue };

type SimulationFailure = Extract<SimulateResult, { success: false }>;

const ACTION_DYNAMIC_FIELDS: Record<SupportedActionType, readonly string[]> = {
  "web3/transfer-funds": [
    "network",
    "amount",
    "recipientAddress",
    "web3Connection",
  ],
  "web3/transfer-token": [
    "network",
    "tokenConfig",
    "tokenAddress",
    "decimals",
    "amount",
    "recipientAddress",
    "web3Connection",
  ],
  "web3/write-contract": [
    "network",
    "contractAddress",
    "abi",
    "abiFunction",
    "functionName",
    "functionArgs",
    "ethValue",
    "web3Connection",
  ],
};

const ACTION_FAILURE_FIELD: Record<SupportedActionType, string> = {
  "web3/transfer-funds": "amount",
  "web3/transfer-token": "amount",
  "web3/write-contract": "abiFunction",
};

const ACTION_DISPLAY_NAME: Record<SupportedActionType, string> = {
  "web3/transfer-funds": "Transfer Native Token",
  "web3/transfer-token": "Transfer ERC20 Token",
  "web3/write-contract": "Write Contract",
};

function reachableNodeIds(
  nodes: WorkflowSimulationNode[],
  edges: WorkflowSimulationEdge[] | undefined
): Set<string> | null {
  if (!edges) {
    return null;
  }

  const nodeIds = new Set(nodes.map((node) => node.id));
  const reachable = new Set<string>();
  const queue = nodes
    .filter((node) => node.type === "trigger" || node.data?.type === "trigger")
    .map((node) => node.id);

  for (const nodeId of queue) {
    reachable.add(nodeId);
  }

  const targetsBySource = new Map<string, string[]>();
  for (const edge of edges) {
    if (typeof edge.source !== "string" || typeof edge.target !== "string") {
      continue;
    }
    if (!(nodeIds.has(edge.source) && nodeIds.has(edge.target))) {
      continue;
    }
    const targets = targetsBySource.get(edge.source) ?? [];
    targets.push(edge.target);
    targetsBySource.set(edge.source, targets);
  }

  for (const source of queue) {
    for (const target of targetsBySource.get(source) ?? []) {
      if (!reachable.has(target)) {
        reachable.add(target);
        queue.push(target);
      }
    }
  }

  return reachable;
}

function remainingDeadlineMs(deadlineAt: number | undefined): number | null {
  if (deadlineAt === undefined) {
    return null;
  }
  return deadlineAt - Date.now();
}

async function withSimulationDeadline<T>(
  promise: Promise<T>,
  deadlineAt: number | undefined
): Promise<T> {
  const remaining = remainingDeadlineMs(deadlineAt);
  if (remaining === null) {
    return promise;
  }
  if (remaining <= 0) {
    throw new WorkflowSimulationDeadlineError();
  }

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeout = setTimeout(
          () => reject(new WorkflowSimulationDeadlineError()),
          remaining
        );
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

function isSupportedActionType(
  actionType: unknown
): actionType is SupportedActionType {
  return (
    typeof actionType === "string" && SUPPORTED_ACTION_TYPE_SET.has(actionType)
  );
}

/**
 * True for a protocol action node whose `<protocol>/<slug>` action writes on
 * chain, which isMutatingActionType's fixed names and substrings never match.
 */
function isProtocolWriteNode(
  actionType: unknown,
  protocolMeta: unknown
): boolean {
  const meta = resolveProtocolMeta({
    ...(typeof actionType === "string" ? { _actionType: actionType } : {}),
    ...(typeof protocolMeta === "string"
      ? { _protocolMeta: protocolMeta }
      : {}),
  });
  return meta?.actionType === "write";
}

/**
 * True for a node whose action lands a state change on chain, whether or not
 * this preflight can simulate it.
 */
function mutatesChainState(node: WorkflowSimulationNode): boolean {
  const config = node.data?.config;
  const actionType = config?.actionType ?? node.data?.actionType;
  return (
    isMutatingActionType(actionType) ||
    isProtocolWriteNode(actionType, config?._protocolMeta)
  );
}

/** True for a node this run would execute: an enabled, reachable action. */
function isLiveActionNode(
  node: WorkflowSimulationNode,
  reachable: Set<string> | null
): boolean {
  if (reachable && !reachable.has(node.id)) {
    return false;
  }
  if (node.data?.enabled === false) {
    return false;
  }
  return node.type === "action" || node.data?.type === "action";
}

function issuePath(nodeIndex: number, fieldKey?: string): string {
  const base = `nodes[${nodeIndex}].data.config`;
  return fieldKey ? `${base}.${fieldKey}` : base;
}

function nodeLabel(
  node: WorkflowSimulationNode,
  actionType: SupportedActionType
): string {
  const configuredLabel = node.data?.label?.trim();

  if (configuredLabel && configuredLabel !== actionType) {
    return configuredLabel;
  }

  return ACTION_DISPLAY_NAME[actionType];
}

function usefulRevertReason(result: SimulationFailure): string | null {
  if (result.failureKind !== "revert") {
    return null;
  }

  const reason = result.revertReason.trim();

  if (
    !reason ||
    reason.startsWith("Simulation failed:") ||
    reason.startsWith("Simulation unavailable:") ||
    reason.includes("missing revert data") ||
    reason.includes("CALL_EXCEPTION") ||
    reason.includes('action="') ||
    reason.includes("transaction={")
  ) {
    return null;
  }

  return reason;
}

function revertGuidance(actionType: SupportedActionType): string {
  switch (actionType) {
    case "web3/transfer-funds":
      return "Check the wallet balance, amount, recipient, and gas requirements.";
    case "web3/transfer-token":
      return "Check the token balance, amount, recipient, and contract state.";
    case "web3/write-contract":
      return "Check the contract address, function arguments, value, permissions, and contract state.";
    default:
      return "Check the configured inputs and current on-chain state.";
  }
}

function simulationRevertMessage(
  context: NodeSimulationContext,
  label: string,
  reason: string | null
): string {
  if (context.mayRunAfterAnotherWrite && !context.chained) {
    if (reason) {
      return `${label} may revert: ${reason}. This may depend on an earlier step in this workflow.`;
    }

    return `${label} may revert. This may depend on an earlier step in this workflow. ${revertGuidance(context.actionType)}`;
  }

  if (reason) {
    return `${label} would revert: ${reason}`;
  }

  return `${label} would revert. ${revertGuidance(context.actionType)}`;
}

/**
 * Message for a preflight failure the simulator attributed to a specific
 * cause, such as a native-value shortfall.
 *
 * The attributed reason names the account to fund and the amount it is short
 * by, neither of which the editor can derive on its own, so it is surfaced
 * verbatim rather than replaced with generic input guidance.
 *
 * Another write in the workflow may be what funds the account. Simulation reads
 * current state, not the state the workflow will have produced by the time
 * this node runs, so the claim is softened the same way a revert is.
 */
function simulationPreflightMessage(
  context: NodeSimulationContext,
  label: string,
  reason: string
): string {
  const sentence = reason.endsWith(".") ? reason : `${reason}.`;

  if (!context.mayRunAfterAnotherWrite || context.chained) {
    return `${label} cannot run: ${sentence}`;
  }

  return `${label} may not run: ${sentence} This may depend on an earlier step in this workflow.`;
}

function makeIssue(
  context: NodeSimulationContext,
  input: {
    code: string;
    message: string;
    fieldKey?: string;
  }
): WorkflowSimulationIssue {
  return {
    code: input.code,
    message: input.message,
    parameterPath: issuePath(context.nodeIndex, input.fieldKey),
    nodeId: context.node.id,
    fieldKey: input.fieldKey,
  };
}

function containsTemplate(
  value: unknown,
  seen = new WeakSet<object>()
): boolean {
  if (typeof value === "string") {
    return hasTemplateVariables(value);
  }

  if (!value || typeof value !== "object") {
    return false;
  }

  if (seen.has(value)) {
    return false;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.some((entry) => containsTemplate(entry, seen));
  }

  return Object.values(value as Record<string, unknown>).some((entry) =>
    containsTemplate(entry, seen)
  );
}

function findDynamicField(
  actionType: SupportedActionType,
  config: Record<string, unknown>
): string | undefined {
  return ACTION_DYNAMIC_FIELDS[actionType].find((fieldKey) =>
    containsTemplate(config[fieldKey])
  );
}

function stringValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  if (typeof value === "number" || typeof value === "bigint") {
    return String(value);
  }

  return "";
}

function optionalStringValue(value: unknown): string | undefined {
  const normalized = stringValue(value);
  return normalized.length > 0 ? normalized : undefined;
}

function jsonStringValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  if (value === undefined || value === null) {
    return "";
  }

  return JSON.stringify(value);
}

function optionalJsonStringValue(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") {
    return;
  }

  return jsonStringValue(value);
}

function optionalDecimals(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }

  if (typeof value === "string" && NON_NEGATIVE_INTEGER_PATTERN.test(value)) {
    return Number.parseInt(value, 10);
  }

  return;
}

function failureField(context: NodeSimulationContext): string {
  if (context.actionType !== "web3/write-contract") {
    return ACTION_FAILURE_FIELD[context.actionType];
  }

  return optionalStringValue(context.config.abiFunction)
    ? "abiFunction"
    : "functionName";
}

function onSolana(config: Record<string, unknown>): boolean {
  try {
    return isSolanaChain(getChainIdFromNetwork(stringValue(config.network)));
  } catch {
    return false;
  }
}

// Safe and Solana steps sign with the primary; an invalid connection is reported by the eligibility check.
function skipsRunWallet(config: Record<string, unknown>): boolean {
  if (onSolana(config)) {
    return true;
  }
  try {
    return (
      parseWeb3Connection(optionalStringValue(config.web3Connection)).kind ===
      SIGNER_MODE.SAFE
    );
  } catch {
    return true;
  }
}

async function resolveEoaEligibility(
  context: NodeSimulationContext,
  chainId: number
): Promise<
  | { eligible: true }
  | { eligible: false; warning: WorkflowSimulationIssue }
  | { eligible: false; error: WorkflowSimulationIssue }
> {
  const rawConnection = optionalStringValue(context.config.web3Connection);

  let parsedConnection: ReturnType<typeof parseWeb3Connection>;

  try {
    parsedConnection = parseWeb3Connection(rawConnection);
  } catch (error) {
    return {
      eligible: false,
      error: makeIssue(context, {
        code: "SIMULATION_INVALID_WEB3_CONNECTION",
        fieldKey: "web3Connection",
        message:
          error instanceof Error
            ? error.message
            : "The Web3 Connection configuration is invalid.",
      }),
    };
  }

  // Off the primary, a default step sends from the workflow's wallet, not a Safe.
  if (
    parsedConnection.kind === SIGNER_MODE.EOA ||
    (parsedConnection.kind !== SIGNER_MODE.SAFE &&
      context.wallet &&
      !context.wallet.isPrimary)
  ) {
    return { eligible: true };
  }

  if (parsedConnection.kind === SIGNER_MODE.SAFE) {
    return {
      eligible: false,
      warning: makeIssue(context, {
        code: "SIMULATION_SAFE_SIGNER_UNSUPPORTED",
        fieldKey: "web3Connection",
        message: `${nodeLabel(
          context.node,
          context.actionType
        )} uses a Safe connection. The current read-only simulator cannot reproduce the Safe execution path authoritatively, so this step was not simulated.`,
      }),
    };
  }

  try {
    const signerMode = await resolveSignerForNode({
      organizationId: context.organizationId,
      chainId,
      web3Connection: rawConnection,
      recordMetrics: false,
    });

    if (signerMode.kind === SIGNER_MODE.EOA) {
      return { eligible: true };
    }

    return {
      eligible: false,
      warning: makeIssue(context, {
        code: "SIMULATION_SAFE_SIGNER_UNSUPPORTED",
        fieldKey: "web3Connection",
        message: `${nodeLabel(
          context.node,
          context.actionType
        )} resolves to a Safe signer. The current read-only simulator cannot reproduce the Safe execution path authoritatively, so this step was not simulated.`,
      }),
    };
  } catch {
    return {
      eligible: false,
      warning: makeIssue(context, {
        code: "SIMULATION_SIGNER_UNAVAILABLE",
        fieldKey: "web3Connection",
        message: `${nodeLabel(
          context.node,
          context.actionType
        )} could not resolve its signer for simulation. You can still run the workflow.`,
      }),
    };
  }
}

function runSimulator(context: NodeSimulationContext): Promise<SimulateResult> {
  const { actionType, config, organizationId } = context;
  const fromAddress = context.wallet?.address;

  if (actionType === "web3/transfer-funds") {
    return simulateNativeTransfer({
      organizationId,
      fromAddress,
      network: stringValue(config.network),
      recipientAddress: stringValue(config.recipientAddress),
      amount: stringValue(config.amount),
    });
  }

  if (actionType === "web3/transfer-token") {
    return simulateTokenTransfer({
      organizationId,
      fromAddress,
      network: stringValue(config.network),
      tokenConfig: optionalJsonStringValue(config.tokenConfig),
      tokenAddress: optionalStringValue(config.tokenAddress),
      recipientAddress: stringValue(config.recipientAddress),
      amount: stringValue(config.amount),
      decimals: optionalDecimals(config.decimals),
    });
  }

  return simulateContractCall({
    organizationId,
    fromAddress,
    network: stringValue(config.network),
    contractAddress: stringValue(config.contractAddress),
    abi: jsonStringValue(config.abi),
    functionName:
      optionalStringValue(config.abiFunction) ??
      stringValue(config.functionName),
    functionArgs: optionalJsonStringValue(config.functionArgs),
    value: optionalStringValue(config.ethValue),
  });
}

type PreparedNode =
  | { kind: "ready"; chainId: number }
  | { kind: "outcome"; outcome: NodeSimulationOutcome };

/** Everything that decides whether a node can be simulated at all, before any chain call. */
async function prepareNode(
  context: NodeSimulationContext,
  deadlineAt?: number
): Promise<PreparedNode> {
  // Before the input checks, so a step the run would refuse always says why.
  if (context.walletRefusal && !skipsRunWallet(context.config)) {
    return {
      kind: "outcome",
      outcome: {
        status: "skipped",
        warning: makeIssue(context, {
          code: "SIMULATION_WALLET_INACTIVE",
          message: `${nodeLabel(context.node, context.actionType)} was not simulated. ${context.walletRefusal}`,
        }),
      },
    };
  }

  const dynamicField = findDynamicField(context.actionType, context.config);
  if (dynamicField) {
    return {
      kind: "outcome",
      outcome: {
        status: "skipped",
        warning: makeIssue(context, {
          code: "SIMULATION_DYNAMIC_INPUT",
          fieldKey: dynamicField,
          message: `${nodeLabel(
            context.node,
            context.actionType
          )} uses a runtime template in ${dynamicField}, so it cannot be simulated before upstream steps run.`,
        }),
      },
    };
  }

  const network = stringValue(context.config.network);
  let chainId: number;
  try {
    chainId = getChainIdFromNetwork(network);
  } catch (error) {
    return {
      kind: "outcome",
      outcome: {
        status: "failed",
        issue: makeIssue(context, {
          code: "SIMULATION_INVALID_NETWORK",
          fieldKey: "network",
          message:
            error instanceof Error
              ? error.message
              : "The selected network is invalid.",
        }),
      },
    };
  }

  if (isSolanaChain(chainId)) {
    // Preflight is EVM-only by design; Solana writes are skipped without a
    // warning so valid Solana workflows do not surface issues in the editor.
    return { kind: "outcome", outcome: { status: "skipped" } };
  }

  const signerEligibility = await withSimulationDeadline(
    resolveEoaEligibility(context, chainId),
    deadlineAt
  );
  if (!signerEligibility.eligible) {
    if ("error" in signerEligibility) {
      return {
        kind: "outcome",
        outcome: { status: "failed", issue: signerEligibility.error },
      };
    }
    return {
      kind: "outcome",
      outcome: { status: "skipped", warning: signerEligibility.warning },
    };
  }
  return { kind: "ready", chainId };
}

const FALLBACK_NOTE =
  "If this workflow's wallet cannot pay when it runs, its fallback wallet sends instead.";
// A contract may check who calls it; a plain transfer does not.
const FALLBACK_PERMISSIONS_NOTE =
  "The fallback needs the same approvals and roles for this call.";

// A shortfall a run moves to the fallback for: native value on any send, tokens only on Transfer ERC20 Token.
function fallbackCovers(
  context: NodeSimulationContext,
  code: string | undefined
): boolean {
  return (
    Boolean(context.wallet?.fallbackAddress) &&
    (code === INSUFFICIENT_BALANCE_CODE ||
      (code === INSUFFICIENT_TOKEN_BALANCE_CODE &&
        context.actionType === "web3/transfer-token"))
  );
}

function withFallbackNote(
  context: NodeSimulationContext,
  code: string | undefined,
  message: string
): string {
  if (!fallbackCovers(context, code)) {
    return message;
  }
  return context.actionType === "web3/write-contract"
    ? `${message} ${FALLBACK_NOTE} ${FALLBACK_PERMISSIONS_NOTE}`
    : `${message} ${FALLBACK_NOTE}`;
}

/** The per-node outcome for one simulator answer, chained or not. */
function outcomeFromResult(
  context: NodeSimulationContext,
  result: SimulateResult
): NodeSimulationOutcome {
  if (result.success) {
    return { status: "simulated" };
  }

  const label = nodeLabel(context.node, context.actionType);

  if (result.failureKind === "unavailable") {
    return {
      status: "skipped",
      warning: makeIssue(context, {
        code: "SIMULATION_UNAVAILABLE",
        fieldKey: "network",
        message: `${label} could not be simulated because the RPC service was unavailable. You can still run the workflow.`,
      }),
    };
  }

  if (result.failureKind === "revert") {
    const reason = usefulRevertReason(result);

    return {
      status: "failed",
      issue: makeIssue(context, {
        code: "SIMULATION_WOULD_REVERT",
        fieldKey: failureField(context),
        message: withFallbackNote(
          context,
          result.code,
          simulationRevertMessage(context, label, reason)
        ),
      }),
    };
  }

  // A machine-readable `code` means the simulator attributed the failure to a
  // specific cause it could name, currently a native-value shortfall. Such a
  // failure keeps `failureKind: "validation"` because gas estimation rejects
  // the call before the EVM returns revert data, so it reaches here rather
  // than the revert arm above - but the configured inputs are not what is
  // wrong with it, and its reason is the actionable answer.
  if (result.code !== undefined) {
    // No fieldKey: the shortfall is a fact about the funding account, not
    // about any configured field. Naming one would point the issues overlay's
    // parameter path and its Fix button at an input that is not wrong, which
    // is the misdirection this branch exists to remove.
    const message = simulationPreflightMessage(
      context,
      label,
      result.revertReason
    );
    return {
      status: "failed",
      issue: makeIssue(context, {
        code: "SIMULATION_PREFLIGHT_FAILED",
        message: withFallbackNote(context, result.code, message),
      }),
    };
  }

  return {
    status: "failed",
    issue: makeIssue(context, {
      code: "SIMULATION_INVALID_TRANSACTION",
      fieldKey: failureField(context),
      message: `${label} has invalid transaction inputs. Check the configured network, addresses, amount, and function parameters.`,
    }),
  };
}

/**
 * The edges between nodes that exist, with the counts the run logic needs.
 * An edge whose endpoint was deleted is dropped here once, so the walk and
 * the run bounds see the same graph.
 */
type Graph = {
  out: Map<string, string[]>;
  inDegree: Map<string, number>;
  has: (source: string, target: string) => boolean;
};

function graphOf(
  nodes: WorkflowSimulationNode[],
  edges: WorkflowSimulationEdge[] | undefined
): Graph {
  const ids = new Set(nodes.map((node) => node.id));
  const out = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  const pairs = new Set<string>();
  for (const edge of edges ?? []) {
    if (typeof edge.source !== "string" || typeof edge.target !== "string") {
      continue;
    }
    if (!(ids.has(edge.source) && ids.has(edge.target))) {
      continue;
    }
    out.set(edge.source, [...(out.get(edge.source) ?? []), edge.target]);
    inDegree.set(edge.target, (inDegree.get(edge.target) ?? 0) + 1);
    pairs.add(`${edge.source}->${edge.target}`);
  }
  return {
    out,
    inDegree,
    has: (source, target) => pairs.has(`${source}->${target}`),
  };
}

/**
 * The nodes a node reaches by following edges, computed from the edges alone
 * so it does not depend on the order the walk visits anything in. The node
 * itself is in the set only when the edges lead back to it, which is what
 * tells a loop apart from a one-way path.
 */
function descendantsOf(
  graph: Graph,
  id: string,
  cache: Map<string, Set<string>>
): Set<string> {
  const cached = cache.get(id);
  if (cached) {
    return cached;
  }
  const seen = new Set<string>();
  const stack = [...(graph.out.get(id) ?? [])];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    if (seen.has(next)) {
      continue;
    }
    seen.add(next);
    for (const target of graph.out.get(next) ?? []) {
      stack.push(target);
    }
  }
  cache.set(id, seen);
  return seen;
}

/**
 * True when another write this run would execute may land before this node
 * does, which is the question the earlier-step hedge needs answered: the
 * simulation read state that write had not applied yet.
 *
 * The engine runs the branches of a fan-out under Promise.all, so a write on
 * a parallel branch is as unordered against this node as one upstream of it.
 * The only write that cannot have landed first is one this node reaches, and
 * edges that come back to this node make its own earlier pass the step it
 * may depend on.
 */
function mayRunAfterAnotherWrite(
  nodeId: string,
  writeIds: readonly string[],
  graph: Graph,
  cache: Map<string, Set<string>>
): boolean {
  const after = descendantsOf(graph, nodeId, cache);
  return writeIds.some((writeId) =>
    writeId === nodeId ? after.has(nodeId) : !after.has(writeId)
  );
}

/**
 * The order the engine would run the nodes in, following edges from the
 * trigger, rather than the order they were stored in. The walk is depth
 * first, so a path stays contiguous: after a Condition, one arm is walked to
 * its end before the other starts, which is what lets consecutive writes on
 * either arm form a run. A node with several parents waits for all of them.
 * Nodes the edges do not reach keep their array position at the end so
 * nothing is dropped; with no edges at all the array order is the only order
 * there is.
 */
function executionOrder(
  nodes: WorkflowSimulationNode[],
  graph: Graph
): WorkflowSimulationNode[] {
  if (graph.inDegree.size === 0) {
    return nodes;
  }
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  const ordered: WorkflowSimulationNode[] = [];
  const seen = new Set<string>();
  const remaining = new Map(graph.inDegree);
  // Roots in array order; reversed so the stack pops the first one first.
  const stack = nodes
    .filter((node) => (graph.inDegree.get(node.id) ?? 0) === 0)
    .map((node) => node.id)
    .reverse();
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const node = byId.get(id);
    if (node !== undefined) {
      ordered.push(node);
    }
    const released: string[] = [];
    for (const next of graph.out.get(id) ?? []) {
      const left = (remaining.get(next) ?? 1) - 1;
      remaining.set(next, left);
      if (left <= 0) {
        released.push(next);
      }
    }
    // First edge first: the last pushed is the next popped.
    for (const next of released.reverse()) {
      stack.push(next);
    }
  }
  for (const node of nodes) {
    if (!seen.has(node.id)) {
      ordered.push(node);
    }
  }
  return ordered;
}

/** A node prepared and ready to simulate, waiting to see whether it joins a run. */
type ReadyNode = {
  context: NodeSimulationContext;
  chainId: number;
  /**
   * Carries native value. Kept on the single-call path: only that path can
   * attribute a native shortfall to the funding account with the amount, and
   * the sequence simulator deliberately does not check value.
   */
  payable: boolean;
};

function carriesNativeValue(config: Record<string, unknown>): boolean {
  const value = optionalStringValue(config.ethValue);
  if (value === undefined || value.trim() === "") {
    return false;
  }
  const parsed = Number(value);
  return !(Number.isFinite(parsed) && parsed === 0);
}

/**
 * A run is a maximal stretch of consecutive `web3/write-contract` nodes on
 * one chain along one linear path: each hands the next its state, so they
 * are simulated as one sequence. Anything that breaks that shape - a node
 * with more than one parent, a chain change, a transfer node, a node the
 * edges do not connect, a write carrying native value - ends the run, and
 * that node starts over. A write that also feeds a second branch still
 * chains into the branch the walk takes next; the other branch starts over.
 *
 * A run is also capped at what the sequence simulator accepts. The node after
 * the cap starts a new run and keeps the earlier-step hedge, which is right
 * for it: not all of its earlier steps were applied.
 */
function extendsRun(
  run: ReadyNode[],
  candidate: ReadyNode,
  graph: Graph
): boolean {
  const previous = run.at(-1);
  if (previous === undefined) {
    return true;
  }
  return (
    run.length < MAX_SEQUENCE_CALLS &&
    previous.context.actionType === "web3/write-contract" &&
    candidate.context.actionType === "web3/write-contract" &&
    !(previous.payable || candidate.payable) &&
    previous.chainId === candidate.chainId &&
    (graph.inDegree.get(candidate.context.node.id) ?? 0) === 1 &&
    graph.has(previous.context.node.id, candidate.context.node.id)
  );
}

async function simulateRun(
  run: ReadyNode[],
  deadlineAt?: number
): Promise<NodeSimulationOutcome[]> {
  if (run.length === 1) {
    const only = run[0];
    return [await simulateSingle(only.context, deadlineAt)];
  }
  const { organizationId } = run[0].context;
  let sequence: Awaited<ReturnType<typeof simulateCallSequence>>;
  try {
    sequence = await withSimulationDeadline(
      simulateCallSequence({
        organizationId,
        fromAddress: run[0].context.wallet?.address,
        network: stringValue(run[0].context.config.network),
        calls: run.map(({ context }) => ({
          contractAddress: stringValue(context.config.contractAddress),
          abi: jsonStringValue(context.config.abi),
          functionName:
            optionalStringValue(context.config.abiFunction) ??
            stringValue(context.config.functionName),
          functionArgs: optionalJsonStringValue(context.config.functionArgs),
          value: optionalStringValue(context.config.ethValue),
        })),
      }),
      deadlineAt
    );
  } catch (error) {
    if (error instanceof WorkflowSimulationDeadlineError) {
      throw error;
    }
    return simulateEach(run, deadlineAt);
  }
  // A sequence that did not run - no mechanism on this chain, an unresolved
  // RPC, a call that failed validation before anything was sent - must not
  // cost the nodes the per-node result they would have had on their own.
  if (sequence.mechanism === null) {
    return simulateEach(run, deadlineAt);
  }
  const outcomes: NodeSimulationOutcome[] = [];
  for (const [index, { context }] of run.entries()) {
    const result = sequence.results[index];
    if (!result || (!result.success && result.failureKind === "unavailable")) {
      outcomes.push(await simulateSingle(context, deadlineAt));
      continue;
    }
    // Only a node whose earlier steps were all applied loses the hedge. The
    // sequence starts from latest state and applies the run alone, so that
    // holds for a later node only when nothing reachable ran before the run
    // and every earlier call in the run actually landed: a reverted call
    // applies no state, so the node after it was judged against the state
    // before it and its warning may indeed depend on that earlier step.
    const chained =
      chainedInRun(run, index) &&
      sequence.results.slice(0, index).every((r) => r.success);
    outcomes.push(outcomeFromResult({ ...context, chained }, result));
  }
  return outcomes;
}

function chainedInRun(run: ReadyNode[], index: number): boolean {
  return index > 0 && !run[0].context.mayRunAfterAnotherWrite;
}

/** Per-node simulation for a run the sequence could not answer. */
async function simulateEach(
  run: ReadyNode[],
  deadlineAt?: number
): Promise<NodeSimulationOutcome[]> {
  const outcomes: NodeSimulationOutcome[] = [];
  for (const { context } of run) {
    outcomes.push(await simulateSingle(context, deadlineAt));
  }
  return outcomes;
}

function unavailableOutcome(
  context: NodeSimulationContext
): NodeSimulationOutcome {
  return {
    status: "skipped",
    warning: makeIssue(context, {
      code: "SIMULATION_UNAVAILABLE",
      fieldKey: "network",
      message: `${nodeLabel(
        context.node,
        context.actionType
      )} could not be simulated because the simulation service was unavailable. You can still run the workflow.`,
    }),
  };
}

/** One node on its own, after prepareNode said it is ready. */
async function simulateSingle(
  context: NodeSimulationContext,
  deadlineAt?: number
): Promise<NodeSimulationOutcome> {
  let result: SimulateResult;
  try {
    result = await withSimulationDeadline(runSimulator(context), deadlineAt);
  } catch (error) {
    if (error instanceof WorkflowSimulationDeadlineError) {
      throw error;
    }
    return unavailableOutcome(context);
  }
  return outcomeFromResult(context, result);
}

/**
 * Simulate eligible static EVM write nodes before an interactive workflow run.
 *
 * Consecutive write-contract nodes on one chain along one path are simulated
 * as a sequence, each against the state the one before it produced, so the
 * second call of an approve-then-deposit pair no longer warns on allowance
 * every time. Nodes that cannot be placed in such a run - after a fork, on
 * another chain, behind a template - are simulated on their own against
 * latest state, exactly as before.
 *
 * This function never signs, broadcasts, creates execution records, reserves
 * spending limits or performs billing operations.
 */
export async function runWorkflowSimulation({
  organizationId,
  wallet,
  walletRefusal,
  nodes,
  edges,
  deadlineAt,
}: RunWorkflowSimulationInput): Promise<WorkflowSimulationResult> {
  const warnings: WorkflowSimulationIssue[] = [];
  let simulatedNodeCount = 0;
  let skippedNodeCount = 0;
  const reachable = reachableNodeIds(nodes, edges);
  const graph = graphOf(nodes, edges);
  // Every node this run would execute that mutates chain state, whether or
  // not this preflight can simulate it: an Approve Token, a batch write, a
  // protocol write or a Tempo write still lands, so a warning on a node it
  // may precede can be its consequence. Only the supported types go on to be
  // simulated.
  const writeIds = nodes
    .filter(
      (node) => isLiveActionNode(node, reachable) && mutatesChainState(node)
    )
    .map((node) => node.id);
  const descendants = new Map<string, Set<string>>();
  const indexById = new Map(
    nodes.map((node, index) => [node.id, index] as const)
  );

  const record = (outcome: NodeSimulationOutcome): void => {
    if (outcome.status === "simulated") {
      simulatedNodeCount += 1;
      return;
    }
    // A determined failure still only warns: the editor keeps Run Anyway
    // available for every simulation outcome.
    if (outcome.status === "failed") {
      warnings.push(outcome.issue);
      return;
    }
    skippedNodeCount += 1;
    if (outcome.warning) {
      warnings.push(outcome.warning);
    }
  };

  let run: ReadyNode[] = [];
  const flush = async (): Promise<void> => {
    if (run.length === 0) {
      return;
    }
    const outcomes = await simulateRun(run, deadlineAt);
    for (const outcome of outcomes) {
      record(outcome);
    }
    run = [];
  };

  for (const node of executionOrder(nodes, graph)) {
    const remaining = remainingDeadlineMs(deadlineAt);
    if (remaining !== null && remaining <= 0) {
      throw new WorkflowSimulationDeadlineError();
    }

    if (!isLiveActionNode(node, reachable)) {
      continue;
    }

    const config = node.data?.config;
    const actionType = config?.actionType ?? node.data?.actionType;
    const mutates = mutatesChainState(node);
    if (!(config && isSupportedActionType(actionType))) {
      // An unsimulated write lands before everything after it, so no later
      // node may chain past it, not even the other branch of a fan-out whose
      // run is still open.
      if (mutates) {
        await flush();
      }
      continue;
    }

    const context: NodeSimulationContext = {
      node,
      nodeIndex: indexById.get(node.id) ?? 0,
      organizationId,
      wallet,
      actionType,
      config,
      mayRunAfterAnotherWrite: mayRunAfterAnotherWrite(
        node.id,
        writeIds,
        graph,
        descendants
      ),
      walletRefusal,
    };

    const prepared = await prepareNode(context, deadlineAt);
    if (prepared.kind === "outcome") {
      await flush();
      record(prepared.outcome);
      continue;
    }

    const ready: ReadyNode = {
      context,
      chainId: prepared.chainId,
      payable: carriesNativeValue(config),
    };
    if (!extendsRun(run, ready, graph)) {
      await flush();
    }
    run.push(ready);
  }
  await flush();

  return {
    warnings,
    simulatedNodeCount,
    skippedNodeCount,
  };
}
