import { createHash } from "node:crypto";
import { and, eq, gt } from "drizzle-orm";
import { db } from "@/lib/db";
import { deviceCode, verifications } from "@/lib/db/schema";
import { generateId } from "@/lib/utils/id";

// Keyed on the CLI's code, not the row: the grant deletes the row.
const identifierOf = (code: string): string =>
  `cli-login:${createHash("sha256").update(code).digest("hex")}`;

/**
 * Keeps the organization a CLI login was approved for, so the key is made for
 * that one even if the person's organizations change before the CLI collects
 * it. False when this person holds no such code.
 */
export async function keepCliLoginOrganization(params: {
  userCode: string;
  userId: string;
  organizationId: string;
}): Promise<boolean> {
  const [row] = await db
    .select({ code: deviceCode.deviceCode, expiresAt: deviceCode.expiresAt })
    .from(deviceCode)
    .where(
      and(
        // Codes are stored in capitals, with no dash.
        eq(
          deviceCode.userCode,
          params.userCode.replace(/[^a-zA-Z0-9]/g, "").toUpperCase()
        ),
        eq(deviceCode.userId, params.userId)
      )
    )
    .limit(1);
  if (!row) {
    return false;
  }
  const identifier = identifierOf(row.code);
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .delete(verifications)
      .where(eq(verifications.identifier, identifier));
    await tx.insert(verifications).values({
      id: generateId(),
      identifier,
      value: params.organizationId,
      expiresAt: row.expiresAt,
      createdAt: now,
      updatedAt: now,
    });
  });
  return true;
}

/**
 * The kept organization for the CLI's own code, removed as it is read: call
 * once the grant succeeded. Null when there is none.
 */
export async function takeCliLoginOrganization(
  code: string
): Promise<string | null> {
  const [kept] = await db
    .delete(verifications)
    .where(
      and(
        eq(verifications.identifier, identifierOf(code)),
        gt(verifications.expiresAt, new Date())
      )
    )
    .returning({ organizationId: verifications.value });
  return kept?.organizationId ?? null;
}
