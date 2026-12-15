"use client";

import { useEffect, useState } from "react";
import { fetchOrgWallets } from "@/lib/wallet/wallet-api";

// A hung check must not keep Delete disabled.
const CHECK_TIMEOUT_MS = 10_000;

type AddedWalletsCheck =
  | { status: "checking" }
  | { status: "failed" }
  | { status: "done"; labels: string[] };

/** Loads the org's added EVM wallets while a delete dialog is open. */
export function useAddedWalletsCheck(
  organizationId: string | null,
  enabled: boolean
): AddedWalletsCheck {
  const [check, setCheck] = useState<AddedWalletsCheck>({
    status: "checking",
  });

  useEffect(() => {
    if (!(enabled && organizationId)) {
      return;
    }
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (next: AddedWalletsCheck): void => {
      if (live) {
        live = false;
        clearTimeout(timer);
        setCheck(next);
      }
    };
    timer = setTimeout(() => settle({ status: "failed" }), CHECK_TIMEOUT_MS);
    setCheck({ status: "checking" });
    fetchOrgWallets(organizationId)
      .then((result) => {
        settle(
          result.ok
            ? {
                status: "done",
                labels: result.data.wallets
                  .filter((wallet) => !wallet.isPrimary)
                  .map((wallet) => wallet.label),
              }
            : { status: "failed" }
        );
      })
      .catch(() => settle({ status: "failed" }));
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [organizationId, enabled]);

  return check;
}

function warningText(
  check: AddedWalletsCheck,
  isActiveOrg: boolean
): string | null {
  if (check.status === "failed") {
    const where = isActiveOrg
      ? "Open Settings > Wallets to check."
      : "Switch to this organization and open Settings > Wallets to check.";
    return `Could not check for added wallets. Any added wallet is removed with the organization, and funds in it can then only be recovered through support. ${where}`;
  }
  if (check.status === "checking") {
    return "Checking this organization's wallets...";
  }
  if (check.labels.length === 0) {
    return null;
  }
  return `Added wallets (${check.labels.join(", ")}) are removed from KeeperHub with the organization. Funds in them can then only be recovered through support.`;
}

/** Warns before an organization with added EVM wallets is deleted. */
export function AddedWalletsWarning({
  check,
  isActiveOrg,
}: {
  check: AddedWalletsCheck;
  /** Whether the org being deleted is the one Settings shows. */
  isActiveOrg: boolean;
}): React.ReactElement {
  const text = warningText(check, isActiveOrg);
  // Mounted from the start, so screen readers announce the result.
  return (
    <span
      aria-live="polite"
      className={
        check.status === "checking"
          ? "mt-2 block text-muted-foreground empty:hidden"
          : "mt-2 block font-medium text-foreground [overflow-wrap:anywhere] empty:hidden"
      }
      role="status"
    >
      {text}
    </span>
  );
}
