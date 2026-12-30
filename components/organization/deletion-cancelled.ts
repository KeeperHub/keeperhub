import { toast } from "sonner";
import { requestExpiry } from "@/lib/org/request-expiry";

/** After a cancel, with the plan the Owner had cancelled for the delete. */
export function showDeletionCancelled(
  name: string,
  planUntil: string | null | undefined,
  openBilling: () => void
): void {
  const plan = planUntil
    ? ` Its plan stays cancelled and is valid until ${requestExpiry(planUntil)}.`
    : "";
  toast.success(`The deletion was cancelled. ${name} stays.${plan}`, {
    action: planUntil
      ? { label: "Open Billing", onClick: openBilling }
      : undefined,
  });
}
