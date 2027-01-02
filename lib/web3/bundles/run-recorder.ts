/**
 * What a bundle step tells its row while it runs. For Manual fee it is best
 * effort: nothing waits for the claim, the write in the nonce record's
 * transaction is bounded to about 300 ms, and a failure is logged, never thrown.
 */
import "server-only";

import { getFreshGasTokenPriceUsd } from "@/lib/billing/gas-credits";
import type {
  BundleNotSentReason,
  BundleRunBlock,
} from "@/lib/db/schema-extensions";
import type { Tx } from "@/lib/db/tx";
import { bundleStepRef } from "@/lib/execute/value-ledger";
import { ErrorCategory, logSystemError, logWarn } from "@/lib/logging";
import { orgScope } from "@/lib/rpc/engine";
import { redactAllUrls } from "@/lib/rpc/scrub-rpc-urls";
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
  claimRun,
  recordEnding,
  recordEthPrice,
  recordNotSent,
  recordSignedLate,
  recordSignedWithNonce,
} from "./run-record";
import { settleLive } from "./run-settle";

// A claim still out after this is logged; the send never waits for it.
const CLAIM_MS = 2000;
// Most time the end of a step waits for its row and the landing's real cost; the sweep does the rest.
const FINISH_MS = 5000;
// Its reads of the network stop this much earlier, so a slow one is not taken for a slow database.
const READS_STOP_MS = 500;
// A longer key does not fit the tables' indexes; real ones have about 60 characters.
const REF_MAX = 500;
const DETAIL_MAX = 200;
// Cut before the patterns below run over it.
const DETAIL_READ = 2000;
// An apostrophe inside a word is not a quote.
const QUOTED =
  /"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|`(?:\\[\s\S]|[^`\\])*(?:`|\\?$)|(?<!\w)'(?:\\[\s\S]|[^'\\]|'(?=\w))*(?:'|\\?$)/g;
// user:pass@host, name@host.
const WITH_USER = /\S+@\S+/g;
// An address without its scheme (name, IP, host:port), whose path or query can hold a key.
const BARE_ADDRESS =
  /(?:\[[\da-f:.]+\]|localhost|[\w.-]*\.[\w-]+|[\w-]+(?=:\d))\.?(?::\d+)?[/?#]\S+/gi;
// What follows a name like "api key": any value after ":" or "=", else a word that looks like a key.
const NAMED_SECRET =
  /(key|token|secret|password|pwd|authorization|\b(?:auth|pass(?:phrase)?|creds?|credentials?|sid|session))([\w-]*)(?:\s*[:=]\s*(?:(?:basic|bearer|digest)\s+)?\S+|\s+(?:is\s+)?(?=\S*[\d_]|[a-z]{20})\S{8,})/gi;
const SCHEME_SECRET = /\b(basic|bearer)\s+\S+/gi;
const SIGNED_TOKEN = /\beyJ[\w-]+\.[\w.-]+/g;
// A word this long with digits in several places is a key, not a name; hex numbers are dealt with after it.
const LONG_WORD = /[\w-]{20,}/g;
const HEX_NUMBER = /^0x[0-9a-f]+$/i;
const DIGITS = /\d+/g;
// Slashes and colons written so that an address does not look like one.
const ESCAPED_SLASH = /\\+\/|%2f/gi;
const ESCAPED_COLON = /%3a/gi;
const NUMBERS = /0x[0-9a-f]+|\d+(?:[.,]\d+)*/gi;

/** The part of a Write Contract result that says how its bundle ended. */
export type BundleStepResult = {
  success: boolean;
  error?: string;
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
  /** The reserve. Manual fee does not wait for it. */
  claim: (offer: BundleOffer) => void;
  /** The signed hashes, in the transaction that records the nonce. */
  signed: (tx: Tx, blocks: BundleRunBlock[]) => Promise<void>;
  /** The builders' answers for one target block. */
  answered: (block: number, answers: readonly BuilderAnswer[]) => void;
  /** How the send ended, by its own name. */
  outcome: (name: string) => void;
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
      : (noted ?? "too-early");
  }
  return result?.included === undefined ? (noted ?? "refused") : undefined;
}

const withoutKey = (word: string): string =>
  !HEX_NUMBER.test(word) && (word.match(DIGITS)?.length ?? 0) > 1
    ? "..."
    : word;

/** Which failure "refused" was: the step's error without addresses, secrets, quoted values and numbers, so the same cause reads the same. */
function refusalDetail(result: BundleStepResult | undefined): string {
  const text = (result?.error ?? "The step failed unexpectedly")
    // Postgres refuses a zero byte.
    .replaceAll(String.fromCharCode(0), "")
    .slice(0, DETAIL_READ);
  return redactAllUrls(
    text.replace(ESCAPED_SLASH, "/").replace(ESCAPED_COLON, ":")
  )
    .replace(QUOTED, '"..."')
    .replace(WITH_USER, "[address]")
    .replace(BARE_ADDRESS, "[address]")
    .replace(NAMED_SECRET, "$1$2 ...")
    .replace(SCHEME_SECRET, "$1 ...")
    .replace(SIGNED_TOKEN, "...")
    .replace(LONG_WORD, withoutKey)
    .replace(NUMBERS, "#")
    .slice(0, DETAIL_MAX);
}

/** The database's own code and message: the query error around them carries the parameters. */
function plainDbError(error: unknown): Error {
  const cause = error instanceof Error && error.cause ? error.cause : error;
  if (!(cause instanceof Error)) {
    return new Error("unknown database error");
  }
  const code = "code" in cause ? `${String(cause.code)}: ` : "";
  const message = cause.message.startsWith("Failed query")
    ? "query failed"
    : cause.message;
  return new Error(`${code}${message}`);
}

