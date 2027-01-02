import "server-only";

import { withPluginMetrics } from "@/lib/metrics/instrumentation/plugin";
import { ORG_HALTED_REASON } from "@/lib/execute/org-circuit-breaker";
import { withStepValueCap } from "@/lib/execute/value-ledger";
import { parseNodeNativeValueWei } from "@/lib/execute/reserved-value";
import { bundleRunRecorder } from "@/lib/web3/bundles/run-recorder";
import { resolveExplorerLink } from "@/lib/web3/explorer-link";
import {
  type BundleStepPosition,
  bundleStepPosition,
  sendsAsBundle,
} from "@/lib/web3/send-mode";
import { type StepInput, withStepLogging } from "@/lib/workflow/executor/step-handler";
import { bundleReservationEnd } from "@/lib/workflow/executor/run-outcome-keys";
import {
  applyFailOnError,
  type WriteContractCoreInput,
  type WriteContractResult,
  writeContractCore,
} from "./write-contract-core";

export type WriteContractInput = StepInput &
  WriteContractCoreInput & {
    // Mirrors HTTP Request's failOnError. Defaults to true. When false, a
    // failure encountered while attempting the on-chain send (signer init,
    // broadcast, revert) is softened into a success carrying `error` instead
    // of failing the step, so the workflow continues. See
    // applyFailOnError in write-contract-core.ts for exactly which failures
    // qualify.
    failOnError?: boolean;
  };

/** A Send as Bundle step's node, iteration and loop-back pass, which key its value reservation. */
function bundleStepOf(
  input: WriteContractInput
): { bundleStep?: { nodeId: string } & BundleStepPosition } {
  const nodeId = input._context?.nodeId;
  if (!(nodeId && sendsAsBundle(input))) {
    return {};
  }
  return {
    bundleStep: { nodeId, ...bundleStepPosition(input._context ?? {}) },
  };
}

/**
 * Write Contract Step
 * Writes data to a smart contract using state-changing functions
 */
export async function writeContractStep(
  input: WriteContractInput
): Promise<WriteContractResult> {
  "use step";

  // Enrich input with contract address explorer link for the execution log
  const contractAddressLink = await resolveExplorerLink(
    input.network,
    input.contractAddress
  );
  const enrichedInput: WriteContractInput & { contractAddressLink?: string } =
    contractAddressLink ? { ...input, contractAddressLink } : input;

  return withPluginMetrics(
    {
      pluginName: "web3",
      actionName: "write-contract",
      executionId: input._context?.executionId,
    },
    () =>
      withStepLogging(enrichedInput, async () => {
        // applyFailOnError must run here, after withStepValueCap resolves.
        // The value-cap settle/release decision is keyed on the true
        // success/failure of writeContractCore, so softening the result
        // inside withStepValueCap's run() would settle a reservation for a
        // transaction that actually reverted.
        //
        // withStepValueCap can itself deny the call (e.g. daily cap
        // exceeded) before writeContractCore ever runs, and that denial
        // carries no errorClass. coreResult tracks whether writeContractCore
        // actually produced the returned value, so a cap denial is never
        // passed to applyFailOnError and always hard-fails.
        let coreResult: WriteContractResult | undefined;
        const recorder = bundleRunRecorder(input, input._context);
        let result: WriteContractResult | undefined;
        try {
          result = await withStepValueCap(
            {
              organizationId: input._context?.organizationId,
              stepFunction: "writeContractStep",
              config: { ethValue: input.ethValue },
              executionId: input._context?.executionId,
              valueCapReserved: input._context?.valueCapReserved,
              ...bundleStepOf(input),
            },
            async (valueLease) => {
              // payerParam is an internal core option: only protocolWriteStep and
              // the protocol execute route set it, and both build the core input
              // themselves. A generic write-contract config must never reach it,
              // or it could rewrite an argument after the stablecoin ceiling read it.
              const { payerParam: _ignoredPayerParam, ...coreInput } =
                input as typeof input & { payerParam?: unknown };
              coreResult = await writeContractCore({
                ...coreInput,
                allowBundle: true,
                ignoreLockedFees: true,
                // A bundle records it, so a held miss counts while it may land.
                ...((valueLease || recorder) && {
                  _context: {
                    ...coreInput._context,
                    ...(valueLease && { valueLease }),
                    ...(recorder && { bundleRecorder: recorder }),
                  },
                }),
              });
              return coreResult;
            },
            bundleReservationEnd
          );
        } finally {
          // Refused by the cap, not by a halted organization or an ETH value that cannot be read.
          if (
            recorder &&
            result &&
            result !== coreResult &&
            !(result.success === false && result.error === ORG_HALTED_REASON) &&
            parseNodeNativeValueWei("writeContractStep", {
              ethValue: input.ethValue,
            }).ok
          ) {
            recorder.notSent("value-cap");
          }
          await recorder?.finish(result ?? coreResult);
        }
        return result === coreResult
          ? applyFailOnError(result, input.failOnError)
          : result;
      })
  );
}

writeContractStep.maxRetries = 0;

export const _integrationType = "web3";
