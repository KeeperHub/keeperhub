/**
 * SQS Enqueue Helper for Block Triggers
 *
 * Sends block trigger messages to the shared SQS queue.
 */

import { sendTriggerMessage } from "../lib/sqs-enqueue.js";
import type { BlockMessage } from "../lib/types.js";

export async function enqueueBlockTrigger(
  message: BlockMessage,
): Promise<void> {
  console.log(
    `[SQS] Enqueuing block trigger: workflow=${message.workflowId}, block=${message.triggerData.blockNumber}`,
  );
  await sendTriggerMessage(message);
}
