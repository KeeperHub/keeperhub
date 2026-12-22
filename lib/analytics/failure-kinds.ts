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
  /** The setting that covered it before it had its own: a save that sends that one and leaves this out sets both. */
  splitFrom?: `count${string}`;
  /** KeeperHub's side: never turns a workflow off, quoted as the run page words it. */
  platformSide: boolean;
  /** A few words beside its Alerts checkbox and under its Analytics filter row. */
  hint: string;
  /** What the kind covers, after "Label: "; Alerts and Analytics both show it. */
  help: string;
  /** Analytics: what to do about it. */
  advice: string;
};

/**
 * Every kind of failed run, in the order Analytics and Alerts list them: the
 * status filter, both Alerts forms, the counting rules and the API read it.
 * A new kind also needs its NormalizedStatus and STATUS_DISPLAY entry
 * (type-checked), a count_* column on both Alerts tables (copied from its
 * splitFrom, if it takes rows from an older kind), and its docs.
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
    hint: "the workflow itself",
    help: "the workflow itself, such as a revert, too little funds, a nonce problem, bad input, a missing or invalid credential, a 4xx from an endpoint you set, or an error KeeperHub does not recognise.",
    advice:
      "Fix the workflow and run it again. An error KeeperHub does not recognise may be on KeeperHub's side.",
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
    help: "a service the workflow calls or the network, such as an API or webhook that is down, your own RPC endpoint or relay, block builders that refuse a bundle, or a base fee above the step's Max Fee. A bundle step that sent nothing because an RPC or the signer, KeeperHub's included, was slow or behind, or an earlier transaction from the wallet is still waiting counts here too.",
    advice:
      "It often works on a later run; if it keeps failing, check your own endpoint, RPC or relay, or the step's Max Fee.",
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
    help: "KeeperHub's own side, such as the run queue, the database, or a run stopped after it ran too long. While it lasts, the workflow may not run.",
    advice: "There is nothing to fix in your workflow.",
  },
  {
    key: "provider",
    status: "provider_error",
    label: "Provider",
    statuses: ["error", "system_error"],
    errorType: ExecutionErrorType.PROVIDER,
    setting: "countProvider",
    splitFrom: "countSystem",
    platformSide: true,
    hint: "a service KeeperHub runs on",
    help: "a service KeeperHub runs on, such as a KeeperHub-managed RPC endpoint that fails or rate-limits on a read, wallet signing, or a sponsored or on-chain-checked transaction KeeperHub could not confirm in time (it may still land). While it lasts, the workflow may send nothing.",
    advice:
      "There is nothing to fix in your workflow. If a transaction was sent, check it before running again.",
  },
] as const satisfies readonly FailureKindDef[];

export type FailureKindEntry = (typeof FAILURE_KINDS)[number];

export type FailureKind = FailureKindEntry["key"];

/** The kinds Alerts can leave out, and their settings. */
type OptionalKindEntry = Extract<FailureKindEntry, { setting: string }>;
export type OptionalFailureKind = OptionalKindEntry["key"];
export type CountSetting = NonNullable<FailureKindEntry["setting"]>;

/** Analytics hover text for a kind: what it covers, then what to do. */
export function failureKindDescription(kind: FailureKindEntry): string {
  return `${kind.label} failure: ${kind.help} ${kind.advice}`;
}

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

/** What a save sends for a kind; left out, it takes what was sent for its splitFrom, so older callers still reach it. */
export function sentCountSetting(
  body: Record<string, unknown>,
  kind: OptionalKindEntry
): unknown {
  const sent = body[kind.setting];
  return sent === undefined && "splitFrom" in kind
    ? body[kind.splitFrom]
    : sent;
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
