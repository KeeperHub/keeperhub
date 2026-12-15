import {
  bigint,
  boolean,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { organization, users, workflows } from "@/lib/db/schema";
import { generateId } from "@/lib/utils/id";

export type GitHubSyncStatus = "ok" | "failed" | "partial";

export type GitHubSyncSummary = {
  created: number;
  updated: number;
  unchanged: number;
  disabled: number;
  failed: { path: string; message: string }[];
  // Set when the sync could not read the repository at all.
  error?: string;
};

/** One linked repository per organization, through a GitHub App installation. */
export const githubConnections = pgTable(
  "github_connections",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => generateId()),
    organizationId: text("organization_id")
      .notNull()
      .unique()
      .references(() => organization.id, { onDelete: "cascade" }),
    installationId: bigint("installation_id", { mode: "number" }).notNull(),
    accountLogin: text("account_login").notNull(),
    // Null until an admin picks the repository.
    repositoryId: bigint("repository_id", { mode: "number" }),
    repositoryFullName: text("repository_full_name"),
    branch: text("branch"),
    folder: text("folder").notNull().default("keeperhub"),
    // Syncs save as this user; they must still be an owner or admin. Null once the account is gone.
    connectedByUserId: text("connected_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    lastSyncSha: text("last_sync_sha"),
    lastSyncAt: timestamp("last_sync_at"),
    lastSyncStatus: text("last_sync_status").$type<GitHubSyncStatus>(),
    lastSyncSummary: jsonb("last_sync_summary").$type<GitHubSyncSummary>(),
    // Lease held by the running sync, renewed per file; a stale one is taken over.
    syncLeaseId: text("sync_lease_id"),
    syncStartedAt: timestamp("sync_started_at"),
    // A push that arrived during a sync; the running sync runs once more.
    syncRequested: boolean("sync_requested").notNull().default(false),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("idx_github_connections_installation_repo").on(
      table.installationId,
      table.repositoryId
    ),
  ]
);

/** Workflows whose definition lives in the linked repository. */
export const githubManagedWorkflows = pgTable(
  "github_managed_workflows",
  {
    workflowId: text("workflow_id")
      .primaryKey()
      .references(() => workflows.id, { onDelete: "cascade" }),
    connectionId: text("connection_id")
      .notNull()
      .references(() => githubConnections.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    lastSha: text("last_sha").notNull(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [index("idx_github_managed_connection").on(table.connectionId)]
);

export type GitHubConnection = typeof githubConnections.$inferSelect;
