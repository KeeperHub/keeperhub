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
    toast: Object.assign(record, {
      error: record,
      success: record,
      loading: record,
      dismiss: (): void => undefined,
    }),
  };
});

import { WorkflowFailureAlerts } from "@/components/failure-alerts/workflow-failure-alerts";
import {
  mapCountSettings,
  OPTIONAL_FAILURE_KINDS,
  type OptionalFailureKind,
} from "@/lib/analytics/failure-kinds";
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
      countExternal: true,
      countSystem: true,
      countProvider: true,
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
      countExternal: null,
      countSystem: null,
      countProvider: null,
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
      countExternal: true,
      countSystem: true,
      countProvider: true,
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
let putReplies: (() => Promise<Loaded | Response>)[];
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
        const answer = reply ? await reply() : followingView();
        return answer instanceof Response ? answer : respond(answer);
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

/** A save that lands only when the test says so. */
function heldSave(answer: () => Loaded | Response = followingView): () => void {
  let land: (() => void) | undefined;
  putReplies.push(
    () =>
      new Promise<Loaded | Response>((resolve) => {
        land = () => resolve(answer());
      })
  );
  return () => land?.();
}

async function landSave(land: () => void): Promise<void> {
  await act(async () => {
    land();
    await Promise.resolve();
  });
  await flush();
}

function openEmail(): void {
  const edit = [...container.querySelectorAll("button")].find((b) =>
    b.getAttribute("aria-label")?.startsWith("Edit Email")
  );
  if (!edit) {
    throw new Error("no Edit Email");
  }
  act(() => edit.click());
}

/** Bo's box in the email card's list. */
function boBox(): HTMLButtonElement {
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
}

function orgMethod(action: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((b) => {
    const name = b.getAttribute("aria-label") ?? "";
    return name.startsWith(`${action} `) && name.includes("#org-1");
  });
  if (!found) {
    throw new Error(`no ${action} button`);
  }
  return found;
}

