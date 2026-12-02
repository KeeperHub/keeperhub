import { and, count, eq, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { projects, workflows } from "@/lib/db/schema";
import { loadCreators } from "@/lib/security/creator-lookup";

export type ProjectListItem = {
  id: string;
  name: string;
  description: string | null;
  color: string | null;
  organizationId: string;
  userId: string;
  createdAt: string;
  updatedAt: string;
  workflowCount: number;
  createdByName: string | null;
  createdByEmail: string | null;
  createdByRole: string | null;
};

// Lists an org's projects, or only the one matching projectId when given.
export async function queryOrgProjects(
  organizationId: string,
  projectId?: string
): Promise<ProjectListItem[]> {
  const rows = await db
    .select({
      id: projects.id,
      name: projects.name,
      description: projects.description,
      color: projects.color,
      organizationId: projects.organizationId,
      userId: projects.userId,
      createdAt: projects.createdAt,
      updatedAt: projects.updatedAt,
      workflowCount: count(workflows.id),
    })
    .from(projects)
    .leftJoin(
      workflows,
      and(
        eq(workflows.projectId, projects.id),
        ne(workflows.name, "__current__")
      )
    )
    .where(
      projectId
        ? and(
            eq(projects.organizationId, organizationId),
            eq(projects.id, projectId)
          )
        : eq(projects.organizationId, organizationId)
    )
    .groupBy(projects.id)
    .orderBy(projects.name);

  const creatorMap = await loadCreators(
    rows.map((p) => p.userId),
    organizationId
  );

  return rows.map((p) => {
    const creator = creatorMap.get(p.userId);
    return {
      ...p,
      createdAt: p.createdAt.toISOString(),
      updatedAt: p.updatedAt.toISOString(),
      createdByName: creator?.name ?? null,
      createdByEmail: creator?.email ?? null,
      createdByRole: creator?.role ?? null,
    };
  });
}
