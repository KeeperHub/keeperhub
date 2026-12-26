import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { platformSwitches } from "@/lib/db/schema";
import { ErrorCategory, logSystemWarn } from "@/lib/logging";

/**
 * Switches an operator flips in SQL, no restart (rows in platform_switches):
 * bundle_send stops new bundle sends, skip_if_running dispatches every block
 * as if the option were off, missed_slot_runs stops missed-slot runs,
 * run_times stops recording when runs were caused, picked up and started.
 */
export const PLATFORM_SWITCHES = [
  "bundle_send",
  "skip_if_running",
  "missed_slot_runs",
  "run_times",
] as const;

type PlatformSwitch = (typeof PLATFORM_SWITCHES)[number];

/** How long one read of the switches is reused; a flip takes effect within this. */
export const SWITCH_CACHE_MS = 15_000;

/** Off when no read has worked yet in this process: stopping bundles costs nothing, as nothing is signed. */
export const OFF_BEFORE_FIRST_READ: readonly PlatformSwitch[] = ["bundle_send"];

// fromRead: false while no read has worked in this process (off is then OFF_BEFORE_FIRST_READ).
type Cache = { readAt: number; off: ReadonlySet<string>; fromRead: boolean };

let cache: Cache | undefined;
let pending: Promise<Cache> | undefined;

async function readSwitches(now: number): Promise<Cache> {
  const rows = await db
    .select({ name: platformSwitches.name })
    .from(platformSwitches)
    .where(eq(platformSwitches.off, true));
  return {
    readAt: now,
    off: new Set(rows.map((row) => row.name)),
    fromRead: true,
  };
}

/**
 * The switches turned off, read at most once per SWITCH_CACHE_MS. A failed
 * read keeps the last answer, or before the first OFF_BEFORE_FIRST_READ.
 */
async function switchedOff(
  now: number = Date.now()
): Promise<ReadonlySet<string>> {
  return (await currentSwitches(now)).off;
}

async function currentSwitches(now: number): Promise<Cache> {
  if (cache && now - cache.readAt < SWITCH_CACHE_MS) {
    return cache;
  }
  pending ??= readSwitches(now).finally(() => {
    pending = undefined;
  });
  try {
    cache = await pending;
  } catch (error) {
    logSystemWarn(
      ErrorCategory.DATABASE,
      "[PlatformSwitches] Could not read the switches; keeping the last answer",
      error
    );
    // Retry after another cache period, not on every call.
    cache = {
      readAt: now,
      off: cache?.off ?? new Set(OFF_BEFORE_FIRST_READ),
      fromRead: cache?.fromRead ?? false,
    };
  }
  return cache;
}

/** Whether an operator turned this switch off. */
export async function isSwitchedOff(
  name: PlatformSwitch,
  now?: number
): Promise<boolean> {
  return (await switchedOff(now)).has(name);
}

/**
 * A switch's state: off only when an operator turned it off (a read said so, the last good one when a later
 * read fails); "unread" when it counts as off only because no read has worked yet in this process.
 */
export async function switchState(
  name: PlatformSwitch,
  now: number = Date.now()
): Promise<"on" | "off" | "unread"> {
  const current = await currentSwitches(now);
  if (!current.off.has(name)) {
    return "on";
  }
  return current.fromRead ? "off" : "unread";
}

/** For tests: forget the cached read. */
export function resetPlatformSwitchCache(): void {
  cache = undefined;
  pending = undefined;
}