const messages = (): string[] => toasts.map((t) => t.message);
const OWN_PEOPLE = "Email: this workflow's own people";
const ORG_PEOPLE = "Email: the org's people. Org changes reach it.";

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
    const land = heldSave();
    await render();
    const undo = await useOrgRules();
    await autosave();
    expect(puts).toHaveLength(1);
    // Undo is pressed while the drop's request is out; it lands after.
    await undo();
    expect(puts).toHaveLength(1);
    await landSave(land);
    await autosave();
    expect(puts).toHaveLength(2);
    expect(puts[1]?.channels).toEqual(RESTORED);
  });

  it("keeps the saved rows when it comes before the drop was saved", async () => {
    await render();
    const undo = await useOrgRules();
    // Pressing the toast's Undo takes focus out of the panel.
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    await undo();
    expect(document.activeElement?.getAttribute("data-testid")).toBe(
      "wf-follows-org"
    );
    await autosave();
    expect(puts).toHaveLength(0);
    expect(container.textContent).toContain(OWN_PEOPLE);
  });

  it("keeps the saved rows, and clears the error, after the drop's save failed", async () => {
    putReplies.push(async () =>
      Response.json(
        { error: "KeeperHub had a problem saving." },
        { status: 500 }
      )
    );
    await render();
    const undo = await useOrgRules();
    await autosave();
    expect(container.textContent).toContain("KeeperHub had a problem saving.");
    await undo();
    await autosave();
    expect(puts).toHaveLength(1);
    expect(container.textContent).toContain(OWN_PEOPLE);
    expect(container.textContent).not.toContain(
      "KeeperHub had a problem saving."
    );
  });

  it("says it did nothing once the panel is gone", async () => {
    await render();
    const undo = await useOrgRules();
    act(() => root.unmount());
    root = createRoot(container);
    await flush();
    await undo();
    expect(messages()).toContain(
      "Not undone: the Alerts section was closed. Open it again to change who gets alerts."
    );
  });

  it("says it did nothing when the workflow left the custom rules meanwhile", async () => {
    const onOrg = followingView();
    putReplies.push(async () => ({
      ...onOrg,
      override: { ...onOrg.override, threshold: null },
      effective: { ...onOrg.effective, source: "org" },
    }));
    await render();
    const undo = await useOrgRules();
    await autosave();
    await undo();
    await autosave();
    expect(puts).toHaveLength(1);
    expect(messages()).toContain(
      "Not undone: this workflow is on the org rules now. Pick Custom rules and add them again."
    );
  });

  it("keeps a stale-version refusal, so the panel still offers a reload", async () => {
    putReplies.push(async () =>
      Response.json({ error: "Someone else saved first." }, { status: 409 })
    );
    await render();
    const undo = await useOrgRules();
    await autosave();
    await undo();
    expect(button("Reload")).toBeTruthy();
  });

  it("keeps a stale-version refusal that lands while the Undo waits for the save", async () => {
    const land = heldSave(() =>
      Response.json({ error: "Someone else saved first." }, { status: 409 })
    );
    await render();
    const undo = await useOrgRules();
    await autosave();
    // Undo while the drop's save is in flight; its 409 lands after.
    await undo();
    await landSave(land);
    expect(button("Reload")).toBeTruthy();
    expect(puts).toHaveLength(1);
  });

  it("saves a restored stopped method live once its Test passes", async () => {
    await render();
    const undo = await useOrgRules();
    await autosave();
    await undo();
    const row = (name: string): HTMLButtonElement | undefined =>
      [...container.querySelectorAll("button")].find((b) => {
        const label = b.getAttribute("aria-label") ?? "";
        return label.startsWith(`${name} `) && label.includes("#own-dead");
      });
    act(() => row("Fix")?.click());
    const test = row("Test");
    if (!test) {
      throw new Error("no Test button");
    }
    act(() => test.click());
    await flush();
    await autosave();
    const sent = puts
      .at(-1)
      ?.channels.find((c) => c.destination === "#own-dead");
    expect(sent).toBeDefined();
    expect(sent).not.toHaveProperty("stoppedReason");
  });

  it("is refused after a reload, even when the reloaded rules follow the org", async () => {
    putReplies.push(async () =>
      Response.json({ error: "Someone else saved first." }, { status: 409 })
    );
    await render();
    const undo = await useOrgRules();
    await autosave();
    getView = () => followingView();
    act(() => button("Reload").click());
    await flush();
    await undo();
    expect(messages()).toContain("Not undone: the alert rules changed since.");
  });

  it("leaves focus in a field the user moved to while it waited", async () => {
    const land = heldSave();
    await render();
    const undo = await useOrgRules();
    await autosave();
    await undo();
    const field = container.querySelector<HTMLInputElement>("input");
    act(() => field?.focus());
    await landSave(land);
    expect(document.activeElement).toBe(field);
  });

  it("checks a restored stopped method that is sent somewhere else", async () => {
    await render();
    const undo = await useOrgRules();
    await autosave();
    await undo();
    const dead = [...container.querySelectorAll("li")].find(
      (li) =>
        li.textContent?.includes("#own-dead") &&
        li.querySelectorAll("li").length === 0
    );
    expect(dead?.textContent).toContain("Put back as stopped.");
    const fix = [...(dead?.querySelectorAll("button") ?? [])].find((b) =>
      b.getAttribute("aria-label")?.startsWith("Fix ")
    );
    act(() => fix?.click());
    const input = [
      ...container.querySelectorAll<HTMLInputElement>("input"),
    ].find((i) => i.value === "#own-dead");
    if (!input) {
      throw new Error("no destination input");
    }
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )?.set;
    act(() => {
      setValue?.call(input, "#own-fixed");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await autosave();
    const sent = puts
      .at(-1)
      ?.channels.find((c) => c.destination === "#own-fixed");
    expect(sent).toBeDefined();
    expect(sent).not.toHaveProperty("stoppedReason");
  });

  it("says it did nothing after another edit, even one made while it waited", async () => {
    const land = heldSave();
    await render();
    const undo = await useOrgRules();
    await autosave();
    await undo();
    openEmail();
    act(() => boBox().click());
    await landSave(land);
    expect(messages()).toContain("Not undone: the alert rules changed since.");
    expect(container.textContent).toContain(OWN_PEOPLE);
  });

  it("says it did nothing on another workflow", async () => {
    await render();
    const undo = await useOrgRules();
    act(() => {
      root.render(
        <WorkflowFailureAlerts triggerType="schedule" workflowId="wf-2" />
      );
    });
    await flush();
    await undo();
    expect(messages()).toContain("Not undone: that was on another workflow.");
  });
});

/** On custom rules with only its own people and methods: the link goes back to the org rules. */
function onlyOwnPeopleAndMethods(): void {
  const own = ownView();
  getView = () => ({ ...own, override: { ...own.override, threshold: null } });
}

