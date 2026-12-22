import { afterEach, describe, expect, it, vi } from "vitest";
import { resumeWorkflowAlerts } from "@/components/failure-alerts/api";

const override = {
  threshold: 4,
  timeLimitMinutes: 60,
  countExternal: true,
  countSystem: false,
  countProvider: false,
  recipientUserIds: ["u1"],
  customChannels: false,
  channels: [],
  disableWorkflow: true,
  pausedUntil: "2099-01-01T00:00:00.000Z",
  pauseUntilSuccess: false,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resumeWorkflowAlerts", () => {
  it("sends every saved rule back, its failed-run kinds included, and only lifts the pause", async () => {
    const puts: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "PUT") {
          puts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return new Response(JSON.stringify({ pauseChange: null }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ version: 7, override }), {
          status: 200,
        });
      })
    );
    await resumeWorkflowAlerts("wf-1");
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({
      threshold: 4,
      timeLimitMinutes: 60,
      countExternal: true,
      countSystem: false,
      countProvider: false,
      recipientUserIds: ["u1"],
      customChannels: false,
      disableWorkflow: true,
      pausedUntil: null,
      pauseUntilSuccess: false,
      version: 7,
    });
  });
});
