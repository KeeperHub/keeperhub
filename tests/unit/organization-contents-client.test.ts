import { afterEach, expect, it, vi } from "vitest";
import { getOrganizationContents } from "@/lib/api-client";
import { fetchBillingSummary } from "@/lib/billing/summary";

afterEach(() => vi.unstubAllGlobals());
const reply = (answer: () => Promise<Response>) =>
  vi.stubGlobal("fetch", vi.fn(answer));
const OURS = "We could not check what is still in it. Try again later.";

it.each<[string, () => Promise<Response>, string]>([
  [
    "a page of a gateway",
    async () => new Response("<html>504</html>", { status: 504 }),
    OURS,
  ],
  ["no connection", () => Promise.reject(new Error("Failed to fetch")), OURS],
  [
    "a refusal",
    async () => Response.json({ error: "Too many attempts." }, { status: 429 }),
    "Too many attempts.",
  ],
])("turns %s into a text for people", async (_, answer, text) => {
  reply(answer);
  await expect(getOrganizationContents("org")).rejects.toThrow(text);
});

it("returns what was found", async () => {
  reply(async () => Response.json({ money: [] }));
  expect(await getOrganizationContents("org")).toEqual({ money: [] });
});

it("passes on that an unpaid subscription is open", async () => {
  reply(async () =>
    Response.json({
      subscription: { plan: "free", hasUnpaidSubscription: true },
      usage: {},
    })
  );
  expect((await fetchBillingSummary())?.hasUnpaidSubscription).toBe(true);
});
