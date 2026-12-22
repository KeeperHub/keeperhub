"use client";

import { ArrowRight, Search } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChainNames } from "@/components/org-wallets/chain-names";
import { WalletOption } from "@/components/org-wallets/wallet-option";
import {
  WalletPlanNote,
  walletsEditable,
} from "@/components/org-wallets/wallet-plan-note";
import {
  WorkflowWalletDialog,
  type WorkflowWalletPair,
} from "@/components/org-wallets/workflow-wallet-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Notice } from "@/components/ui/notice";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useProjects } from "@/lib/hooks/use-org-data";
import { slotChoices } from "@/lib/org-wallets/workflow-wallet-shared";
import { cn } from "@/lib/utils";
import {
  fetchWalletAssignments,
  type WalletAssignment,
  type WalletAssignments,
  walletName,
} from "@/lib/wallet/wallet-api";
import {
  getPickerTriggerType,
  getTriggerStatus,
  type TriggerStatus,
} from "@/lib/workflow/trigger-display";
import {
  NARROW_ONLY,
  SETTINGS_HEAD_ROW,
  SETTINGS_ROW,
  SettingsCard,
} from "../section";
import { TableSkeleton } from "../skeletons";

const NONE = "none";
const ALL = "all";
const WITH_FALLBACK = "fallback";
const NO_PROJECT = "no-project";

const TRIGGER_STATUSES: readonly TriggerStatus[] = [
  "enabled",
  "disabled",
  "manual",
];

// The table's words for each status; Manual runs only when someone clicks Run.
const STATUS_LABEL: Record<TriggerStatus, string> = {
  enabled: "On",
  disabled: "Off",
  manual: "Manual",
};

type Pending = {
  row: WalletAssignment;
  next: WorkflowWalletPair;
};

type Filters = {
  wallet: string;
  project: string;
  status: string;
  query: string;
};

export const NO_FILTERS: Filters = {
  wallet: ALL,
  project: ALL,
  status: ALL,
  query: "",
};

// Read as the sidebar does: Manual and no-trigger workflows save enabled = false.
function statusOf(row: WalletAssignment): TriggerStatus {
  return getTriggerStatus({
    triggerType: getPickerTriggerType({ triggerType: row.triggerType }),
    triggerConfig: { triggerType: row.triggerType },
    enabled: row.enabled,
    deactivatedAt: row.deactivatedAt,
  });
}

// The sidebar's word for an ops switch-off; Manual already shows as the trigger.
function statusWord(row: WalletAssignment): string | null {
  if (row.deactivatedAt) {
    return "Deactivated";
  }
  const status = statusOf(row);
  return status === "manual" ? null : STATUS_LABEL[status];
}

function matches(row: WalletAssignment, filters: Filters): boolean {
  const needle = filters.query.trim().toLowerCase();
  if (needle && !row.name.toLowerCase().includes(needle)) {
    return false;
  }
  if (
    filters.project !== ALL &&
    (row.projectId ?? NO_PROJECT) !== filters.project
  ) {
    return false;
  }
  if (filters.status !== ALL && statusOf(row) !== filters.status) {
    return false;
  }
  if (filters.wallet === WITH_FALLBACK) {
    return row.fallbackWalletId !== null;
  }
  return (
    filters.wallet === ALL ||
    row.walletId === filters.wallet ||
    row.fallbackWalletId === filters.wallet
  );
}

function LastRun({
  row,
  data,
}: {
  row: WalletAssignment;
  data: WalletAssignments;
}): React.ReactElement {
  if (row.lastRunWalletId === null) {
    return <span className="text-muted-foreground">No signing run yet</span>;
  }
  const name = walletName(data.wallets, row.lastRunWalletId);
  return (
    <span className="flex min-w-0 flex-col">
      <span className="truncate" title={name}>
        {name}
      </span>
      {row.lastRunUsedFallback && (
        <span className="truncate text-muted-foreground text-xs">
          Fallback sent on <ChainNames chainIds={row.lastRunFallbackChainIds} />
        </span>
      )}
    </span>
  );
}

