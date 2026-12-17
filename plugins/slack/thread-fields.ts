/**
 * Thread TS and Also send to channel parsing for Send Slack Message. Kept
 * apart from the step so the plugin definition and tests can read it without
 * loading server-only code.
 */

import { resolveSwitch, switchRefusal } from "@/lib/utils";

export const REPLY_BROADCAST_DEFAULT = "false";

const SLACK_TS_PATTERN = /^\d+\.\d{6}$/;
const MAX_ECHOED_LENGTH = 64;

export type SlackThreadInput = {
  slackThreadTs?: string | number;
  slackReplyBroadcast?: string | boolean;
};

export type ThreadFields = { thread_ts?: string; reply_broadcast?: true };

export type ThreadFieldsResult =
  | { ok: true; fields: ThreadFields }
  | { ok: false; error: string };

export function readThreadFields(input: SlackThreadInput): ThreadFieldsResult {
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
