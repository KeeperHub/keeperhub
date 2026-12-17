import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/workflow/executor/step-handler", async () =>
  (await import("../mocks/step-mocks")).stepHandlerPassthrough()
);

const mockFetchCredentials = vi.fn();
vi.mock("@/lib/credential-fetcher", () => ({
  fetchCredentials: (...args: unknown[]) => mockFetchCredentials(...args),
}));

const { safeFetch } = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock("@/lib/safe-fetch", () => ({ safeFetch }));

import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { buildExampleConfig } from "@/plugins/registry";
import slackPlugin from "@/plugins/slack/index";
import {
  type SendSlackMessageInput,
  sendSlackMessageStep,
} from "@/plugins/slack/steps/send-slack-message";

describe("slack/send-message example config", () => {
  it("leaves Thread TS empty so generated nodes post to the channel", () => {
    const action = slackPlugin.actions.find((a) => a.slug === "send-message");
    const example = buildExampleConfig(
      "slack/send-message",
      action?.configFields
    );
    expect(example.slackThreadTs).toBe("");
    expect(example.slackReplyBroadcast).toBe("false");
  });
});

function runStep(
  extra: Partial<SendSlackMessageInput> = {}
): ReturnType<typeof sendSlackMessageStep> {
  mockFetchCredentials.mockResolvedValue({ SLACK_API_KEY: "xoxb-test" });
  return sendSlackMessageStep({
    integrationId: "int-1",
    slackChannel: "#alerts",
    slackMessage: "hello",
    ...extra,
  } as SendSlackMessageInput);
}

function sentBody(): Record<string, unknown> {
  const options = safeFetch.mock.calls[0][1] as { body: string };
  return JSON.parse(options.body) as Record<string, unknown>;
}

describe("sendSlackMessageStep threads", () => {
  beforeEach(() => {
    safeFetch.mockReset();
    safeFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({ ok: true, ts: "1733097700.000200", channel: "C1" }),
    });
  });

  it("posts to the channel when Thread TS is unset", async () => {
    const result = await runStep();
    expect(result).toEqual({
      success: true,
      ts: "1733097700.000200",
      channel: "C1",
    });
    expect(sentBody()).toEqual({ channel: "#alerts", text: "hello" });
  });

  it("posts to the channel when Thread TS resolves to blank", async () => {
    await runStep({ slackThreadTs: "  ", slackReplyBroadcast: "true" });
    expect(sentBody()).toEqual({ channel: "#alerts", text: "hello" });
  });

  it("replies in the thread when Thread TS is set", async () => {
    await runStep({ slackThreadTs: " 1733097600.123456 " });
    expect(sentBody()).toEqual({
      channel: "#alerts",
      text: "hello",
      thread_ts: "1733097600.123456",
    });
  });

  it.each([true, "true"])(
    "broadcasts the reply when Also send to channel is %s",
    async (value) => {
      await runStep({
        slackThreadTs: "1733097600.123456",
        slackReplyBroadcast: value,
      });
      expect(sentBody()).toEqual({
        channel: "#alerts",
        text: "hello",
        thread_ts: "1733097600.123456",
        reply_broadcast: true,
      });
    }
  );

  it.each([false, "false", ""])(
    "does not broadcast when Also send to channel is %j",
    async (value) => {
      await runStep({
        slackThreadTs: "1733097600.123456",
        slackReplyBroadcast: value,
      });
      expect(sentBody()).not.toHaveProperty("reply_broadcast");
    }
  );

  it("refuses a Thread TS that is not a Slack timestamp", async () => {
    const result = await runStep({ slackThreadTs: "not-a-ts" });
    expect(result).toEqual({
      success: false,
      error:
        'Thread TS "not-a-ts" is not a Slack message timestamp, e.g. 1733097600.123456.',
      errorClass: ExecutionErrorType.USER,
    });
    expect(safeFetch).not.toHaveBeenCalled();
  });

  it("replies in the thread when Thread TS is a number that keeps six decimals", async () => {
    await runStep({ slackThreadTs: 1_733_097_600.123_456 });
    expect(sentBody()).toMatchObject({ thread_ts: "1733097600.123456" });
  });

  it.each([1_733_097_700.0002, "1733097700.0002"])(
    "refuses Thread TS %j, which lost the trailing zeros",
    async (value) => {
      const result = await runStep({ slackThreadTs: value });
      expect(result).toEqual({
        success: false,
        error:
          'Thread TS "1733097700.0002" is not a Slack message timestamp, e.g. 1733097600.123456.',
        errorClass: ExecutionErrorType.USER,
      });
      expect(safeFetch).not.toHaveBeenCalled();
    }
  );

  it("refuses a Thread TS that is not text or a number", async () => {
    const result = await runStep({
      slackThreadTs: true as unknown as string,
    });
    expect(result).toEqual({
      success: false,
      error: "Thread TS must be a Slack message timestamp as text.",
      errorClass: ExecutionErrorType.USER,
    });
    expect(safeFetch).not.toHaveBeenCalled();
  });

  it("refuses an Also send to channel value that is not true or false", async () => {
    const result = await runStep({
      slackThreadTs: "1733097600.123456",
      slackReplyBroadcast: "yes",
    });
    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.USER,
    });
    expect(safeFetch).not.toHaveBeenCalled();
  });
});
