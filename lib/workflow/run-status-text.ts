import { NOT_LANDED_LATER } from "@/lib/errors/execution-status";
import { NOT_MINED_YET_TEXT } from "@/lib/workflow/executor/run-outcome-keys";

export type StatusText = {
  /** The status in a word or two, the same on every screen. */
  word: string;
  /** What it means, for its tooltip. */
  sentence: string;
};

const PENDING: StatusText = { word: "Pending", sentence: "Has not run yet." };

const STATUS_TEXT: Readonly<Record<string, StatusText>> = {
  success: { word: "Success", sentence: "Completed successfully." },
  error: { word: "Failed", sentence: "Expand for the error." },
  system_error: {
    word: "System error",
    sentence: "A platform issue. Expand for details.",
  },
  running: { word: "Running", sentence: "Has not finished yet." },
  cancelled: { word: "Cancelled", sentence: "Stopped before it finished." },
  skipped: { word: "Skipped", sentence: "Expand for the reason." },
  not_landed: {
    word: "Not landed",
    sentence: `A bundle was not seen in its target blocks. ${NOT_LANDED_LATER}`,
  },
  unconfirmed: {
    word: "Unconfirmed",
    sentence: `A transaction was sent and ${NOT_MINED_YET_TEXT}`,
  },
};

/** A run's or a step's status in words; pending for one not listed. */
export function statusText(status: string): StatusText {
  return STATUS_TEXT[status] ?? PENDING;
}
