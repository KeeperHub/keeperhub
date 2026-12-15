import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  type GitHubConnection,
  githubManagedWorkflows,
  workflows,
} from "@/lib/db/schema";
import { getBlobText, getTree } from "@/lib/github/app";
import { MAX_DEFINITION_BYTES } from "@/lib/workflow/body-limit";
import { canonicalizeDefinition } from "@/lib/workflow/canonicalize";
import { hashWorkflowDefinition } from "@/lib/workflow/content-hash";
import {
  isValidWorkflowKey,
  WORKFLOW_KEY_ERROR_MESSAGE,
} from "@/lib/workflow/key-format";
import { workflowNotDeleted } from "@/lib/workflow/soft-delete";

const MAX_REPO_WORKFLOWS = 200;
const ENDPOINT = "github-sync";

type WorkflowRow = typeof workflows.$inferSelect;

/** One workflow file read from the repository. */
export type RepoFile = { path: string; sha: string; text: string };

export type DesiredWorkflow = {
  path: string;
  sha: string;
  key: string;
  body: Record<string, unknown>;
};

export type PlanEntry =
  | {
      kind: "create" | "update" | "unchanged";
      path: string;
      key: string;
      takesOver: boolean;
    }
  | { kind: "disable"; path: string; key: string }
  | { kind: "invalid"; path: string; messages: string[] };

/** The folder as a path prefix, without leading or trailing slashes. */
function normalizeFolder(folder: string): string {
  return folder.replace(/^\/+|\/+$/g, "");
}

function keyForPath(folder: string, path: string): string | null {
  const prefix = folder === "" ? "" : `${folder}/`;
  if (!(path.startsWith(prefix) && path.endsWith(".json"))) {
    return null;
  }
  return path.slice(prefix.length, -".json".length);
}

