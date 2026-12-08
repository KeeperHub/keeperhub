import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { selectResults } = vi.hoisted(() => ({
  selectResults: [] as { id: string }[][],
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve(selectResults.shift() ?? []),
        }),
      }),
    }),
  },
}));

import {
  DEACTIVATED_ALIAS_REJECTION_MESSAGE,
  emailRoot,
  signInCodeRefusal,
  signupEmailRefusal,
} from "@/lib/auth/signup-email-policy";
import { DISPOSABLE_EMAIL_REJECTION_MESSAGE } from "@/lib/auth-disposable-emails-message";

describe("emailRoot", () => {
  it("drops the +tag and lowercases", () => {
    expect(emailRoot("Name+Tag@Example.com")).toEqual({
      local: "name",
      domain: "example.com",
    });
    expect(emailRoot("name@example.com")).toEqual({
      local: "name",
      domain: "example.com",
    });
    expect(emailRoot("name+a+b@example.com")).toEqual({
      local: "name",
      domain: "example.com",
    });
  });

  it("rejects malformed addresses", () => {
    expect(emailRoot("no-at-sign")).toBeNull();
    expect(emailRoot("@example.com")).toBeNull();
    expect(emailRoot("name@")).toBeNull();
    expect(emailRoot("+tag@example.com")).toBeNull();
  });
});

describe("signupEmailRefusal", () => {
  beforeEach(() => {
    selectResults.length = 0;
  });

  it("refuses blocked domains without a lookup", async () => {
    expect(await signupEmailRefusal("a@windmil.tech")).toBe(
      DISPOSABLE_EMAIL_REJECTION_MESSAGE
    );
    expect(await signupEmailRefusal("a@sub.maxmini.me")).toBe(
      DISPOSABLE_EMAIL_REJECTION_MESSAGE
    );
  });

  it("refuses an address sharing a root with a deactivated account", async () => {
    selectResults.push([{ id: "deactivated-user" }]);
    expect(await signupEmailRefusal("someone+new@example.com")).toBe(
      DEACTIVATED_ALIAS_REJECTION_MESSAGE
    );
  });

  it("allows an address with no deactivated match", async () => {
    selectResults.push([]);
    expect(await signupEmailRefusal("someone+new@example.com")).toBeNull();
  });
});

describe("signInCodeRefusal", () => {
  beforeEach(() => {
    selectResults.length = 0;
  });

  it("ignores other code types", async () => {
    expect(
      await signInCodeRefusal("a@windmil.tech", "email-verification")
    ).toBeNull();
  });

  it("lets existing accounts receive a code", async () => {
    selectResults.push([{ id: "existing" }]);
    expect(await signInCodeRefusal("a@windmil.tech", "sign-in")).toBeNull();
  });

  it("refuses a code that would create a blocked account", async () => {
    selectResults.push([]);
    expect(await signInCodeRefusal("a@windmil.tech", "sign-in")).toBe(
      DISPOSABLE_EMAIL_REJECTION_MESSAGE
    );
    selectResults.push([], [{ id: "deactivated-user" }]);
    expect(await signInCodeRefusal("x+2@example.com", "sign-in")).toBe(
      DEACTIVATED_ALIAS_REJECTION_MESSAGE
    );
  });
});
