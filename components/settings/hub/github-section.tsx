"use client";

import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { GitHubIcon } from "@/components/icons/github-icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ConfirmDeleteDialog } from "./confirm-delete-dialog";
import { EmptyState, SectionHeader, SettingsCard } from "./section";
import { useSettingsContext } from "./settings-context";
import { FormSkeleton } from "./skeletons";

type SyncSummary = {
  created: number;
  updated: number;
  unchanged: number;
  disabled: number;
  failed: { path: string; message: string }[];
  error?: string;
};

type Connection = {
  accountLogin: string;
  repositoryFullName: string | null;
  branch: string | null;
  folder: string;
  lastSyncAt: string | null;
  lastSyncStatus: "ok" | "failed" | "partial" | null;
  lastSyncSha: string | null;
  lastSyncSummary: SyncSummary | null;
  syncing: boolean;
};

type Repository = {
  id: number;
  fullName: string;
  defaultBranch: string;
  private: boolean;
};

const RESULT_MESSAGES: Record<string, { ok: boolean; text: string }> = {
  connected: { ok: true, text: "GitHub connected. Pick a repository." },
  forbidden: {
    ok: false,
    text: "GitHub was not connected: the app must be installed on your own GitHub account or on an organization you are an admin of, and you must be an admin here.",
  },
  invalid: {
    ok: false,
    text: "GitHub was not connected: the link expired. Try again.",
  },
  error: { ok: false, text: "GitHub was not connected. Try again." },
  busy: {
    ok: false,
    text: "GitHub was not connected: a sync is running. Try again when it finishes.",
  },
};

function useGitHubResultToast(): void {
  const params = useSearchParams();
  const result = params.get("github");
  useEffect(() => {
    const message = result ? RESULT_MESSAGES[result] : undefined;
    if (!message) {
      return;
    }
    if (message.ok) {
      toast.success(message.text);
    } else {
      toast.error(message.text);
    }
    const url = new URL(window.location.href);
    url.searchParams.delete("github");
    window.history.replaceState(null, "", url.toString());
  }, [result]);
}

