"use client";

import { AlertTriangle } from "lucide-react";
import {
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SENDER_NOT_CHOSEN } from "@/lib/safe/sender-not-chosen";
import { cn } from "@/lib/utils";

type Web3ConnectionApiOption =
  | { value: "default"; label: string; kind: "default" }
  | { value: "eoa"; label: string; kind: "eoa" }
  | {
      value: string;
      label: string;
      kind: "safe";
      safeAddress: string;
    };

type Web3ConnectionsResponse = {
  defaultKind: "eoa" | "safe";
  options: Web3ConnectionApiOption[];
};

type RenderOption = {
  value: string;
  title: string;
  subtitle?: string;
  kind: "default" | "eoa" | "safe" | "stale";
};

type Web3ConnectionSelectProps = {
  /**
   * The node's `config.network` value. Used to derive the chainId the picker
   * scopes its Safe list to. A numeric string ("1", "8453") or chain name
   * ("base") narrows the picker; a template like `{{trigger.chainId}}` or
   * an empty value falls back to "default + EOA only".
   */
  network: string | undefined;
  /**
   * Current persisted value of `config.web3Connection`. Undefined / empty
   * is treated as `"default"` so existing nodes pick up the org-policy path.
   */
  value: string | undefined;
  onChange: (value: string) => void;
  disabled?: boolean;
  /** False on a step that sends only from the EOA (Batch Write Contract). */
  safesAllowed?: boolean;
};

/**
 * Heuristic: is the node's network field something we can resolve to a
 * concrete chainId right now? Numeric and well-known names yes; templates
 * (`{{trigger.chainId}}`) and empty values no.
 *
 * We deliberately don't try to mirror the server's `getChainIdFromNetwork`
 * here. The picker only needs to know whether to send a chainId query;
 * the server is still the source of truth for resolution and validation.
 */
function parseChainHint(network: string | undefined): number | null {
  if (!network) {
    return null;
  }
  if (network.includes("{{") || network.includes("}}")) {
    return null;
  }
  const parsed = Number.parseInt(network, 10);
  if (!Number.isNaN(parsed) && parsed > 0) {
    return parsed;
  }
  return null;
}

/**
 * Decide which options to show and how to label them.
 *
 * Rules:
 *   - If the org-policy default is EOA and no Safe is configured on this
 *     chain, "Default" and "EOA" both resolve to the same wallet right now.
 *     Showing both is confusing, so we collapse to a single "EOA" entry.
 *     Its stored value is still "default" so the node auto-picks up a
 *     future Safe; losing that intent without surfacing it to the user
 *     would be worse than the duplicate label.
 *
 *   - If a Safe exists (whether or not it's the org default), the choice is
 *     real: Default follows org policy, EOA pins to the user's EOA, each
 *     Safe pins to that specific Safe. We show subtitles so the difference
 *     is explicit.
 *
 *   - A persisted Safe id that isn't in the API's current option set (Safe
 *     deleted, signing toggled off, another org's, different chain) renders
 *     as "Unavailable" so the user can pick a valid value. The run refuses it.
 */
function buildRenderOptions(
  data: Web3ConnectionsResponse,
  effectiveValue: string,
  safesAllowed: boolean
): RenderOption[] {
  const safes = data.options.filter((opt) => opt.kind === "safe");
  const eoaOption = data.options.find((opt) => opt.kind === "eoa");

  // No Safe configured AND org policy is EOA -> collapse Default + EOA
  // into one "EOA" entry whose value is "default" (preserves auto-upgrade
  // behaviour if the user later turns on a Safe).
  if (safes.length === 0 && data.defaultKind === "eoa") {
    const collapsed: RenderOption[] = [
      { value: "default", title: "EOA", kind: "eoa" },
    ];
    return appendStaleIfNeeded(collapsed, effectiveValue, safesAllowed);
  }

  // Otherwise we have a real choice. Spell out what each option does so the
  // tooltip / warning aren't doing all the explaining.
  const out: RenderOption[] = [
    {
      value: "default",
      title:
        data.defaultKind === "safe"
          ? "Default Sender (Safe)"
          : "Default Sender (EOA)",
      subtitle:
        data.defaultKind === "safe"
          ? "Tracks the wallet marked SENDER in your Wallet settings."
          : "No SENDER is set, so this falls back to your EOA. Will switch automatically if you mark a Safe as SENDER later.",
      kind: "default",
    },
  ];
  if (eoaOption) {
    out.push({
      value: "eoa",
      title: "EOA",
      subtitle:
        "Always your EOA, even if a Safe is marked SENDER. Skips any Safe policy gating.",
      kind: "eoa",
    });
  }
  for (const safe of safes) {
    out.push({
      value: safe.value,
      title: safe.label,
      subtitle:
        "kind" in safe && safe.kind === "safe" && safe.safeAddress
          ? safe.safeAddress
          : undefined,
      kind: "safe",
    });
  }
  return appendStaleIfNeeded(out, effectiveValue, safesAllowed);
}

