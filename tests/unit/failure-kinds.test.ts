import { describe, expect, it } from "vitest";
import {
  COUNT_SETTINGS,
  FAILURE_KINDS,
  failureKindOf,
  PLATFORM_SIDE_NAMES,
} from "@/lib/analytics/failure-kinds";
import { ERROR_KINDS, STATUS_DISPLAY } from "@/lib/analytics/status-display";
import {
  orgFailureAlertSettings,
  workflowFailureAlertOverrides,
} from "@/lib/db/schema-failure-alerts";
import {
  ExecutionErrorType,
  isPlatformErrorType,
} from "@/lib/errors/execution-error-type";

const ERROR_TYPES = [...Object.values(ExecutionErrorType), null];

describe("FAILURE_KINDS", () => {
  it("is what the Analytics status filter lists, in the same order", () => {
    expect(ERROR_KINDS).toEqual(
      FAILURE_KINDS.map((kind) => ({ value: kind.status, label: kind.label }))
    );
    for (const kind of FAILURE_KINDS) {
      expect(STATUS_DISPLAY[kind.status]).toBeDefined();
    }
  });

  it("gives every error type a kind, so a new type cannot go unlisted", () => {
    for (const errorType of Object.values(ExecutionErrorType)) {
      const kind = failureKindOf("error", errorType);
      const claimed = FAILURE_KINDS.some((k) => k.errorType === errorType);
      // user and system read as the kinds without an error_type (an unrecognised error is User).
      expect(
        claimed ||
          errorType === ExecutionErrorType.USER ||
          errorType === ExecutionErrorType.SYSTEM
      ).toBe(true);
      expect(kind).not.toBeNull();
    }
  });

  it("finds no kind for a run that did not fail", () => {
    for (const status of ["success", "skipped", "cancelled", "not_landed"]) {
      for (const errorType of ERROR_TYPES) {
        expect(failureKindOf(status, errorType)).toBeNull();
      }
    }
  });

  it.each([
    ["error", null, "user"],
    ["error", "user", "user"],
    ["error", "system", "user"],
    ["error", "external", "external"],
    ["error", "provider", "provider"],
    ["system_error", null, "system"],
    ["system_error", "system", "system"],
    ["system_error", "external", "system"],
    ["system_error", "provider", "provider"],
  ])("%s with type %s is %s", (status, errorType, key) => {
    expect(failureKindOf(status, errorType)?.key).toBe(key);
  });

  it("marks KeeperHub's side as the error types do", () => {
    for (const kind of FAILURE_KINDS) {
      if (kind.errorType !== null) {
        expect(kind.platformSide).toBe(isPlatformErrorType(kind.errorType));
      }
    }
    expect(PLATFORM_SIDE_NAMES).toBe("System and Provider");
  });

  it("has a column on both Alerts tables for every setting", () => {
    for (const setting of COUNT_SETTINGS) {
      expect(orgFailureAlertSettings[setting]).toBeDefined();
      expect(workflowFailureAlertOverrides[setting]).toBeDefined();
    }
  });
});
