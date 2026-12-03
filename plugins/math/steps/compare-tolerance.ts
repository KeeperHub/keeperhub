import "server-only";

import { getErrorMessage } from "@/lib/utils";
import {
  runPluginStep,
  type StepInput,
} from "@/lib/workflow/executor/step-handler";
import {
  isPlainObject,
  resolveSegments,
  splitPath,
} from "../../data/steps/resolve-path-core";
import {
  absBigInt,
  alignAll,
  type Decimal,
  divideScaled,
  failed,
  formatScaled,
  HUNDRED,
  isWithinAbsolute,
  isWithinPercent,
  type Mode,
  parseDecimal,
  parseJsonArray,
  resolveMode,
  resolvePrecision,
  type StepFailure,
  ZERO,
} from "./decimal-core";

const PLUGIN_NAME = "math";
const ACTION_NAME = "compare-tolerance";

export type CompareToleranceCoreInput = {
  actual: string | unknown[];
  expected: string | unknown[];
  tolerance: string;
  mode?: string;
  precision?: string | number;
  direction?: string;
  fieldPath?: string;
  labels?: string | unknown[];
};

export type CompareToleranceInput = StepInput & CompareToleranceCoreInput;

type Settings = {
  tolerance: Decimal;
  mode: Mode;
  precision: number;
  direction: "both" | "actual-above" | "actual-below";
};

type Comparison = {
  withinTolerance: boolean;
  breached: boolean;
  direction: "above" | "below" | "equal";
  difference: string;
  absoluteDifference: string;
  percentDifference: string | null;
  actual: string;
  expected: string;
};

type Pair = { index: number; label: unknown } & (
  | ({ skipped: false } & Comparison)
  | {
      skipped: true;
      actual: string | null;
      expected: string | null;
      difference: null;
      breached: false;
    }
);

type PairwiseResult = {
  breachedCount: number;
  breachedIndexes: number[];
  breachedLabels: unknown[];
  skippedCount: number;
  skippedIndexes: number[];
  skippedLabels: unknown[];
  pairs: Pair[];
  summary: string;
};

type CompareToleranceResult =
  | ({ success: true; tolerance: string; mode: Mode } & (
      Comparison | PairwiseResult
    ))
  | StepFailure;

function directionOf(difference: bigint): "above" | "below" | "equal" {
  if (difference > ZERO) {
    return "above";
  }
  if (difference < ZERO) {
    return "below";
  }
  return "equal";
}

function percentDifferenceOf(
  difference: bigint,
  expected: bigint,
  precision: number,
): string | null {
  if (expected === ZERO) {
    return null;
  }
  const scaled = divideScaled(
    difference * HUNDRED,
    absBigInt(expected),
    precision,
  );
  return formatScaled(scaled, precision);
}

function readSettings(input: CompareToleranceCoreInput): Settings {
  const direction = input.direction?.trim() || "both";
  if (
    direction !== "both" &&
    direction !== "actual-above" &&
    direction !== "actual-below"
  ) {
    throw new Error("Direction must be both, actual-above, or actual-below.");
  }
  return {
    direction,
    tolerance: parseDecimal(input.tolerance, "Tolerance"),
    mode: resolveMode(input.mode),
    precision: resolvePrecision(input.precision),
  };
}

function compare(
  actual: Decimal,
  expected: Decimal,
  { tolerance, mode, precision, direction: breachDirection }: Settings,
): Comparison {
  const { values, scale } = alignAll([actual, expected]);
  const [actualScaled, expectedScaled] = values;
  const difference = actualScaled - expectedScaled;
  const absoluteDifference = absBigInt(difference);
  const direction = directionOf(difference);
  const outsideTolerance =
    mode === "absolute"
      ? !isWithinAbsolute(absoluteDifference, scale, tolerance)
      : !isWithinPercent(absoluteDifference, expectedScaled, tolerance);
  const breached =
    outsideTolerance &&
    (breachDirection === "both" || breachDirection === `actual-${direction}`);

  return {
    withinTolerance: !breached,
    breached,
    direction,
    difference: formatScaled(difference, scale),
    absoluteDifference: formatScaled(absoluteDifference, scale),
    percentDifference: percentDifferenceOf(
      difference,
      expectedScaled,
      precision,
    ),
    actual: formatScaled(actualScaled, scale),
    expected: formatScaled(expectedScaled, scale),
  };
}

function isArrayInput(value: unknown): boolean {
  return (
    Array.isArray(value) ||
    (typeof value === "string" && value.trimStart().startsWith("["))
  );
}

