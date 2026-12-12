"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useState } from "react";
import { NoWalletSection } from "@/components/overlays/wallet/no-wallet-section";
import { DeploySafeFlow } from "@/components/safe/deploy-safe-card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useSession } from "@/lib/auth-client";
import { useOrgWallet } from "@/lib/wallet/use-org-wallet";
import { useSafeReconcile } from "@/lib/wallet/use-safe-reconcile";
import { useWalletAccounts } from "@/lib/wallet/use-wallet-accounts";
import { ASSIGNMENTS_TAB } from "@/lib/wallet/wallet-api";
import { SectionHeader, SettingsCard, StatTile } from "./section";
import { useSettingsContext } from "./settings-context";
import { AccountsTable } from "./wallets/accounts-table";
import { OrgWalletsCard } from "./wallets/org-wallets-card";
import { WorkflowAssignments } from "./wallets/workflow-assignments";

const ACCOUNTS_TAB = "accounts";

export function WalletsSection(): React.ReactElement {
  const { data: session } = useSession();
  const { isAdmin, isOwner, organizationId, organizationName, revision } =
    useSettingsContext();
  const [deploying, setDeploying] = useState(false);
  // The EVM wallets card's count, which follows adds without a page load.
  const [cardWallets, setCardWallets] = useState<{
    organizationId: string | null;
    count: number;
  } | null>(null);
  const onCount = useCallback(
    (count: number) => setCardWallets({ organizationId, count }),
    [organizationId]
  );
  const state = useOrgWallet();
  const accounts = useWalletAccounts({
    chains: state.chains,
    safes: state.safes,
    solanaAddress: state.walletData?.solanaAddress,
    solanaIsTestnet: state.solanaIsTestnet,
    walletAddress: state.walletData?.walletAddress,
  });

  const { reconciling, reconcile } = useSafeReconcile(state.fetchSafes);
  const withdrawable = state.walletLoading ? 0 : state.buildAssets().length;

  const router = useRouter();
  const searchParams = useSearchParams();
  // Workflow assignments matter only once there is a wallet besides the primary.
  const cardCount =
    cardWallets?.organizationId === organizationId ? cardWallets.count : null;
  const walletCount = cardCount ?? state.walletData?.wallets?.length ?? 0;
  const hasAssignments = organizationId !== null && walletCount > 1;
  const tab =
    hasAssignments && searchParams.get("tab") === ASSIGNMENTS_TAB
      ? ASSIGNMENTS_TAB
      : ACCOUNTS_TAB;
  const goTo = (next: string): void => {
    const params = new URLSearchParams(searchParams.toString());
    if (next === ASSIGNMENTS_TAB) {
      params.set("tab", ASSIGNMENTS_TAB);
    } else {
      params.delete("tab");
    }
    const search = params.toString();
    router.replace(search ? `?${search}` : "?", { scroll: false });
  };

  const closeDeploy = (): void => {
    setDeploying(false);
    state.loadWallet().catch(() => undefined);
  };

  const accountsTab = (
    <>
      <div className="grid gap-4 @xs/settings:grid-cols-3 @max-xl/settings:gap-2">
        <StatTile
          hint="Managed signer plus any Safes"
          label="Accounts"
          loading={state.walletLoading}
          value={String(accounts.all.length)}
        />
        <StatTile
          hint={state.safes.length > 0 ? "Deployed on chain" : "None deployed"}
          label="Safe smart accounts"
          loading={state.walletLoading}
          value={String(state.safes.length)}
        />
        <StatTile
          hint={
            state.isLoadingBalances ? "Reading balances" : "Ready to withdraw"
          }
          label="Fundable assets"
          loading={state.walletLoading}
          tone={withdrawable > 0 ? "accent" : "neutral"}
          value={String(withdrawable)}
        />
      </div>

      <SettingsCard
        bodyClassName="p-2"
        description="Open an account to see its assets, policies, key export and recovery."
        title="Accounts"
      >
        {(state.walletLoading || state.walletData?.hasWallet) && (
          <AccountsTable
            accounts={accounts}
            canManage={isAdmin}
            finding={reconciling}
            loading={state.walletLoading}
            onAddSafe={() => setDeploying(true)}
            onFindExisting={() => {
              reconcile().catch(() => undefined);
            }}
          />
        )}
        {!(state.walletLoading || state.walletData?.hasWallet) && (
          <NoWalletSection
            initialEmail={session?.user?.email ?? ""}
            isAdmin={isAdmin}
            onCreateWallet={state.handleCreateWallet}
          />
        )}
      </SettingsCard>

      {organizationId && state.walletData?.hasWallet && (
        <OrgWalletsCard
          isOwner={isOwner}
          key={`${organizationId}-${revision}`}
          onCount={onCount}
          organizationId={organizationId}
          organizationName={organizationName ?? "your organization"}
        />
      )}

      {deploying && (
        <SettingsCard
          description="Deploy a Safe smart wallet per network. Safes hold funds and sign workflow transactions independently from the EVM account."
          title="Deploy a Safe"
        >
          {isOwner ? (
            <DeploySafeFlow onCancel={closeDeploy} onComplete={closeDeploy} />
          ) : (
            <p className="text-muted-foreground text-sm">
              Only the organization owner can deploy a Safe.
            </p>
          )}
        </SettingsCard>
      )}
    </>
  );

  return (
    <>
      <SectionHeader
        description={
          tab === ASSIGNMENTS_TAB
            ? "Every account this organization can sign with, and the workflows that use them."
            : "Every account this organization can sign with. Open one to see its assets, policies and key settings."
        }
        title="Wallets"
      />

      {hasAssignments && organizationId ? (
        <Tabs className="gap-4 md:gap-6" onValueChange={goTo} value={tab}>
          <TabsList
            aria-label="Wallets sections"
            className="grid h-10 w-full grid-cols-2 sm:w-fit"
          >
            <TabsTrigger value={ACCOUNTS_TAB}>Accounts</TabsTrigger>
            <TabsTrigger value={ASSIGNMENTS_TAB}>
              Workflow assignments
            </TabsTrigger>
          </TabsList>
          <TabsContent
            className="flex flex-col gap-4 md:gap-6"
            value={ACCOUNTS_TAB}
          >
            {accountsTab}
          </TabsContent>
          <TabsContent
            className="flex flex-col gap-4 md:gap-6"
            value={ASSIGNMENTS_TAB}
          >
            <WorkflowAssignments
              key={organizationId}
              organizationId={organizationId}
            />
          </TabsContent>
        </Tabs>
      ) : (
        accountsTab
      )}
    </>
  );
}
