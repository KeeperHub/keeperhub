// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  leave: vi.fn(),
  onOpenChange: vi.fn(),
  role: "owner" as "owner" | "admin" | "member",
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
// jsdom cannot navigate, so the click stops at the link's own handler.
vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    onClick,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    onClick?: () => void;
  }) => (
    <a
      href={href}
      onClick={(event) => {
        onClick?.();
        event.preventDefault();
      }}
      {...rest}
    >
      {children}
    </a>
  ),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("@/components/organization/use-digest-deep-link", () => ({
  useDigestSettingsOpener: () => undefined,
}));
// The other tabs' sections are not under test.
vi.mock("@/components/organization/execution-digest-section", () => ({
  ExecutionDigestSection: () => null,
}));
vi.mock("@/components/organization/mfa-enforcement-section", () => ({
  MfaEnforcementSection: () => null,
}));
vi.mock("@/components/organization/spend-cap-section", () => ({
  SpendCapSection: () => null,
}));
vi.mock("@/components/organization/member-sessions-dialog", () => ({
  MemberSessionsDialog: () => null,
}));
vi.mock("@/lib/refetch-organizations", () => ({
  refetchOrganizations: vi.fn(),
}));
vi.mock("@/lib/api-client", () => ({
  ApiError: class extends Error {},
  api: {
    organization: {
      leave: mocks.leave,
      memberTwoFactorStatus: vi.fn().mockResolvedValue({ statuses: {} }),
      updateName: vi.fn(),
    },
  },
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: {
    useSession: () => ({ data: { user: { id: "me" } } }),
    organization: {
      listUserInvitations: vi.fn().mockResolvedValue({ data: [] }),
      listInvitations: vi.fn().mockResolvedValue({ data: [] }),
      listMembers: vi.fn(async () => ({
        data: {
          members: [
            {
              id: "m-me",
              userId: "me",
              role: mocks.role,
              user: { name: "Me", email: "me@example.com" },
            },
            {
              id: "m-sam",
              userId: "sam",
              role: mocks.role === "owner" ? "admin" : "owner",
              user: { name: "Sam", email: "sam@example.com" },
            },
          ],
        },
      })),
    },
  },
}));
vi.mock("@/lib/hooks/use-organization", () => ({
  useActiveMember: () => ({
    isOwner: mocks.role === "owner",
    isAdmin: mocks.role === "admin",
    role: mocks.role,
  }),
  useOrganization: () => ({
    organization: { id: "org-1", name: "Acme" },
    switchOrganization: vi.fn(),
  }),
  useOrganizations: () => ({
    organizations: [{ id: "org-1", name: "Acme", slug: "acme" }],
  }),
}));

import { ManageOrgsModal } from "@/components/organization/manage-orgs-modal";

let container: HTMLDivElement;
let root: Root;

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function buttonNamed(name: string): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === name
  );
}

async function openManagedOrg(): Promise<void> {
  await act(async () => {
    root.render(<ManageOrgsModal onOpenChange={mocks.onOpenChange} open />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    buttonNamed("Manage")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const transferLink = (): HTMLAnchorElement | null =>
  document.body.querySelector('[data-testid="manage-org-transfer-link"]');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.leave.mockResolvedValue({ success: true });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("ManageOrgsModal leave", () => {
  it("shows the owner why they cannot leave and links to the Users page", async () => {
    mocks.role = "owner";
    await openManagedOrg();

    expect(document.body.textContent).toContain(
      "You are the Owner, so you cannot leave."
    );
    const link = transferLink();
    expect(link?.getAttribute("href")).toBe(
      "/settings/org-1/users?highlight=members"
    );
    expect(buttonNamed("Leave Organization")).toBeUndefined();
    expect(buttonNamed("Delete Organization")).toBeDefined();
    expect(document.body.textContent).not.toContain("Assign new owner");

    // Going there closes the dialog.
    act(() => link?.click());
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("lets a non-owner leave with no successor in the call", async () => {
    mocks.role = "member";
    await openManagedOrg();

    expect(transferLink()).toBeNull();
    act(() => buttonNamed("Leave Organization")?.click());
    const dialog = document.body.querySelector('[role="alertdialog"]');
    const confirm = [...(dialog?.querySelectorAll("button") ?? [])].find(
      (b) => b.textContent?.trim() === "Leave Organization"
    );
    await act(async () => {
      confirm?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mocks.leave).toHaveBeenCalledWith("org-1");
  });
});
