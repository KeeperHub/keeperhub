import { readFileSync } from "node:fs";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { workflows } from "@/lib/db/schema";

const migration = readFileSync("drizzle/0182_workflows_org_key.sql", "utf8");

function squash(sql: string): string {
  return sql
    .replace(/["\s]+/g, " ")
    .trim()
    .toLowerCase();
}

describe("workflows org key index", () => {
  const index = getTableConfig(workflows).indexes.find(
    (i) => i.config.name === "idx_workflows_org_key"
  );

  it("is a unique index on organization_id and key", () => {
    expect(index?.config.unique).toBe(true);
    const columns = (index?.config.columns ?? []).map(
      (c) => (c as { name: string }).name
    );
    expect(columns).toEqual(["organization_id", "key"]);
  });

  it("covers live keyed rows only, as the migration does", () => {
    const where = index?.config.where;
    expect(where).toBeDefined();
    const predicate = squash(
      new PgDialect().sqlToQuery(where as never).sql
    ).replace(/workflows \. /g, "");
    expect(predicate).toBe("key is not null and deleted_at is null");
    expect(squash(migration)).toContain(`where ${predicate}`);
  });
});
