import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  accounts,
  apiKeys,
  deviceCode,
  mcpOauthAuthCodes,
  mcpOauthRefreshTokens,
  sessions,
  twoFactor,
  users,
} from "@/lib/db/schema";

// The hash of the password typed next to the emailed code, for the hook below.
const provenPassword = new AsyncLocalStorage<string>();

/** Run an email verification that sets this password on a first proof. */
export function withProvenPassword<T>(
  passwordHash: string,
  verify: () => Promise<T>
): Promise<T> {
  return provenPassword.run(passwordHash, verify);
}

/**
 * Runs once a code or link proved the inbox, before the address is marked
 * verified. Anyone can sign up with an address that is not theirs, so sign-in
 * methods added before the first proof go, and only the password typed with the
 * code is kept. Without one, the account is left with no password.
 */
export async function dropUnprovenSignInMethods(user: {
  id: string;
  emailVerified: boolean;
}): Promise<void> {
  if (user.emailVerified) {
    return;
  }
  const password = provenPassword.getStore();
  await db.transaction(async (tx) => {
    await tx.delete(accounts).where(eq(accounts.userId, user.id));
    await tx.delete(sessions).where(eq(sessions.userId, user.id));
    // The same access a password reset takes away.
    for (const table of [
      apiKeys,
      mcpOauthRefreshTokens,
      mcpOauthAuthCodes,
      deviceCode,
    ]) {
      await tx.delete(table).where(eq(table.userId, user.id));
    }
    // An authenticator added before the proof would lock the owner out.
    await tx.delete(twoFactor).where(eq(twoFactor.userId, user.id));
    await tx
      .update(users)
      .set({ twoFactorEnabled: false })
      .where(eq(users.id, user.id));
    if (password) {
      const now = new Date();
      await tx.insert(accounts).values({
        id: randomUUID(),
        accountId: user.id,
        providerId: "credential",
        userId: user.id,
        password,
        createdAt: now,
        updatedAt: now,
      });
    }
  });
}
