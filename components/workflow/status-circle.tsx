import {
  Ban,
  Check,
  CircleOff,
  Clock,
  Hourglass,
  Loader2,
  SkipForward,
  X,
} from "lucide-react";
import type { JSX } from "react";

// A successful bundle step that did not land, or sent nothing: shown neutral.
export const STEP_NOT_INCLUDED = "not_included";
export const STEP_PUBLIC_PENDING = "public_pending";
export const STEP_SKIPPED_IN_FLIGHT = "skipped_in_flight";
export const STEP_WAITING = "waiting_not_before";

/** The icon in the circle of a run or step. */
export function getStatusIcon(status: string): JSX.Element {
  switch (status) {
    case "success":
      return <Check className="h-3 w-3 text-white" />;
    case "error":
    case "system_error":
      return <X className="h-3 w-3 text-white" />;
    case "running":
      return <Loader2 className="h-3 w-3 animate-spin text-white" />;
    case "cancelled":
      return <Ban className="h-3 w-3 text-white" />;
    case "skipped":
      return <SkipForward className="h-3 w-3 text-white" />;
    case "not_landed":
    case STEP_NOT_INCLUDED:
      return <CircleOff className="h-3 w-3 text-white" />;
    case "unconfirmed":
    case STEP_PUBLIC_PENDING:
      return <Hourglass className="h-3 w-3 text-white" />;
    case STEP_SKIPPED_IN_FLIGHT:
      return <SkipForward className="h-3 w-3 text-white" />;
    case STEP_WAITING:
      return <Clock className="h-3 w-3 text-white" />;
    default:
      return <Clock className="h-3 w-3 text-white" />;
  }
}

/** The colour of that circle. */
export function getStatusDotClass(status: string): string {
  switch (status) {
    case "success":
      return "bg-green-600";
    case "error":
      return "bg-red-600";
    case "system_error":
      return "bg-amber-600";
    case "running":
      return "bg-blue-600";
    case "cancelled":
      return "bg-orange-500";
    // Neutral: sent nothing (refused or skipped) or not included, not a failure.
    case "skipped":
    case "unconfirmed":
    case STEP_NOT_INCLUDED:
    case STEP_SKIPPED_IN_FLIGHT:
    case STEP_WAITING:
    case STEP_PUBLIC_PENDING:
      return "bg-muted-foreground";
    // One shade darker than the swatch, like the other dots: the white icon needs 3:1.
    case "not_landed":
      return "bg-teal-600";
    default:
      return "bg-muted-foreground";
  }
}
