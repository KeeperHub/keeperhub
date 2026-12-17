// Name of the internal scratch workflow that holds the editor's unsaved state.
export const CURRENT_WORKFLOW_NAME = "~~__CURRENT__~~";

// Earlier name of the scratch workflow; rows created under it were never renamed.
export const LEGACY_CURRENT_WORKFLOW_NAME = "__current__";

export function isScratchWorkflowName(name: string): boolean {
  return (
    name === CURRENT_WORKFLOW_NAME || name === LEGACY_CURRENT_WORKFLOW_NAME
  );
}
