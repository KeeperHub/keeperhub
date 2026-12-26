"use client";

import { useId, useState } from "react";
import { Switch } from "@/components/ui/switch";
import type { OrgRpcPolicyChanges } from "@/lib/rpc/engine/org/service";
import { RpcChainType } from "@/lib/rpc/engine/types";
import type { RpcChainGroup } from "./model";

export const BROADCAST_VIA_KEEPERHUB = "Also broadcast through KeeperHub";
export const BUILDERS_UNDER_OWN_RPC_ONLY = "Send to block builders";

type SendOption = {
  label: string;
  checked: boolean;
  changes: (next: boolean) => OrgRpcPolicyChanges;
  on: string;
  off: string;
};

// Own RPC only decides which option applies: the other has no effect then.
function sendOptionOf(group: RpcChainGroup): SendOption {
  if (group.ownRpcOnly) {
    return {
      label: BUILDERS_UNDER_OWN_RPC_ONLY,
      checked: group.buildersUnderOwnRpcOnly,
      changes: (next) => ({ buildersUnderOwnRpcOnly: next }),
      on: "On: transactions sent with Simulate at Next block also go straight to KeeperHub's block builders. Reads and the send itself stay on your endpoints.",
      off: "Off: transactions go only to your endpoints, never to block builders.",
    };
  }
  return {
    label: BROADCAST_VIA_KEEPERHUB,
    checked: group.broadcastViaKeeperhub,
    changes: (next) => ({ broadcastViaKeeperhub: next }),
    on: "On: signed transactions also go out through KeeperHub's endpoints, so they reach more of the public mempool. Reads stay on your endpoints.",
    off: "Off: transactions reach the public mempool only through your endpoint. Next block sends still go to block builders.",
  };
}

/** How a chain's signed transactions go out besides the organization's own endpoint. */
export function ChainSendOptions({
  group,
  canManage,
  onChange,
}: {
  group: RpcChainGroup;
  canManage: boolean;
  /** Resolves once saved; a refusal is reported by the caller. */
  onChange: (
    chainId: number,
    changes: OrgRpcPolicyChanges,
    label: string
  ) => Promise<void>;
}): React.ReactElement | null {
  const switchId = useId();
  const [saving, setSaving] = useState(false);
  if (group.chainType !== RpcChainType.EVM) {
    return null;
  }
  const option = sendOptionOf(group);

  const save = async (next: boolean): Promise<void> => {
    setSaving(true);
    try {
      await onChange(group.chainId, option.changes(next), option.label);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/40 px-3 py-2"
      data-testid="rpc-chain-send-option"
    >
      <div className="flex min-w-0 flex-col">
        <label
          className="font-medium text-sm"
          htmlFor={canManage ? switchId : undefined}
        >
          {option.label}
        </label>
        <span className="text-muted-foreground text-xs">
          {option.checked ? option.on : option.off}
        </span>
      </div>
      {canManage ? (
        <Switch
          aria-label={`${option.label} on ${group.name}`}
          checked={option.checked}
          disabled={saving}
          id={switchId}
          onCheckedChange={(next) => {
            save(next).catch(() => undefined);
          }}
        />
      ) : (
        <span className="text-muted-foreground text-xs">
          {option.checked ? "On" : "Off"}
        </span>
      )}
    </div>
  );
}
