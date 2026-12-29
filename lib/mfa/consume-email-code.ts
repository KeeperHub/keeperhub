import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { verifications } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";

/** Single-use: true only for the call that deletes the code's row. */
export async function consumeEmailCode(
  rowId: string,
  executor: typeof db | Tx = db
): Promise<boolean> {
  const used = await executor
    .delete(verifications)
    .where(eq(verifications.id, rowId))
    .returning({ id: verifications.id });
  return used.length > 0;
}
