"use client";

import { AUDIT_RESOURCE_TYPES } from "@/lib/security/audit-actions";
import { KeysCard } from "./api-keys/keys-card";
import { SectionHeader } from "./section";
import { useSettingsContext } from "./settings-context";

const ORG_READ_ONLY =
  "Only organization admins or owners can create or revoke these keys.";
const VIEWER_READ_ONLY =
  "Viewers can revoke their webhook keys but not create new ones.";

export function ApiKeysSection(): React.ReactElement {
  const { canEdit, isAdmin, isViewer, roleLoading } = useSettingsContext();

  return (
    <>
      <SectionHeader
        description="Keys let scripts, agents and CI call the KeeperHub API on this organization's behalf."
        title="API keys"
      />

      <KeysCard
        activity={{
          resourceType: AUDIT_RESOURCE_TYPES.orgApiKey,
          title: "Organisation key activity",
        }}
        canManage={isAdmin}
        description="Call the API and the CLI on this organization's behalf, across everything the scopes allow. Admins and owners can mint and revoke them."
        keyType="organisation"
        listEndpoint="/api/keys"
        readOnlyReason={roleLoading ? undefined : ORG_READ_ONLY}
        showCreator
        title="Organisation keys"
      />

      <KeysCard
        activity={
          isAdmin
            ? {
                resourceType: AUDIT_RESOURCE_TYPES.apiKey,
                title: "Webhook key activity",
              }
            : null
        }
        canManage={canEdit}
        canRevoke
        description="Authenticate calls into this organization's webhook triggers, so a third-party service can run a webhook-triggered workflow. Scoped to webhooks only, and valid for this organization."
        keyType="webhook"
        listEndpoint="/api/api-keys"
        readOnlyReason={isViewer ? VIEWER_READ_ONLY : undefined}
        showCreator={false}
        title="Webhook keys"
      />
    </>
  );
}
