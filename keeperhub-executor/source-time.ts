import {
  scheduleSourceTime,
  sourceTimeFromIso,
  sourceTimeFromSeconds,
} from "../lib/workflow/run-times";
import type { ExecutorMessage } from "./types";

/** When the thing that caused this run happened, or null when the message does not say. */
export function messageSourceTime(message: ExecutorMessage): Date | null {
  switch (message.triggerType) {
    case "schedule":
      return scheduleSourceTime(message.triggerTime);
    case "block": {
      const data = message.triggerData;
      // A missed-slot run carries the previous block's time as blockTimestamp.
      return sourceTimeFromSeconds(
        data.missedSlot === true
          ? data.slotTimestamp
          : (data.blockTimestamp ?? data.blockTime)
      );
    }
    case "event":
      return sourceTimeFromIso(message.sourceAt);
    case "upstream":
      return sourceTimeFromSeconds(message.triggerData.publishTime);
    default:
      return null;
  }
}
