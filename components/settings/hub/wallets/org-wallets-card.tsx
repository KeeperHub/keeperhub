"use client";

import { Pencil, Plus, Wallet } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Notice } from "@/components/ui/notice";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { evmWalletsDowngradeRule } from "@/lib/billing/wallet-copy";
import {
  ADD_WALLET_STATE,
  WALLET_LABEL_MAX_LENGTH,
} from "@/lib/org-wallets/constants";
import type { AddWalletStatus } from "@/lib/org-wallets/types";
import { cn } from "@/lib/utils";
import type { OrgWalletRow } from "@/lib/wallet/types";
import { useOrgEvmWallets } from "@/lib/wallet/use-org-evm-wallets";
import { renameOrgWallet } from "@/lib/wallet/wallet-api";
import { SETTINGS_ROW, SettingsCard } from "../section";
import { AccountAddress } from "./account-address";
import { AddWalletDialog } from "./add-wallet-dialog";

const NOT_AVAILABLE = "Adding a wallet is not available right now.";

const REASON_ID = "addWalletBlockedReason";
const DOWNGRADE_ID = "addWalletDowngraded";

/** Why Add wallet is off (the server's words), or null when the owner can use it. */
function addBlockedReason(
  info: AddWalletStatus,
  isOwner: boolean
): string | null {
  if (
    info.state === ADD_WALLET_STATE.NOT_ENTERPRISE ||
    info.state === ADD_WALLET_STATE.AT_CAP
  ) {
    return info.reason ?? NOT_AVAILABLE;
  }
  // The reason can name a step only an owner can take, so others get the plain line.
  if (info.state === ADD_WALLET_STATE.UNAVAILABLE) {
    return isOwner ? (info.reason ?? NOT_AVAILABLE) : NOT_AVAILABLE;
  }
  if (!isOwner) {
    return "Only an owner of the organization can add wallets.";
  }
  return null;
}

function WalletRow({
  wallet,
  canRename,
  organizationId,
  onRenamed,
}: {
  wallet: OrgWalletRow;
  canRename: boolean;
  organizationId: string;
  onRenamed: () => void;
}): React.ReactElement {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(wallet.label);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pencilRef = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  const errorId = `walletRenameError-${wallet.id}`;

  // Focus goes back to the pencil once editing ends.
  useEffect(() => {
    if (wasEditing.current && !editing) {
      pencilRef.current?.focus();
    }
    wasEditing.current = editing;
  }, [editing]);

  function startEditing(): void {
    setDraft(wallet.label);
    setError(null);
    setEditing(true);
  }

  function stopEditing(): void {
    setError(null);
    setEditing(false);
  }

  async function save(): Promise<void> {
    const next = draft.trim();
    if (next === wallet.label) {
      stopEditing();
      return;
    }
    setSaving(true);
    setError(null);
    const result = await renameOrgWallet(organizationId, wallet.id, next);
    setSaving(false);
    if (!result.ok) {
      setError(result.error.message);
      return;
    }
    stopEditing();
    onRenamed();
  }

  return (
    <li className={cn("flex items-start gap-3 px-2 py-3", SETTINGS_ROW)}>
      <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted">
        <Wallet className="size-4" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        {editing ? (
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              save().catch(() => undefined);
            }}
          >
            <Input
              aria-describedby={error === null ? undefined : errorId}
              aria-invalid={error !== null}
              aria-label={`New label for ${wallet.label}`}
              autoFocus
              className="h-8 w-48 max-w-full"
              disabled={saving}
              maxLength={WALLET_LABEL_MAX_LENGTH}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  stopEditing();
                }
              }}
              value={draft}
            />
            <Button
              disabled={saving || draft.trim().length === 0}
              size="sm"
              type="submit"
            >
              Save
            </Button>
            <Button
              disabled={saving}
              onClick={stopEditing}
              size="sm"
              type="button"
              variant="ghost"
            >
              Cancel
            </Button>
            {error !== null && (
              <span
                className="w-full text-destructive text-xs"
                id={errorId}
                role="alert"
              >
                {error}
              </span>
            )}
          </form>
        ) : (
          <span className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
              {wallet.label}
            </span>
            {wallet.isPrimary && <Badge variant="secondary">Primary</Badge>}
            {!wallet.canSend && (
              <Badge variant="outline">Cannot send yet</Badge>
            )}
            {canRename && (
              <Button
                aria-label={`Rename ${wallet.label}`}
                className="text-muted-foreground hover:text-foreground"
                onClick={startEditing}
                ref={pencilRef}
                size="icon-sm"
                type="button"
                variant="ghost"
              >
                <Pencil className="size-3.5" />
              </Button>
            )}
          </span>
        )}
        <AccountAddress address={wallet.address} always isEvm />
        <span className="text-muted-foreground text-xs [overflow-wrap:anywhere]">
          Recovery email {wallet.email ?? wallet.emailMasked}
        </span>
      </span>
    </li>
  );
}

