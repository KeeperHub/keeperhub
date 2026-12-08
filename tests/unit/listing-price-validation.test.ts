import { describe, expect, it, vi } from "vitest";

import {
  checkListingPriceUpdate,
  isValidListingPrice,
} from "@/lib/mcp/listing-validators";

vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: vi.fn(),
}));

vi.mock("@/lib/mcp/listing", () => ({
  listWorkflow: vi.fn(),
  unlistWorkflow: vi.fn(),
  updateWorkflowListing: vi.fn(),
}));

import { updateWorkflowListing } from "@/lib/mcp/listing";
import { getDualAuthContext } from "@/lib/middleware/auth-helpers";

const { PATCH } = await import("@/app/api/mcp/workflows/[slug]/listing/route");

describe("isValidListingPrice", () => {
  it.each(["0", "0.001", "0.01", "0.10", "1.00", "10", "0.000001", "1000000"])(
    "accepts %s",
    (price) => {
      expect(isValidListingPrice(price)).toBe(true);
    }
  );

  it.each([
    "-1",
    "-0.5",
    "+1",
    "1e3",
    "1e309",
    "abc",
    "",
    " 1",
    "1.",
    ".5",
    "0.0000001",
    "1000000.01",
    "9999999",
    "NaN",
    "Infinity",
  ])("refuses %s", (price) => {
    expect(isValidListingPrice(price)).toBe(false);
  });

  it("refuses non-strings", () => {
    expect(isValidListingPrice(1)).toBe(false);
    expect(isValidListingPrice(null)).toBe(false);
    expect(isValidListingPrice({})).toBe(false);
  });
});

describe("checkListingPriceUpdate", () => {
  const unlisted = { isListed: false, priceUsdcPerCall: null };
  const listed = { isListed: true, priceUsdcPerCall: "0.10" };

  it("ignores updates without a price", () => {
    expect(checkListingPriceUpdate({}, listed)).toBeNull();
  });

  it("allows clearing or setting a valid price while unlisted", () => {
    expect(
      checkListingPriceUpdate({ priceUsdcPerCall: null }, unlisted)
    ).toBeNull();
    expect(
      checkListingPriceUpdate({ priceUsdcPerCall: "0.05" }, unlisted)
    ).toBeNull();
  });

  it("refuses an invalid price", () => {
    expect(
      checkListingPriceUpdate({ priceUsdcPerCall: "-1" }, unlisted)?.code
    ).toBe("INVALID_PRICE");
    expect(
      checkListingPriceUpdate({ priceUsdcPerCall: 5 }, unlisted)?.code
    ).toBe("INVALID_PRICE");
  });

  it("refuses a price change on a listed workflow", () => {
    expect(
      checkListingPriceUpdate({ priceUsdcPerCall: "2" }, listed)?.code
    ).toBe("PRICE_CHANGE_WHILE_LISTED");
    expect(
      checkListingPriceUpdate({ priceUsdcPerCall: null }, listed)?.code
    ).toBe("PRICE_CHANGE_WHILE_LISTED");
  });

  it("allows resending the same price on a listed workflow", () => {
    expect(
      checkListingPriceUpdate({ priceUsdcPerCall: "0.1" }, listed)
    ).toBeNull();
  });

  it("allows a price change in the same update that unlists", () => {
    expect(
      checkListingPriceUpdate(
        { priceUsdcPerCall: "2", isListed: false },
        listed
      )
    ).toBeNull();
  });
});

describe("listing PATCH route", () => {
  it("maps INVALID_PRICE to 422", async () => {
    vi.mocked(getDualAuthContext).mockResolvedValue({
      userId: "user-1",
      organizationId: "org-abc",
      authMethod: "session" as const,
      apiKeyId: null,
      isAnonymous: false,
    });
    vi.mocked(updateWorkflowListing).mockResolvedValue({
      ok: false,
      error: "INVALID_PRICE",
    });

    const res = await PATCH(
      new Request("http://localhost/api/mcp/workflows/wf-123/listing", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ priceUsdcPerCall: "-1" }),
      }),
      { params: Promise.resolve({ slug: "wf-123" }) }
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("INVALID_PRICE");
  });
});
