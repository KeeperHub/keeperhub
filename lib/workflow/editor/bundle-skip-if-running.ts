import { resolveSwitch } from "@/lib/utils";
import {
  isBundleMode,
  type SendMode,
  sendsAsBundle,
} from "@/lib/web3/send-mode";
import {
  isSkipIfRunningSupported,
  SKIP_IF_RUNNING_LABEL,
} from "@/lib/workflow/block-trigger-switches";

export const SKIP_IF_RUNNING_KEY = "skipIfRunning";

export const BUNDLE_SKIP_IF_RUNNING_NOTICE = `Turned on "${SKIP_IF_RUNNING_LABEL}" in the Block trigger, so new blocks do not start runs while a bundle holds the wallet.`;

type EditorNode = {
  id: string;
  data: { type?: string; config?: Record<string, unknown> };
};

/** The trigger switch a Send as pick turns on, and the value Undo puts back. */
export type SkipIfRunningChange = { triggerId: string; before: unknown };

/**
 * Picking a bundle mode from a non-bundle one on a Block-triggered workflow
 * turns Skip if running on, unless it is on already or the network lacks it.
 */
export function skipIfRunningForBundle(
  nodes: readonly EditorNode[],
  from: SendMode,
  to: SendMode
): SkipIfRunningChange | undefined {
  if (!isBundleMode(to) || isBundleMode(from)) {
    return;
  }
  const trigger = nodes.find((node) => node.data.type === "trigger");
  const config = trigger?.data.config;
  if (!(trigger && config) || config.triggerType !== "Block") {
    return;
  }
  if (!isSkipIfRunningSupported(config.network)) {
    return;
  }
  if (resolveSwitch(config[SKIP_IF_RUNNING_KEY], false) === true) {
    return;
  }
  return { triggerId: trigger.id, before: config[SKIP_IF_RUNNING_KEY] };
}

/** The id of another action step than `nodeId` that still sends as a bundle, so the switch stays on. */
export function otherBundleStep(
  nodes: readonly EditorNode[],
  nodeId: string | null
): string | undefined {
  return nodes.find(
    (node) =>
      node.id !== nodeId &&
      node.data.type === "action" &&
      sendsAsBundle(node.data.config ?? {})
  )?.id;
}

/** The trigger config with the switch put back as it was; an unset switch drops the key. */
export function skipIfRunningUndone(
  config: Record<string, unknown>,
  before: unknown
): Record<string, unknown> {
  const { [SKIP_IF_RUNNING_KEY]: _dropped, ...rest } = config;
  return before === undefined
    ? rest
    : { ...rest, [SKIP_IF_RUNNING_KEY]: before };
}
