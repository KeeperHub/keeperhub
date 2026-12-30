import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { withSignUpTurn } from "../auth/sign-up-gate";
import { getDatabaseUrl } from "./connection-utils";
import { APP_STATEMENT_TIMEOUT_MS, db } from "./index";

// A sign-up's transaction keeps its connection while our "before" hooks read
// through `db`. On one shared pool, enough sign-ups at once would hold every
// connection and wait for each other forever. Codes and wallet sign-ins use
// this pool too, so sign-ups take turns (lib/auth/sign-up-gate.ts).
const globalForAuthDb = globalThis as unknown as {
  authTransactionClient: ReturnType<typeof postgres> | undefined;
};

const authTransactionClient =
  globalForAuthDb.authTransactionClient ??
  postgres(getDatabaseUrl(), {
    max: 5,
    idle_timeout: 20,
    connection: { statement_timeout: APP_STATEMENT_TIMEOUT_MS },
  });

if (process.env.NODE_ENV !== "production") {
  globalForAuthDb.authTransactionClient = authTransactionClient;
}

const transactionDb = drizzle(authTransactionClient);

/** `db` for Better Auth: the same pool, but its transactions have their own small one. */
export const authDb: typeof db = Object.create(db, {
  transaction: {
    value: (...args: Parameters<typeof transactionDb.transaction>) =>
      withSignUpTurn(() => transactionDb.transaction(...args)),
  },
});
