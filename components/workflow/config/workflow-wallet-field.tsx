"use client";

import { useAtomValue, useSetAtom } from "jotai";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { WalletOption } from "@/components/org-wallets/wallet-option";
import {
  WalletPlanNote,
  walletsEditable,
} from "@/components/org-wallets/wallet-plan-note";
import {
  WorkflowWalletDialog,
  type WorkflowWalletPair,
} from "@/components/org-wallets/workflow-wallet-dialog";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { authClient } from "@/lib/auth-client";
import { workflowWalletRevisionAtom } from "@/lib/wallet/use-open-workflow-wallet";
import {
  fetchWorkflowWallet,
  type WalletCallResult,
  type WalletChoice,
  type WorkflowWallet,
  walletName,
  workflowAssignmentsHref,
} from "@/lib/wallet/wallet-api";
import {
  currentWorkflowIdAtom,
  currentWorkflowNameAtom,
} from "@/lib/workflow/store";
import type { WorkflowWalletUse } from "@/lib/workflow/web3-connection";

const NONE = "none";
const WALLET_ID = "workflowWallet";
const FALLBACK_ID = "workflowFallbackWallet";

const EVERY_STEP = "Applies to every EVM signing step of this workflow.";

/** What the two wallets mean for this step. */
function noteFor(use: WorkflowWalletUse, setting: WorkflowWallet): string {
  if (use === "no-fallback") {
    return "This step signs with the workflow's wallet and never uses the fallback.";
  }
  if (use === "safe") {
    return "This step sends from a Safe, which the primary wallet signs for, so it uses neither wallet above.";
  }
  if (use === "falls-back" || !setting.safeSender) {
    return EVERY_STEP;
  }
  const onPrimary = setting.wallets.some(
    (wallet) => wallet.isPrimary && wallet.id === setting.walletId
  );
  return onPrimary
    ? "On chains where your organization's Safe sends, this step sends from the Safe and never uses the fallback."
    : "This step sends from the workflow's wallet, not your organization's Safe, since only the primary wallet signs for a Safe.";
}

/** A failed reread keeps what is on screen rather than hiding the field. */
export function keptSetting(
  shown: WorkflowWallet | null,
  result: WalletCallResult<WorkflowWallet>,
  workflowId: string
): WorkflowWallet | null {
  if (result.ok) {
    return result.data;
  }
  return shown?.workflowId === workflowId ? shown : null;
}

/** The workflow's wallet and fallback, shown in each EVM signing step. */
export function WorkflowWalletField({
  use,
}: {
  use: WorkflowWalletUse;
}): React.ReactElement | null {
  const workflowId = useAtomValue(currentWorkflowIdAtom);
  const workflowName = useAtomValue(currentWorkflowNameAtom);
  const { data: organization } = authClient.useActiveOrganization();
  const bumpRevision = useSetAtom(workflowWalletRevisionAtom);
  const [setting, setSetting] = useState<WorkflowWallet | null>(null);
  // The setting when the change was picked, so a reread does not rewrite the dialog.
  const [pending, setPending] = useState<{
    current: WorkflowWalletPair;
    next: WorkflowWalletPair;
  } | null>(null);
  // Only the latest read lands: one for another workflow, or overtaken, is dropped.
  const latestRead = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    if (!workflowId) {
      setSetting(null);
      return;
    }
    latestRead.current += 1;
    const read = latestRead.current;
    const result = await fetchWorkflowWallet(workflowId);
    if (read !== latestRead.current) {
      return;
    }
    setSetting((shown) => keptSetting(shown, result, workflowId));
  }, [workflowId]);
  const reload = useCallback((): void => {
    load().catch(() => undefined);
  }, [load]);
  // After a save or a refusal, the toolbar reads the wallets again too.
  const refreshAll = (): void => {
    bumpRevision((revision) => revision + 1);
    reload();
  };

  useEffect(reload, [reload]);

  // One wallet leaves nothing to choose, so the field stays out of the way.
  if (
    !(workflowId && setting) ||
    setting.workflowId !== workflowId ||
    setting.wallets.length < 2
  ) {
    return null;
  }

  const pick = (next: WorkflowWalletPair): void =>
    setPending({
      current: {
        walletId: setting.walletId,
        fallbackWalletId: setting.fallbackWalletId,
      },
      next,
    });
  const editable = walletsEditable(setting);
  const offered = (ids: string[]): WalletChoice[] =>
    setting.wallets.filter((wallet) => ids.includes(wallet.id));
  const walletLabel = walletName(setting.wallets, setting.walletId);
  const fallbackLabel = walletName(setting.wallets, setting.fallbackWalletId);

  return (
    <section
      aria-labelledby="workflowWalletTitle"
      className="space-y-3 rounded-lg border p-3"
      data-testid="workflow-wallet-field"
    >
      <h3 className="font-medium text-sm" id="workflowWalletTitle">
        Workflow wallet
      </h3>
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2">
        <Label className="text-muted-foreground" htmlFor={WALLET_ID}>
          Wallet
        </Label>
        <Select
          disabled={!editable}
          onValueChange={(walletId) =>
            pick({
              walletId,
              fallbackWalletId:
                setting.fallbackWalletId === walletId
                  ? null
                  : setting.fallbackWalletId,
            })
          }
          value={setting.walletId}
        >
          <SelectTrigger className="w-full" id={WALLET_ID} title={walletLabel}>
            <SelectValue>
              <span className="truncate">{walletLabel}</span>
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {offered(setting.walletChoices).map((wallet) => (
              <WalletOption key={wallet.id} wallet={wallet} />
            ))}
          </SelectContent>
        </Select>
        <Label className="text-muted-foreground" htmlFor={FALLBACK_ID}>
          Fallback
        </Label>
        <Select
          disabled={!editable}
          onValueChange={(value) =>
            pick({
              walletId: setting.walletId,
              fallbackWalletId: value === NONE ? null : value,
            })
          }
          value={setting.fallbackWalletId ?? NONE}
        >
          <SelectTrigger
            className="w-full"
            id={FALLBACK_ID}
            title={fallbackLabel}
          >
            <SelectValue>
              <span className="truncate">{fallbackLabel}</span>
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>None</SelectItem>
            {offered(setting.fallbackChoices).map((wallet) => (
              <WalletOption
                key={wallet.id}
                note={
                  wallet.id === setting.walletId ? "workflow wallet" : undefined
                }
                wallet={wallet}
              />
            ))}
          </SelectContent>
        </Select>
      </div>
      <p className="text-muted-foreground text-xs">
        {noteFor(use, setting)}{" "}
        {editable && "Saving asks for your authenticator code."}
        {!setting.canChange && "Owners and admins can change them."}
        {organization && (
          <>
            {" "}
            <Link
              className="underline"
              href={workflowAssignmentsHref(organization.id)}
            >
              All workflow assignments
            </Link>
          </>
        )}
      </p>
      <WalletPlanNote view={setting} />
      {pending && (
        <WorkflowWalletDialog
          current={pending.current}
          next={pending.next}
          onCancel={() => setPending(null)}
          onRefused={refreshAll}
          onSaved={(saved) => {
            setSetting({ ...setting, ...saved });
            setPending(null);
            // Off the plan the choices follow the saved wallets.
            refreshAll();
          }}
          wallets={setting.wallets}
          workflowId={workflowId}
          workflowName={workflowName || null}
        />
      )}
    </section>
  );
}