/**
 * A sent run's result with a fixed fee. A miss is not a loss here: nothing
 * checks yet whether someone else did the job.
 */
function endingOf(
  result: BundleStepResult,
  named: string | undefined
): Pick<BundleRunEnding, "result" | "reason" | "sendOutcome" | "publicHash"> {
  const copy = result.publicCopy;
  if (copy && copy.accepted !== false) {
    const publicHash = copy.hash;
    if (result.included) {
      return {
        result: "not-counted",
        reason: result.success ? "public-won" : "public-lost",
        sendOutcome: result.success ? "included" : "reverted",
        publicHash,
      };
    }
    return {
      result: "not-counted",
      reason: result.pending ? "public-pending" : "cannot-tell",
      sendOutcome: result.pending ? "public-pending" : (named ?? "failed"),
      publicHash,
    };
  }
  if (result.included) {
    return result.success
      ? { result: "won", reason: null, sendOutcome: "included" }
      : {
          result: "not-counted",
          reason: "reverted",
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
    sendOutcome: named ?? result.notIncludedReason ?? "failed",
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
  const ref = bundleStepRef({
    executionId,
    nodeId,
    ...bundleStepPosition(context),
  });
  if (ref.length > REF_MAX) {
    return;
  }
  return manualRecorder({
    ref,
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
  let outcomeName: string | undefined;
  let claiming: Promise<unknown> | undefined;
  let claimOut = false;

  const logFailure = (what: string, error: unknown): void =>
    logSystemError(
      ErrorCategory.DATABASE,
      `[Bundle] The bundle run's record failed (${what}); the send goes on`,
      plainDbError(error),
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

  const finish = async (
    result: BundleStepResult | undefined,
    readsEnd: number
  ) => {
    // The earlier attempt's row stays; this one made no offer, and the sweep reads its nonce.
    if (replay) {
      return;
    }
    // A claim still out would otherwise land after the row below is given back.
    const claimed = await claiming?.then(
      () => true,
      () => false
    );
    const reason = notSentReason(result, noted);
    if (reason) {
      await recordNotSent(run, reason, {
        offer,
        blocks,
        ...(reason === "refused" && { detail: refusalDetail(result) }),
      });
      return;
    }
    const current = offer;
    if (!(result && current)) {
      return;
    }
    if (!hashesStored) {
      await recordSignedLate(run, current, blocks, false);
    } else if (!claimed) {
      // Its row is there; only what an earlier attempt left is not tidied up when this fails.
      await recordSignedLate(run, current, blocks, true).catch((error) =>
        logFailure("earlier attempt", error)
      );
    }
    await recordEnding(run, current, {
      ...endingOf(result, outcomeName),
      builders: (result.builders ?? []).map(({ name, accepted }) => ({
        name,
        accepted,
      })),
      ...(blocks.length > 0 && { blocks }),
    });
    await Promise.all([
      storeEthPrice(run, current, readsEnd),
      result.included && result.transactionHash
        ? beforeDeadline(
            settleLive(
              current,
              { ref: run.ref, hash: result.transactionHash },
              readsEnd
            ),
            readsEnd
          ).catch((error: unknown) =>
            logWarn("[Bundle] A landing could not be read; the sweep does it", {
              workflow_id: run.workflowId,
              execution_id: run.executionId,
              error: error instanceof Error ? error.name : "unknown",
            })
          )
        : undefined,
    ]);
  };

  return {
    notSent: (reason) => {
      noted = reason;
    },
    claim: (next) => {
      offer = next;
      claimOut = true;
      attempt("claim", CLAIM_MS, () => {
        claiming = claimRun(run, next).finally(() => {
          claimOut = false;
        });
        return claiming;
      });
      return;
    },
    signed: async (tx, signedBlocks) => {
      blocks = signedBlocks;
      // The claim's uncommitted row would make this write wait for it; `finish` adds the hashes.
      if (!offer || claimOut) {
        return;
      }
      try {
        await recordSignedWithNonce(tx, run, offer, signedBlocks);
        hashesStored = true;
      } catch (error) {
        logFailure("hashes", error);
      }
    },
    answered: (number, answers) => {
      const bundleHash = answers.find(
        (answer) => answer.bundleHash
      )?.bundleHash;
      blocks = blocks.map((block) =>
        block.number === number
          ? {
              ...block,
              ...(bundleHash && { bundleHash }),
              answers: answers.map(({ builder, delivery }) => ({
                name: builder,
                accepted:
                  delivery === "unknown" ? null : delivery === "accepted",
              })),
            }
          : block
      );
    },
    outcome: (name) => {
      outcomeName = name;
    },
    replayed: () => {
      replay = true;
    },
    finish: (result) =>
      attempt("result", FINISH_MS, () =>
        finish(result, Date.now() + FINISH_MS - READS_STOP_MS)
      ),
  };
}

/** The run's ETH price, to show its amounts in dollars later; none when it cannot be read. */
async function storeEthPrice(
  run: BundleRunKey,
  offer: BundleOffer,
  deadline: number
): Promise<void> {
  let price: number;
  try {
    price = await beforeDeadline(
      getFreshGasTokenPriceUsd(offer.chainId, orgScope(run.organizationId)),
      deadline
    );
  } catch {
    return;
  }
  if (Number.isFinite(price)) {
    await recordEthPrice(run, offer, String(price));
  }
}
