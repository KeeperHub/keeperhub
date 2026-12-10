import { describe, expect, it } from "vitest";
import {
  assertAcceptableRole,
  assertAddableRole,
  assertInvitableRole,
  assertRoleChange,
  INVITATION_ROLE_MESSAGE,
  includesOwner,
  isAssignableRole,
  OWNER_ROLE_MESSAGE,
  ROLE_CHOICE_MESSAGE,
} from "@/lib/org/assignable-role";

type Refusal = { status?: string; message?: string; body?: { code?: string } };

function refusal(run: () => void): Refusal {
  try {
    run();
  } catch (error) {
    return error as Refusal;
  }
  throw new Error("expected a refusal");
}

describe("assignable roles", () => {
  it.each(["admin", "member", "viewer"])("accepts %s", (role) => {
    expect(isAssignableRole(role)).toBe(true);
    expect(() => assertInvitableRole(role)).not.toThrow();
  });

  it.each([
    "owner",
    "admin,owner",
    "owner,admin",
    "member, owner",
    "Admin",
    "",
    undefined,
    ["admin"],
  ])("refuses %j as an invitation role", (role) => {
    expect(isAssignableRole(role)).toBe(false);
    const error = refusal(() => assertInvitableRole(role));
    expect(error.status).toBe("BAD_REQUEST");
    expect(error.message).toBe(ROLE_CHOICE_MESSAGE);
  });

  it.each([
    ["owner", true],
    ["admin,owner", true],
    ["member, owner ", true],
    ["admin", false],
    ["owners", false],
  ])("reads %j as including owner: %s", (role, expected) => {
    expect(includesOwner(role)).toBe(expected);
  });
});

describe("assertAcceptableRole", () => {
  it("lets an invitee accept a single non-owner role", () => {
    expect(() => assertAcceptableRole("member")).not.toThrow();
  });

  it.each(["owner", "admin,owner"])(
    "tells the invitee a %j invitation needs replacing",
    (role) => {
      const error = refusal(() => assertAcceptableRole(role));
      expect(error.status).toBe("BAD_REQUEST");
      expect(error.message).toBe(INVITATION_ROLE_MESSAGE);
      // The accept page closes on this code.
      expect(error.body?.code).toBe("INVALID_INVITATION_ROLE");
    }
  );
});

describe("assertAddableRole", () => {
  it("lets a new organization add its owner and other single roles", () => {
    for (const role of ["owner", "admin", "member", "viewer"]) {
      expect(() => assertAddableRole(role)).not.toThrow();
    }
  });

  it("refuses a list of roles", () => {
    expect(refusal(() => assertAddableRole("admin,owner")).status).toBe(
      "BAD_REQUEST"
    );
  });
});

describe("assertRoleChange", () => {
  it("lets an admin change a non-owner to another single role", () => {
    expect(() => assertRoleChange("member", "admin")).not.toThrow();
    expect(() => assertRoleChange("admin", "viewer")).not.toThrow();
  });

  it.each(["owner", "admin,owner"])(
    "never changes a %j row: that is the transfer's job",
    (current) => {
      const error = refusal(() => assertRoleChange(current, "admin"));
      expect(error.status).toBe("FORBIDDEN");
      expect(error.message).toBe(OWNER_ROLE_MESSAGE);
    }
  );

  it.each(["owner", "admin,owner", "superadmin"])(
    "never makes anyone %j",
    (next) => {
      expect(refusal(() => assertRoleChange("admin", next)).status).toBe(
        "BAD_REQUEST"
      );
    }
  );
});
