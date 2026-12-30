import { stripControlChars } from "@/lib/utils/control-chars";

const MAX_NAME_LENGTH = 80;

/** The one thing a confirmation is for, so it cannot be used for another. */
export type StepUpSubject = {
  id: string;
  /** What the person confirms, shown in the email and the signed message. */
  text: string;
};

// Names are chosen by users: one line, no hidden characters, not too long.
function cleanName(name: string): string {
  const line = stripControlChars(name, { replacement: " " })
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...line];
  return chars.length > MAX_NAME_LENGTH
    ? `${chars.slice(0, MAX_NAME_LENGTH).join("")}...`
    : line;
}

/** Two organizations can share a name, so the text ends with the ID. */
export function organizationSubject(
  purpose: string,
  organization: { id: string; name: string }
): StepUpSubject {
  return {
    id: organization.id,
    text: `${purpose} ${cleanName(organization.name)} (${organization.id})`,
  };
}

/** Where a code or nonce is stored; without a subject, per action and user. */
export function stepUpIdentifier(
  prefix: "mfa" | "walletstepup",
  action: string,
  userId: string,
  subject?: StepUpSubject
): string {
  const base = `${prefix}:${action}:${userId}`;
  return subject ? `${base}:${subject.id}` : base;
}