/** The answer to a save that put the workflow back on the org rules. */
function orgRulesView(): Loaded {
  const onOrg = followingView();
  return {
    ...onOrg,
    override: { ...onOrg.override, threshold: null },
    effective: { ...onOrg.effective, source: "org" },
  };
}

/** The answer to the Undo: its own people and methods again. */
function ownAgainView(): Loaded {
  const own = ownView({ version: 3 });
  return { ...own, override: { ...own.override, threshold: null } };
}

/** Opens a rules tab (the tabs switch on a press, not on focus). */
function showTab(name: "org" | "custom"): void {
  const trigger = container.querySelector<HTMLElement>(
    `[data-testid=failure-alerts-tab-${name}]`
  );
  act(() => {
    trigger?.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0 })
    );
  });
}

const SWITCHED =
  "Back on the org rules: nothing else on this workflow was its own";

/** Presses the link with nothing else its own; gives the toast's Undo. */
async function switchToOrgRules(): Promise<() => Promise<void>> {
  putReplies.push(async () => orgRulesView());
  act(() => button("Use the org's people and methods").click());
  await flush();
  return undoOf(SWITCHED);
}

/** Removes the workflow's two saved methods in the editor. */
function removeOwnMethods(): void {
  for (const target of ["#own-dead", "#own-live"]) {
    const find = (action: string): HTMLButtonElement | undefined =>
      [...container.querySelectorAll("button")].find((b) => {
        const name = b.getAttribute("aria-label") ?? "";
        return name.startsWith(`${action} `) && name.includes(target);
      });
    act(() => (find("Fix") ?? find("Edit"))?.click());
    const remove = find("Remove");
    if (!remove) {
      throw new Error(`no Remove for ${target}`);
    }
    act(() => remove.click());
  }
}

/** The Undo of the newest toast with this message. */
function undoOf(message: string): () => Promise<void> {
  const shown = toasts.findLast((t) => t.message === message);
  const undo = (shown?.options as ToastOptions | undefined)?.action;
  if (!undo) {
    throw new Error(`no Undo on ${message}`);
  }
  return async () => {
    act(() => undo.onClick());
    await flush();
  };
}

