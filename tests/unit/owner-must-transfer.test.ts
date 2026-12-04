import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { ownerMustTransferMessage } from "@/lib/org/owned-orgs";

describe("ownerMustTransferMessage", () => {
  it("speaks of one organization in the singular", () => {
    expect(ownerMustTransferMessage([{ id: "o1", name: "Acme Ops" }])).toBe(
      "You are the Owner of Acme Ops. Transfer ownership to an Admin (they accept by email), or delete the organization (withdraw its funds first), then deactivate your account."
    );
  });

  it("speaks of several in the plural", () => {
    expect(
      ownerMustTransferMessage([
        { id: "o1", name: "Acme Ops" },
        { id: "o2", name: "Beta Labs" },
      ])
    ).toBe(
      "You are the Owner of Acme Ops, Beta Labs. Transfer ownership of each to an Admin (they accept by email), or delete them (withdraw their funds first), then deactivate your account."
    );
  });
});
