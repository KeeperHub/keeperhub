import { describe, expect, it } from "vitest";
import { FAILURE_KINDS } from "@/lib/analytics/failure-kinds";
import { STATUS_DISPLAY } from "@/lib/analytics/status-display";
import { WORKFLOW_EXECUTION_STATUSES } from "@/lib/errors/execution-status";
import { statusText } from "@/lib/workflow/run-status-text";

describe("status words", () => {
  it("has one word for every status a run can have", () => {
    expect(
      Object.fromEntries(
        WORKFLOW_EXECUTION_STATUSES.map((status) => [
          status,
          statusText(status).word,
        ])
      )
    ).toEqual({
      pending: "Pending",
      phantom: "Pending",
      running: "Running",
      unconfirmed: "Unconfirmed",
      success: "Success",
      error: "Failed",
      skipped: "Skipped",
      cancelled: "Cancelled",
      system_error: "System error",
      not_landed: "Not landed",
    });
  });

  it("uses the same words in Analytics, except for the two kinds that say more", () => {
    const { external_error, provider_error, ...shared } = STATUS_DISPLAY;
    for (const [status, display] of Object.entries(shared)) {
      expect(display.label).toBe(statusText(status).word);
    }
    const kindLabel = (status: string): string | undefined =>
      FAILURE_KINDS.find((kind) => kind.status === status)?.label;
    expect(external_error.label).toBe(kindLabel("external_error"));
    expect(provider_error.label).toBe(kindLabel("provider_error"));
  });
});
