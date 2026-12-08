/** One schedule occurrence's idempotency key; the app looks its run up by it. */
export function scheduleDispatchKey(
  scheduleId: string,
  occurrence: Date,
): string {
  return `schedule:${scheduleId}:${occurrence.toISOString()}`;
}

/** One run per transaction for a Function Call workflow, however many calls match. */
export function callDispatchKey(
  workflowId: string,
  chainId: number,
  transactionHash: string,
): string {
  return `call:${workflowId}:${chainId}:${transactionHash.toLowerCase()}`;
}
