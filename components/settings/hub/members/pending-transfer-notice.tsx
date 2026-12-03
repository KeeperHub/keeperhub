"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import type { PendingOwnershipTransfer } from "@/lib/api-client";
import { requestExpiry } from "@/lib/org/request-expiry";

/** The owner's open request, with a new email or a cancel (asked first). */
export function PendingTransferNotice({
  pending,
  working,
  onResend,
  onCancel,
}: {
  pending: PendingOwnershipTransfer;
  working: boolean;
  onResend: () => void;
  onCancel: () => void;
}): React.ReactElement {
  const [confirming, setConfirming] = useState(false);
  const keepRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);

  // Focus follows the confirm as it opens and closes, once; after a failed
  // cancel it waits until the buttons are enabled again.
  useEffect(() => {
    if (confirming) {
      asked.current = true;
      keepRef.current?.focus();
    } else if (asked.current && !working) {
      asked.current = false;
      cancelRef.current?.focus();
    }
  }, [confirming, working]);

  // The notice's muted text would make the buttons look disabled.
  const button = "text-foreground";
  return (
    <Notice role="status" tone="info">
      <div className="flex flex-col gap-3 @xl/settings:flex-row @xl/settings:items-center @xl/settings:justify-between">
        {confirming ? (
          <span className="[overflow-wrap:anywhere]">
            Cancel the request? The link we sent{" "}
            <strong className="font-semibold">{pending.name}</strong> stops
            working, and a new request asks for your codes again.
          </span>
        ) : (
          <span className="[overflow-wrap:anywhere]">
            Waiting for{" "}
            <strong className="font-semibold">{pending.name}</strong> to accept
            ownership. Nothing changes until they do. The request expires on{" "}
            {requestExpiry(pending.expiresAt)}. Resending sends a new link (the
            old one stops working) and keeps the same expiry time.
          </span>
        )}
        <span className="flex shrink-0 flex-wrap gap-2">
          {confirming ? (
            <>
              <Button
                className={button}
                disabled={working}
                onClick={() => setConfirming(false)}
                ref={keepRef}
                size="sm"
                variant="outline"
              >
                Keep request
              </Button>
              <Button
                disabled={working}
                onClick={() => {
                  setConfirming(false);
                  onCancel();
                }}
                size="sm"
                variant="destructive"
              >
                Cancel request
              </Button>
            </>
          ) : (
            <>
              <Button
                className={button}
                disabled={working}
                onClick={onResend}
                size="sm"
                variant="outline"
              >
                Resend email
              </Button>
              <Button
                className={button}
                disabled={working}
                onClick={() => setConfirming(true)}
                ref={cancelRef}
                size="sm"
                variant="outline"
              >
                Cancel request
              </Button>
            </>
          )}
        </span>
      </div>
    </Notice>
  );
}
