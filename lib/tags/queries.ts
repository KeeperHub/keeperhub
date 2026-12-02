import { and, count, eq, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { tags, workflows } from "@/lib/db/schema";
import { loadCreators } from "@/lib/security/creator-lookup";

export type TagListItem = {
  id: string;
  name: string;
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

// Lists an org's tags, or only the one matching tagId when given.
export async function queryOrgTags(
  organizationId: string,
  tagId?: string
): Promise<TagListItem[]> {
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
      and(eq(workflows.tagId, tags.id), ne(workflows.name, "__current__"))
    )
    .where(
      tagId
        ? and(eq(tags.organizationId, organizationId), eq(tags.id, tagId))
        : eq(tags.organizationId, organizationId)
    )
    .groupBy(tags.id)
    .orderBy(tags.name);

  const creatorMap = await loadCreators(
    rows.map((t) => t.userId),
    organizationId
  );

  return rows.map((t) => {
    const creator = creatorMap.get(t.userId);
    return {
      ...t,
      createdAt: t.createdAt.toISOString(),
      updatedAt: t.updatedAt.toISOString(),
      createdByName: creator?.name ?? null,
      createdByEmail: creator?.email ?? null,
      createdByRole: creator?.role ?? null,
    };
  });
}
