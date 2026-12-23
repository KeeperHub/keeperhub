// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { fetchMock, toast } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: ({ href, children, onClick }: React.ComponentProps<"a">) => (
    <a
      href={href}
      onClick={(e) => {
        e.preventDefault();
        onClick?.(e);
      }}
    >
      {children}
    </a>
  ),
}));
vi.mock("sonner", () => ({ toast }));

import { ActivityRow } from "@/components/activity/activity-row";
import { ExecutionDigestSection } from "@/components/organization/execution-digest-section";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DIGEST_REQUIRES_SUBSCRIBER_ERROR } from "@/lib/notifications/digest-messages";
import { AUDIT_ACTIONS } from "@/lib/security/audit-actions";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  }
);

const SETTINGS = {
  enabled: true,
  cadences: ["weekly"],
  subscriberUserIds: ["u_alex"],
  noRecipients: false,
  eligible: true,
  members: [
    {
      userId: "u_alex",
      role: "owner",
      email: "alex@example.com",
      name: "Alex Rivera",
      reachable: true,
    },
    {
      userId: "u_kim",
      role: "admin",
      email: "kim@example.com",
      name: "Kim Park",
      reachable: false,
    },
  ],
};
const NOBODY = {
  ...SETTINGS,
  enabled: false,
  subscriberUserIds: [],
  noRecipients: true,
};
const WARNING = "The people chosen for this digest cannot receive it";

let container: HTMLDivElement;
let root: Root;
const onNavigate = vi.fn();

const reply = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });
const text = (): string => container.textContent ?? "";
const saveButton = (): HTMLButtonElement =>
  [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.startsWith("Save")
  ) as HTMLButtonElement;
const click = (el: Element | null): Promise<void> =>
  act(async () => {
    (el as HTMLElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
const byId = (id: string): HTMLElement | null => document.getElementById(id);

async function open(settings: unknown): Promise<void> {
  fetchMock.mockResolvedValueOnce(reply(settings));
  await act(async () => {
    root.render(
      <TooltipProvider>
        <ExecutionDigestSection
          canManageBilling
          onNavigate={onNavigate}
          organizationId="org_1"
        />
      </TooltipProvider>
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("names people, and says who cannot get email instead of offering them", async () => {
  await open(SETTINGS);
  expect(byId("digest-sub-u_alex")?.getAttribute("aria-checked")).toBe("true");
  expect(byId("digest-sub-u_kim")).toBeNull();
  expect(text()).toContain("kim@example.com");
  expect(text()).toContain("cannot get email yet. They can add one in");
  await click(container.querySelector('a[href="/settings/security"]'));
  expect(onNavigate).toHaveBeenCalledOnce();
  expect(text()).not.toContain(WARNING);
});

it("cannot be saved on with nobody ticked, and says why", async () => {
  await open(SETTINGS);
  await click(byId("digest-sub-u_alex"));
  expect(text()).toContain(DIGEST_REQUIRES_SUBSCRIBER_ERROR);
  expect(saveButton().disabled).toBe(true);
  expect(saveButton().getAttribute("aria-describedby")).toBe(
    "digest-subscribers-error"
  );
});

it("lets a digest nobody can get be saved as off, which clears the message", async () => {
  await open(NOBODY);
  expect(container.querySelector('[role="status"]')?.textContent).toContain(
    WARNING
  );
  expect(saveButton().disabled).toBe(false);
  // Turned on with nobody chosen, it cannot be saved.
  await click(byId("digest-enabled"));
  expect(saveButton().disabled).toBe(true);
  await click(byId("digest-enabled"));

  fetchMock.mockResolvedValueOnce(
    reply({ enabled: false, cadences: ["weekly"], subscriberUserIds: [] })
  );
  await click(saveButton());
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
    enabled: false,
    cadences: ["weekly"],
    subscriberUserIds: [],
  });
  expect(text()).not.toContain(WARNING);
  expect(saveButton().disabled).toBe(true);
});

it("keeps the message and shows the reason when a save is refused", async () => {
  await open(NOBODY);
  fetchMock.mockResolvedValueOnce(reply({ error: "Pick someone" }, 400));
  await click(saveButton());
  expect(toast.error).toHaveBeenCalledWith("Pick someone");
  expect(text()).toContain(WARNING);
});

it("shows what was stored after a save", async () => {
  await open({ ...SETTINGS, enabled: false });
  await click(byId("digest-enabled"));
  fetchMock.mockResolvedValueOnce(
    reply({ enabled: true, cadences: ["daily"], subscriberUserIds: ["u_alex"] })
  );
  await click(saveButton());
  expect(byId("digest-cadence-daily")?.getAttribute("aria-checked")).toBe(
    "true"
  );
  expect(byId("digest-cadence-weekly")?.getAttribute("aria-checked")).toBe(
    "false"
  );
});

it("shows changed subscribers in Activity as a note, not as ids", () => {
  const event = {
    id: "e1",
    action: AUDIT_ACTIONS.orgDigestSettingsChanged,
    resourceType: "organization",
    resourceId: "org_1",
    createdAt: "2026-12-23T10:00:00.000Z",
    metadata: null,
    actor: null,
    diff: [
      { kind: "E", path: ["enabled"], lhs: true, rhs: false },
      { kind: "E", path: ["subscriberUserIds", 0], lhs: "u_1", rhs: "u_2" },
      {
        kind: "A",
        path: ["subscriberUserIds"],
        index: 1,
        item: { kind: "D", lhs: "u_3" },
      },
    ],
  } as unknown as React.ComponentProps<typeof ActivityRow>["event"];
  act(() =>
    root.render(
      <TooltipProvider>
        <ActivityRow event={event} />
      </TooltipProvider>
    )
  );
  expect(text()).toContain("Subscribers updated");
  expect(text()).not.toMatch(/u_[123]/);
});