function RowDetails({
  row,
  projectName,
}: {
  row: WalletAssignment;
  projectName: string | null;
}): React.ReactElement {
  const trigger = getPickerTriggerType({ triggerType: row.triggerType });
  const parts = [
    projectName,
    trigger ? `${trigger} trigger` : "No trigger",
    statusWord(row),
  ].filter((part): part is string => part !== null);
  return (
    <span className="truncate text-muted-foreground text-xs">
      {parts.join(" · ")}
    </span>
  );
}

function AssignmentRow({
  row,
  data,
  projectName,
  onChange,
}: {
  row: WalletAssignment;
  data: WalletAssignments;
  projectName: string | null;
  onChange: (next: WorkflowWalletPair) => void;
}): React.ReactElement {
  const { wallets, choicesOpen } = data;
  const canChange = walletsEditable(data);
  const walletChoices = slotChoices(wallets, row.walletId, choicesOpen);
  const fallbackChoices = slotChoices(
    wallets,
    row.fallbackWalletId,
    choicesOpen
  );
  const walletLabel = walletName(wallets, row.walletId);
  const fallbackLabel = walletName(wallets, row.fallbackWalletId);
  return (
    <TableRow className={SETTINGS_ROW} role="row">
      <TableCell role="cell">
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate font-medium" title={row.name}>
            {row.name}
          </span>
          <RowDetails projectName={projectName} row={row} />
        </span>
      </TableCell>
      <TableCell role="cell">
        <span className={cn("text-muted-foreground text-xs", NARROW_ONLY)}>
          Wallet
        </span>
        <Select
          disabled={!canChange}
          onValueChange={(walletId) =>
            onChange({
              walletId,
              fallbackWalletId:
                row.fallbackWalletId === walletId ? null : row.fallbackWalletId,
            })
          }
          value={row.walletId}
        >
          <SelectTrigger
            aria-label={`Wallet of ${row.name}`}
            className="w-full max-w-60"
            size="sm"
            title={walletLabel}
          >
            <SelectValue>
              <span className="truncate">{walletLabel}</span>
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {walletChoices.map((wallet) => (
              <WalletOption key={wallet.id} wallet={wallet} />
            ))}
          </SelectContent>
        </Select>
      </TableCell>
      <TableCell role="cell">
        <span className={cn("text-muted-foreground text-xs", NARROW_ONLY)}>
          Fallback
        </span>
        <Select
          disabled={!canChange}
          onValueChange={(value) =>
            onChange({
              walletId: row.walletId,
              fallbackWalletId: value === NONE ? null : value,
            })
          }
          value={row.fallbackWalletId ?? NONE}
        >
          <SelectTrigger
            aria-label={`Fallback of ${row.name}`}
            className="w-full max-w-60"
            size="sm"
            title={fallbackLabel}
          >
            <SelectValue>
              <span className="truncate">{fallbackLabel}</span>
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>None</SelectItem>
            {fallbackChoices.map((wallet) => (
              <WalletOption
                key={wallet.id}
                note={
                  wallet.id === row.walletId ? "workflow wallet" : undefined
                }
                wallet={wallet}
              />
            ))}
          </SelectContent>
        </Select>
      </TableCell>
      <TableCell className="text-sm" role="cell">
        <span
          className={cn("block text-muted-foreground text-xs", NARROW_ONLY)}
        >
          Last run
        </span>
        <LastRun data={data} row={row} />
      </TableCell>
      <TableCell className="text-right" role="cell">
        <Button asChild className="size-8" size="icon" variant="ghost">
          <Link
            aria-label={`Open ${row.name}`}
            href={`/workflows/${row.workflowId}`}
            title="Open the workflow"
          >
            <ArrowRight className="size-4" />
          </Link>
        </Button>
      </TableCell>
    </TableRow>
  );
}

type Chip = { id: string; label: string; count: number };

