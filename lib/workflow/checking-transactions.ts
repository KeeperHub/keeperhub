import { isRecordableTransactionHash } from "@/lib/workflow/executor/step-success-tracker";

type StepFields = {
  nodeType: string;
  completedAt: Date | string | null;
  output?: unknown;
};

/** A transaction the server reads again; a trigger's is one it saw, not one the run sent. */
function sentTransaction({ nodeType, output }: StepFields): boolean {
  if (nodeType === "trigger" || typeof output !== "object" || output === null) {
    return false;
  }
  const { transactionHash, chainId } = output as {
    transactionHash?: unknown;
    chainId?: unknown;
  };
  return (
    typeof transactionHash === "string" &&
    isRecordableTransactionHash(transactionHash, chainId)
  );
}

/**
 * When the last step ended of a run that has nothing left to run but its
 * transactions to check: it still runs, no step does, and a finished one sent
 * a transaction. Null for any other run.
 */
export function stepsDoneAt(
  runStatus: string,
  steps: readonly StepFields[]
): number | null {
  if (runStatus !== "running" || !steps.some(sentTransaction)) {
    return null;
  }
  let last = 0;
  for (const { completedAt } of steps) {
    if (completedAt === null) {
      return null;
    }
    last = Math.max(last, new Date(completedAt).getTime());
  }
  return last;
}
