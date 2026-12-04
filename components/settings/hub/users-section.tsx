"use client";

import { UserPlus } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { InviteMemberForm } from "@/components/organization/invite-modal";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { loginIdentifier } from "@/lib/auth/login-identifier";
import { useSession } from "@/lib/auth-client";
import { useOrgMembers } from "./hooks/use-org-members";
import { usePendingTransfer } from "./hooks/use-pending-transfer";
import { InvitationsCard } from "./invitations-card";
import { MemberStats } from "./member-stats";
import { MembersTable } from "./members/members-table";
import { PendingTransferNotice } from "./members/pending-transfer-notice";
import { invitationTiming } from "./relative-time";
import { EmptyState, SectionHeader, SettingsCard } from "./section";
import { useSettingsContext } from "./settings-context";

/** Most privileged first; anything unrecognised sorts last. */
function roleRank(role: string): number {
  if (role === "owner") {
    return 0;
  }
  if (role === "admin") {
    return 1;
  }
  return role === "member" ? 2 : 3;
}

export function UsersSection(): React.ReactElement {
  const { isAdmin, isOwner, organizationId, organizationName } =
    useSettingsContext();
  const { data: session } = useSession();
  const members = useOrgMembers();
  const [query, setQuery] = useState("");
  const [inviting, setInviting] = useState(false);
  const transfer = usePendingTransfer(organizationId, isOwner);
  const { reload: reloadTransfer } = transfer;

  // A role change or removal can close the request.
  useEffect(() => {
    if (members.members) {
      reloadTransfer();
    }
  }, [members.members, reloadTransfer]);

  const currentMemberId =
    members.members.find((m) => m.userId === session?.user?.id)?.id ?? null;

  // Worked out once per member list, not on every keystroke in the search.
  const identifiers = useMemo(
    () =>
      new Map(
        members.members.map((m) => [m.id, loginIdentifier(m.user.email)])
      ),
    [members.members]
  );

  const needle = query.trim().toLowerCase();
  const filtered = members.members
    .filter(
      (m) =>
        !needle ||
        (m.user.name ?? "").toLowerCase().includes(needle) ||
        (m.user.email ?? "").toLowerCase().includes(needle)
    )
    .slice()
    .sort(
      (a, b) =>
        roleRank(a.role) - roleRank(b.role) ||
        (a.user.name ?? a.user.email).localeCompare(b.user.name ?? b.user.email)
    );

  return (
    <>
      <SectionHeader
        description="Everyone in this organization, and everyone invited to it."
        title="Users"
      />

      <MemberStats
        loading={members.loading}
        members={members.members}
        pendingCount={members.invitations.length}
      />

      <SettingsCard
        action={
          <Input
            className="h-8 w-44"
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search members"
            value={query}
          />
        }
        bodyClassName="p-2"
        title="Members"
      >
        {isOwner && transfer.pending && (
          <div className="px-2 pb-2">
            <PendingTransferNotice
              onCancel={() => {
                // The admin may have just accepted: the roles change too.
                transfer
                  .cancel()
                  .then(() => members.refetch())
                  .catch(() => undefined);
              }}
              onResend={() => {
                transfer.resend().catch(() => undefined);
              }}
              pending={transfer.pending}
              working={transfer.working}
            />
          </div>
        )}
        {!members.loading && filtered.length === 0 && (
          <EmptyState>No members match that search.</EmptyState>
        )}
        {(members.loading || filtered.length > 0) && (
          <MembersTable
            canManage={isAdmin}
            currentMemberId={currentMemberId}
            identifiers={identifiers}
            loading={members.loading}
            members={filtered}
            onRemove={members.removeMember}
            onRoleChange={members.changeRole}
            transfer={
              isOwner && organizationId && organizationName
                ? {
                    organizationId,
                    organizationName,
                    pending: transfer.pending,
                    onRequested: async (member, sent) => {
                      await transfer.afterRequest(member, sent);
                      if (!sent) {
                        await members.refetch();
                      }
                    },
                  }
                : undefined
            }
            updatingId={members.updatingId}
          />
        )}
      </SettingsCard>

      {isAdmin && (
        <InvitationsCard
          action={
            <Button onClick={() => setInviting((v) => !v)} size="sm">
              <UserPlus className="size-3.5" />
              Invite
            </Button>
          }
          before={
            inviting && (
              <div className="mb-3 rounded-lg border p-4">
                <InviteMemberForm
                  compact
                  onDone={() => setInviting(false)}
                  onInvited={() => {
                    members.refetch().catch(() => undefined);
                  }}
                />
              </div>
            )
          }
          description="People invited to this organization who have not joined yet. Resending issues a new link and invalidates the old one."
          emptyLabel="No invitations are outstanding."
          loading={members.invitationsLoading}
          onCancel={(id) => {
            members.cancelInvitation(id).catch(() => undefined);
          }}
          onResend={(id) => {
            const invitation = members.invitations.find((i) => i.id === id);
            if (invitation) {
              members.resendInvitation(invitation).catch(() => undefined);
            }
          }}
          rows={members.invitations.map((inv) => ({
            badge: inv.role,
            // Wallet invitees carry a synthetic address rather than a mailbox,
            // and are never emailed, so show the wallet they sign in with.
            label: loginIdentifier(inv.email).shown,
            expired: inv.expiresAt
              ? new Date(inv.expiresAt) < new Date()
              : false,
            id: inv.id,
            meta: invitationTiming(inv.createdAt, inv.expiresAt),
          }))}
          title="Invitations sent"
        />
      )}
    </>
  );
}
