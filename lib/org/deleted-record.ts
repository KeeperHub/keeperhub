import "server-only";

import { keptMs } from "@/lib/org/delete-settings";

/** One former member, as the audit entry of a delete keeps them. */
export type DeletedMember = {
  userId: string;
  role: string;
  mcpMaxScope: string | null;
};

/** Support can restore it before this; its data is erased after it. */
export function restorableUntil(deletedAt: Date): Date {
  return new Date(deletedAt.getTime() + keptMs());
}
