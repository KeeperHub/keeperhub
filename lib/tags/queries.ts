import { and, count, eq, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { tags, workflows } from "@/lib/db/schema";
import { withCreators } from "@/lib/security/creator-lookup";
import {
  workflowNotDeleted,
  workflowNotScratch,
} from "@/lib/workflow/soft-delete";

async function queryTags(organizationId: string, extraFilters: SQL[] = []) {
  const rows = await db
    .select({
      id: tags.id,
      name: tags.name,
      color: tags.color,
      organizationId: tags.organizationId,
      userId: tags.userId,
      createdAt: tags.createdAt,
      updatedAt: tags.updatedAt,
      workflowCount: count(workflows.id),
    })
    .from(tags)
    .leftJoin(
      workflows,
      and(
        eq(workflows.tagId, tags.id),
        workflowNotScratch(),
        workflowNotDeleted()
      )
    )
    .where(and(eq(tags.organizationId, organizationId), ...extraFilters))
    .groupBy(tags.id)
    .orderBy(tags.name);
  return withCreators(rows, organizationId);
}

export function listOrgTags(organizationId: string) {
  return queryTags(organizationId);
}

export async function getOrgTag(organizationId: string, tagId: string) {
  const [tag] = await queryTags(organizationId, [eq(tags.id, tagId)]);
  return tag;
}
