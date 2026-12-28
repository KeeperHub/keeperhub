// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  leave: vi.fn(),
  listMembers: vi.fn(),
  removeMember: vi.fn(),
  updateMemberRole: vi.fn(),
  acceptInvitation: vi.fn(),
  setActive: vi.fn(),
  refetchList: vi.fn(),
  listUserInvitations: vi.fn(),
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
vi.mock("@/components/organization/execution-digest-section", () => ({
  ExecutionDigestSection: ({ onNavigate }: { onNavigate: () => void }) => (
    <button onClick={onNavigate} type="button">
      digest link
    </button>
  ),
}));
// The other tabs' sections are not under test.
vi.mock("@/components/organization/mfa-enforcement-section", () => ({
  MfaEnforcementSection: () => null,
}));
vi.mock("@/components/organization/spend-cap-section", () => ({
  SpendCapSection: () => null,
}));
vi.mock("@/components/organization/delete-organization-dialog", () => ({
  DeleteOrganizationDialog: ({
    open,
    organization,
    onDeleted,
  }: {
    open: boolean;
    organization: { id: string } | null;
    onDeleted: () => void;
  }) =>
    open ? (
      <button onClick={onDeleted} type="button">
        {`window for ${organization?.id}`}
      </button>
    ) : null,
}));
vi.mock("@/components/organization/member-sessions-dialog", () => ({
  MemberSessionsDialog: () => null,
}));
// Every tab's content at once: Radix tabs switch on pointer events jsdom lacks.
vi.mock("@/components/ui/tabs", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  );
  return {
    Tabs: Pass,
    TabsContent: Pass,
    TabsList: Pass,
    TabsTrigger: Pass,
  };
});
// A native select, so a role change can be driven in jsdom.
vi.mock("@/components/ui/select", () => ({
  Select: ({
    children,
    onValueChange,
    value,
  }: {
    children: React.ReactNode;
    onValueChange?: (value: string) => void;
    value?: string;
  }) => (
    <select
      data-testid="role-select"
      onChange={(event) => onValueChange?.(event.target.value)}
      value={value}
    >
      {children}
    </select>
  ),
  SelectContent: ({ children }: { children: React.ReactNode }) => children,
  SelectItem: ({ value, children }: { value: string; children: string }) => (
    <option value={value}>{children}</option>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
}));
const { acceptWalletInvite } = vi.hoisted(() => ({
  acceptWalletInvite: vi.fn(),
}));
vi.mock("@/lib/wallet/invite-accept-client", () => ({ acceptWalletInvite }));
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
      listUserInvitations: mocks.listUserInvitations,
      acceptInvitation: mocks.acceptInvitation,
      setActive: mocks.setActive,
      listInvitations: vi.fn().mockResolvedValue({ data: [] }),
      removeMember: mocks.removeMember,
      updateMemberRole: mocks.updateMemberRole,
      listMembers: mocks.listMembers.mockImplementation(async () => ({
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
  currentActiveOrgId: () => "org-1",
  useOrganizations: () => ({
    organizations: [{ id: "org-1", name: "Acme", slug: "acme" }],
    refetch: mocks.refetchList,
  }),
}));

import { toast } from "sonner";
import { ManageOrgsModal } from "@/components/organization/manage-orgs-modal";
import { refetchOrganizations } from "@/lib/refetch-organizations";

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
  mocks.listUserInvitations.mockResolvedValue({ data: [] });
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
    expect(document.body.textContent).not.toContain("Assign new owner");

    // Going there closes the dialog.
    act(() => link?.click());
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("opens the delete window for the owner, and drops the organization after", async () => {
    mocks.role = "owner";
    await openManagedOrg();
    act(() => buttonNamed("Delete Organization")?.click());
    await act(async () => {
      buttonNamed("window for org-1")?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(toast.success).toHaveBeenCalledWith("Deleted Acme");
    expect(refetchOrganizations).toHaveBeenCalled();
    expect(buttonNamed("Delete Organization")).toBeUndefined();
  });

  it("offers no delete to anyone else", async () => {
    mocks.role = "admin";
    await openManagedOrg();
    expect(buttonNamed("Delete Organization")).toBeUndefined();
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

  it("reloads the roles when leaving is refused", async () => {
    mocks.role = "member";
    mocks.leave.mockRejectedValue(new Error("refused"));
    await openManagedOrg();
    const loads = mocks.listMembers.mock.calls.length;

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
    expect(mocks.listMembers.mock.calls.length).toBeGreaterThan(loads);
    expect(refetchOrganizations).toHaveBeenCalled();
  });
});

it("closes when a link in the digest settings is followed", async () => {
  mocks.role = "owner";
  await openManagedOrg();
  act(() => buttonNamed("digest link")?.click());
  expect(mocks.onOpenChange).toHaveBeenCalledWith(false);
});

describe("ManageOrgsModal member changes", () => {
  it("reloads the members when a removal is refused, so the current roles show", async () => {
    mocks.role = "owner";
    mocks.removeMember.mockResolvedValue({
      error: { message: "Ownership of this organization just changed" },
    });
    await openManagedOrg();
    const loads = mocks.listMembers.mock.calls.length;

    act(() =>
      document.body
        .querySelector<HTMLButtonElement>(
          '[aria-label="Remove sam@example.com"]'
        )
        ?.click()
    );
    const dialog = document.body.querySelector('[role="alertdialog"]');
    const confirm = [...(dialog?.querySelectorAll("button") ?? [])].find(
      (b) => b.textContent?.trim() === "Confirm"
    );
    await act(async () => {
      confirm?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(mocks.removeMember).toHaveBeenCalledWith({
      memberIdOrEmail: "sam@example.com",
    });
    expect(mocks.listMembers.mock.calls.length).toBeGreaterThan(loads);
    // The active organization too, so our own role is current.
    expect(refetchOrganizations).toHaveBeenCalled();
  });

  it("reloads the members and our own role when a role change is refused", async () => {
    mocks.role = "owner";
    mocks.updateMemberRole.mockResolvedValue({
      error: { message: "Ownership of this organization just changed" },
    });
    await openManagedOrg();
    const loads = mocks.listMembers.mock.calls.length;
    const select = [
      ...document.body.querySelectorAll<HTMLSelectElement>(
        '[data-testid="role-select"]'
      ),
    ].find((el) => el.value === "admin");

    await act(async () => {
      if (select) {
        select.value = "member";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(mocks.updateMemberRole).toHaveBeenCalledWith({
      memberId: "m-sam",
      role: "member",
      organizationId: "org-1",
    });
    expect(mocks.listMembers.mock.calls.length).toBeGreaterThan(loads);
    expect(refetchOrganizations).toHaveBeenCalled();
  });
});

describe("ManageOrgsModal received invitations", () => {
  it("reloads the list when an accept is refused, so a cancelled invitation goes", async () => {
    mocks.role = "member";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ invitation: { organizationName: "Beta" } })
      )
    );
    mocks.listUserInvitations.mockResolvedValueOnce({
      data: [
        {
          id: "inv-9",
          organizationId: "org-2",
          email: "me@example.com",
          role: "member",
          status: "pending",
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
      ],
    });
    mocks.acceptInvitation.mockResolvedValue({
      error: { code: "NO_ACTIVE_OWNER", message: "No active Owner" },
    });
    try {
      await act(async () => {
        root.render(<ManageOrgsModal onOpenChange={mocks.onOpenChange} open />);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(buttonNamed("Accept")).toBeDefined();

      await act(async () => {
        buttonNamed("Accept")?.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(mocks.acceptInvitation).toHaveBeenCalledWith(
        expect.objectContaining({ invitationId: "inv-9" })
      );
      expect(buttonNamed("Accept")).toBeUndefined();
      expect(document.body.textContent).toContain("No invitations");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("ManageOrgsModal accepting an invitation", () => {
  it.each([
    ["stays on the page's organization", null, false],
    ["leaves the page alone when it cannot go back", { status: 500 }, true],
  ])("%s", async (_, error, behind) => {
    mocks.role = "member";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ invitation: { organizationName: "Beta" } })
      )
    );
    mocks.listUserInvitations.mockResolvedValueOnce({
      data: [
        {
          id: "inv-9",
          organizationId: "org-2",
          email: "me@example.com",
          role: "member",
          status: "pending",
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
      ],
    });
    mocks.acceptInvitation.mockResolvedValue({ data: {}, error: null });
    mocks.setActive.mockResolvedValue({ error });
    try {
      await act(async () => {
        root.render(<ManageOrgsModal onOpenChange={mocks.onOpenChange} open />);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      vi.mocked(refetchOrganizations).mockClear();
      mocks.refetchList.mockClear();
      await act(async () => {
        buttonNamed("Accept")?.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(mocks.setActive).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: "org-1" })
      );
      // This one also reloads the active organization.
      expect(vi.mocked(refetchOrganizations).mock.calls.length > 0).toBe(
        !behind
      );
      expect(mocks.refetchList.mock.calls.length > 0).toBe(behind);
      expect(buttonNamed("Accept")).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("ManageOrgsModal received wallet invitations", () => {
  it("reloads the list when a wallet accept is refused", async () => {
    mocks.role = "member";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ invitation: { organizationName: "Beta" } })
      )
    );
    mocks.listUserInvitations.mockResolvedValueOnce({
      data: [
        {
          id: "inv-w",
          organizationId: "org-2",
          email: "0xabc@wallet.keeperhub.com",
          role: "member",
          status: "pending",
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
      ],
    });
    acceptWalletInvite.mockRejectedValue(
      new Error("This invitation is no longer pending.")
    );
    try {
      await act(async () => {
        root.render(<ManageOrgsModal onOpenChange={mocks.onOpenChange} open />);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await act(async () => {
        buttonNamed("Accept")?.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(acceptWalletInvite).toHaveBeenCalledWith("inv-w");
      expect(buttonNamed("Accept")).toBeUndefined();
      expect(document.body.textContent).toContain("No invitations");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
