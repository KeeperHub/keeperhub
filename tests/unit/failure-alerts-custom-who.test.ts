import { describe, expect, it } from "vitest";
import {
  draftsFromViews,
  orgMethodDrafts,
  whoGetsAlerts,
} from "@/components/failure-alerts/method-drafts";
import type { ChannelView } from "@/lib/notifications/failure-alerts/view-types";

const view = (
  id: string,
  overrides: Partial<ChannelView> = {}
): ChannelView => ({
  id,
  kind: "slack",
  integrationId: `int-${id}`,
  connectionName: "Slack",
  destination: `#${id}`,
  role: "always",
  stoppedAt: null,
  stoppedReason: null,
  lastDeliveredAt: null,
  lastFailedAt: null,
  lastError: null,
  lastTestedAt: null,
  lastTestOk: null,
  lastHealthCheckAt: null,
  connectionMissing: false,
  ...overrides,
});

const org = {
  recipientUserIds: ["owner", "oncall"],
  channels: [view("alerts"), view("pager", { role: "backup" })],
};

describe("whoGetsAlerts", () => {
  it("stores the org's own people and methods as following the org", () => {
    expect(
      whoGetsAlerts(org, ["oncall", "owner"], orgMethodDrafts(org.channels))
    ).toEqual({ recipientUserIds: null, customChannels: false, channels: [] });
  });

  it("follows the org with no chat methods at all", () => {
    expect(
      whoGetsAlerts(
        { recipientUserIds: ["owner"], channels: [] },
        ["owner"],
        []
      )
    ).toEqual({ recipientUserIds: null, customChannels: false, channels: [] });
  });

  it("keeps a different set of people as the workflow's own", () => {
    expect(
      whoGetsAlerts(org, ["owner"], orgMethodDrafts(org.channels))
        .recipientUserIds
    ).toEqual(["owner"]);
    expect(whoGetsAlerts(org, ["owner", "oncall", "dev"], [])).toMatchObject({
      recipientUserIds: ["owner", "oncall", "dev"],
      customChannels: true,
      channels: [],
    });
  });

  it("treats a removed, added or re-roled method as its own", () => {
    const [first, second] = orgMethodDrafts(org.channels);
    if (!(first && second)) {
      throw new Error("two drafts expected");
    }
    const removed = whoGetsAlerts(org, org.recipientUserIds, [first]);
    expect(removed.customChannels).toBe(true);
    expect(removed.channels.map((c) => c.id)).toEqual(["alerts"]);
    const reroled = whoGetsAlerts(org, org.recipientUserIds, [
      first,
      { ...second, role: "always" },
    ]);
    expect(reroled.customChannels).toBe(true);
    const added = whoGetsAlerts(org, org.recipientUserIds, [
      first,
      second,
      ...draftsFromViews([view("extra")]),
    ]);
    expect(added.channels).toHaveLength(3);
  });

  it("copies a stopped org method stopped", () => {
    const [stopped] = orgMethodDrafts([
      view("dead", { stoppedAt: "2026-12-01T00:00:00Z" }),
    ]);
    expect(stopped?.stoppedReason).toBe("It stopped working.");
  });
});
