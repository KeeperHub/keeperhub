const TEST_DB_PREFIX = "keeperhub_test";

/** Refuses to run a destructive DB suite against anything but a test database. */
export function assertTestDatabase(databaseUrl: string): void {
  const name = new URL(databaseUrl).pathname.replace(/^\//, "");
  const expected = process.env.TEST_DB_NAME;
  if (expected ? name !== expected : !name.startsWith(TEST_DB_PREFIX)) {
    throw new Error(
      `Refusing to run against database "${name}"; use ${expected ?? `a ${TEST_DB_PREFIX}* database`}`
    );
  }
}
