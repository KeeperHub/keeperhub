// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/components/overlays/overlay-provider", () => ({
  useOverlay: () => ({ open: vi.fn(), push: vi.fn(), closeAll: vi.fn() }),
}));
vi.mock("@/lib/hooks/use-organization", () => ({
  useOrganization: () => ({ organization: { id: "org-1" } }),
}));
vi.mock("@/lib/hooks/use-notifications", () => ({
  useAlertsEnabled: () => true,
  invalidateNotificationStatus: vi.fn(),
}));

type ToastOptions = { action?: { label: string; onClick: () => void } };
const toasts = vi.hoisted(() => [] as { message: string; options?: unknown }[]);
vi.mock("sonner", () => {
  const record = (message: string, options?: unknown): void => {
    toasts.push({ message, options });
  };
  return {
    toast: Object.assign(record, { error: record, success: record }),
  };
});

import { WorkflowFailureAlerts } from "@/components/failure-alerts/workflow-failure-alerts";
import type {
  ChannelView,
  WorkflowAlertView,
} from "@/lib/notifications/failure-alerts/view-types";

type Loaded = WorkflowAlertView & { canManage: boolean };

const channel = (
  id: string,
  extra: Partial<ChannelView> = {}
): ChannelView => ({
  id,
  kind: "slack",
  integrationId: "int-1",
  connectionName: "Ops",
  destination: `#${id}`,
  role: "always",
  stoppedAt: null,
  stoppedReason: null,
  lastDeliveredAt: null,
  lastFailedAt: null,
  lastError: null,
  lastTestedAt: null,
  lastTestOk: null,
  lastHealthCheckAt: "2026-12-01T00:00:00.000Z",
  connectionMissing: false,
  ...extra,
});

const OWN = [
  channel("own-dead", {
    stoppedAt: "2026-12-02T00:00:00.000Z",
    stoppedReason: "Slack said: channel_not_found",
  }),
  channel("own-live"),
];

/** A workflow on custom rules with its own people and methods. */
function ownView(extra: Partial<Loaded> = {}): Loaded {
  return {
    workflowId: "wf-1",
    organizationId: "org-1",
    applies: true,
    triggerType: "schedule",
    enabled: true,
    version: 1,
    canManage: true,
    org: {
      threshold: 3,
      timeLimitMinutes: null,
      remindDaily: false,
      notifyRecovery: true,
      recipientUserIds: ["u1", "u2"],
      channels: [channel("org-1")],
      unreachable: false,
      emailUsage: null,
      pause: null,
    },
    override: {
      threshold: 3,
      timeLimitMinutes: null,
      recipientUserIds: ["u1"],
      customChannels: true,
      channels: OWN,
      pausedUntil: null,
      pauseUntilSuccess: false,
      pauseReason: null,
      pausedBy: null,
      pausedByAccount: null,
      disableWorkflow: false,
    },
    effective: {
      threshold: 3,
      timeLimitMinutes: null,
      emails: ["ann@example.com"],
      channels: OWN,
      source: "custom",
      unreachable: false,
    },
    status: {
      failures: 0,
      firstFailedAt: null,
      lastError: null,
      incident: null,
    },
    members: [
      {
        userId: "u1",
        role: "owner",
        email: "ann@example.com",
        name: "Ann",
        reachable: true,
      },
      {
        userId: "u2",
        role: "admin",
        email: "bo@example.com",
        name: "Bo",
        reachable: true,
      },
    ],
    connections: [{ id: "int-1", name: "Ops", kind: "slack" }],
    unsharedConnections: [],
    ...extra,
  } as unknown as Loaded;
}

/** The answer to saving the drop: it follows the org's people and methods. */
function followingView(): Loaded {
  const own = ownView();
  return {
    ...own,
    version: 2,
    override: {
      ...own.override,
      recipientUserIds: null,
      customChannels: false,
      channels: [],
    },
  };
}

type PutBody = {
  recipientUserIds: string[] | null;
  customChannels: boolean;
  channels: Record<string, unknown>[];
};

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let getView: () => Loaded;
let putReplies: (() => Promise<Loaded>)[];
const puts: PutBody[] = [];

function respond(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  toasts.length = 0;
  puts.length = 0;
  getView = () => ownView();
  putReplies = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      if (input.endsWith("/failure-alerts/test")) {
        return respond({ delivered: true, durationMs: 1 });
      }
      if (init?.method === "PUT") {
        puts.push(JSON.parse(String(init.body)) as PutBody);
        const reply = putReplies.shift();
        return respond(reply ? await reply() : followingView());
      }
      return respond(getView());
    })
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function render(): Promise<void> {
  act(() => {
    root.render(
      <WorkflowFailureAlerts triggerType="schedule" workflowId="wf-1" />
    );
  });
  await flush();
}

async function autosave(): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(1500);
  });
  await flush();
}

function button(name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (b) =>
      b.textContent?.trim() === name || b.getAttribute("aria-label") === name
  );
  if (!found) {
    throw new Error(`no button ${name}`);
  }
  return found;
}

async function useOrgRules(): Promise<() => Promise<void>> {
  act(() => button("Use the org's people and methods").click());
  const shown = toasts.find(
    (t) => t.message === "Using the org's people and methods"
  );
  const undo = (shown?.options as ToastOptions | undefined)?.action;
  if (!undo) {
    throw new Error("no Undo");
  }
  return async () => {
    act(() => undo.onClick());
    await flush();
  };
}

