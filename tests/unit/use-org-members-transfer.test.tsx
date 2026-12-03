// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { listMembers, reload, refreshAll, refetchOrganizations, toastSuccess } =
  vi.hoisted(() => ({
    listMembers: vi.fn(),
    reload: vi.fn(async () => undefined),
    refreshAll: vi.fn(),
    refetchOrganizations: vi.fn(),
    toastSuccess: vi.fn(),
  }));

vi.mock("sonner", () => ({
  toast: { success: toastSuccess, error: vi.fn() },
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: {
    organization: {
      listMembers,
      listInvitations: vi.fn(async () => ({ data: [] })),
    },
  },
}));
vi.mock("@/lib/hooks/use-organization", () => ({
  useOrganizations: () => ({ reload }),
}));
vi.mock("@/lib/refetch-organizations", () => ({ refetchOrganizations }));
vi.mock("@/components/settings/hub/settings-context", () => ({
  useSettingsContext: () => ({
    organizationId: "org_1",
    isAdmin: true,
    revision: 0,
    refreshAll,
  }),
}));

import {
  type OrgMember,
  type OrgMembersState,
  useOrgMembers,
} from "@/components/settings/hub/hooks/use-org-members";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SAM: OrgMember = {
  id: "m_admin",
  userId: "u_admin",
  role: "admin",
  createdAt: new Date("2026-01-01"),
  user: { name: "Sam Lee", email: "sam@example.com" },
};

let state: OrgMembersState;
let root: Root;
let container: HTMLDivElement;

function Harness(): null {
  state = useOrgMembers();
  return null;
}

function membersWith(role: string): { data: OrgMember[] } {
  return { data: [{ ...SAM, role }] };
}

beforeEach(async () => {
  vi.clearAllMocks();
  listMembers.mockResolvedValue(membersWith("admin"));
  container = document.createElement("div");
  root = createRoot(container);
  await act(async () => {
    root.render(<Harness />);
  });
});

afterEach(() => {
  act(() => root.unmount());
});

describe("useOrgMembers afterTransfer", () => {
  it("confirms a transfer and reloads the roles everywhere", async () => {
    await act(() => state.afterTransfer(SAM, true));

    expect(toastSuccess).toHaveBeenCalledWith(
      "Sam Lee is now the Owner. You are an Admin."
    );
    expect(refetchOrganizations).toHaveBeenCalled();
    expect(reload).toHaveBeenCalled();
    expect(refreshAll).toHaveBeenCalled();
  });

  it("confirms a transfer whose answer was lost once the list shows it", async () => {
    listMembers.mockResolvedValue(membersWith("owner"));

    await act(() => state.afterTransfer(SAM, false));

    expect(toastSuccess).toHaveBeenCalledWith(
      "Sam Lee is now the Owner. You are an Admin."
    );
    expect(reload).toHaveBeenCalled();
  });

  it("says nothing when the transfer did not happen, and still reloads", async () => {
    await act(() => state.afterTransfer(SAM, false));

    expect(toastSuccess).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalled();
    expect(refreshAll).toHaveBeenCalled();
  });

  it("still reloads when the member list cannot be read", async () => {
    listMembers.mockRejectedValue(new Error("offline"));

    await act(() => state.afterTransfer(SAM, false));

    expect(toastSuccess).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalled();
  });
});