function readArray(value: unknown, field: string): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  if (typeof value === "string") {
    return parseJsonArray(value, field);
  }
  throw new Error(`${field} must be a JSON array.`);
}

function readPairValue(item: unknown, path: string[]): unknown {
  if (isPlainObject(item) && item.success === false) {
    return null;
  }
  return resolveSegments(item, path);
}

function numericText(value: unknown): string | null {
  switch (typeof value) {
    case "string":
    case "number":
    case "bigint":
      return String(value);
    default:
      return null;
  }
}

function parsePairValue(value: unknown, field: string): Decimal {
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    !Number.isSafeInteger(value)
  ) {
    throw new Error(
      `${field} exceeds safe integer precision. Pass large values as JSON strings.`,
    );
  }
  return parseDecimal(numericText(value), field);
}

function comparePair(
  actual: unknown,
  expected: unknown,
  index: number,
  label: unknown,
  settings: Settings,
): Pair {
  if (actual == null || expected == null) {
    return {
      index,
      label,
      skipped: true,
      actual: numericText(actual),
      expected: numericText(expected),
      difference: null,
      breached: false,
    };
  }
  return {
    index,
    label,
    skipped: false,
    ...compare(
      parsePairValue(actual, `Actual at index ${index}`),
      parsePairValue(expected, `Expected at index ${index}`),
      settings,
    ),
  };
}

function pairName({ index, label }: Pair): string {
  return typeof label === "string" && label.trim() ? label : `index ${index}`;
}

function compareArrays(
  input: CompareToleranceCoreInput,
  settings: Settings,
): PairwiseResult {
  const actual = readArray(input.actual, "Actual");
  const expected = readArray(input.expected, "Expected");
  if (actual.length !== expected.length) {
    throw new Error(
      `Actual and Expected must have the same length (received ${actual.length} and ${expected.length}).`,
    );
  }

  const labels =
    input.labels == null ||
    (typeof input.labels === "string" && !input.labels.trim())
      ? undefined
      : readArray(input.labels, "Labels");
  if (labels && labels.length !== actual.length) {
    throw new Error(
      `Labels must have one entry per pair (expected ${actual.length}, received ${labels.length}).`,
    );
  }

  const path = splitPath(input.fieldPath ?? "");
  const pairs = Array.from(actual, (item, index) =>
    comparePair(
      readPairValue(item, path),
      readPairValue(expected[index], path),
      index,
      labels?.[index] ?? null,
      settings,
    ),
  );
  const breached = pairs.filter((pair) => pair.breached);
  const skipped = pairs.filter((pair) => pair.skipped);
  const summary = [
    `${breached.length} of ${pairs.length} pairs breached. ${skipped.length} skipped.`,
    ...breached.map(
      (pair) =>
        `${pairName(pair)} — actual ${pair.actual}, expected ${pair.expected}, difference ${pair.difference}`,
    ),
    ...(skipped.length
      ? [`Skipped pairs — ${skipped.map(pairName).join(", ")}`]
      : []),
  ].join("\n");

  return {
    breachedCount: breached.length,
    breachedIndexes: breached.map((pair) => pair.index),
    breachedLabels: labels ? breached.map((pair) => pair.label) : [],
    skippedCount: skipped.length,
    skippedIndexes: skipped.map((pair) => pair.index),
    skippedLabels: labels ? skipped.map((pair) => pair.label) : [],
    pairs,
    summary,
  };
}

function stepHandler(input: CompareToleranceCoreInput): CompareToleranceResult {
  try {
    const settings = readSettings(input);
    const { tolerance, mode } = settings;
    const result =
      isArrayInput(input.actual) || isArrayInput(input.expected)
        ? compareArrays(input, settings)
        : compare(
            parseDecimal(input.actual, "Actual"),
            parseDecimal(input.expected, "Expected"),
            settings,
          );

    return {
      success: true,
      tolerance: formatScaled(tolerance.value, tolerance.decimals),
      mode,
      ...result,
    };
  } catch (error) {
    return failed(`Compare failed: ${getErrorMessage(error)}`);
  }
}

export async function compareToleranceStep(
  input: CompareToleranceInput,
): Promise<CompareToleranceResult> {
  "use step";

  return runPluginStep(
    { pluginName: PLUGIN_NAME, actionName: ACTION_NAME },
    input,
    () => Promise.resolve(stepHandler(input)),
  );
}

compareToleranceStep.maxRetries = 0;

export const _integrationType = PLUGIN_NAME;
