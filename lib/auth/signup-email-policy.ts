import { and, isNotNull, or, sql } from "drizzle-orm";
import { isDisposableEmailDomain } from "@/lib/auth-disposable-emails";
import { DISPOSABLE_EMAIL_REJECTION_MESSAGE } from "@/lib/auth-disposable-emails-message";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";

export const DEACTIVATED_ALIAS_REJECTION_MESSAGE =
  "This email address can't be used to sign up.";

type EmailRoot = { local: string; domain: string };

/**
 * Splits an address into its mailbox root: the local part up to the first
 * "+", lowercased, and the domain. "Name+tag@Example.com" and
 * "name@example.com" share the root { local: "name", domain: "example.com" }.
 */
export function emailRoot(email: string): EmailRoot | null {
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) {
    return null;
  }
  const local = email.slice(0, at).trim().toLowerCase().split("+")[0];
  const domain = email
    .slice(at + 1)
    .trim()
    .toLowerCase();
  if (!(local && domain)) {
    return null;
  }
  return { local, domain };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * True when a deactivated account shares this address's mailbox root, so a
 * banned person cannot come back through a "+tag" variant of the same inbox.
 */
export async function sharesRootWithDeactivatedUser(
  email: string
): Promise<boolean> {
  const root = emailRoot(email);
  if (!root) {
    return false;
  }
  const exact = `${root.local}@${root.domain}`;
  const aliasPattern = `${escapeLike(root.local)}+%@${escapeLike(root.domain)}`;
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        isNotNull(users.deactivatedAt),
        or(
          sql`lower(${users.email}) = ${exact}`,
          sql`lower(${users.email}) LIKE ${aliasPattern}`
        )
      )
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * The message to refuse a new account with, or null when the address may
 * sign up.
 */
export async function signupEmailRefusal(
  email: string
): Promise<string | null> {
  if (isDisposableEmailDomain(email)) {
    return DISPOSABLE_EMAIL_REJECTION_MESSAGE;
  }
  if (await sharesRootWithDeactivatedUser(email)) {
    return DEACTIVATED_ALIAS_REJECTION_MESSAGE;
  }
  return null;
}

async function accountExists(email: string): Promise<boolean> {
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(sql`lower(${users.email}) = ${email.trim().toLowerCase()}`)
    .limit(1);
  return rows.length > 0;
}

/**
 * A sign-in code for an address with no account creates one, so it is
 * refused by the same rules as a signup. Existing accounts are unaffected.
 */
export async function signInCodeRefusal(
  email: string,
  type: string
): Promise<string | null> {
  if (type !== "sign-in" || (await accountExists(email))) {
    return null;
  }
  return await signupEmailRefusal(email);
}
