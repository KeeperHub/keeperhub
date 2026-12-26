import { isRecordableTransactionHash } from "@/lib/web3/validate-chain-tx-hash";

/**
 * More than one round of the check takes: about 125 s when the endpoints stop
 * answering during it (see LOOKUP_BUDGET_MS in verify-receipt.ts). A round
 * reads up to 20 transactions of one chain, and the rounds follow each other.
 */
const ROUND_MAX_MS = 3 * 60_000;
const ROUND_SIZE = 20;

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

/** When a run's transaction check began, and the latest it can end (epoch ms). */
export type TransactionCheck = { startedAt: number; endsBy: number };

/**
 * The check of a run that has nothing left to run but its transactions to
 * check: it still runs, no step does, and a finished one sent a transaction.
 * Null for any other run.
 */
export function transactionCheckOf(
  runStatus: string,
  steps: readonly StepFields[]
): TransactionCheck | null {
  const sent = steps.filter(sentTransaction);
  if (runStatus !== "running" || sent.length === 0) {
    return null;
  }
  let last = 0;
  for (const { completedAt } of steps) {
    if (completedAt === null) {
      return null;
    }
    last = Math.max(last, new Date(completedAt).getTime());
  }
  return {
    startedAt: last,
    endsBy: last + roundsOf(sent) * ROUND_MAX_MS,
  };
}

function roundsOf(sent: readonly StepFields[]): number {
  const perChain = new Map<unknown, number>();
  for (const { output } of sent) {
    const { chainId } = output as { chainId?: unknown };
    perChain.set(chainId, (perChain.get(chainId) ?? 0) + 1);
  }
  return [...perChain.values()].reduce(
    (rounds, count) => rounds + Math.ceil(count / ROUND_SIZE),
    0
  );
}
