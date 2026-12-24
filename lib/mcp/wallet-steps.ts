import {
  isMutatingActionType,
  isWalletSigningActionType,
} from "@/lib/mcp/action-type";
import { canonicalActionType } from "@/lib/workflow/web3-connection";
import { resolveProtocolMeta } from "@/plugins/protocol/steps/resolve-protocol-meta";
// Registers every protocol. Without it the registry is empty and a protocol
// write is only recognised by the node's own cached _protocolMeta.
import "@/protocols";

type NodeAction = { actionType: unknown; protocolMeta: unknown };

/** The step's current id: old names such as "Transfer Funds" still run. */
export function getNodeAction(node: unknown): NodeAction {
  if (node === null || typeof node !== "object" || !("data" in node)) {
    return { actionType: undefined, protocolMeta: undefined };
  }
  const { data } = node as { data?: unknown };
  if (data === null || typeof data !== "object") {
    return { actionType: undefined, protocolMeta: undefined };
  }
  const config =
    "config" in data ? (data as Record<string, unknown>).config : undefined;
  const configRecord =
    config !== null && typeof config === "object"
      ? (config as Record<string, unknown>)
      : undefined;
  const legacyActionType =
    "actionType" in data
      ? (data as Record<string, unknown>).actionType
      : undefined;
  return {
    actionType: canonicalActionType(
      configRecord?.actionType ?? legacyActionType
    ),
    protocolMeta: configRecord?._protocolMeta,
  };
}

/**
 * True for a protocol action node whose action writes on chain.
 *
 * Protocol action types are `<protocol>/<action-slug>` (sky/approve-usds,
 * lido/wsteth-wrap), so they match none of the literal names in
 * hasIrreversibleEffect's allowlist and none of isWriteActionType's
 * write-contract/protocol-write substrings. The sky-staking onboarding
 * listing is built from two of them and advertised readOnlyHint true while
 * executing an ERC-20 approval and a vault deposit from the org wallet.
 *
 * resolveProtocolMeta is the resolver protocolWriteStep already uses to pick
 * the contract function, so the annotation and the execution path cannot
 * disagree about what an action does. It reads the registry first, which
 * covers every registered protocol including ones added after this code, and
 * falls back to the node's cached _protocolMeta so a node whose protocol is
 * absent from this process's registry still classifies.
 */
export function isProtocolWriteNode({
  actionType,
  protocolMeta,
}: NodeAction): boolean {
  const meta = resolveProtocolMeta({
    ...(typeof actionType === "string" ? { _actionType: actionType } : {}),
    ...(typeof protocolMeta === "string"
      ? { _protocolMeta: protocolMeta }
      : {}),
  });
  return meta?.actionType === "write";
}

function usesWallet(node: unknown): boolean {
  const action = getNodeAction(node);
  return (
    isMutatingActionType(action.actionType) ||
    isWalletSigningActionType(action.actionType) ||
    isProtocolWriteNode(action)
  );
}

/**
 * Whether running these nodes can send or sign from the owner's wallet. A
 * listed "read" workflow runs for anyone who calls it, so it may hold none.
 */
export function hasWalletStep(nodes: unknown): boolean {
  return Array.isArray(nodes) && nodes.some(usesWallet);
}

/** Why such a workflow is refused, naming the first step that needs to go. */
export function walletStepReason(nodes: unknown): string {
  const found = Array.isArray(nodes) ? nodes.find(usesWallet) : undefined;
  const label = (found as { data?: { label?: unknown } } | undefined)?.data
    ?.label;
  const step =
    typeof label === "string" && label ? `The step "${label}"` : "A step";
  return `${step} sends or signs from your organization's wallet, and anyone who calls a listed read workflow would run it.`;
}
