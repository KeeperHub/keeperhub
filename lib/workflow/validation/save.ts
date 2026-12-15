import {
  type ActionConfigValidationOptions,
  type ActionConfigValidationResult,
  validateWorkflowActionConfigs,
  type WorkflowNodeForValidation,
} from "@/lib/workflow/validation/action-config";
import {
  reconcileSendModeKeys,
  type SendModeSaveOptions,
  validateSendModeForSave,
  writeLegacySendModeKey,
} from "@/lib/workflow/validation/send-mode";

/**
 * Every config check a workflow save runs: the action configs (a Web3
 * Connection included, when `web3Connections` is given) and Send as.
 * On an update the Send as keys are reconciled first; a valid save then fills
 * a missing or null `usePrivateMempool` beside every known `sendMode`.
 */
export async function validateWorkflowNodesForSave(
  nodes: WorkflowNodeForValidation[],
  options: SendModeSaveOptions &
    Pick<
      ActionConfigValidationOptions,
      | "web3Connections"
      | "fromImport"
      | "senderMarksInHistory"
      | "clearedFields"
    > = {}
): Promise<ActionConfigValidationResult> {
  if (options.savedNodes) {
    reconcileSendModeKeys(nodes, options.savedNodes);
  }
  const actionConfigs = validateWorkflowActionConfigs(nodes, {
    savedNodes: options.savedNodes,
    web3Connections: options.web3Connections,
    fromImport: options.fromImport,
    senderMarksInHistory: options.senderMarksInHistory,
    clearedFields: options.clearedFields,
  });
  const sendModes = await validateSendModeForSave(nodes, options);
  const issues = [...actionConfigs.issues, ...sendModes.issues];
  if (issues.length === 0) {
    writeLegacySendModeKey(nodes);
  }
  return { valid: issues.length === 0, issues };
}
