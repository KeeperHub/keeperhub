import { expect, it, vi } from "vitest";

const { toNew, toPrevious, rows } = vi.hoisted(() => ({
  toNew: vi.fn().mockResolvedValue(true),
  toPrevious: vi.fn().mockResolvedValue(true),
  rows: [] as unknown[][],
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/email", () => ({
  sendOwnershipTransferredEmail: toNew,
  sendOwnershipHandedOverEmail: toPrevious,
}));
vi.mock("@/lib/db", () => {
  const query = {
    from: () => query,
    where: () => query,
    limit: () => query,
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is awaited like a promise
    then: (done: (value: unknown) => void) => done(rows.shift()),
  };
  return { db: { select: () => query } };
});

import { sendTransferredNotices } from "@/lib/org/transfer-notices";

it("tells both people what happened to the digest", async () => {
  const person = (id: string) => ({
    id,
    name: id,
    email: `${id}@example.com`,
    emailVerified: true,
    stepUpEmail: null,
  });
  rows.push([person("alex"), person("sam")], [{ name: "Acme Ops" }]);

  await sendTransferredNotices({
    organizationId: "org_1",
    previousOwnerUserId: "alex",
    newOwnerUserId: "sam",
    moved: { billing: true, wallet: true },
    digest: "turned_off",
  });

  expect(toNew).toHaveBeenCalledWith(
    expect.objectContaining({ email: "sam@example.com", digest: "turned_off" })
  );
  expect(toPrevious).toHaveBeenCalledWith(
    expect.objectContaining({ email: "alex@example.com", digest: "turned_off" })
  );
});
