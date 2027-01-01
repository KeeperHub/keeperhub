/**
 * What a bundle step tells its row while it runs. Recording for Manual fee is
 * best effort: every call here is bounded in time, logs its failure and never
 * throws, so it cannot stop, delay or change a send. A fee with limits needs
 * its own recorder whose `claim` can refuse: the send waits for it before signing.
 */
import "server-only";

import { getFreshGasTokenPriceUsd } from "@/lib/billing/gas-credits";
import { db } from "@/lib/db";
import type {
  BundleNotSentReason,
  BundleRunBlock,
} from "@/lib/db/schema-extensions";
import type { Tx } from "@/lib/db/tx";
import { bundleStepRef } from "@/lib/execute/value-ledger";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { orgScope } from "@/lib/rpc/engine";
import {
  bundleModeOf,
  bundleStepPosition,
  sendsAsBundle,
} from "@/lib/web3/send-mode";
import { RUN_OUTCOME_OUTPUT } from "@/lib/workflow/executor/run-outcome-keys";
import type { BuilderAnswer } from "./client";
import { beforeDeadline } from "./inclusion";
import { isBundleAutoFeeEnabledForOrg } from "./rollout";
import {
  type BundleOffer,
  type BundleRunEnding,
  type BundleRunKey,
  boundStatements,
  claimRun,
  recordEnding,
  recordEthPrice,
  recordNotSent,
  recordSigned,
} from "./run-record";
import { settleNonce } from "./run-settle";

// Most time a claim may add to a send; the database bounds each wait below it.
const CLAIM_MS = 2000;
// Most time the end of a step waits for its row and the landing's real cost; the sweep does the rest.
const FINISH_MS = 5000;

/** The part of a Write Contract result that says how its bundle ended. */
export type BundleStepResult = {
  success: boolean;
  route?: unknown;
  included?: boolean;
  pending?: boolean;
  paused?: boolean;
  transactionHash?: string;
  notIncludedReason?: string;
  builders?: { name: string; accepted: boolean | null }[];
  publicCopy?: { hash: string; accepted: boolean | null };
};

export type BundleRunRecorder = {
  /** Why nothing will be sent, where the result alone does not say it. */
  notSent: (reason: BundleNotSentReason) => void;
  /** The reserve, before signing. */
  claim: (offer: BundleOffer) => Promise<void>;
  /** The signed hashes, in the transaction that records the nonce. */
  signed: (tx: Tx, blocks: BundleRunBlock[]) => Promise<void>;
  /** The builders' answers for one target block. */
  answered: (block: number, answers: readonly BuilderAnswer[]) => void;
  /** This step sent its bundle in an earlier attempt: the row it has stays. */
  replayed: () => void;
  /** The step's end: its result, or undefined when it threw. */
  finish: (result: BundleStepResult | undefined) => Promise<void>;
};

/** Why nothing was sent, from the result; undefined when a bundle went out. */
function notSentReason(
  result: BundleStepResult | undefined,
  noted: BundleNotSentReason | undefined
): BundleNotSentReason | undefined {
  if (result?.route === RUN_OUTCOME_OUTPUT.skippedInFlightRoute) {
    return "earlier-offer-open";
  }
  if (result?.route === RUN_OUTCOME_OUTPUT.waitingRoute) {
    if (result.paused) {
      return "paused";
    }
    return RUN_OUTCOME_OUTPUT.switchUnreadKey in result
      ? "switch-unread"
      : "too-early";
  }
  return result?.included === undefined ? (noted ?? "refused") : undefined;
}

/**
 * A sent run's result with a fixed fee. A miss is not a loss here: nothing
 * checks yet whether someone else did the job.
 */
function endingOf(
  result: BundleStepResult
): Pick<BundleRunEnding, "result" | "reason" | "sendOutcome" | "publicHash"> {
  const copy = result.publicCopy;
  if (copy && copy.accepted !== false) {
    const publicHash = copy.hash;
    if (result.included) {
      return {
        result: "not-counted",
        reason: result.success ? "public-won" : "public-lost",
        sendOutcome: "included",
        publicHash,
      };
    }
    return {
      result: "not-counted",
      reason: result.pending ? "public-pending" : "cannot-tell",
      sendOutcome: result.pending ? "public-pending" : "failed",
      publicHash,
    };
  }
  if (result.included) {
    return result.success
      ? { result: "won", reason: null, sendOutcome: "included" }
      : {
          result: "not-counted",
          reason: "cannot-tell",
          sendOutcome: "reverted",
        };
  }
  const refusedByAll =
    result.builders !== undefined &&
    result.builders.length > 0 &&
    result.builders.every((builder) => builder.accepted === false);
  return {
    result: "not-counted",
    reason: refusedByAll ? "builder-without-offer" : "cannot-tell",
    sendOutcome: result.notIncludedReason ?? "failed",
  };
}