describe("Undo of the switch to the org rules", () => {
  it("saves the own people and methods back, the stopped method stopped", async () => {
    onlyOwnPeopleAndMethods();
    await render();
    const undo = await switchToOrgRules();
    expect(puts).toHaveLength(1);
    expect(puts[0]).not.toHaveProperty("customChannels");
    expect(puts[0]).toMatchObject({
      countExternal: null,
      countSystem: null,
      countProvider: null,
    });
    expect(document.activeElement?.getAttribute("data-testid")).toBe(
      "failure-alerts-tab-org"
    );
    putReplies.push(async () => ownAgainView());
    await undo();
    expect(puts).toHaveLength(2);
    expect(puts[1]?.recipientUserIds).toEqual(["u1"]);
    expect(puts[1]?.customChannels).toBe(true);
    expect(puts[1]?.channels).toEqual(RESTORED);
    expect(puts[1]).toMatchObject({
      countExternal: null,
      countSystem: null,
      countProvider: null,
    });
    expect(messages().slice(-2)).toEqual([
      "Putting them back...",
      "This workflow's own people and methods are back",
    ]);
    expect(container.textContent).toContain(OWN_PEOPLE);
  });

  it("leaves out a method that was not finished", async () => {
    onlyOwnPeopleAndMethods();
    await render();
    act(() => button("Add a method").click());
    const undo = await switchToOrgRules();
    putReplies.push(async () => ownAgainView());
    await undo();
    expect(puts).toHaveLength(2);
    expect(puts[1]?.channels).toEqual(RESTORED);
    expect(messages().at(-1)).toBe(
      "This workflow's own people and methods are back. The unfinished method was not saved."
    );
  });

  it("keeps the org's methods when none of its own was finished", async () => {
    onlyOwnPeopleAndMethods();
    await render();
    removeOwnMethods();
    act(() => button("Add a method").click());
    act(() => button("Add a method").click());
    const undo = await switchToOrgRules();
    putReplies.push(async () => ownAgainView());
    await undo();
    expect(puts).toHaveLength(2);
    expect(puts[1]?.recipientUserIds).toEqual(["u1"]);
    expect(puts[1]?.customChannels).toBe(false);
    expect(messages().at(-1)).toBe(
      "This workflow's own people are back, with the org's methods. The 2 unfinished methods were not saved."
    );
  });

  it("puts back an own list left empty on purpose", async () => {
    onlyOwnPeopleAndMethods();
    await render();
    removeOwnMethods();
    const undo = await switchToOrgRules();
    putReplies.push(async () => ownAgainView());
    await undo();
    expect(puts).toHaveLength(2);
    expect(puts[1]?.recipientUserIds).toEqual(["u1"]);
    expect(puts[1]?.customChannels).toBe(true);
    expect(puts[1]?.channels).toEqual([]);
    expect(messages().at(-1)).toBe(
      "This workflow's own people are back, with no chat or PagerDuty methods"
    );
  });

  it("puts back an empty own list when the people follow the org", async () => {
    const own = ownView();
    getView = () => ({
      ...own,
      override: { ...own.override, threshold: null, recipientUserIds: null },
    });
    await render();
    removeOwnMethods();
    const undo = await switchToOrgRules();
    putReplies.push(async () => ownAgainView());
    await undo();
    expect(puts).toHaveLength(2);
    expect(puts[1]?.recipientUserIds).toBeNull();
    expect(puts[1]?.customChannels).toBe(true);
    expect(puts[1]?.channels).toEqual([]);
    expect(messages().at(-1)).toBe(
      "This workflow is back to no chat or PagerDuty methods"
    );
  });

  it("does nothing when its only own thing was an unfinished method", async () => {
    const own = ownView();
    getView = () => ({
      ...own,
      override: { ...own.override, threshold: null, recipientUserIds: null },
    });
    await render();
    removeOwnMethods();
    act(() => button("Add a method").click());
    const undo = await switchToOrgRules();
    await undo();
    expect(puts).toHaveLength(1);
    expect(messages().at(-1)).toBe(
      "Not undone: its only method of its own was not finished, so it was not saved."
    );
  });

  it("offers the Undo again when its save fails", async () => {
    onlyOwnPeopleAndMethods();
    await render();
    const undo = await switchToOrgRules();
    putReplies.push(async () =>
      Response.json(
        { error: "KeeperHub had a problem saving." },
        { status: 500 }
      )
    );
    await undo();
    expect(puts).toHaveLength(2);
    putReplies.push(async () => ownAgainView());
    const retry = toasts.at(-1);
    expect(retry?.message).toBe("Not undone: it was not saved.");
    expect(retry?.options).toMatchObject({
      description: "KeeperHub had a problem saving.",
      duration: 30_000,
      action: { label: "Try again" },
    });
    await undoOf("Not undone: it was not saved.")();
    expect(puts).toHaveLength(3);
    expect(puts[2]?.channels).toEqual(RESTORED);
    expect(messages().at(-1)).toBe(
      "This workflow's own people and methods are back"
    );
  });

  it("shows the reason, with no retry, when the save is refused", async () => {
    onlyOwnPeopleAndMethods();
    await render();
    const undo = await switchToOrgRules();
    putReplies.push(async () =>
      Response.json({ error: "Someone else saved first." }, { status: 409 })
    );
    await undo();
    const shown = toasts.at(-1);
    expect(shown?.message).toBe("Not undone: it was not saved.");
    expect(shown?.options).toMatchObject({
      description: "Someone else saved first.",
    });
    expect(
      (shown?.options as ToastOptions | undefined)?.action
    ).toBeUndefined();
  });

  it("says it did nothing once the panel is gone", async () => {
    onlyOwnPeopleAndMethods();
    await render();
    const undo = await switchToOrgRules();
    act(() => root.unmount());
    root = createRoot(container);
    await flush();
    await undo();
    expect(puts).toHaveLength(1);
    expect(messages().at(-1)).toBe(
      "Not undone: the Alerts section was closed. Open it again to change who gets alerts."
    );
  });

  it("waits for a switch to custom rules already on its way, then does nothing", async () => {
    onlyOwnPeopleAndMethods();
    await render();
    const undo = await switchToOrgRules();
    const land = heldSave(ownAgainView);
    showTab("custom");
    act(() => button("Use custom rules").click());
    await flush();
    await undo();
    expect(puts).toHaveLength(2);
    await landSave(land);
    expect(puts).toHaveLength(2);
    expect(messages().at(-1)).toBe(
      "Not undone: the alert rules changed since."
    );
  });

  it("keeps focus on a control the user moved to while it saved", async () => {
    onlyOwnPeopleAndMethods();
    await render();
    const land = heldSave(orgRulesView);
    act(() => button("Use the org's people and methods").click());
    await flush();
    const custom = container.querySelector<HTMLElement>(
      "[data-testid=failure-alerts-tab-custom]"
    );
    act(() => custom?.focus());
    await landSave(land);
    expect(messages()).toContain(SWITCHED);
    expect(document.activeElement).toBe(custom);
  });

  it("says what was not changed when the switch is not saved", async () => {
    onlyOwnPeopleAndMethods();
    putReplies.push(async () =>
      Response.json(
        { error: "KeeperHub had a problem saving." },
        { status: 500 }
      )
    );
    await render();
    act(() => button("Use the org's people and methods").click());
    await flush();
    expect(messages().at(-1)).toBe(
      "Still using this workflow's own people and methods: the change was not saved."
    );
  });
});

