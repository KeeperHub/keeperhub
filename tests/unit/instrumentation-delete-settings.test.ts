import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({}));

import { register } from "@/instrumentation";

describe("starting the app", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("refuses the settings of a test environment anywhere else", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    for (const name of [
      "BETTER_AUTH_SECRET",
      "OAUTH_JWT_SECRET",
      "MCP_SESSION_SECRET",
    ]) {
      vi.stubEnv(name, "secret");
    }
    vi.stubEnv("BETTER_AUTH_URL", "https://app.keeperhub.com");
    vi.stubEnv("ORG_DELETE_KEPT_MINUTES", "60");
    await expect(register()).rejects.toThrow("ORG_DELETE_KEPT_MINUTES");
  });
});