/** The step's recorder, or undefined when its runs are not recorded: not a bundle step, or outside the rollout. */
export function bundleRunRecorder(
  input: Parameters<typeof sendsAsBundle>[0],
  context:
    | {
        organizationId?: string;
        workflowId?: string;
        executionId?: string;
        nodeId?: string;
        nodeName?: string;
        iterationIndex?: number;
        loopPass?: number;
      }
    | undefined
): BundleRunRecorder | undefined {
  const { organizationId, workflowId, executionId, nodeId } = context ?? {};
  if (
    !(
      context &&
      organizationId &&
      workflowId &&
      executionId &&
      nodeId &&
      sendsAsBundle(input) &&
      isBundleAutoFeeEnabledForOrg(organizationId)
    )
  ) {
    return;
  }
  return manualRecorder({
    ref: bundleStepRef({ executionId, nodeId, ...bundleStepPosition(context) }),
    organizationId,
    workflowId,
    nodeId,
    stepName: context.nodeName || nodeId,
    executionId,
    sendMode: bundleModeOf(input),
    feeMode: "manual",
  });
}

function manualRecorder(run: BundleRunKey): BundleRunRecorder {
  let noted: BundleNotSentReason | undefined;
  let offer: BundleOffer | undefined;
  let blocks: BundleRunBlock[] = [];
  let replay = false;
  let hashesStored = false;
  let claiming: Promise<void> | undefined;

  const logFailure = (what: string, error: unknown): void =>
    logSystemError(
      ErrorCategory.DATABASE,
      `[Bundle] The bundle run's record failed (${what}); the send goes on`,
      error,
      { workflow_id: run.workflowId, execution_id: run.executionId }
    );

  // Bounded here as well: the pool may have no free connection.
  const attempt = async (
    what: string,
    ms: number,
    work: () => Promise<unknown>
  ): Promise<void> => {
    try {
      await beforeDeadline(work(), Date.now() + ms);
    } catch (error) {
      logFailure(what, error);
    }
  };

  const finish = async (result: BundleStepResult | undefined) => {
    // A claim still out would otherwise land after the row below is given back.
    await claiming?.catch(() => undefined);
    const reason = notSentReason(result, noted);
    if (reason) {
      // A step that threw after signing keeps its row open for the sweep.
      await recordNotSent(run, reason);
      return;
    }
    if (!result) {
      return;
    }
    if (!replay) {
      const current = offer;
      if (current && !hashesStored) {
        await db.transaction((tx) => recordSigned(tx, run, current, blocks));
      }
      await recordEnding(run, {
        ...endingOf(result),
        builders: (result.builders ?? []).map(({ name, accepted }) => ({
          name,
          accepted,
        })),
        ...(blocks.length > 0 && { blocks }),
      });
    }
    // A replay made no offer here: the sweep reads its nonce.
    if (offer) {
      await Promise.all([
        storeEthPrice(run, offer.chainId),
        result.included && result.transactionHash
          ? settleNonce(offer, {
              deadline: Date.now() + FINISH_MS,
              live: { ref: run.ref, hash: result.transactionHash },
            })
          : undefined,
      ]);
    }
  };

  return {
    notSent: (reason) => {
      noted = reason;
    },
    claim: async (next) => {
      offer = next;
      await attempt("claim", CLAIM_MS, () => {
        claiming = claimRun(run, next);
        return claiming;
      });
    },
    signed: async (tx, signedBlocks) => {
      const current = offer;
      if (!current) {
        return;
      }
      blocks = signedBlocks;
      try {
        // A savepoint: a failure here leaves the nonce record's transaction whole.
        await tx.transaction(async (inner) => {
          await boundStatements(inner);
          await recordSigned(inner, run, current, signedBlocks);
        });
        hashesStored = true;
      } catch (error) {
        logFailure("hashes", error);
      }
    },
    answered: (number, answers) => {
      const bundleHash = answers.find(
        (answer) => answer.bundleHash
      )?.bundleHash;
      if (bundleHash) {
        blocks = blocks.map((block) =>
          block.number === number ? { ...block, bundleHash } : block
        );
      }
    },
    replayed: () => {
      replay = true;
    },
    finish: (result) => attempt("result", FINISH_MS, () => finish(result)),
  };
}

/** The run's ETH price, to show its amounts in dollars later; none when it cannot be read. */
async function storeEthPrice(
  run: BundleRunKey,
  chainId: number
): Promise<void> {
  let price: number;
  try {
    price = await getFreshGasTokenPriceUsd(
      chainId,
      orgScope(run.organizationId)
    );
  } catch {
    return;
  }
  await recordEthPrice(run, String(price));
}
