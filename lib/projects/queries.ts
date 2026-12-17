import { and, count, eq, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { projects, workflows } from "@/lib/db/schema";
import { withCreators } from "@/lib/security/creator-lookup";
import {
  workflowNotDeleted,
  workflowNotScratch,
} from "@/lib/workflow/soft-delete";

async function queryProjects(organizationId: string, extraFilters: SQL[] = []) {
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
        workflowNotScratch(),
        workflowNotDeleted()
      )
    )
    .where(and(eq(projects.organizationId, organizationId), ...extraFilters))
    .groupBy(projects.id)
    .orderBy(projects.name);
  return withCreators(rows, organizationId);
}

export function listOrgProjects(organizationId: string) {
  return queryProjects(organizationId);
}

export async function getOrgProject(organizationId: string, projectId: string) {
  const [project] = await queryProjects(organizationId, [
    eq(projects.id, projectId),
  ]);
  return project;
}