describe("a copy of a stopped org method", () => {
  it("says it is saved stopped while an edit keeps it unsaved", async () => {
    const own = ownView();
    const dead = {
      stoppedAt: "2026-12-02T00:00:00.000Z",
      stoppedReason: "Slack said: channel_not_found",
    };
    getView = () => ({
      ...own,
      org: {
        ...own.org,
        channels: [channel("org-dead", dead), channel("org-1")],
      },
      override: { ...own.override, customChannels: false, channels: [] },
    });
    await render();
    act(() => orgMethod("Edit").click());
    act(() => orgMethod("Remove").click());
    // Its list is saved as the workflow's own while another edit is made.
    const land = heldSave(() => {
      const shown = getView();
      return {
        ...shown,
        version: 2,
        override: {
          ...shown.override,
          customChannels: true,
          channels: [
            channel("own-copy", { ...dead, destination: "#org-dead" }),
          ],
        },
      };
    });
    await autosave();
    openEmail();
    act(() => boBox().click());
    await landSave(land);
    expect(container.textContent).toContain(
      "Copied stopped from the org's methods. Test it after it is saved to turn it back on."
    );
    expect(container.textContent).not.toContain("Put back as stopped");
  });
});

describe("the Use org rules button", () => {
  it("says it is back on the org rules, with no Undo", async () => {
    await render();
    showTab("org");
    act(() => button("Use org rules").click());
    await flush();
    expect(puts).toHaveLength(1);
    // Left out, the server would keep the workflow's own kinds.
    expect(puts[0]).toMatchObject({
      countExternal: null,
      countSystem: null,
      countProvider: null,
    });
    const shown = toasts.find((t) => t.message === "Back on the org rules");
    expect(shown).toBeDefined();
    expect(
      (shown?.options as ToastOptions | undefined)?.action
    ).toBeUndefined();
  });
});

describe("before the drop is saved", () => {
  it("shows the org's methods with their health, not as unsaved", async () => {
    await render();
    await useOrgRules();
    expect(container.textContent).not.toContain("Not saved");
  });

  it("keeps the org's methods after a Test result", async () => {
    await render();
    await useOrgRules();
    act(() => orgMethod("Edit").click());
    act(() => orgMethod("Test").click());
    await flush();
    expect(container.textContent).toContain(
      "Methods: the org's. Org changes reach them."
    );
  });

  it("keeps the org's people after a person is unticked and ticked again", async () => {
    await render();
    await useOrgRules();
    openEmail();
    act(() => boBox().click());
    expect(container.textContent).toContain(OWN_PEOPLE);
    act(() => boBox().click());
    expect(container.textContent).toContain(ORG_PEOPLE);
  });
});

