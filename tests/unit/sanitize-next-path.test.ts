import { describe, expect, it } from "vitest";
import { sanitizeNextPath } from "@/lib/sanitize-next-path";

describe("sanitizeNextPath", () => {
  it.each([
    "/",
    "/workflows",
    "/workflows/abc?tab=runs&x=1",
    "/workflows/abc#section",
    "/a/b?next=%2Fc#d",
    "/path%20with%20space",
  ])("keeps normal path %s", (value) => {
    expect(sanitizeNextPath(value)).toBe(value);
  });

  it.each([
    ["tab", "/\t/evil.com"],
    ["newline", "/\n/evil.com"],
    ["carriage return", "/\r/evil.com"],
    ["NUL", "/\u0000/evil.com"],
    ["DEL", "/\u007f/evil.com"],
    ["trailing tab in query", "/ok?x=1\t"],
  ])("rejects decoded %s", (_name, value) => {
    expect(sanitizeNextPath(value)).toBe("/");
  });

  it("rejects the decoded form of an encoded tab payload", () => {
    expect(sanitizeNextPath(decodeURIComponent("%2F%09%2Fevil.com"))).toBe("/");
  });

  it.each(["/%09/evil.com", "/%0a/evil.com", "/%0d/evil.com", "/%00/evil.com"])(
    "keeps percent-encoded control bytes %s as inert path text",
    (value) => {
      expect(sanitizeNextPath(value)).toBe(value);
    }
  );

  it.each([
    "//evil.com",
    "/\\evil.com",
    "https://evil.com",
    "javascript:alert(1)",
    "",
  ])("rejects %s", (value) => {
    expect(sanitizeNextPath(value)).toBe("/");
  });

  it("rejects non-strings", () => {
    expect(sanitizeNextPath(undefined)).toBe("/");
    expect(sanitizeNextPath(42)).toBe("/");
  });
});