const RESTORED = [
  {
    kind: "slack",
    integrationId: "int-1",
    destination: "#own-dead",
    role: "always",
    stoppedReason: "Slack said: channel_not_found",
  },
  {
    kind: "slack",
    integrationId: "int-1",
    destination: "#own-live",
    role: "always",
  },
];

describe("Undo of Use the org's people and methods", () => {
  it("puts back methods whose rows the drop deleted as new, the stopped one stopped", async () => {
    await render();
    const undo = await useOrgRules();
    await autosave();
    expect(puts).toHaveLength(1);
    expect(puts[0]?.customChannels).toBe(false);
    await undo();
    await autosave();
    expect(puts).toHaveLength(2);
    expect(puts[1]?.recipientUserIds).toEqual(["u1"]);
    expect(puts[1]?.customChannels).toBe(true);
    expect(puts[1]?.channels).toEqual(RESTORED);
  });

  it("waits for a save of the drop still on its way before putting them back", async () => {
    let land: (() => void) | undefined;
    putReplies.push(
      () =>
        new Promise<Loaded>((resolve) => {
          land = () => resolve(followingView());
        })
    );
    await render();
    const undo = await useOrgRules();
    await autosave();
    expect(puts).toHaveLength(1);
    // Undo is pressed while the drop's request is out; it lands after.
    await undo();
    expect(puts).toHaveLength(1);
    await act(async () => {
      land?.();
      await Promise.resolve();
    });
    await flush();
    await autosave();
    expect(puts).toHaveLength(2);
    expect(puts[1]?.channels).toEqual(RESTORED);
  });

  it("keeps the saved rows when it comes before the drop was saved", async () => {
    await render();
    const undo = await useOrgRules();
    await undo();
    await autosave();
    expect(puts).toHaveLength(0);
  });

  it("says it did nothing once the panel is gone", async () => {
    await render();
    const undo = await useOrgRules();
    act(() => root.unmount());
    root = createRoot(container);
    await flush();
    await undo();
    expect(toasts.map((t) => t.message)).toContain(
      "Not undone: the Alerts section was closed."
    );
  });
});

describe("the org's methods before the drop is saved", () => {
  it("show the org's health, stay the org's after a Test, and the banner follows the refresh", async () => {
    await render();
    await useOrgRules();
    expect(container.textContent).not.toContain("Not saved");
    getView = () => ({
      ...ownView(),
      org: { ...ownView().org, unreachable: true },
      effective: { ...ownView().effective, unreachable: true },
    });
    const orgMethod = (action: string): HTMLButtonElement => {
      const found = [...container.querySelectorAll("button")].find((b) => {
        const name = b.getAttribute("aria-label") ?? "";
        return name.startsWith(`${action} `) && name.includes("#org-1");
      });
      if (!found) {
        throw new Error(`no ${action} button`);
      }
      return found;
    };
    act(() => orgMethod("Edit").click());
    act(() => orgMethod("Test").click());
    await flush();
    expect(container.textContent).toContain(
      "Methods: the org's. Org changes reach them."
    );
    expect(container.textContent).toContain(
      "Nobody can get this workflow's alerts right now."
    );
  });

  it("keep the org's people after a person is unticked and ticked again", async () => {
    await render();
    await useOrgRules();
    const email = [...container.querySelectorAll("button")].find((b) =>
      b.getAttribute("aria-label")?.startsWith("Edit Email")
    );
    act(() => email?.click());
    const bo = (): HTMLButtonElement => {
      const item = [...container.querySelectorAll("li")].find(
        (li) =>
          li.textContent?.includes("Bo") &&
          li.querySelectorAll("[role=checkbox]").length === 1
      );
      const box = item?.querySelector<HTMLButtonElement>("[role=checkbox]");
      if (!box) {
        throw new Error("no checkbox for Bo");
      }
      return box;
    };
    act(() => bo().click());
    expect(container.textContent).toContain(
      "Email: this workflow's own people"
    );
    act(() => bo().click());
    expect(container.textContent).toContain(
      "Email: the org's people. Org changes reach it."
    );
  });
});

describe("after Undo", () => {
  it("keeps an own list its own when it matches the org's again", async () => {
    await render();
    const undo = await useOrgRules();
    await undo();
    const email = [...container.querySelectorAll("button")].find((b) =>
      b.getAttribute("aria-label")?.startsWith("Edit Email")
    );
    act(() => email?.click());
    const item = [...container.querySelectorAll("li")].find(
      (li) =>
        li.textContent?.includes("Bo") &&
        li.querySelectorAll("[role=checkbox]").length === 1
    );
    const box = item?.querySelector<HTMLButtonElement>("[role=checkbox]");
    expect(box?.getAttribute("aria-checked")).toBe("false");
    act(() => box?.click());
    expect(box?.getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain(
      "Email: this workflow's own people"
    );
  });
});

describe("the nobody-reachable banner", () => {
  const unreachable = (canManage: boolean): Loaded => ({
    ...ownView({ canManage }),
    effective: { ...ownView().effective, unreachable: true },
  });

  it("points managers to Custom rules", async () => {
    getView = () => unreachable(true);
    await render();
    expect(container.textContent).toContain(
      "Change who gets them in Custom rules"
    );
  });

  it("does not tell others to change Custom rules", async () => {
    getView = () => unreachable(false);
    await render();
    expect(container.textContent).toContain(
      "Nobody can get this workflow's alerts right now. Fix it in Alerts."
    );
    expect(container.textContent).not.toContain("Custom rules,");
  });
});
