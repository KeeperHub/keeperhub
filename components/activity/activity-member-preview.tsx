"use client";

import { Info } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { groupByDate } from "@/lib/activity/time-groups";
import type { SecurityAuditEvent } from "@/lib/api-client";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { cn } from "@/lib/utils";
import { DAY_MS, HOUR_MS } from "@/lib/utils/duration";
import { ActivityRow } from "./activity-row";
import {
  PHONE_PAGE_FILL,
  PHONE_PAGE_SCROLLER,
  PHONE_STICKY_HEADING,
} from "./phone-scroll";

// Synthetic sample rows shown to members, who can't read the real audit log
// (the endpoint 403s them). Names/emails are fictional and IPs are from the
// 203.0.113.0/24 documentation range, so nothing real ever reaches a member's
// browser.
function buildSampleEvents(now: number): SecurityAuditEvent[] {
  return [
    {
      id: "sample-1",
      action: AUDIT_ACTIONS.workflowUpdated,
      resourceType: AUDIT_RESOURCE_TYPES.workflow,
      resourceId: null,
      resourceName: "Treasury rebalance",
      version: 8,
      createdAt: new Date(now - 2 * HOUR_MS).toISOString(),
      diff: [{ kind: "E", path: ["schedule"], lhs: "Daily", rhs: "Hourly" }],
      metadata: { ip: "203.0.113.10", country: "US" },
      actor: {
        id: "sample-a",
        name: "Jordan Lee",
        email: "jordan@example.com",
        role: "admin",
      },
      // Shows how an edit made with a shared key reads: attributed to the
      // key's creator, labelled with the key that actually made it.
      credential: { authMethod: "api-key", apiKeyName: "Automation key" },
    },
    {
      id: "sample-2",
      action: AUDIT_ACTIONS.integrationCreated,
      resourceType: AUDIT_RESOURCE_TYPES.integration,
      resourceId: null,
      resourceName: "Discord",
      version: null,
      createdAt: new Date(now - 6 * HOUR_MS).toISOString(),
      diff: null,
      metadata: { ip: "203.0.113.24", country: "DE" },
      actor: {
        id: "sample-b",
        name: "Sam Rivera",
        email: "sam@example.com",
        role: "owner",
      },
      credential: { authMethod: "session", apiKeyName: null },
    },
    {
      id: "sample-3",
      action: AUDIT_ACTIONS.memberInvited,
      resourceType: AUDIT_RESOURCE_TYPES.member,
      resourceId: null,
      resourceName: null,
      version: null,
      createdAt: new Date(now - DAY_MS - 3 * HOUR_MS).toISOString(),
      diff: null,
      metadata: { ip: "203.0.113.51", country: "GB" },
      actor: {
        id: "sample-c",
        name: "Avery Stone",
        email: "avery@example.com",
        role: "owner",
      },
      credential: { authMethod: "session", apiKeyName: null },
    },
    {
      id: "sample-4",
      action: AUDIT_ACTIONS.apiKeyRevoked,
      resourceType: AUDIT_RESOURCE_TYPES.apiKey,
      resourceId: null,
      resourceName: "CI deploy key",
      version: null,
      createdAt: new Date(now - 2 * DAY_MS).toISOString(),
      diff: null,
      metadata: { ip: "203.0.113.77", country: "US" },
      actor: {
        id: "sample-d",
        name: "Jordan Lee",
        email: "jordan@example.com",
        role: "admin",
      },
      credential: { authMethod: "session", apiKeyName: null },
    },
  ];
}

/**
 * Members can see that an activity log exists, but not its contents. This shows
 * a labelled sample of the page with a banner pointing to the role that unlocks
 * the real data. It never calls the audit endpoint -- the rows are mock data.
 */
export function ActivityMemberPreview(): ReactNode {
  const groups = useMemo(() => {
    const events = buildSampleEvents(Date.now());
    return groupByDate(events, (e) => e.createdAt);
  }, []);

  return (
    // Same phone layout as the admin feed: the whole page scrolls.
    <div
      className={cn(
        "pointer-events-auto fixed inset-0 flex flex-col overflow-hidden bg-sidebar",
        PHONE_PAGE_SCROLLER
      )}
    >
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col transition-[margin-left] duration-200 ease-out md:ml-[var(--nav-content-offset,var(--nav-sidebar-width,60px))]",
          PHONE_PAGE_FILL
        )}
      >
        <div
          className={cn(
            "flex min-h-0 flex-1 flex-col gap-6 p-6 pt-[calc(5rem+var(--app-banner-height,0px))] max-sm:gap-4 max-sm:px-4 max-sm:pb-[max(1rem,env(safe-area-inset-bottom))]",
            PHONE_PAGE_FILL
          )}
        >
          <div className="space-y-1">
            <h1 className="font-semibold text-2xl tracking-tight">
              Organization activity
            </h1>
            <p className="text-muted-foreground text-sm">
              Recent security-sensitive actions across your organization.
            </p>
          </div>

          <div className="flex items-start gap-3 rounded-lg border border-border bg-muted/40 p-4">
            <Info className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
            <div className="space-y-0.5">
              <p className="font-medium text-sm">Sample activity</p>
              <p className="text-muted-foreground text-sm">
                This is example data. The full organization activity log is
                visible to Owners and Admins.
              </p>
            </div>
          </div>

          <div
            className={cn(
              "thin-scrollbar min-h-0 flex-1 overflow-y-auto max-sm:overflow-visible",
              PHONE_PAGE_FILL
            )}
          >
            {groups.map((group) => (
              <div key={group.label}>
                <p
                  className={cn(
                    "sticky top-0 z-10 mb-2 border-border/60 border-b bg-background pt-6 pb-2 font-medium text-muted-foreground text-xs uppercase tracking-wide first:pt-0",
                    PHONE_STICKY_HEADING
                  )}
                >
                  {group.label}
                </p>
                <ul>
                  {group.items.map((event) => (
                    <ActivityRow event={event} key={event.id} />
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
