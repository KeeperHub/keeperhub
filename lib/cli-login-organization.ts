import { and, eq, gt } from "drizzle-orm";
import { db } from "@/lib/db";
import { deviceCode, verifications } from "@/lib/db/schema";
import { generateId } from "@/lib/utils/id";

const identifierOf = (deviceCodeId: string): string =>
  `cli-login:${deviceCodeId}`;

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
    .select({ id: deviceCode.id, expiresAt: deviceCode.expiresAt })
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
  const identifier = identifierOf(row.id);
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

/** The kept organization for the CLI's own code; null when there is none. */
export async function readCliLoginOrganization(
  code: string
): Promise<string | null> {
  const [row] = await db
    .select({ id: deviceCode.id })
    .from(deviceCode)
    .where(eq(deviceCode.deviceCode, code))
    .limit(1);
  if (!row) {
    return null;
  }
  const [kept] = await db
    .select({ organizationId: verifications.value })
    .from(verifications)
    .where(
      and(
        eq(verifications.identifier, identifierOf(row.id)),
        gt(verifications.expiresAt, new Date())
      )
    )
    .limit(1);
  return kept?.organizationId ?? null;
}
