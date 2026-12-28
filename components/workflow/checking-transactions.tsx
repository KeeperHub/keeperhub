import { type ReactNode, useEffect, useState } from "react";
import { serverNow } from "@/lib/server-clock";
import type { TransactionCheck } from "@/lib/workflow/checking-transactions";
import { Spinner } from "../ui/spinner";

// Also the pause between two steps; most checks end within it.
const SHOWN_AFTER_MS = 2000;

/**
 * The line under a run's steps while its transactions are read once more
 * before the result is saved. It goes once the check must be over: a run that
 * still runs then has stalled. Give it the check's start as key: each step
 * starts the wait again.
 */
export function CheckingTransactions({
  startedAt,
  endsBy,
}: TransactionCheck): ReactNode {
  const [isShown, setIsShown] = useState(false);
  useEffect(() => {
    // With a clock that is behind, it is counted from now.
    const left = Math.min(endsBy - serverNow(), endsBy - startedAt);
    if (left <= SHOWN_AFTER_MS) {
      setIsShown(false);
      return;
    }
    const show = setTimeout(() => setIsShown(true), SHOWN_AFTER_MS);
    const hide = setTimeout(() => setIsShown(false), left);
    return () => {
      clearTimeout(show);
      clearTimeout(hide);
    };
  }, [startedAt, endsBy]);
  // The status region is there before its text, so that the text is announced.
  return (
    <div role="status">
      {isShown && (
        <div
          className="flex items-center gap-2 pt-1.5 pl-5.5 text-foreground/70 text-xs"
          data-testid="checking-transactions"
        >
          <span
            aria-hidden="true"
            className="flex w-5 shrink-0 justify-center"
          >
            <Spinner className="size-3" />
          </span>
          Checking transactions
        </div>
      )}
    </div>
  );
}
