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
      return scheduleSourceTime(message.triggerTime, "trigger_time");
    case "block": {
      // Messages that fail the schema still arrive while HMAC mode only warns.
      const data = message.triggerData as
        | typeof message.triggerData
        | undefined;
      // A missed-slot run carries the previous block's time as blockTimestamp.
      return sourceTimeFromSeconds(
        data?.missedSlot === true
          ? data.slotTimestamp
          : (data?.blockTimestamp ?? data?.blockTime),
        "block_time"
      );
    }
    case "event":
      return sourceTimeFromIso(message.sourceAt, "source_at");
    case "upstream":
      return sourceTimeFromSeconds(
        message.triggerData?.publishTime,
        "publish_time"
      );
    default:
      return null;
  }
}
