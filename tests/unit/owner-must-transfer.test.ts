import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { type OwnedOrg, ownerMustTransferMessage } from "@/lib/org/owned-orgs";

const org = (name: string, hasAdmin: boolean): OwnedOrg => ({
  id: name,
  name,
  hasAdmin,
});

describe("ownerMustTransferMessage", () => {
  it("speaks of one organization in the singular", () => {
    expect(ownerMustTransferMessage([org("Acme Ops", true)])).toBe(
      "You are the Owner of Acme Ops. Transfer ownership to an Admin (they accept by email), or delete the organization (withdraw its funds first), then deactivate your account."
    );
  });

  it("speaks of several in the plural", () => {
    expect(
      ownerMustTransferMessage([org("Acme Ops", true), org("Beta Labs", true)])
    ).toBe(
      "You are the Owner of Acme Ops and Beta Labs. Transfer ownership of each to an Admin (they accept by email), or delete it (withdraw its funds first), then deactivate your account."
    );
  });

  it("says to make someone an Admin first when there is none", () => {
    expect(ownerMustTransferMessage([org("Acme Ops", false)])).toBe(
      "You are the Owner of Acme Ops. Make someone there an Admin and transfer ownership to them (they accept by email), or delete the organization (withdraw its funds first), then deactivate your account."
    );
  });

  it("says it for each when none of several has an Admin", () => {
    expect(
      ownerMustTransferMessage([
        org("Acme Ops", false),
        org("Beta Labs", false),
      ])
    ).toBe(
      "You are the Owner of Acme Ops and Beta Labs. Neither has an Admin yet: to transfer one of them, make someone there an Admin first. Transfer ownership of each to an Admin (they accept by email), or delete it (withdraw its funds first), then deactivate your account."
    );
  });

  it("names the one without an Admin, for a transfer only", () => {
    expect(
      ownerMustTransferMessage([org("Acme Ops", true), org("Beta Labs", false)])
    ).toBe(
      "You are the Owner of Acme Ops and Beta Labs. Beta Labs has no Admin yet: to transfer it, make someone there an Admin first. Transfer ownership of each to an Admin (they accept by email), or delete it (withdraw its funds first), then deactivate your account."
    );
  });

  it("says none of them when three or more have no Admin", () => {
    expect(
      ownerMustTransferMessage([
        org("Acme Ops", false),
        org("Beta Labs", false),
        org("Gamma Co", false),
      ])
    ).toBe(
      "You are the Owner of Acme Ops, Beta Labs and Gamma Co. None of them has an Admin yet: to transfer one of them, make someone there an Admin first. Transfer ownership of each to an Admin (they accept by email), or delete it (withdraw its funds first), then deactivate your account."
    );
  });

  it("says have for several without an Admin among others", () => {
    expect(
      ownerMustTransferMessage([
        org("Acme Ops", true),
        org("Beta Labs", false),
        org("Gamma Co", false),
      ])
    ).toBe(
      "You are the Owner of Acme Ops, Beta Labs and Gamma Co. Beta Labs and Gamma Co have no Admin yet: to transfer one of them, make someone there an Admin first. Transfer ownership of each to an Admin (they accept by email), or delete it (withdraw its funds first), then deactivate your account."
    );
  });
});
