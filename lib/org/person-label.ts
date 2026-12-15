import { loginIdentifier } from "@/lib/auth/login-identifier";

/** A member's name, else how they sign in (a wallet shows as its address). */
export function personLabel(
  person: { name?: string | null; email?: string | null },
  fallback = "A member"
): string {
  return (
    person.name?.trim() ||
    (person.email ? loginIdentifier(person.email).shown : fallback)
  );
}
