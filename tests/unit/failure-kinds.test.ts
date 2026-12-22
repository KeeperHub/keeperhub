import { describe, expect, it } from "vitest";
import { STATUS_TOOLTIPS } from "@/components/analytics/runs-table";
import {
  COUNT_SETTINGS,
  FAILURE_KINDS,
  failureKindDescription,
  failureKindOf,
  isPlatformSideRun,
  OPTIONAL_FAILURE_KINDS,
  PLATFORM_SIDE_NAMES,
  sentCountSetting,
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
    expect(ERROR_KINDS.map(({ value, label }) => [value, label])).toEqual([
      ["error", "User"],
      ["external_error", "External"],
      ["system_error", "System"],
      ["provider_error", "Provider"],
    ]);
    expect(ERROR_KINDS.map((row) => row.hint)).toEqual([
      "the workflow itself",
      "a service the workflow calls",
      "KeeperHub's side",
      "a service KeeperHub runs on",
    ]);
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

  it("words the System help as Analytics shows it", () => {
    const system = FAILURE_KINDS.find((kind) => kind.key === "system");
    expect(system && failureKindDescription(system)).toBe(
      "System failure: KeeperHub's own side, such as the run queue, the database, or a run stopped after it ran too long. While it lasts, the workflow may not run. There is nothing to fix in your workflow."
    );
  });

  it("explains each kind the same way on the filter row and the run badge", () => {
    for (const kind of FAILURE_KINDS) {
      const description = failureKindDescription(kind);
      expect(STATUS_TOOLTIPS[kind.status]).toBe(description);
      expect(
        ERROR_KINDS.find((row) => row.value === kind.status)?.description
      ).toBe(description);
    }
  });

  it("has a column on both Alerts tables for every setting", () => {
    for (const setting of COUNT_SETTINGS) {
      expect(orgFailureAlertSettings[setting]).toBeDefined();
      expect(workflowFailureAlertOverrides[setting]).toBeDefined();
    }
  });
});

describe("sentCountSetting", () => {
  const provider = OPTIONAL_FAILURE_KINDS.find((k) => k.key === "provider");
  const system = OPTIONAL_FAILURE_KINDS.find((k) => k.key === "system");
  if (!(provider && system)) {
    throw new Error("missing kinds");
  }

  it("gives Provider the System value when a caller older than countProvider leaves it out", () => {
    expect(sentCountSetting({ countSystem: false }, provider)).toBe(false);
    expect(sentCountSetting({ countSystem: null }, provider)).toBeNull();
    expect(sentCountSetting({}, provider)).toBeUndefined();
  });

  it("keeps Provider's own value when it is sent", () => {
    expect(
      sentCountSetting({ countSystem: false, countProvider: true }, provider)
    ).toBe(true);
    expect(
      sentCountSetting({ countSystem: false, countProvider: null }, provider)
    ).toBeNull();
  });

  it("never fills another kind from a different setting", () => {
    expect(sentCountSetting({ countProvider: false }, system)).toBeUndefined();
  });
});
