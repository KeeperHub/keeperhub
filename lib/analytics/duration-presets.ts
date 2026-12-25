/**
 * Lengths offered by the runs filters. Bounds are milliseconds, min inclusive
 * and max exclusive, so consecutive presets never both match a run.
 */
export type ExecutionPresetId = "under5s" | "5sTo30s" | "over30s" | "over2m";
export type StartupPresetId =
  | "over1s"
  | "over5s"
  | "over15s"
  | "over30s"
  | "over1m";

export type DurationPreset<Id extends string> = {
  id: Id;
  label: string;
  minMs?: number;
  maxMs?: number;
};

const SECOND = 1000;
const MINUTE = 60 * SECOND;

export const EXECUTION_PRESETS: DurationPreset<ExecutionPresetId>[] = [
  { id: "under5s", label: "Under 5s", maxMs: 5 * SECOND },
  { id: "5sTo30s", label: "5s to 30s", minMs: 5 * SECOND, maxMs: 30 * SECOND },
  { id: "over30s", label: "Over 30s", minMs: 30 * SECOND },
  { id: "over2m", label: "Over 2m", minMs: 2 * MINUTE },
];

/** One millisecond more than the name says: exactly 15s is not over 15s. */
export const STARTUP_PRESETS: DurationPreset<StartupPresetId>[] = [
  { id: "over1s", label: "Over 1s", minMs: SECOND + 1 },
  { id: "over5s", label: "Over 5s", minMs: 5 * SECOND + 1 },
  { id: "over15s", label: "Over 15s", minMs: 15 * SECOND + 1 },
  { id: "over30s", label: "Over 30s", minMs: 30 * SECOND + 1 },
  { id: "over1m", label: "Over 1m", minMs: MINUTE + 1 },
];

export function durationPreset<Id extends string>(
  presets: readonly DurationPreset<Id>[],
  id: Id | null
): DurationPreset<Id> | undefined {
  return presets.find((preset) => preset.id === id);
}
