import type postgres from "postgres";

type Column = { name: string; type: string; refers: string | null };

/**
 * Adds one row to any table: the given values, and something of the right type
 * in every other column that needs a value.
 */
export async function fillTable(
  sql: ReturnType<typeof postgres>,
  table: string,
  values: Record<string, unknown>
): Promise<void> {
  const columns = await sql<Column[]>`
    SELECT c.column_name AS name, c.data_type AS type,
      (SELECT k.confrelid::regclass::text FROM pg_constraint k
        JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
        WHERE k.contype = 'f' AND k.conrelid = ${table}::regclass AND a.attname = c.column_name) AS refers
    FROM information_schema.columns c
    WHERE c.table_schema = 'public' AND c.table_name = ${table}
      AND c.is_nullable = 'NO' AND c.column_default IS NULL AND c.is_identity = 'NO'`;
  const known = await sql<{ name: string }[]>`
    SELECT column_name AS name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = ${table}`;
  const names = new Set(known.map(({ name }) => name));
  const row: Record<string, unknown> = Object.fromEntries(
    Object.entries(values).filter(([name]) => names.has(name))
  );
  for (const { name, type, refers } of columns) {
    if (name in row) {
      continue;
    }
    if (refers === "users") {
      row[name] = values.user_id;
    } else if (type.startsWith("timestamp")) {
      row[name] = new Date();
    } else if (type === "jsonb") {
      row[name] = sql.json([]);
    } else if (type === "boolean") {
      row[name] = false;
    } else if (type === "text" || type === "character varying") {
      row[name] = `${values.organization_id}-${name}`.slice(0, 40);
    } else {
      row[name] = 1;
    }
  }
  await sql`INSERT INTO ${sql(table)} ${sql(row as never)}`;
}

/**
 * Puts something in every text and JSON column of these rows that is still
 * empty and refers to nothing.
 */
export async function fillEmptyColumns(
  sql: ReturnType<typeof postgres>,
  table: string,
  id: string,
  except: string[] = []
): Promise<void> {
  const columns = await sql<{ name: string; type: string }[]>`
    SELECT c.column_name AS name, c.data_type AS type
    FROM information_schema.columns c
    WHERE c.table_schema = 'public' AND c.table_name = ${table}
      AND c.is_nullable = 'YES' AND c.data_type IN ('text', 'jsonb')
      AND NOT EXISTS (SELECT 1 FROM pg_constraint k
        JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
        WHERE k.contype IN ('f', 'c') AND k.conrelid = ${table}::regclass AND a.attname = c.column_name)`;
  for (const { name, type } of columns) {
    if (!except.includes(name)) {
      const value =
        type === "jsonb" ? sql.json(["secret"]) : `secret ${id} ${name}`;
      await sql`UPDATE ${sql(table)} SET ${sql(name)} = coalesce(${sql(name)}, ${value}) WHERE id = ${id}`;
    }
  }
}
