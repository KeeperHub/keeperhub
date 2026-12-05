import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockLogSecurityEvent } = vi.hoisted(() => ({
  mockLogSecurityEvent: vi.fn(),
}));

vi.mock("server-only", () => ({}));

vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logSecurityEvent: mockLogSecurityEvent,
}));

import { integrationTestCaller } from "@/app/api/integrations/_lib/rate-limit";
import { handleDatabaseTest } from "@/lib/db/test-connection";
import { runWithSafeFetchCaller } from "@/lib/safe-fetch";

const AUTH = {
  userId: "user-1",
  organizationId: "org-1",
  authMethod: "session" as const,
  apiKeyId: null,
  isAnonymous: false,
};

describe("blocked connection attribution", () => {
  beforeEach(() => {
    mockLogSecurityEvent.mockClear();
  });

  it("logs the caller ids when a database test is blocked", async () => {
    const caller = integrationTestCaller(AUTH, "database", "int-1");

    const result = await runWithSafeFetchCaller(caller, () =>
      handleDatabaseTest({ url: "postgres://u:p@10.0.0.1:5432/db" })
    );

    expect(result.status).toBe("error");
    expect(mockLogSecurityEvent).toHaveBeenCalledWith(
      "ssrf_connection_blocked",
      expect.objectContaining({
        plugin: "database-test",
        userId: "user-1",
        organizationId: "org-1",
        authMethod: "session",
        integrationType: "database",
        integrationId: "int-1",
      })
    );
  });

  it("logs no caller ids outside a caller context", async () => {
    await handleDatabaseTest({ url: "postgres://u:p@10.0.0.1:5432/db" });

    const fields = mockLogSecurityEvent.mock.calls[0]?.[1];
    expect(fields).not.toHaveProperty("userId");
  });
});