/** The wallet chips, the rows the filters keep, and the wallet filter in force. */
export function filterAssignments(
  data: WalletAssignments | null,
  filters: Filters
): { chips: Chip[]; rows: WalletAssignment[]; walletFilter: string } {
  if (!data) {
    return { chips: [], rows: [], walletFilter: ALL };
  }
  // A wallet counts every workflow that signs with it or falls back to it.
  const uses = new Map<string, number>();
  for (const row of data.assignments) {
    for (const id of new Set([row.walletId, row.fallbackWalletId])) {
      if (id !== null) {
        uses.set(id, (uses.get(id) ?? 0) + 1);
      }
    }
  }
  const chips: Chip[] = [
    { id: ALL, label: "All", count: data.assignments.length },
    ...data.wallets
      .filter((wallet) => uses.has(wallet.id))
      .map((wallet) => ({
        id: wallet.id,
        label: wallet.label,
        count: uses.get(wallet.id) ?? 0,
      })),
    {
      id: WITH_FALLBACK,
      label: "With fallback",
      count: data.assignments.filter((row) => row.fallbackWalletId).length,
    },
  ];
  // A wallet whose last workflow moved away loses its chip, and its filter.
  const walletFilter = chips.some((chip) => chip.id === filters.wallet)
    ? filters.wallet
    : ALL;
  const rows = data.assignments.filter((row) =>
    matches(row, { ...filters, wallet: walletFilter })
  );
  return { chips, rows, walletFilter };
}

