import { type ReactNode, useEffect, useState } from "react";
import { Spinner } from "../ui/spinner";

// Also the pause between two steps; most checks end within it.
const SHOWN_AFTER_MS = 2000;

/**
 * The line under a run's steps while its transactions are read once more
 * before the result is saved. Give it the last step's end as key: each step
 * starts the wait again. Counted here, so a wrong device clock does not matter.
 */
export function CheckingTransactions(): ReactNode {
  const [isShown, setIsShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setIsShown(true), SHOWN_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  // The status region is there before its text, so that the text is announced.
  return (
    <div role="status">
      {isShown && (
        <div
          className="flex items-center gap-3 px-4 pb-4 text-foreground/70 text-xs"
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
