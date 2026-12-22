import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import type { WorkflowExecutionStatus } from "@/lib/errors/execution-status";
import type { NormalizedStatus } from "./types";

type FailureKindDef = {
  key: string;
  /** Its Analytics status, coloured by STATUS_DISPLAY. */
  status: NormalizedStatus;
  label: string;
  /** Stored workflow_executions.status values it can have. */
  statuses: readonly WorkflowExecutionStatus[];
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
  /** Analytics: shown on hover over its filter row and its run badge. */
  description: string;
};

/**
 * Every kind of failed run, in the order Analytics and Alerts list them: the
 * status filter, both Alerts forms, the counting rules and the API read it.
 * A new kind also needs its NormalizedStatus, STATUS_DISPLAY entry and badge
 * (type-checked), a count_* column on both Alerts tables (copied from the
 * kind it takes rows from, if any), and its docs.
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
    description:
      "The run failed on something in the workflow itself: a revert, too little funds, a nonce problem, bad input, a missing or invalid credential, a 4xx from an endpoint you configured, or an error KeeperHub does not recognise. Fix the workflow and run it again.",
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
    help: "a service the workflow calls, such as a webhook or API that is down, your own RPC endpoint or private relay, or block builders that refuse a bundle; or the network itself, such as a base fee above the step's Max Fee. A bundle step that sent nothing because an RPC lagged or an earlier transaction from the wallet is still waiting to be mined ends here too.",
    description:
      "The run failed on a third party it called, not on the workflow and not on KeeperHub: an API or webhook that was down or returned a 5xx, your own RPC endpoint or private relay, block builders that refused a bundle, or the network itself, such as a base fee above the step's Max Fee. A bundle step that sent nothing because an RPC lagged or an earlier transaction from the wallet is still waiting to be mined ends here too. Retrying usually works once the service recovers.",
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
    help: "KeeperHub's own side, such as the run queue, the database, or a run stopped after it ran too long; or a write step that could not load its wallet, RPC or bundle setup, so sent nothing.",
    description:
      "The run failed inside KeeperHub: dispatch, the run queue, the database, or a run stopped after it ran too long. A write step that could not load its wallet, RPC or bundle setup also ends here, and sends nothing. There is nothing to fix in your workflow.",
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
    help: "a service KeeperHub runs on, such as a KeeperHub-managed RPC endpoint that fails or rate-limits, wallet signing, gas sponsorship, or a sponsored or verified transaction KeeperHub could not confirm in time (it may still land). While it lasts, the workflow may send no transactions.",
    description:
      "The run failed on a provider KeeperHub runs on, not on the workflow: a KeeperHub-managed RPC endpoint that failed or rate-limited, wallet signing, gas sponsorship, or a sponsored or verified transaction KeeperHub could not confirm in time (it may still land). While it lasts, the workflow may send no transactions. There is nothing to fix in your workflow; we handle these.",
  },
] as const satisfies readonly FailureKindDef[];

export type FailureKindEntry = (typeof FAILURE_KINDS)[number];
export type FailureKind = FailureKindEntry["key"];

/** The kinds Alerts can leave out, and their settings. */
type OptionalKindEntry = Extract<FailureKindEntry, { setting: string }>;
export type OptionalFailureKind = OptionalKindEntry["key"];
export type CountSetting = NonNullable<FailureKindEntry["setting"]>;

/** Which optional kinds count, by setting name, as the API and the tables hold them. */
export type CountSettings<T = boolean> = Record<CountSetting, T>;

export const OPTIONAL_FAILURE_KINDS = FAILURE_KINDS.filter(
  (kind): kind is OptionalKindEntry => kind.setting !== null
);

export const COUNT_SETTINGS: readonly CountSetting[] =
  OPTIONAL_FAILURE_KINDS.map((kind) => kind.setting);

/** One value per setting, built from its kind. */
export function mapCountSettings<T>(
  build: (setting: CountSetting, kind: OptionalKindEntry) => T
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

function hasStatus(kind: FailureKindEntry, status: string): boolean {
  return (kind.statuses as readonly string[]).includes(status);
}

function matches(
  kind: FailureKindEntry,
  status: string,
  errorType: string | null | undefined
): boolean {
  if (!hasStatus(kind, status)) {
    return false;
  }
  if (kind.errorType !== null) {
    return errorType === kind.errorType;
  }
  return !FAILURE_KINDS.some(
    (other) =>
      other.errorType !== null &&
      other.errorType === errorType &&
      hasStatus(other, status)
  );
}

/** The kind of a finished workflow run, as Analytics shows it; null when it did not fail. */
export function failureKindOf(
  status: string,
  errorType: string | null | undefined
): FailureKindEntry | null {
  return FAILURE_KINDS.find((kind) => matches(kind, status, errorType)) ?? null;
}

export const PLATFORM_SIDE_KINDS = FAILURE_KINDS.filter(
  (kind) => kind.platformSide
);

/**
 * KeeperHub's side or unknown: a platform-side kind, or a message KeeperHub
 * does not recognise (status error, type system; counted as User).
 */
export function isPlatformSideRun(
  status: string,
  errorType: string | null | undefined
): boolean {
  return (
    failureKindOf(status, errorType)?.platformSide === true ||
    (status === "error" && errorType === ExecutionErrorType.SYSTEM)
  );
}

/** "System and Provider": the kinds on KeeperHub's side, for help text. */
export const PLATFORM_SIDE_NAMES = kindLabelsText(PLATFORM_SIDE_KINDS);

/** "User, External and System": the labels of `kinds`, joined. */
export function kindLabelsText(kinds: readonly FailureKindEntry[]): string {
  const names = kinds.map((kind) => kind.label);
  return names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