/**
 * The org's EVM wallets and the owner's Add wallet button. Hidden while the
 * installation offers one wallet per org and the org has only its primary.
 */
export function OrgWalletsCard({
  organizationId,
  organizationName,
  isOwner,
  onCount,
}: {
  organizationId: string;
  organizationName: string;
  isOwner: boolean;
  /** How many wallets the org has, after each load. */
  onCount?: (count: number) => void;
}): React.ReactElement | null {
  const { wallets, addWallet, loading, error, reload } =
    useOrgEvmWallets(organizationId);
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    // A failed load says nothing about the count.
    if (!(loading || error)) {
      onCount?.(wallets.length);
    }
  }, [loading, error, wallets.length, onCount]);

  if (loading) {
    return null;
  }
  if (addWallet === null) {
    return error === null ? null : (
      <SettingsCard bodyClassName="p-2" title="EVM wallets">
        <Notice className="m-2" role="alert" tone="danger">
          {error}{" "}
          <button
            className="underline underline-offset-2"
            onClick={() => {
              reload().catch(() => undefined);
            }}
            type="button"
          >
            Try again
          </button>
        </Notice>
      </SettingsCard>
    );
  }
  const hidden = addWallet.state === ADD_WALLET_STATE.HIDDEN;
  if (hidden && wallets.length <= 1) {
    return null;
  }
  const blocked = addBlockedReason(addWallet, isOwner);
  const downgraded =
    addWallet.state === ADD_WALLET_STATE.NOT_ENTERPRISE && wallets.length > 1;
  const hasAdded = wallets.some((wallet) => !wallet.isPrimary);
  const showCounter =
    addWallet.state === ADD_WALLET_STATE.AVAILABLE ||
    addWallet.state === ADD_WALLET_STATE.AT_CAP;

  const showReason = !(downgraded || hidden) && blocked !== null;
  // Screen readers get the why from the text shown in the card.
  let reasonId: string | undefined;
  if (blocked !== null) {
    reasonId = downgraded ? DOWNGRADE_ID : REASON_ID;
  }

  // aria-disabled, not disabled: a disabled button reports no hover or focus
  // for the tooltip that says why.
  const addButton = (
    <Button
      aria-describedby={reasonId}
      aria-disabled={blocked !== null}
      className={cn(blocked !== null && "cursor-not-allowed opacity-50")}
      onClick={() => blocked === null && setAdding(true)}
      size="sm"
    >
      <Plus className="size-3.5" />
      Add wallet
      {showCounter && (
        <>
          <span aria-hidden="true" className="text-xs opacity-70">
            {wallets.length} of {addWallet.cap}
          </span>
          <span className="sr-only">
            , {wallets.length} of {addWallet.cap} wallets used
          </span>
        </>
      )}
    </Button>
  );

  return (
    <SettingsCard
      action={
        hidden ? undefined : (
          <span className="flex items-center gap-2">
            {blocked === null ? (
              addButton
            ) : (
              <Tooltip>
                <TooltipTrigger asChild>{addButton}</TooltipTrigger>
                <TooltipContent>{blocked}</TooltipContent>
              </Tooltip>
            )}
          </span>
        )
      }
      bodyClassName="p-2"
      description="Each EVM wallet has its own key and recovery email. Workflows sign with the Primary wallet."
      title="EVM wallets"
    >
      {hasAdded && (
        <Notice className="m-2" tone="warning">
          KeeperHub cannot move funds out of an added wallet yet. Do not send
          funds to one.
        </Notice>
      )}
      {downgraded && (
        <div id={DOWNGRADE_ID}>
          <Notice className="m-2" tone="warning">
            Your organization has {wallets.length} EVM wallets.{" "}
            {evmWalletsDowngradeRule()}{" "}
            <Link
              className="underline underline-offset-2"
              href={`/settings/${organizationId}/plans`}
            >
              See plans
            </Link>
          </Notice>
        </div>
      )}
      {/* Said in the card too: phones show no tooltips. */}
      {showReason && (
        <p className="px-2 pt-2 text-muted-foreground text-sm" id={REASON_ID}>
          {blocked}{" "}
          {addWallet.state === ADD_WALLET_STATE.NOT_ENTERPRISE && (
            <Link
              className="underline underline-offset-2"
              href={`/settings/${organizationId}/plans`}
            >
              See plans
            </Link>
          )}
        </p>
      )}
      <ul>
        {wallets.map((wallet) => (
          <WalletRow
            canRename={isOwner}
            key={wallet.id}
            onRenamed={() => {
              reload().catch(() => undefined);
            }}
            organizationId={organizationId}
            wallet={wallet}
          />
        ))}
      </ul>
      <AddWalletDialog
        onChanged={() => {
          reload().catch(() => undefined);
        }}
        onOpenChange={setAdding}
        open={adding}
        organizationId={organizationId}
        organizationName={organizationName}
      />
    </SettingsCard>
  );
}
