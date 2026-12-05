import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { ownerMustTransferMessage } from "@/lib/org/owned-orgs";

describe("ownerMustTransferMessage", () => {
  it("speaks of one organization in the singular", () => {
    expect(
      ownerMustTransferMessage([{ id: "o1", name: "Acme Ops", hasAdmin: true }])
    ).toBe(
      "You are the Owner of Acme Ops. Transfer ownership to an Admin (they accept by email), or delete the organization (withdraw its funds first), then deactivate your account."
    );
  });

  it("speaks of several in the plural", () => {
    expect(
      ownerMustTransferMessage([
        { id: "o1", name: "Acme Ops", hasAdmin: true },
        { id: "o2", name: "Beta Labs", hasAdmin: true },
      ])
    ).toBe(
      "You are the Owner of Acme Ops, Beta Labs. Transfer ownership of each to an Admin (they accept by email), or delete the organizations (withdraw their funds first), then deactivate your account."
    );
  });

  it("says to make a member an Admin first when there is none", () => {
    expect(
      ownerMustTransferMessage([
        { id: "o1", name: "Acme Ops", hasAdmin: false },
      ])
    ).toBe(
      "You are the Owner of Acme Ops. Make a member an Admin and transfer ownership to them (they accept by email), or delete the organization (withdraw its funds first), then deactivate your account."
    );
  });

  it("says it for each when none of several has an Admin", () => {
    expect(
      ownerMustTransferMessage([
        { id: "o1", name: "Acme Ops", hasAdmin: false },
        { id: "o2", name: "Beta Labs", hasAdmin: false },
      ])
    ).toBe(
      "You are the Owner of Acme Ops, Beta Labs. Make a member of each an Admin and transfer ownership to them (they accept by email), or delete the organizations (withdraw their funds first), then deactivate your account."
    );
  });

  it("says have for several without an Admin among others", () => {
    expect(
      ownerMustTransferMessage([
        { id: "o1", name: "Acme Ops", hasAdmin: true },
        { id: "o2", name: "Beta Labs", hasAdmin: false },
        { id: "o3", name: "Gamma Co", hasAdmin: false },
      ])
    ).toBe(
      "You are the Owner of Acme Ops, Beta Labs, Gamma Co. Transfer ownership of each to an Admin (they accept by email), or delete the organizations (withdraw their funds first), then deactivate your account. Beta Labs, Gamma Co have no Admin yet: make a member an Admin there first."
    );
  });

  it("names the organizations without an Admin when only some have one", () => {
    expect(
      ownerMustTransferMessage([
        { id: "o1", name: "Acme Ops", hasAdmin: true },
        { id: "o2", name: "Beta Labs", hasAdmin: false },
      ])
    ).toBe(
      "You are the Owner of Acme Ops, Beta Labs. Transfer ownership of each to an Admin (they accept by email), or delete the organizations (withdraw their funds first), then deactivate your account. Beta Labs has no Admin yet: make a member an Admin there first."
    );
  });
});