function SyncStatus({
  connection,
}: {
  connection: Connection;
}): React.ReactElement {
  const summary = connection.lastSyncSummary;
  if (connection.syncing) {
    return <Badge variant="secondary">Syncing</Badge>;
  }
  if (!(connection.lastSyncAt && summary)) {
    return <p className="text-muted-foreground text-sm">Not synced yet.</p>;
  }
  const when = new Date(connection.lastSyncAt).toLocaleString();
  return (
    <div className="flex flex-col gap-2 text-sm">
      <div className="flex items-center gap-2">
        <Badge
          variant={
            connection.lastSyncStatus === "ok" ? "secondary" : "destructive"
          }
        >
          {connection.lastSyncStatus === "ok" ? "Synced" : "Needs attention"}
        </Badge>
        <span className="text-muted-foreground">
          {when}
          {connection.lastSyncSha
            ? `, commit ${connection.lastSyncSha.slice(0, 7)}`
            : ""}
        </span>
      </div>
      {summary.error ? (
        <p className="text-destructive">{summary.error}</p>
      ) : (
        <p className="text-muted-foreground">
          {summary.created} created, {summary.updated} updated,{" "}
          {summary.unchanged} unchanged, {summary.disabled} disabled
        </p>
      )}
      {summary.failed.length > 0 && (
        <ul className="flex flex-col gap-1">
          {summary.failed.map((item) => (
            <li className="text-destructive" key={item.path}>
              <code>{item.path}</code>: {item.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RepositoryForm({
  organizationId,
  connection,
  onSaved,
  onCancel,
}: {
  organizationId: string;
  connection: Connection;
  onSaved: (next: Connection) => void;
  onCancel?: () => void;
}): React.ReactElement {
  const [repositories, setRepositories] = useState<Repository[] | null>(null);
  const [repositoryId, setRepositoryId] = useState<string>("");
  const [branch, setBranch] = useState(connection.branch ?? "");
  const [folder, setFolder] = useState(connection.folder);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const load = async (): Promise<void> => {
      const res = await fetch(
        `/api/organizations/${organizationId}/github/repositories`
      );
      const data = (await res.json().catch(() => ({}))) as {
        repositories?: Repository[];
      };
      const list = data.repositories ?? [];
      setRepositories(list);
      const current = list.find(
        (repo) => repo.fullName === connection.repositoryFullName
      );
      if (current) {
        setRepositoryId(String(current.id));
      }
    };
    load().catch((error: unknown) => {
      console.error("[GitHub] Failed to load repositories", error);
      setRepositories([]);
    });
  }, [organizationId, connection.repositoryFullName]);

  const selected = repositories?.find(
    (repo) => String(repo.id) === repositoryId
  );

  const save = async (): Promise<void> => {
    if (!selected) {
      return;
    }
    setSaving(true);
    try {
      const res = await fetch(`/api/organizations/${organizationId}/github`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repositoryId: selected.id,
          branch: branch.trim() || undefined,
          folder: folder.trim(),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        connection?: Connection;
        error?: string;
      };
      if (!(res.ok && data.connection)) {
        toast.error(data.error ?? "Failed to save the repository");
        return;
      }
      toast.success("Repository saved. Sync it to apply the workflow files.");
      onSaved(data.connection);
    } finally {
      setSaving(false);
    }
  };

  if (repositories === null) {
    return <FormSkeleton rows={3} />;
  }
  if (repositories.length === 0) {
    return (
      <EmptyState>
        The GitHub App cannot reach any repository. Give it access to one in
        your GitHub settings, then come back.
      </EmptyState>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <Label htmlFor="github-repository">Repository</Label>
        <Select onValueChange={setRepositoryId} value={repositoryId}>
          <SelectTrigger id="github-repository">
            <SelectValue placeholder="Pick a repository" />
          </SelectTrigger>
          <SelectContent>
            {repositories.map((repo) => (
              <SelectItem key={repo.id} value={String(repo.id)}>
                {repo.fullName}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="github-branch">Branch</Label>
        <Input
          id="github-branch"
          onChange={(e) => setBranch(e.target.value)}
          placeholder={selected?.defaultBranch ?? "main"}
          value={branch}
        />
        <p className="text-muted-foreground text-xs">
          Merges to this branch are applied. Leave empty for the default branch.
        </p>
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="github-folder">Folder</Label>
        <Input
          id="github-folder"
          onChange={(e) => setFolder(e.target.value)}
          value={folder}
        />
        <p className="text-muted-foreground text-xs">
          Each <code>.json</code> file in this folder is one workflow. The path
          inside the folder, without <code>.json</code>, is its key.
        </p>
      </div>
      <div className="flex gap-2">
        <Button disabled={!selected || saving} onClick={save}>
          Save
        </Button>
        {onCancel && (
          <Button onClick={onCancel} variant="outline">
            Cancel
          </Button>
        )}
      </div>
    </div>
  );
}

export function GitHubSection(): React.ReactElement {
  const { organizationId } = useSettingsContext();
  const [loading, setLoading] = useState(true);
  const [available, setAvailable] = useState(false);
  const [connection, setConnection] = useState<Connection | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  useGitHubResultToast();

  const load = useCallback(async (): Promise<void> => {
    if (!organizationId) {
      return;
    }
    const res = await fetch(`/api/organizations/${organizationId}/github`);
    const data = (await res.json().catch(() => ({}))) as {
      available?: boolean;
      connection?: Connection | null;
    };
    setAvailable(data.available === true);
    setConnection(data.connection ?? null);
    setLoading(false);
  }, [organizationId]);

  useEffect(() => {
    load().catch((error: unknown) => {
      console.error("[GitHub] Failed to load", error);
      setLoading(false);
    });
  }, [load]);

  // While a sync runs, poll until it reports back.
  useEffect(() => {
    if (!connection?.syncing) {
      return;
    }
    const timer = window.setInterval(() => {
      load().catch(() => undefined);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [connection?.syncing, load]);

  const connect = async (): Promise<void> => {
    setBusy(true);
    try {
      const res = await fetch(
        `/api/organizations/${organizationId}/github/install`,
        {
          method: "POST",
        }
      );
      const data = (await res.json().catch(() => ({}))) as {
        url?: string;
        error?: string;
      };
      if (!(res.ok && data.url)) {
        toast.error(data.error ?? "Failed to start the GitHub install");
        return;
      }
      window.location.assign(data.url);
    } finally {
      setBusy(false);
    }
  };

  const syncNow = async (): Promise<void> => {
    setBusy(true);
    try {
      const res = await fetch(
        `/api/organizations/${organizationId}/github/sync`,
        {
          method: "POST",
        }
      );
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        toast.error(data.error ?? "Failed to start the sync");
        return;
      }
      setConnection((current) =>
        current ? { ...current, syncing: true } : current
      );
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async (): Promise<void> => {
    const res = await fetch(`/api/organizations/${organizationId}/github`, {
      method: "DELETE",
    });
    if (!res.ok) {
      toast.error("Failed to disconnect GitHub");
      return;
    }
    toast.success(
      "GitHub disconnected. Its workflows can be edited here again."
    );
    setConnection(null);
  };

  const header = (
    <SectionHeader
      description="Keep this organization's workflows as code in a GitHub repository. Pull requests get a check with the planned changes, and merges are applied here, without Terraform."
      title="GitHub"
    />
  );

  if (loading || !organizationId) {
    return (
      <>
        {header}
        <SettingsCard>
          <FormSkeleton rows={3} />
        </SettingsCard>
      </>
    );
  }

  if (!available) {
    return (
      <>
        {header}
        <SettingsCard>
          <EmptyState>
            GitHub is not available on this KeeperHub server.
          </EmptyState>
        </SettingsCard>
      </>
    );
  }

  if (!connection) {
    return (
      <>
        {header}
        <SettingsCard
          description="Install the KeeperHub GitHub App on your account or organization and give it access to the repository that holds your workflows."
          title="Repository"
        >
          <Button disabled={busy} onClick={connect}>
            <GitHubIcon className="size-4" />
            Connect GitHub
          </Button>
        </SettingsCard>
      </>
    );
  }

  return (
    <>
      {header}
      <SettingsCard
        action={
          <Button
            onClick={() => setConfirmOpen(true)}
            size="sm"
            variant="outline"
          >
            Disconnect
          </Button>
        }
        description={`Connected to the GitHub account ${connection.accountLogin}.`}
        title="Repository"
      >
        {!connection.repositoryFullName || editing ? (
          <RepositoryForm
            connection={connection}
            onCancel={
              connection.repositoryFullName
                ? () => setEditing(false)
                : undefined
            }
            onSaved={(next) => {
              setConnection(next);
              setEditing(false);
            }}
            organizationId={organizationId}
          />
        ) : (
          <div className="flex flex-col gap-3 text-sm">
            <p>
              <code>{connection.repositoryFullName}</code>, branch{" "}
              <code>{connection.branch}</code>, folder{" "}
              <code>{connection.folder}</code>
            </p>
            <div className="flex gap-2">
              <Button
                disabled={busy || connection.syncing}
                onClick={syncNow}
                size="sm"
              >
                Sync now
              </Button>
              <Button
                onClick={() => setEditing(true)}
                size="sm"
                variant="outline"
              >
                Change
              </Button>
            </div>
          </div>
        )}
      </SettingsCard>

      {connection.repositoryFullName && (
        <SettingsCard title="Last sync">
          <SyncStatus connection={connection} />
        </SettingsCard>
      )}

      <SettingsCard title="How it works">
        <ul className="flex list-disc flex-col gap-1 pl-5 text-muted-foreground text-sm">
          <li>
            Export a workflow from the editor and commit it to the folder. Its
            path in the folder is its key.
          </li>
          <li>
            Pull requests get a <strong>KeeperHub plan</strong> check listing
            what will be created, changed or turned off, and any invalid files.
          </li>
          <li>
            Merging applies the files. A removed file turns its workflow off; it
            is not deleted.
          </li>
          <li>
            Workflows from the repository cannot be edited here; turning them on
            or off still works.
          </li>
        </ul>
        <p className="mt-3 text-muted-foreground text-sm">
          Read the{" "}
          <a
            className="underline hover:text-foreground"
            href="https://docs.keeperhub.com/guides/github"
            rel="noopener noreferrer"
            target="_blank"
          >
            guide
          </a>
          , or{" "}
          <a
            className="underline hover:text-foreground"
            href="https://docs.keeperhub.com/guides/terraform#review-changes-in-github"
            rel="noopener noreferrer"
            target="_blank"
          >
            run Terraform in GitHub Actions
          </a>{" "}
          if you already manage infrastructure with Terraform.
        </p>
      </SettingsCard>

      <ConfirmDeleteDialog
        confirmLabel="Disconnect"
        description="Workflows stay as they are and can be edited here again. Uninstall the app on GitHub to remove its access to the repository."
        onConfirm={disconnect}
        onOpenChange={setConfirmOpen}
        open={confirmOpen}
        title="Disconnect GitHub?"
      />
    </>
  );
}
