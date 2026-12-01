import "server-only";
import { SLACK_API_URL } from "@/lib/notifications/messaging-endpoints";
import { ExecutionErrorType } from "@/lib/errors/execution-error-type";

import { fetchCredentials } from "@/lib/credential-fetcher";
import { safeFetch } from "@/lib/safe-fetch";
import { type StepInput, withStepLogging } from "@/lib/workflow/executor/step-handler";
import { getErrorMessage, resolveSwitch, switchRefusal } from "@/lib/utils";
import type { SlackCredentials } from "../credentials";


type SlackPostMessageResponse = {
  ok: boolean;
  ts?: string;
  channel?: string;
  error?: string;
};

type SendSlackMessageResult =
  | { success: true; ts: string; channel: string }
  | { success: false; error: string; errorClass?: ExecutionErrorType };

export type SendSlackMessageCoreInput = {
  slackChannel: string;
  slackMessage: string;
  slackThreadTs?: string | number;
  slackReplyBroadcast?: string | boolean;
};

const SLACK_TS_PATTERN = /^\d+\.\d{6}$/;
const MAX_ECHOED_LENGTH = 64;
const REPLY_BROADCAST_DEFAULT = "false";

type ThreadFields = { thread_ts?: string; reply_broadcast?: true };

function readThreadFields(
  input: SendSlackMessageCoreInput
): { ok: true; fields: ThreadFields } | { ok: false; error: string } {
  const raw: unknown = input.slackThreadTs ?? "";
  if (typeof raw !== "string" && typeof raw !== "number") {
    return {
      ok: false,
      error: "Thread TS must be a Slack message timestamp as text.",
    };
  }
  const threadTs = String(raw).trim();
  if (!threadTs) {
    return { ok: true, fields: {} };
  }
  if (!SLACK_TS_PATTERN.test(threadTs)) {
    const shown =
      threadTs.length > MAX_ECHOED_LENGTH
        ? `${threadTs.slice(0, MAX_ECHOED_LENGTH)}...`
        : threadTs;
    return {
      ok: false,
      error: `Thread TS "${shown}" is not a Slack message timestamp, e.g. 1733097600.123456.`,
    };
  }
  const broadcast = resolveSwitch(
    input.slackReplyBroadcast,
    REPLY_BROADCAST_DEFAULT
  );
  if (broadcast === undefined) {
    return {
      ok: false,
      error: switchRefusal("Also send to channel", input.slackReplyBroadcast),
    };
  }
  return {
    ok: true,
    fields: broadcast
      ? { thread_ts: threadTs, reply_broadcast: true }
      : { thread_ts: threadTs },
  };
}

export type SendSlackMessageInput = StepInput &
  SendSlackMessageCoreInput & {
    integrationId?: string;
  };

/**
 * Core logic - portable between app and export
 */
async function stepHandler(
  input: SendSlackMessageCoreInput,
  credentials: SlackCredentials
): Promise<SendSlackMessageResult> {
  const apiKey = credentials.SLACK_API_KEY;

  if (!apiKey) {
    return {
      success: false,
      error:
        "SLACK_API_KEY is not configured. Please add it in Project Integrations.",
      errorClass: ExecutionErrorType.USER,
    };
  }

  const thread = readThreadFields(input);
  if (!thread.ok) {
    return {
      success: false,
      error: thread.error,
      errorClass: ExecutionErrorType.USER,
    };
  }

  try {
    const response = await safeFetch(`${SLACK_API_URL}/chat.postMessage`, {
      plugin: "slack",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        channel: input.slackChannel,
        text: input.slackMessage,
        ...thread.fields,
      }),
    });

    if (!response.ok) {
      return {
        success: false,
        error: `HTTP ${response.status}: Failed to send Slack message`,
        errorClass: response.status >= 500 ? ExecutionErrorType.EXTERNAL : ExecutionErrorType.USER,
      };
    }

    const result = (await response.json()) as SlackPostMessageResponse;

    if (!result.ok) {
      return {
        success: false,
        error: result.error || "Failed to send Slack message",
        errorClass: ExecutionErrorType.USER,
      };
    }

    return {
      success: true,
      ts: result.ts || "",
      channel: result.channel || "",
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to send Slack message: ${getErrorMessage(error)}`,
      errorClass: ExecutionErrorType.EXTERNAL,
    };
  }
}

/**
 * App entry point - fetches credentials and wraps with logging
 */
export async function sendSlackMessageStep(
  input: SendSlackMessageInput
): Promise<SendSlackMessageResult> {
  "use step";

  const credentials = input.integrationId
    ? await fetchCredentials(input.integrationId, { organizationId: input._context?.organizationId ?? null })
    : {};

  return withStepLogging(input, () => stepHandler(input, credentials));
}
sendSlackMessageStep.maxRetries = 0;

export const _integrationType = "slack";
