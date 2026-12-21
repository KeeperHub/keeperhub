"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import {
  rpcEndpointUsageLabel,
  rpcStepDetail,
  rpcStepEndpointLabel,
} from "@/lib/analytics/rpc-usage-shape";
import type { RpcEndpointUsageView } from "@/lib/analytics/types";
import { authClient } from "@/lib/auth-client";
import { RpcOrigin, RpcRoutePosition } from "@/lib/rpc/engine/types";
import { rpcConfigHref } from "@/lib/rpc/rpc-config-link";

type StepRpc = {
  rpcOrigin: RpcOrigin | null;
  rpcConfigId: string | null;
  rpcConfigName: string | null;
  rpcFailedOver: boolean | null;
  rpcEndpoints: RpcEndpointUsageView[];
};

// text-[0.625rem] is --ds-text-2xs, the badge size.
const BADGE_CLASS =
  "rounded bg-muted px-1 py-0.5 text-[0.625rem] text-muted-foreground";

/** The settings page of a config that still exists, for the active organization. */
function useConfigHref(endpoint: {
  origin: RpcOrigin;
  configId: string | null;
  configName: string | null;
}): string | null {
  const organizationId = authClient.useActiveOrganization().data?.id ?? null;
  if (
    endpoint.origin !== RpcOrigin.ORG ||
    endpoint.configId === null ||
    endpoint.configName === null ||
    organizationId === null
  ) {
    return null;
  }
  return rpcConfigHref(organizationId, endpoint.configId);
}

/** An endpoint's name, linked to its config in settings when it has one. */
function EndpointName({
  label,
  href,
}: {
  label: string;
  href: string | null;
}): ReactNode {
  if (href === null) {
    return label;
  }
  return (
    <Link
      className="underline-offset-2 hover:underline"
      data-testid="step-rpc-endpoint-link"
      href={href}
    >
      {label}
    </Link>
  );
}

/**
 * Which endpoint served the step's RPC calls, and whether it failed over.
 * `linked` makes the name open its config; leave it off inside a control
 * that is itself clickable.
 */
export function StepRpcEndpoint({
  step,
  linked = false,
}: {
  step: StepRpc;
  linked?: boolean;
}): ReactNode {
  const label = rpcStepEndpointLabel(step);
  const href = useConfigHref({
    origin: step.rpcOrigin ?? RpcOrigin.PLATFORM,
    configId: step.rpcConfigId,
    configName: step.rpcConfigName,
  });
  if (label === null) {
    return null;
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <span
        className={BADGE_CLASS}
        data-rpc-origin={step.rpcOrigin}
        data-testid="step-rpc-endpoint"
      >
        <EndpointName href={linked ? href : null} label={label} />
      </span>
      {step.rpcFailedOver ? (
        <span
          className="rounded bg-destructive/10 px-1 py-0.5 text-[0.625rem] text-destructive"
          data-testid="step-rpc-failed-over"
        >
          failed over
        </span>
      ) : null}
    </span>
  );
}

function countLabel(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function usageKey(usage: RpcEndpointUsageView): string {
  return `${usage.origin}:${usage.configId ?? ""}:${usage.position}`;
}

function usageCounts(usage: RpcEndpointUsageView): string {
  const parts = [countLabel(usage.requests, "call", "calls")];
  if (usage.errors > 0) {
    parts.push(countLabel(usage.errors, "failed", "failed"));
  }
  const reverts = usage.reverts ?? 0;
  if (reverts > 0) {
    parts.push(countLabel(reverts, "reverted", "reverted"));
  }
  return parts.join(", ");
}

function UsageChip({ usage }: { usage: RpcEndpointUsageView }): ReactNode {
  const href = useConfigHref(usage);
  return (
    <span
      className={BADGE_CLASS}
      data-rpc-origin={usage.origin}
      data-rpc-position={usage.position}
    >
      <EndpointName href={href} label={rpcEndpointUsageLabel(usage)} />:{" "}
      {usageCounts(usage)}
    </span>
  );
}

/** Each endpoint on one line, for a table row, when more than one served it. */
export function StepRpcEndpointsInline({ step }: { step: StepRpc }): ReactNode {
  const detail = rpcStepDetail(step);
  if (detail.kind !== "list") {
    return null;
  }
  return (
    <span
      className="flex flex-wrap items-center gap-1"
      data-testid="step-rpc-endpoints"
    >
      {detail.endpoints.map((usage) => (
        <UsageChip key={usageKey(usage)} usage={usage} />
      ))}
    </span>
  );
}

function UsageRow({ usage }: { usage: RpcEndpointUsageView }): ReactNode {
  const href = useConfigHref(usage);
  return (
    <li
      className="flex items-center justify-between gap-3 px-3 py-1.5 text-xs"
      data-rpc-origin={usage.origin}
      data-rpc-position={usage.position}
    >
      <span className="min-w-0 truncate">
        <EndpointName href={href} label={rpcEndpointUsageLabel(usage)} />
      </span>
      <span
        className={
          usage.errors > 0
            ? "shrink-0 text-destructive tabular-nums"
            : "shrink-0 text-muted-foreground tabular-nums"
        }
      >
        {usageCounts(usage)}
      </span>
    </li>
  );
}

function SingleEndpoint({
  endpoint,
}: {
  endpoint: RpcEndpointUsageView;
}): ReactNode {
  const href = useConfigHref(endpoint);
  const label = rpcEndpointUsageLabel({
    ...endpoint,
    position: RpcRoutePosition.PRIMARY,
  });
  return (
    <p
      className="text-muted-foreground text-xs"
      data-testid="step-rpc-endpoints"
    >
      RPC endpoint:{" "}
      <span className="text-foreground">
        <EndpointName href={href} label={label} />
      </span>
      {endpoint.position === RpcRoutePosition.FALLBACK ? " (fallback)" : null}
    </p>
  );
}

/**
 * The endpoint that served the step, linked to its config. The per-endpoint
 * breakdown is shown only when several served it or a call failed.
 */
export function StepRpcEndpoints({ step }: { step: StepRpc }): ReactNode {
  const detail = rpcStepDetail(step);
  if (detail.kind === "none") {
    return null;
  }
  if (detail.kind === "single") {
    return <SingleEndpoint endpoint={detail.endpoint} />;
  }
  return (
    <div className="space-y-1" data-testid="step-rpc-endpoints">
      <div className="font-medium text-muted-foreground text-xs">
        RPC endpoints
      </div>
      <ul className="divide-y divide-border rounded-lg border">
        {detail.endpoints.map((usage) => (
          <UsageRow key={usageKey(usage)} usage={usage} />
        ))}
      </ul>
    </div>
  );
}
