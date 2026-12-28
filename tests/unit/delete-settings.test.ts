import { afterEach, describe, expect, it, vi } from "vitest";
import { assertNoTestSettings, keptMs } from "@/lib/org/delete-settings";

const MINUTE = 60_000;

describe("settings of a test environment", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("keeps a deleted organization for 30 days", () => {
    expect(keptMs()).toBe(30 * 24 * 60 * MINUTE);
    for (const value of ["", "0", "-5", "abc", "1.5"]) {
      vi.stubEnv("ORG_DELETE_KEPT_MINUTES", value);
      expect(keptMs()).toBe(30 * 24 * 60 * MINUTE);
    }
    vi.stubEnv("ORG_DELETE_KEPT_MINUTES", "60");
    expect(keptMs()).toBe(60 * MINUTE);
  });

  it.each(["ORG_DELETE_KEPT_MINUTES", "ORG_DELETE_TEST_NETWORKS"])(
    "refuses to start with %s anywhere else",
    (name) => {
      vi.stubEnv("BETTER_AUTH_URL", "https://app.keeperhub.com");
      expect(assertNoTestSettings).not.toThrow();
      vi.stubEnv(name, "1");
      for (const url of [
        "https://app.keeperhub.com",
        "https://app-staging.keeperhub.com",
        "https://app-pr-1.keeperhub.com.example.org",
        "",
      ]) {
        vi.stubEnv("BETTER_AUTH_URL", url);
        expect(assertNoTestSettings).toThrow(name);
      }
      for (const url of [
        "https://app-pr-3116.keeperhub.com",
        "http://localhost:3000",
      ]) {
        vi.stubEnv("BETTER_AUTH_URL", url);
        expect(assertNoTestSettings).not.toThrow();
      }
    }
  );
});
