import { describe, expect, it } from "vitest";
import {
  channelStatus,
  type DraftChannel,
  draftsFromViews,
  methodsDraft,
  orgMethodDrafts,
  peopleDraft,
  restoredMethods,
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

describe("peopleDraft", () => {
  it("goes back to following when an edit matches the org's again", () => {
    expect(peopleDraft(["oncall", "owner"], org.recipientUserIds, true)).toBe(
      null
    );
  });

  it("keeps a different set as the workflow's own", () => {
    expect(peopleDraft(["owner"], org.recipientUserIds, true)).toEqual([
      "owner",
    ]);
  });

  it("keeps a saved own list its own even when it equals the org's", () => {
    expect(
      peopleDraft(["owner", "oncall"], org.recipientUserIds, false)
    ).toEqual(["owner", "oncall"]);
  });
});

describe("methodsDraft", () => {
  const drafts = orgMethodDrafts(org.channels);
  const [first, second] = drafts;
  if (!(first && second)) {
    throw new Error("two drafts expected");
  }

  it("goes back to following when the methods match the org's again", () => {
    expect(methodsDraft([second, first], org.channels, true)).toBeNull();
  });

  it("follows the org with no chat methods at all", () => {
    expect(methodsDraft([], [], true)).toBeNull();
  });

  it("treats a removed, added or re-roled method as its own", () => {
    expect(methodsDraft([first], org.channels, true)).toEqual([first]);
    expect(
      methodsDraft([first, { ...second, role: "always" }], org.channels, true)
    ).toHaveLength(2);
    expect(
      methodsDraft(
        [first, second, ...draftsFromViews([view("extra")])],
        org.channels,
        true
      )
    ).toHaveLength(3);
  });

  it("keeps a saved own list its own even when it equals the org's", () => {
    expect(methodsDraft(drafts, org.channels, false)).toBe(drafts);
  });

  it("copies a stopped org method stopped", () => {
    const [stopped] = orgMethodDrafts([
      view("dead", { stoppedAt: "2026-12-01T00:00:00Z" }),
    ]);
    expect(stopped?.stoppedReason).toBe("It stopped working.");
  });
});

describe("restoredMethods", () => {
  const dead = view("dead", {
    stoppedAt: "2026-12-01T00:00:00Z",
    stoppedReason: "Slack said: channel_not_found",
  });
  const live = view("live");
  const drafts = draftsFromViews([dead, live]);

  it("keeps the ids of rows that are still saved", () => {
    expect(restoredMethods(drafts, [dead, live], [dead, live])).toEqual(drafts);
  });

  it("puts back deleted rows as new, a stopped one stopped", () => {
    const [back, other] = restoredMethods(drafts, [dead, live], []);
    expect(back?.id).toBeUndefined();
    expect(back?.key).not.toBe("dead");
    expect(back?.stoppedReason).toBe("Slack said: channel_not_found");
    expect(other?.id).toBeUndefined();
    expect(other?.stoppedReason).toBeUndefined();
  });

  it("does not stop a method that now sends somewhere else", () => {
    const [moved] = restoredMethods(
      [
        {
          ...drafts[0],
          destination: "#elsewhere",
          stoppedReason: "It stopped working.",
        } as DraftChannel,
      ],
      [dead, live],
      []
    );
    expect(moved?.id).toBeUndefined();
    expect(moved?.stoppedReason).toBeUndefined();
  });

  it("leaves methods that were not the workflow's own saved rows alone", () => {
    const org = draftsFromViews([view("org-row")]);
    expect(restoredMethods(org, [dead, live], [])).toEqual(org);
  });
});

describe("channelStatus", () => {
  it("shows a method put back stopped as stopped before it is saved", () => {
    const [draft] = draftsFromViews([view("back")]);
    if (!draft) {
      throw new Error("draft expected");
    }
    expect(
      channelStatus(
        { ...draft, id: undefined, stoppedReason: "It stopped working." },
        undefined,
        true
      )
    ).toBe("stopped");
    expect(channelStatus({ ...draft, id: undefined }, undefined, true)).toBe(
      "unsaved"
    );
  });
});