/** Which wallet each workflow signs with, and its fallback. */
export function WorkflowAssignments({
  organizationId,
}: {
  organizationId: string;
}): React.ReactElement {
  const [data, setData] = useState<WalletAssignments | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [pending, setPending] = useState<Pending | null>(null);
  const projects = useProjects();

  // Only the latest read lands, so a slow earlier one cannot overwrite it.
  const latestRead = useRef(0);
  // A catch-up read keeps the shown table when it fails: the change it follows already landed.
  const load = useCallback(
    async (catchUp = false): Promise<void> => {
      latestRead.current += 1;
      const read = latestRead.current;
      const result = await fetchWalletAssignments(organizationId);
      if (read !== latestRead.current) {
        return;
      }
      if (result.ok) {
        setData(result.data);
        setError(null);
      } else if (!catchUp) {
        setError(result.error.message);
      }
    },
    [organizationId]
  );

  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  const projectNames = useMemo(
    () => new Map(projects.data.map((project) => [project.id, project.name])),
    [projects.data]
  );
  const assignments = data?.assignments ?? [];

  const { chips, rows, walletFilter } = filterAssignments(data, filters);

  const projectIds = [
    ...new Set(assignments.map((row) => row.projectId ?? NO_PROJECT)),
  ];
  const setFilter = (key: keyof Filters, value: string): void =>
    setFilters((current) => ({ ...current, [key]: value }));

  const saved = (workflowId: string, next: WorkflowWalletPair): void => {
    setData((current) =>
      current
        ? {
            ...current,
            assignments: current.assignments.map((row) =>
              row.workflowId === workflowId ? { ...row, ...next } : row
            ),
          }
        : current
    );
    setPending(null);
    // Read again: drops any read sent before the save, and catches up with the server.
    load(true).catch(() => undefined);
  };

  return (
    <SettingsCard
      bodyClassName="flex flex-col gap-3 p-2"
      description="Each workflow's wallet, its fallback, and what its last run used."
      title="Workflow assignments"
    >
      <Notice className="mx-2" tone="info">
        A fallback wallet sends when the workflow&apos;s wallet is short of the
        native coin for a send&apos;s value and gas, or of the token a Transfer
        ERC20 Token step sends, checked before anything is signed. From then on
        it sends the run&apos;s later steps on that chain too. It needs the same
        onchain permissions as the workflow&apos;s wallet: roles, allowances and
        allowlists. Steps that send from a Safe keep the primary wallet, and
        Solana steps use your organization&apos;s Solana wallet.
        {data?.safeSender &&
          " On chains where your organization's Safe sends, steps on the default Web3 Connection of a workflow on the primary wallet send from the Safe and never use the fallback; a workflow on another wallet sends them from that wallet."}{" "}
        You can also change both in any EVM signing step of the workflow.
      </Notice>
      {data && !data.canChange && (
        <p className="px-2 text-muted-foreground text-xs">
          Only owners and admins can change a workflow&apos;s wallets.
        </p>
      )}
      {data && <WalletPlanNote className="px-2" view={data} />}
      <fieldset
        aria-label="Filter by wallet"
        className="flex flex-wrap gap-1.5 px-2"
      >
        {chips.map((chip) => (
          <Button
            aria-pressed={walletFilter === chip.id}
            className="h-7 max-w-full rounded-full px-3 text-xs"
            key={chip.id}
            onClick={() => setFilter("wallet", chip.id)}
            title={
              chip.id === ALL || chip.id === WITH_FALLBACK
                ? undefined
                : `Workflows that sign with ${chip.label} or fall back to it`
            }
            type="button"
            variant={walletFilter === chip.id ? "secondary" : "outline"}
          >
            <span className="truncate">{chip.label}</span>
            <Badge className="ml-1 px-1.5" variant="outline">
              {chip.count}
            </Badge>
          </Button>
        ))}
      </fieldset>
      <div className="flex flex-wrap items-center gap-2 px-2">
        <div className="relative w-full sm:w-56">
          <Search className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-2.5 size-3.5 text-muted-foreground" />
          <Input
            aria-label="Search workflows"
            className="h-8 pl-8 text-sm"
            onChange={(event) => setFilter("query", event.target.value)}
            placeholder="Search workflows"
            type="search"
            value={filters.query}
          />
        </div>
        <Select
          onValueChange={(value) => setFilter("project", value)}
          value={filters.project}
        >
          <SelectTrigger
            aria-label="Filter by project"
            className="w-full sm:w-44"
            size="sm"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All projects</SelectItem>
            {projectIds.map((id) => (
              <SelectItem key={id} value={id}>
                {id === NO_PROJECT
                  ? "No project"
                  : (projectNames.get(id) ?? `Project ${id.slice(0, 6)}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          onValueChange={(value) => setFilter("status", value)}
          value={filters.status}
        >
          <SelectTrigger
            aria-label="Filter by status"
            className="w-full sm:w-32"
            size="sm"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Any status</SelectItem>
            {TRIGGER_STATUSES.map((status) => (
              <SelectItem key={status} value={status}>
                {STATUS_LABEL[status]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {error && (
        <Notice className="mx-2" role="alert" tone="danger">
          {error}
        </Notice>
      )}
      {!(data || error) && <TableSkeleton columns={5} lines={2} />}
      {data && (
        <Table className="@xl/settings:table-fixed">
          <TableHeader>
            <TableRow className={SETTINGS_HEAD_ROW}>
              <TableHead>Workflow</TableHead>
              <TableHead className="w-40">Wallet</TableHead>
              <TableHead className="w-40">Fallback</TableHead>
              <TableHead className="w-32">Last run</TableHead>
              <TableHead className="w-12">
                <span className="sr-only">Open</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <AssignmentRow
                data={data}
                key={row.workflowId}
                onChange={(next) => setPending({ row, next })}
                projectName={
                  row.projectId
                    ? (projectNames.get(row.projectId) ?? null)
                    : null
                }
                row={row}
              />
            ))}
            {rows.length === 0 && (
              <TableRow className={SETTINGS_ROW} role="row">
                <TableCell
                  className="text-center text-muted-foreground"
                  colSpan={5}
                  role="cell"
                >
                  {assignments.length === 0
                    ? "No workflows yet."
                    : "No workflow matches."}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      )}
      {data && pending && (
        <WorkflowWalletDialog
          current={{
            walletId: pending.row.walletId,
            fallbackWalletId: pending.row.fallbackWalletId,
          }}
          next={pending.next}
          onCancel={() => setPending(null)}
          onRefused={() => {
            load(true).catch(() => undefined);
          }}
          onSaved={(next) => saved(pending.row.workflowId, next)}
          wallets={data.wallets}
          workflowId={pending.row.workflowId}
          workflowName={pending.row.name}
        />
      )}
    </SettingsCard>
  );
}
