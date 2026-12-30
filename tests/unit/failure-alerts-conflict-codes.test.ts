import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {} }));

const { settingsErrorResponse } = await import(
  "@/lib/notifications/failure-alerts/route-auth"
);
const { checkVersion, SettingsError } = await import(
  "@/lib/notifications/failure-alerts/settings"
);

function staleSaveError(): unknown {
  try {
    checkVersion(1, 2);
  } catch (error) {
    return error;
  }
  throw new Error("checkVersion accepted a stale version");
}

describe("failure alert 409 codes", () => {
  it("marks a stale save with VERSION_CONFLICT", async () => {
    const response = settingsErrorResponse(staleSaveError());

    expect(response?.status).toBe(409);
    expect(await response?.json()).toMatchObject({
      code: "VERSION_CONFLICT",
      error: expect.stringContaining("changed by someone else"),
    });
  });

  it("marks a channel added twice with DUPLICATE_CHANNEL", async () => {
    const response = settingsErrorResponse(
      Object.assign(new Error("duplicate key"), { code: "23505" })
    );

    expect(response?.status).toBe(409);
    expect(await response?.json()).toEqual({
      error: "That channel is already in the list.",
      code: "DUPLICATE_CHANNEL",
    });
  });

  it("leaves other refusals without a code", async () => {
    const response = settingsErrorResponse(
      new SettingsError("Pick the PagerDuty service to page.")
    );

    expect(response?.status).toBe(400);
    expect(await response?.json()).toEqual({
      error: "Pick the PagerDuty service to page.",
    });
  });
});
