"use client";

import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import type { PendingOwnershipTransfer } from "@/lib/api-client";
import { requestDay } from "@/lib/org/request-day";

/** The owner's open request, with a new email or a cancel. */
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
  return (
    <Notice role="status" tone="info">
      <div className="flex flex-col gap-3 @xl/settings:flex-row @xl/settings:items-center @xl/settings:justify-between">
        <span className="[overflow-wrap:anywhere]">
          Waiting for <strong className="font-semibold">{pending.name}</strong>{" "}
          to accept ownership. Nothing changes until they do. The request
          expires on {requestDay(pending.expiresAt)}.
        </span>
        {/* The notice's muted text would make the buttons look disabled. */}
        <span className="flex shrink-0 flex-wrap gap-2">
          <Button
            className="text-foreground"
            disabled={working}
            onClick={onResend}
            size="sm"
            variant="outline"
          >
            Resend email
          </Button>
          <Button
            className="text-foreground"
            disabled={working}
            onClick={onCancel}
            size="sm"
            variant="outline"
          >
            Cancel transfer
          </Button>
        </span>
      </div>
    </Notice>
  );
}
