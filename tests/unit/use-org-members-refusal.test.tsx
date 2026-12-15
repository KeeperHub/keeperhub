// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  updateMemberRole: vi.fn(),
  removeMember: vi.fn(),
  refetchOrganizations: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/refetch-organizations", () => ({
  refetchOrganizations: mocks.refetchOrganizations,
}));
vi.mock("@/components/settings/hub/settings-context", () => ({
  useSettingsContext: () => ({
    organizationId: "org-1",
    isAdmin: true,
    revision: 0,
  }),
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: {
    organization: {
      listMembers: vi.fn().mockResolvedValue({ data: { members: [] } }),
      listInvitations: vi.fn().mockResolvedValue({ data: [] }),
      updateMemberRole: mocks.updateMemberRole,
      removeMember: mocks.removeMember,
    },
  },
}));

import {
  type OrgMember,
  type OrgMembersState,
  useOrgMembers,
} from "@/components/settings/hub/hooks/use-org-members";

const sam: OrgMember = {
  id: "m-sam",
  userId: "sam",
  role: "admin",
  createdAt: new Date(),
  user: { name: "Sam", email: "sam@example.com" },
};
const REFUSED = {
  error: { code: "ORGANIZATION_MUST_KEEP_OWNER", message: "Owners changed" },
};

let container: HTMLDivElement;
let root: Root;
let state: OrgMembersState | undefined;

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Probe(): null {
  state = useOrgMembers();
  return null;
}

beforeEach(async () => {
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<Probe />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("settings members: a refused change", () => {
  it("reloads the organization after a refused role change, so our own role is current", async () => {
    mocks.updateMemberRole.mockResolvedValue(REFUSED);

    await act(() => state?.changeRole(sam, "member") ?? Promise.resolve());

    expect(mocks.refetchOrganizations).toHaveBeenCalledTimes(1);
  });

  it("reloads the organization after a refused removal", async () => {
    mocks.removeMember.mockResolvedValue(REFUSED);

    await act(() => state?.removeMember(sam) ?? Promise.resolve());

    expect(mocks.refetchOrganizations).toHaveBeenCalledTimes(1);
  });

  it("leaves it alone after a change or removal that went through", async () => {
    mocks.updateMemberRole.mockResolvedValue({ data: {} });
    mocks.removeMember.mockResolvedValue({ data: {} });

    await act(() => state?.changeRole(sam, "member") ?? Promise.resolve());
    await act(() => state?.removeMember(sam) ?? Promise.resolve());

    expect(mocks.refetchOrganizations).not.toHaveBeenCalled();
  });
});
