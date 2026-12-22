import { describe, expect, it } from "vitest";
import {
  COUNT_SETTINGS,
  FAILURE_KINDS,
  failureKindOf,
  isPlatformSideRun,
  PLATFORM_SIDE_NAMES,
  readCountSettings,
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

  it("has a kind for every error type, or reads it as User or System", () => {
    for (const errorType of Object.values(ExecutionErrorType)) {
      const claimed = FAILURE_KINDS.some((k) => k.errorType === errorType);
      // user and system read as the kinds without an error_type (an unrecognised error is User).
      expect(
        claimed ||
          errorType === ExecutionErrorType.USER ||
          errorType === ExecutionErrorType.SYSTEM
      ).toBe(true);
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

  it("treats as KeeperHub's side every system_error and error of type system or provider", () => {
    for (const status of ["error", "system_error", "success", "skipped"]) {
      for (const errorType of ERROR_TYPES) {
        expect(isPlatformSideRun(status, errorType)).toBe(
          status === "system_error" ||
            (status === "error" && isPlatformErrorType(errorType))
        );
      }
    }
  });

  it("has a column on both Alerts tables for every setting", () => {
    for (const setting of COUNT_SETTINGS) {
      expect(orgFailureAlertSettings[setting]).toBeDefined();
      expect(workflowFailureAlertOverrides[setting]).toBeDefined();
    }
  });

  describe("readCountSettings", () => {
    const parse = (raw: unknown): boolean | null => raw as boolean | null;

    it("leaves out what the body leaves out", () => {
      expect(readCountSettings({}, parse)).toEqual({
        countExternal: undefined,
        countSystem: undefined,
        countProvider: undefined,
      });
    });

    it("gives Provider the System value an older client sends", () => {
      expect(readCountSettings({ countSystem: false }, parse)).toEqual({
        countExternal: undefined,
        countSystem: false,
        countProvider: false,
      });
      expect(readCountSettings({ countSystem: null }, parse)).toMatchObject({
        countProvider: null,
      });
    });

    it("keeps Provider's own value when it is sent", () => {
      expect(
        readCountSettings({ countSystem: false, countProvider: true }, parse)
      ).toMatchObject({ countSystem: false, countProvider: true });
    });
  });
});
