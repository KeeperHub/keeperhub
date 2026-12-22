import { captureMessage } from "@sentry/nextjs";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import {
  AUDIT_ACTIONS,
  type AuditAction,
  type AuditResourceType,
} from "@/lib/security/audit-actions";

/**
 * Audit actions that are irreversible or move funds/permissions and so warrant
 * an active signal (Sentry warning) on top of the passive log, so a responder
 * sees them promptly rather than only on a later trail review. The before/after
 * diff is deliberately NOT forwarded -- only identifiers -- so no secret or
 * payload leaves through the alert channel.
 */
const HIGH_RISK_ACTIONS: ReadonlySet<string> = new Set<AuditAction>([
  AUDIT_ACTIONS.walletPrivateKeyExported,
  AUDIT_ACTIONS.walletFundsWithdrawn,
  AUDIT_ACTIONS.agenticWalletHmacRotated,
  AUDIT_ACTIONS.agenticWalletLinked,
  AUDIT_ACTIONS.safeRoleInstalled,
  AUDIT_ACTIONS.safeRoleUpdated,
  AUDIT_ACTIONS.safeRoleAllowanceCreated,
  AUDIT_ACTIONS.safeRoleAllowanceRevoked,
  AUDIT_ACTIONS.orgDeactivated,
  AUDIT_ACTIONS.orgOwnershipTransferred,
  AUDIT_ACTIONS.accountDeactivated,
  // An extra signing wallet: the owners' only signal of a taken-over session.
  AUDIT_ACTIONS.orgWalletAdded,
]);

export function isHighRiskAuditAction(action: string): boolean {
  return HIGH_RISK_ACTIONS.has(action);
}

export type HighRiskAlert = {
  action: AuditAction;
  actorUserId: string | null;
  actorLabel?: string | null;
  organizationId: string | null;
  resourceType?: AuditResourceType | null;
  resourceId?: string | null;
};

/**
 * Fan a high-risk audit action out to Sentry as a warning. Best-effort and
 * non-throwing: alerting must never break the audited action. No-op for
 * non-high-risk actions.
 */
export function alertHighRiskAudit(alert: HighRiskAlert): void {
  if (!HIGH_RISK_ACTIONS.has(alert.action)) {
    return;
  }
  try {
    captureMessage(`High-risk security action: ${alert.action}`, {
      level: "warning",
      tags: {
        audit_action: alert.action,
        organization_id: alert.organizationId ?? "none",
      },
      extra: {
        actorUserId: alert.actorUserId,
        actorLabel: alert.actorLabel ?? null,
        resourceType: alert.resourceType ?? null,
        resourceId: alert.resourceId ?? null,
      },
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.INFRASTRUCTURE,
      "Failed to alert high-risk audit action",
      error,
      { action: alert.action }
    );
  }
}
