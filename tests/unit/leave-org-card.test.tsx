// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  leave: vi.fn(),
  deleted: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/components/settings/hub/hooks/use-leave-org", () => ({
  useLeaveOrg: () => ({
    working: false,
    leave: mocks.leave,
    deleted: mocks.deleted,
  }),
}));
vi.mock("@/components/organization/delete-organization-dialog", () => ({
  DeleteOrganizationDialog: ({
    open,
    organization,
    onDeleted,
  }: {
    open: boolean;
    organization: { id: string; name: string } | null;
    onDeleted: () => void;
  }) =>
    open ? (
      <button onClick={onDeleted} type="button">
        {`window for ${organization?.id}`}
      </button>
    ) : null,
}));

import { LeaveOrgCard } from "@/components/settings/hub/organization/leave-org-card";

let container: HTMLDivElement;
let root: Root;

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function render(isOwner: boolean, organizationId: string | null = "org-1") {
  act(() =>
    root.render(
      <LeaveOrgCard
        isOwner={isOwner}
        organizationId={organizationId}
        organizationName="Acme"
      />
    )
  );
}

function buttonNamed(
  name: string,
  scope: ParentNode = container
): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === name
  );
}

const transferLink = (): HTMLAnchorElement | null =>
  container.querySelector('[data-testid="leave-org-transfer-link"]');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.leave.mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("LeaveOrgCard", () => {
  it("tells the owner why they cannot leave and points to the Users page", () => {
    render(true);
    expect(container.textContent).toContain(
      "You are the Owner, so you cannot leave. If there is no Admin yet, make someone an Admin or invite one. Transfer ownership to an Admin (they accept by email), then leave."
    );
    const link = transferLink();
    expect(link?.getAttribute("href")).toBe(
      "/settings/org-1/users?highlight=members"
    );
    expect(link?.textContent).toContain("Transfer ownership");
    // No way to leave, and no successor picker.
    expect(buttonNamed("Leave")).toBeUndefined();
    expect(container.querySelector('[role="combobox"]')).toBeNull();
    expect(container.textContent).not.toContain("new owner");
  });

  it("opens the delete window for this organization, for the owner only", () => {
    render(true);
    expect(buttonNamed("window for org-1")).toBeUndefined();
    act(() => buttonNamed("Delete")?.click());
    act(() => buttonNamed("window for org-1")?.click());
    expect(mocks.deleted).toHaveBeenCalledOnce();

    render(true, null);
    expect(buttonNamed("Delete")?.disabled).toBe(true);
  });

  it("holds the owner's transfer button until the organization is known", () => {
    render(true, null);
    expect(transferLink()).toBeNull();
    expect(buttonNamed("Transfer ownership")?.disabled).toBe(true);
  });

  it("lets anyone else leave, with no body, and offers no transfer or delete", async () => {
    render(false);
    expect(transferLink()).toBeNull();
    expect(buttonNamed("Delete")).toBeUndefined();

    act(() => buttonNamed("Leave")?.click());
    const dialog = document.body.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain("Leave Acme?");
    expect(dialog?.querySelector('[role="combobox"]')).toBeNull();

    await act(async () => {
      buttonNamed("Leave", dialog as ParentNode)?.click();
      await Promise.resolve();
    });
    expect(mocks.leave).toHaveBeenCalledOnce();
    expect(mocks.leave).toHaveBeenCalledWith();
  });
});
