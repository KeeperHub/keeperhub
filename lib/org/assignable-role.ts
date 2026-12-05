import { APIError } from "better-auth/api";

/**
 * Roles a member can be given or invited with. The owner changes only by
 * transferring ownership, and a list such as "admin,owner" (which better-auth
 * would read as an owner) is never one role.
 */
const ASSIGNABLE_ROLES = new Set(["admin", "member", "viewer"]);

export function isAssignableRole(role: unknown): boolean {
  return typeof role === "string" && ASSIGNABLE_ROLES.has(role);
}

/** A stored role that includes owner, alone or in a list. */
export function includesOwner(role: string): boolean {
  return role.split(",").some((part) => part.trim() === "owner");
}

export const ROLE_CHOICE_MESSAGE =
  "Choose Admin, Member or Viewer. To make someone the owner, the owner transfers ownership from Settings > Organization > Users.";
/** Told to the invitee, who cannot change the role. */
export const INVITATION_ROLE_MESSAGE =
  "This invitation can no longer be accepted. Ask the organization for a new one.";
export const OWNER_ROLE_MESSAGE =
  "The owner's role changes only by transferring ownership from Settings > Organization > Users.";

/** A new member's role: one role, never a list. Owner is allowed: creating an organization adds its owner. */
export function assertAddableRole(role: string): void {
  if (role.includes(",")) {
    throw new APIError("BAD_REQUEST", { message: ROLE_CHOICE_MESSAGE });
  }
}

/** The owner's row never changes here, and nobody is made owner here. */
export function assertRoleChange(currentRole: string, newRole: unknown): void {
  if (includesOwner(currentRole)) {
    throw new APIError("FORBIDDEN", { message: OWNER_ROLE_MESSAGE });
  }
  if (!isAssignableRole(newRole)) {
    throw new APIError("BAD_REQUEST", { message: ROLE_CHOICE_MESSAGE });
  }
}

/** An invitation's role, when it is sent. */
export function assertInvitableRole(role: unknown): void {
  if (!isAssignableRole(role)) {
    throw new APIError("BAD_REQUEST", { message: ROLE_CHOICE_MESSAGE });
  }
}

/** An invitation's role when accepted (old ones could say "owner"). */
export function assertAcceptableRole(role: unknown): void {
  if (!isAssignableRole(role)) {
    throw new APIError("BAD_REQUEST", {
      message: INVITATION_ROLE_MESSAGE,
      code: "INVALID_INVITATION_ROLE",
    });
  }
}