/** Reads every `<folder>/**.json` file at the commit. */
export async function readRepoFiles(
  token: string,
  connection: Pick<GitHubConnection, "repositoryFullName" | "folder">,
  sha: string
): Promise<{ files: RepoFile[] } | { error: string }> {
  const fullName = connection.repositoryFullName;
  if (!fullName) {
    return { error: "No repository is selected." };
  }
  const folder = normalizeFolder(connection.folder);
  const { entries, truncated } = await getTree(token, fullName, sha);
  if (truncated) {
    return {
      error:
        "The repository tree is too large for GitHub to list in one call. Use a smaller repository for workflows.",
    };
  }
  const blobs = entries.filter(
    (entry) => entry.type === "blob" && keyForPath(folder, entry.path) !== null
  );
  if (blobs.length > MAX_REPO_WORKFLOWS) {
    return {
      error: `The folder holds ${blobs.length} workflow files; the limit is ${MAX_REPO_WORKFLOWS}.`,
    };
  }
  const files: RepoFile[] = [];
  for (const blob of blobs) {
    if ((blob.size ?? 0) > MAX_DEFINITION_BYTES) {
      files.push({ path: blob.path, sha: blob.sha, text: "" });
      continue;
    }
    files.push({
      path: blob.path,
      sha: blob.sha,
      text: await getBlobText(token, fullName, blob.sha),
    });
  }
  return { files };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A file holds either the body a PUT by key takes, or the editor's export.
 * Settings the file leaves out keep the value the workflow has now.
 */
function parseRepoFile(
  file: RepoFile,
  folder: string,
  existing: WorkflowRow | null
): DesiredWorkflow | { messages: string[] } {
  const key = keyForPath(normalizeFolder(folder), file.path);
  if (key === null || !isValidWorkflowKey(key)) {
    return {
      messages: [
        `The file name gives the key "${key ?? file.path}". ${WORKFLOW_KEY_ERROR_MESSAGE}`,
      ],
    };
  }
  if (file.text === "") {
    return {
      messages: [`The file is larger than ${MAX_DEFINITION_BYTES} bytes.`],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.text);
  } catch (error) {
    return {
      messages: [
        `The file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
  if (!isRecord(parsed)) {
    return { messages: ["The file must hold a JSON object."] };
  }
  const exported = isRecord(parsed.workflow) ? parsed.workflow : null;
  const source = exported ?? parsed;
  const pick = (field: string): unknown =>
    field in parsed ? parsed[field] : existing?.[field as keyof WorkflowRow];
  const body: Record<string, unknown> = {
    name: source.name,
    description: source.description ?? null,
    nodes: parsed.nodes,
    edges: parsed.edges,
    enabled: pick("enabled") ?? false,
    projectId: pick("projectId") ?? null,
    tagId: pick("tagId") ?? null,
  };
  return { path: file.path, sha: file.sha, key, body };
}

async function liveWorkflowsByKey(
  organizationId: string,
  keys: string[]
): Promise<Map<string, WorkflowRow>> {
  if (keys.length === 0) {
    return new Map();
  }
  const rows = await db
    .select()
    .from(workflows)
    .where(
      and(
        eq(workflows.organizationId, organizationId),
        inArray(workflows.key, keys),
        workflowNotDeleted()
      )
    );
  return new Map(rows.map((row) => [row.key as string, row]));
}

type ManagedRow = {
  workflowId: string;
  path: string;
  key: string | null;
  enabled: boolean;
};

export async function managedWorkflows(
  connectionId: string
): Promise<ManagedRow[]> {
  return await db
    .select({
      workflowId: githubManagedWorkflows.workflowId,
      path: githubManagedWorkflows.path,
      key: workflows.key,
      enabled: workflows.enabled,
    })
    .from(githubManagedWorkflows)
    .innerJoin(workflows, eq(workflows.id, githubManagedWorkflows.workflowId))
    .where(
      and(
        eq(githubManagedWorkflows.connectionId, connectionId),
        workflowNotDeleted()
      )
    );
}

function isUnchanged(
  body: Record<string, unknown>,
  canonical: { nodes: unknown; edges: unknown },
  existing: WorkflowRow
): boolean {
  return (
    existing.name === body.name &&
    existing.description === body.description &&
    existing.enabled === body.enabled &&
    existing.projectId === body.projectId &&
    existing.tagId === body.tagId &&
    hashWorkflowDefinition(existing.nodes, existing.edges) ===
      hashWorkflowDefinition(canonical.nodes, canonical.edges)
  );
}

export type ParsedRepo = {
  desired: DesiredWorkflow[];
  invalid: { path: string; messages: string[] }[];
  existing: Map<string, WorkflowRow>;
};

/** Parses every file against the workflows that hold the same keys today. */
export async function parseRepo(
  organizationId: string,
  folder: string,
  files: RepoFile[]
): Promise<ParsedRepo> {
  const keys: string[] = [];
  for (const file of files) {
    const key = keyForPath(normalizeFolder(folder), file.path);
    if (key !== null && isValidWorkflowKey(key)) {
      keys.push(key);
    }
  }
  const existing = await liveWorkflowsByKey(organizationId, keys);
  const desired: DesiredWorkflow[] = [];
  const invalid: { path: string; messages: string[] }[] = [];
  for (const file of files) {
    const key = keyForPath(normalizeFolder(folder), file.path);
    const parsed = parseRepoFile(
      file,
      folder,
      key ? (existing.get(key) ?? null) : null
    );
    if ("messages" in parsed) {
      invalid.push({ path: file.path, messages: parsed.messages });
    } else {
      desired.push(parsed);
    }
  }
  return { desired, invalid, existing };
}

/** What a sync of these files would do, validated by the same dry run as a save. */
export async function planRepo(
  connection: Pick<GitHubConnection, "id" | "organizationId" | "folder">,
  files: RepoFile[]
): Promise<PlanEntry[]> {
  const { desired, invalid, existing } = await parseRepo(
    connection.organizationId,
    connection.folder,
    files
  );
  const managed = await managedWorkflows(connection.id);
  const managedIds = new Set(managed.map((row) => row.workflowId));
  const plan: PlanEntry[] = invalid.map((item) => ({
    kind: "invalid",
    ...item,
  }));

  for (const item of desired) {
    const result = await canonicalizeDefinition({
      organizationId: connection.organizationId,
      body: item.body,
      editorSession: false,
      endpoint: ENDPOINT,
    });
    if ("badRequest" in result) {
      plan.push({
        kind: "invalid",
        path: item.path,
        messages: [result.badRequest],
      });
      continue;
    }
    if (!result.valid) {
      plan.push({
        kind: "invalid",
        path: item.path,
        messages: result.issues.map((issue) =>
          issue.path ? `${issue.path}: ${issue.message}` : issue.message
        ),
      });
      continue;
    }
    const row = existing.get(item.key);
    if (!row) {
      plan.push({
        kind: "create",
        path: item.path,
        key: item.key,
        takesOver: false,
      });
      continue;
    }
    plan.push({
      kind: isUnchanged(item.body, result.canonical, row)
        ? "unchanged"
        : "update",
      path: item.path,
      key: item.key,
      takesOver: !managedIds.has(row.id),
    });
  }

  const desiredKeys = new Set(desired.map((item) => item.key));
  const invalidPaths = new Set(invalid.map((item) => item.path));
  for (const row of managed) {
    if (row.key && !desiredKeys.has(row.key) && !invalidPaths.has(row.path)) {
      plan.push({ kind: "disable", path: row.path, key: row.key });
    }
  }
  return plan;
}

const LABEL: Record<PlanEntry["kind"], string> = {
  create: "Create",
  update: "Update",
  unchanged: "No change",
  disable: "Disable (file removed)",
  invalid: "Invalid",
};

/** The plan as the summary of a GitHub check. */
export function renderPlan(plan: PlanEntry[]): {
  title: string;
  summary: string;
  failed: boolean;
} {
  const count = (kind: PlanEntry["kind"]): number =>
    plan.filter((entry) => entry.kind === kind).length;
  const invalid = count("invalid");
  const title =
    invalid > 0
      ? `${invalid} invalid workflow file${invalid === 1 ? "" : "s"}`
      : `${count("create")} to create, ${count("update")} to update, ${count("disable")} to disable`;
  const lines = ["| Workflow | Change |", "| --- | --- |"];
  const order: PlanEntry["kind"][] = [
    "invalid",
    "create",
    "update",
    "disable",
    "unchanged",
  ];
  for (const kind of order) {
    for (const entry of plan.filter((item) => item.kind === kind)) {
      const note =
        "takesOver" in entry && entry.takesOver && entry.kind !== "unchanged"
          ? " (existing workflow, managed from this repository from now on)"
          : "";
      lines.push(`| \`${entry.path}\` | ${LABEL[kind]}${note} |`);
    }
  }
  const problems = plan.flatMap((entry) =>
    entry.kind === "invalid"
      ? [`\n**\`${entry.path}\`**`, ...entry.messages.map((m) => `- ${m}`)]
      : []
  );
  const summary =
    plan.length === 0
      ? "No workflow files in the folder."
      : [
          lines.join("\n"),
          ...(problems.length > 0 ? ["\n### Problems", ...problems] : []),
        ].join("\n");
  return { title, summary, failed: invalid > 0 };
}