function appendStaleIfNeeded(
  rendered: RenderOption[],
  effectiveValue: string,
  safesAllowed: boolean
): RenderOption[] {
  if (
    effectiveValue === "default" ||
    effectiveValue === "eoa" ||
    effectiveValue === SENDER_NOT_CHOSEN
  ) {
    return rendered;
  }
  if (rendered.some((opt) => opt.value === effectiveValue)) {
    return rendered;
  }
  let subtitle = "Not a valid sender. Pick one.";
  if (effectiveValue.startsWith("safe:")) {
    subtitle = safesAllowed
      ? "This Safe is not available here. Pick a sender."
      : "Batch Write Contract cannot send from a Safe.";
  }
  return [
    ...rendered,
    {
      value: effectiveValue,
      title: `Unavailable (${effectiveValue})`,
      subtitle,
      kind: "stale",
    },
  ];
}

export function Web3ConnectionSelect({
  network,
  value,
  onChange,
  disabled,
  safesAllowed = true,
}: Web3ConnectionSelectProps): ReactElement {
  const chainHint = useMemo(() => parseChainHint(network), [network]);
  const [data, setData] = useState<Web3ConnectionsResponse | null>(null);
  const [loading, setLoading] = useState(false);

  // The no-sender mark is inert where a Safe is no option (Batch): unset there.
  const inertMark = value === SENDER_NOT_CHOSEN && !safesAllowed;
  const effectiveValue =
    value && value.length > 0 && !inertMark ? value : "default";

  const fetchOptions = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const url =
        chainHint === null
          ? "/api/user/web3-connections"
          : `/api/user/web3-connections?chainId=${chainHint}`;
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) {
        setData(null);
        return;
      }
      const body = (await res.json()) as Web3ConnectionsResponse;
      setData(body);
    } catch {
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [chainHint]);

  useEffect(() => {
    fetchOptions();
  }, [fetchOptions]);

  const renderOptions = useMemo<RenderOption[]>(() => {
    if (!data) {
      return [];
    }
    const offered = safesAllowed
      ? data
      : { ...data, options: data.options.filter((o) => o.kind !== "safe") };
    return buildRenderOptions(offered, effectiveValue, safesAllowed);
  }, [data, effectiveValue, safesAllowed]);

  const selectedOption = renderOptions.find(
    (opt) => opt.value === effectiveValue
  );

  // Batch sends from the EOA only, so until EOA is picked it warns about a
  // Safe default instead of the EOA bypass. The value is never switched.
  let warning: string | null = null;
  if (!safesAllowed) {
    warning =
      data?.defaultKind === "safe" && effectiveValue !== "eoa"
        ? "Batch Write Contract sends from your EOA. Your Default Sender here is a Safe, so this step fails unless you pick EOA. Use Write Contract steps to send from the Safe."
        : null;
  } else if (data?.defaultKind === "safe" && effectiveValue === "eoa") {
    warning =
      "Selecting EOA bypasses the org Safe Wallet including any policy gating.";
  }
  // A copied step whose Safe isn't in the organization's wallets: no sender yet.
  const needsSender = effectiveValue === SENDER_NOT_CHOSEN;

  return (
    <div className="space-y-2">
      <Select
        disabled={disabled || loading}
        onOpenChange={(open) => {
          if (open) {
            fetchOptions();
          }
        }}
        onValueChange={onChange}
        value={needsSender ? "" : effectiveValue}
      >
        <SelectTrigger
          aria-describedby={needsSender ? "web3Connection-error" : undefined}
          aria-invalid={needsSender || undefined}
          className={cn("w-full", needsSender && "border-destructive")}
          id="web3Connection"
        >
          <SelectValue
            placeholder={
              loading
                ? "Loading..."
                : needsSender
                  ? "Pick a sender"
                  : "Select connection"
            }
          >
            {needsSender ? null : (selectedOption?.title ?? null)}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {renderOptions.map((opt) => (
            <SelectItem
              key={opt.value}
              textValue={opt.title}
              value={opt.value}
            >
              <div className="flex flex-col items-start">
                <span>{opt.title}</span>
                {opt.subtitle && (
                  <span className="text-muted-foreground text-xs">
                    {opt.subtitle}
                  </span>
                )}
              </div>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {needsSender && (
        <div className="space-y-1">
          <p className="text-destructive text-xs" id="web3Connection-error">
            This step used a Safe that isn't in your organization's wallets.
            It won't run until you pick a sender.
          </p>
          <p className="text-muted-foreground text-xs">
            The step will send from the wallet you pick; check it holds the
            funds or roles the step needs.
          </p>
        </div>
      )}
      {warning && (
        <div className="flex items-start gap-2 rounded-md border border-yellow-500/40 bg-yellow-500/10 p-2 text-xs text-yellow-700 dark:text-yellow-300">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>{warning}</span>
        </div>
      )}
    </div>
  );
}
