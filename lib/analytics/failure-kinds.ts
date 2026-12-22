import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import type { NormalizedStatus } from "./types";

type FailureKindDef = {
  key: string;
  /** Its Analytics status, coloured by STATUS_DISPLAY. */
  status: NormalizedStatus;
  label: string;
  /** Stored workflow_executions.status values it can have. */
  statuses: readonly string[];
  /** The error_type that marks it; null takes the rows no other kind claims. */
  errorType: ExecutionErrorType | null;
  /** Its Alerts setting; null for User, which always counts. */
  setting: `count${string}` | null;
  /** KeeperHub's side: never turns a workflow off, quoted as the run page words it. */
  platformSide: boolean;
  /** Beside its checkbox. */
  hint: string;
  /** "How failures are counted": what the kind covers. */
  help: string;
};

/**
 * Every kind of failed run, in the order Analytics and Alerts list them. The
 * status filter, both Alerts forms and the counting rules all read this list,
 * so a new kind only needs an entry here (and its count_* column for Alerts).
 */
export const FAILURE_KINDS = [
  {
    key: "user",
    status: "error",
    label: "User",
    statuses: ["error"],
    errorType: null,
    setting: null,
    platformSide: false,
    hint: "the workflow's own",
    help: "the workflow's own, such as a revert, too little funds, a nonce problem, bad input, or an error KeeperHub does not recognise. Always counted.",
  },
  {
    key: "external",
    status: "external_error",
    label: "External",
    statuses: ["error"],
    errorType: ExecutionErrorType.EXTERNAL,
    setting: "countExternal",
    platformSide: false,
    hint: "a service the workflow calls",
    help: "a service the workflow calls, such as a webhook or API that is down, or your own RPC endpoint if you set one.",
  },
  {
    key: "system",
    status: "system_error",
    label: "System",
    statuses: ["system_error"],
    errorType: null,
    setting: "countSystem",
    platformSide: true,
    hint: "KeeperHub's side",
    help: "KeeperHub's own side, such as a timeout.",
  },
  {
    key: "provider",
    status: "provider_error",
    label: "Provider",
    statuses: ["error", "system_error"],
    errorType: ExecutionErrorType.PROVIDER,
    setting: "countProvider",
    platformSide: true,
    hint: "a service KeeperHub runs on",
    help: "a service KeeperHub runs on, such as a KeeperHub-managed RPC endpoint failing or rate-limiting, wallet signing, or gas sponsorship.",
  },
] as const satisfies readonly FailureKindDef[];

export type FailureKindEntry = (typeof FAILURE_KINDS)[number];
export type FailureKind = FailureKindEntry["key"];

/** The kinds Alerts can leave out, and their settings. */
export type OptionalFailureKind = Extract<
  FailureKindEntry,
  { setting: string }
>["key"];
export type CountSetting = NonNullable<FailureKindEntry["setting"]>;

/** Which optional kinds count, by setting name, as the API and the tables hold them. */
export type CountSettings<T = boolean> = Record<CountSetting, T>;

export const OPTIONAL_FAILURE_KINDS = FAILURE_KINDS.filter(
  (kind): kind is Extract<FailureKindEntry, { setting: string }> =>
    kind.setting !== null
);

export const COUNT_SETTINGS: readonly CountSetting[] =
  OPTIONAL_FAILURE_KINDS.map((kind) => kind.setting);

/** One value per setting, built from its kind. */
export function mapCountSettings<T>(
  build: (setting: CountSetting, kind: FailureKindEntry) => T
): CountSettings<T> {
  return Object.fromEntries(
    OPTIONAL_FAILURE_KINDS.map((kind) => [
      kind.setting,
      build(kind.setting, kind),
    ])
  ) as CountSettings<T>;
}

/** Only the count settings of a larger object (a row, a view, a table's columns). */
export function pickCountSettings<S extends CountSettings<unknown>>(
  source: S
): Pick<S, CountSetting> {
  return Object.fromEntries(
    COUNT_SETTINGS.map((setting) => [setting, source[setting]])
  ) as Pick<S, CountSetting>;
}

/** The settings that hold a value; null ones (left out) are dropped. */
export function givenCountSettings(
  settings: CountSettings<boolean | null>
): Partial<CountSettings> {
  const given: Partial<CountSettings> = {};
  for (const setting of COUNT_SETTINGS) {
    const value = settings[setting];
    if (value !== null) {
      given[setting] = value;
    }
  }
  return given;
}

/** Whether two sets of count settings differ anywhere. */
export function countSettingsDiffer(
  a: CountSettings<unknown>,
  b: CountSettings<unknown>
): boolean {
  return COUNT_SETTINGS.some((setting) => a[setting] !== b[setting]);
}

function matches(
  kind: FailureKindEntry,
  status: string,
  errorType: string | null | undefined
): boolean {
  if (!(kind.statuses as readonly string[]).includes(status)) {
    return false;
  }
  if (kind.errorType !== null) {
    return errorType === kind.errorType;
  }
  return !FAILURE_KINDS.some(
    (other) =>
      other.errorType !== null &&
      other.errorType === errorType &&
      (other.statuses as readonly string[]).includes(status)
  );
}

/** The kind of a finished workflow run, as Analytics shows it; null when it did not fail. */
export function failureKindOf(
  status: string,
  errorType: string | null | undefined
): FailureKindEntry | null {
  return FAILURE_KINDS.find((kind) => matches(kind, status, errorType)) ?? null;
}

/** "System and Provider": the kinds on KeeperHub's side, for help text. */
export const PLATFORM_SIDE_NAMES = failureKindsText(
  FAILURE_KINDS.filter((kind) => kind.platformSide)
);

/** "User, External and System": the labels of the kinds that are on. */
export function failureKindsText(kinds: readonly FailureKindEntry[]): string {
  const names = kinds.map((kind) => kind.label);
  return names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