describe("the follow choice", () => {
  it("ends with a reload of the stored rules", async () => {
    putReplies.push(async () =>
      Response.json({ error: "Someone else saved first." }, { status: 409 })
    );
    await render();
    await useOrgRules();
    await autosave();
    act(() => button("Reload").click());
    await flush();
    openEmail();
    act(() => boBox().click());
    expect(container.textContent).toContain(OWN_PEOPLE);
  });

  it("ends once an edit made after it is saved, even while another edit waits", async () => {
    const own = ownView();
    const land = heldSave(() => ({
      ...followingView(),
      override: { ...followingView().override, recipientUserIds: ["u1"] },
    }));
    getView = () => ({
      ...own,
      override: { ...own.override, recipientUserIds: null },
    });
    await render();
    await useOrgRules();
    openEmail();
    act(() => boBox().click());
    await autosave();
    expect(puts[0]?.recipientUserIds).toEqual(["u1"]);
    // Another edit while that save is out keeps the drafts on screen.
    act(() => orgMethod("Edit").click());
    act(() => orgMethod("Remove").click());
    await landSave(land);
    act(() => boBox().click());
    expect(container.textContent).toContain(OWN_PEOPLE);
  });

  it("is not ended by an earlier save that lands after the press", async () => {
    const land = heldSave(() => ({ ...ownView(), version: 2 }));
    await render();
    openEmail();
    act(() => boBox().click());
    await autosave();
    expect(puts).toHaveLength(1);
    await useOrgRules();
    await landSave(land);
    expect(container.textContent).toContain(
      "Methods: the org's. Org changes reach them."
    );
    expect(container.textContent).not.toContain("Not saved");
  });

  it("is over after Undo: an own list stays its own when it matches the org's", async () => {
    await render();
    const undo = await useOrgRules();
    await undo();
    openEmail();
    const box = boBox();
    expect(box.getAttribute("aria-checked")).toBe("false");
    act(() => box.click());
    expect(box.getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain(OWN_PEOPLE);
  });
});

describe("refreshing the methods' status", () => {
  it("updates the nobody-reachable banner", async () => {
    await render();
    getView = () => ({
      ...ownView(),
      org: { ...ownView().org, unreachable: true },
      effective: { ...ownView().effective, unreachable: true },
    });
    const own = [...container.querySelectorAll("button")].find((b) => {
      const name = b.getAttribute("aria-label") ?? "";
      return name.startsWith("Edit ") && name.includes("#own-live");
    });
    act(() => own?.click());
    const test = [...container.querySelectorAll("button")].find((b) => {
      const name = b.getAttribute("aria-label") ?? "";
      return name.startsWith("Test ") && name.includes("#own-live");
    });
    if (!test) {
      throw new Error("no Test button");
    }
    act(() => test.click());
    await flush();
    expect(container.textContent).toContain(
      "Nobody can get this workflow's alerts right now."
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
      "Change who gets them in Custom rules, or fix it in Alerts."
    );
  });

  it("asks others to get an owner or admin to fix it", async () => {
    getView = () => unreachable(false);
    await render();
    expect(container.textContent).toContain(
      "Nobody can get this workflow's alerts right now. Ask an owner or admin to fix it."
    );
    expect(container.textContent).not.toContain("Custom rules,");
  });
});

describe("which failed runs count: the workflow's own choice or the org's", () => {
  const box = (kind: OptionalFailureKind): HTMLButtonElement => {
    const found = container.querySelector<HTMLButtonElement>(
      `#wf-failure-alerts-count-${kind}`
    );
    if (!found) {
      throw new Error(`no ${kind} checkbox`);
    }
    return found;
  };
  const followText = (): string =>
    container.querySelector('[data-testid="wf-kinds-follow"]')?.textContent ??
    "";
  /** The saved answer echoes the kinds it was sent. */
  const echoKinds = (): void => {
    putReplies.push(async () => {
      const sent = puts.at(-1) as unknown as Record<string, boolean | null>;
      const own = ownView();
      return {
        ...own,
        version: own.version + puts.length,
        override: {
          ...own.override,
          countExternal: sent.countExternal,
          countSystem: sent.countSystem,
          countProvider: sent.countProvider,
        },
      };
    });
  };
  const lastKinds = (): unknown => {
    const body = puts.at(-1) as unknown as Record<string, unknown>;
    return {
      countExternal: body.countExternal,
      countSystem: body.countSystem,
      countProvider: body.countProvider,
    };
  };

  it("unchecking a kind saves the workflow's own choice; checking it back before the save follows the org again", async () => {
    await render();
    expect(followText()).toContain("The org's choice");
    act(() => box("system").click());
    expect(box("system").getAttribute("aria-checked")).toBe("false");
    expect(followText()).toContain("This workflow's own choice");
    act(() => box("system").click());
    expect(followText()).toContain("The org's choice");
    await autosave();
    // Back where it started: nothing to save.
    expect(puts).toHaveLength(0);
  });

  it("an own choice saves both kinds; once saved, matching the org keeps it its own until Use the org's choice", async () => {
    await render();
    echoKinds();
    act(() => box("system").click());
    await autosave();
    expect(lastKinds()).toEqual({
      countExternal: true,
      countSystem: false,
      countProvider: true,
    });
    // Saved as its own: checking System again matches the org but stays its own.
    echoKinds();
    act(() => box("system").click());
    await autosave();
    expect(lastKinds()).toEqual({
      countExternal: true,
      countSystem: true,
      countProvider: true,
    });
    expect(followText()).toContain("This workflow's own choice");
    echoKinds();
    act(() => button("Use the org's choice").click());
    await autosave();
    expect(lastKinds()).toEqual({
      countExternal: null,
      countSystem: null,
      countProvider: null,
    });
    expect(followText()).toContain("The org's choice");
  });

  it.each(OPTIONAL_FAILURE_KINDS.map((kind) => [kind.label, kind] as const))(
    "unchecking %s saves it as the workflow's own",
    async (_, kind) => {
      await render();
      echoKinds();
      act(() => box(kind.key).click());
      await autosave();
      expect(lastKinds()).toEqual(
        mapCountSettings((setting) => setting !== kind.setting)
      );
    }
  );

  it("names the kinds that still follow the org when a save set only some", async () => {
    getView = () => {
      const own = ownView();
      return {
        ...own,
        override: {
          ...own.override,
          countExternal: null,
          countSystem: null,
          countProvider: false,
        },
      };
    };
    await render();
    expect(followText()).toContain(
      "This workflow's own choice for Provider. External and System follow the org's choice, so org changes reach them."
    );
    expect(followText()).not.toContain("Org changes do not reach it");
  });

  it("says the one kind that follows the org in the singular, and when the rest match the org", async () => {
    getView = () => {
      const own = ownView();
      return {
        ...own,
        override: {
          ...own.override,
          countExternal: true,
          countSystem: true,
          countProvider: null,
        },
      };
    };
    await render();
    expect(followText()).toContain(
      "This workflow's own choice for External and System, the same as the org's today. Provider follows the org's choice, so org changes reach it."
    );
  });

  it("while it follows the org, the boxes show the org's choice", async () => {
    getView = () => {
      const own = ownView();
      return { ...own, org: { ...own.org, countSystem: false } };
    };
    await render();
    expect(box("system").getAttribute("aria-checked")).toBe("false");
    expect(box("external").getAttribute("aria-checked")).toBe("true");
    expect(followText()).toContain("The org's choice");
  });

  it("names each box by its kind alone, with the hint as its description", async () => {
    await render();
    const system = box("system");
    const name = document.getElementById(
      system.getAttribute("aria-labelledby") ?? ""
    );
    expect(name?.textContent).toBe("System");
    const hint = document.getElementById(
      system.getAttribute("aria-describedby") ?? ""
    );
    expect(hint?.textContent).toBe("KeeperHub's side");
  });
});

describe("an own choice that matches the org's", () => {
  it.each([
    [
      "System",
      { countExternal: true, countSystem: false, countProvider: true },
    ],
    [
      "External",
      { countExternal: false, countSystem: true, countProvider: true },
    ],
    [
      "Provider",
      { countExternal: true, countSystem: true, countProvider: false },
    ],
  ])(
    "does not say the same as the org's when only %s differs",
    async (_, kinds) => {
      getView = () => {
        const own = ownView();
        return { ...own, override: { ...own.override, ...kinds } };
      };
      await render();
      const follow =
        container.querySelector('[data-testid="wf-kinds-follow"]')
          ?.textContent ?? "";
      expect(follow).toContain("This workflow's own choice.");
      expect(follow).not.toContain("the same as the org's");
    }
  );

  it("says it is the same as the org's today, and Use the org's choice keeps focus on the boxes", async () => {
    getView = () => {
      const own = ownView();
      return {
        ...own,
        override: {
          ...own.override,
          countExternal: true,
          countSystem: true,
          countProvider: true,
        },
      };
    };
    await render();
    const follow =
      container.querySelector('[data-testid="wf-kinds-follow"]')?.textContent ??
      "";
    expect(follow).toContain(
      "This workflow's own choice, the same as the org's today."
    );
    const reset = button("Use the org's choice");
    reset.focus();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    act(() => reset.click());
    expect(document.activeElement?.id).toBe("wf-failure-alerts-count-external");
  });
});
