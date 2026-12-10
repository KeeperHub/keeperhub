import { SendMessageCommand } from "@aws-sdk/client-sqs";
import { SQS_QUEUE_URL } from "./config.js";
import { sqs } from "./sqs-client.js";
import { signSqsMessageAttributes } from "./sqs-message-auth.js";

/** Sends one signed trigger message to the shared workflow queue. */
export async function sendTriggerMessage<
  M extends { workflowId: string; triggerType: string },
>(message: M): Promise<void> {
  const body = JSON.stringify(message);
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: SQS_QUEUE_URL,
      MessageBody: body,
      MessageAttributes: {
        TriggerType: {
          DataType: "String",
          StringValue: message.triggerType,
        },
        WorkflowId: {
          DataType: "String",
          StringValue: message.workflowId,
        },
        ...signSqsMessageAttributes("scheduler", SQS_QUEUE_URL, body),
      },
    }),
  );
}
