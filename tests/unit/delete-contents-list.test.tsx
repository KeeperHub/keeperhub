// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { contents, active } = vi.hoisted(() => ({
  contents: vi.fn(),
  active: { id: "org-1" },
}));
vi.mock("@/lib/hooks/use-organization", () => ({
  useOrganization: () => ({ organization: active }),
}));
vi.mock("@/lib/api-client", () => ({ getOrganizationContents: contents }));
vi.mock("next/link", () => ({
  default: ({ children, ...props }: { children: ReactNode }) => (
    <a {...props}>{children}</a>
  ),
}));

import { DeleteContentsList } from "@/components/organization/delete-contents-list";
import type { DeleteContents } from "@/lib/org/delete-contents-types";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const EMPTY: DeleteContents = {
  money: [],
  leftovers: [],
  unreadableNetworks: [],
  switchedOffNetworks: [],
  tooManyTokens: [],
  feesNeeded: [],
  payments: [],
  plan: {
    state: "none",
    periodEnd: null,
    chargesUsageLater: false,
    unreadable: false,
  },
  invoices: [],
  debtForSupport: false,
  owedUsdc: null,
};
let container: HTMLDivElement;
let root: Root;

async function show(found: Partial<DeleteContents> | Error): Promise<string> {
  if (found instanceof Error) {
    contents.mockRejectedValue(found);
  } else {
    contents.mockResolvedValue({ ...EMPTY, ...found });
  }
  await act(async () => {
    root.render(
      <DeleteContentsList onNavigate={() => undefined} organizationId="org-1" />
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return container.textContent ?? "";
}

beforeEach(() => {
  active.id = "org-1";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const EMPTY_TEXT = "We found no money, open payment or invoice in it.";

it("says when nothing is left", async () => {
  expect(await show({})).toBe(EMPTY_TEXT);
});

it.each<[string, Partial<DeleteContents>]>([
  ["a network could not be read", { unreadableNetworks: ["Base"] }],
  ["not every token was read", { tooManyTokens: ["Base"] }],
  ["the plan could not be read", { plan: { ...EMPTY.plan, unreadable: true } }],
  ["only support can settle a debt", { debtForSupport: true }],
])("never says it is empty when %s", async (_, found) => {
  expect(await show(found)).not.toContain(EMPTY_TEXT);
});

it("says that it could not look everywhere", async () => {
  expect(await show({ switchedOffNetworks: ["Fantom"] })).toContain(
    "We found no money, open payment or invoice where we could look."
  );
});

describe("money on a switched-off network", () => {
  const item: DeleteContents["money"][number] = {
    verdict: "blocks",
    chainId: 250,
    network: "Fantom",
    switchedOff: true,
    place: "wallet",
    address: "0x1",
    symbol: "FTM",
    amount: "5",
    raw: "5",
  };

  it("is not to be withdrawn, and names every network once", async () => {
    const text = await show({
      money: [item, { ...item, network: "Celo" }, { ...item, address: "0x2" }],
    });
    expect(text).toContain("nothing can be withdrawn there: Fantom, Celo.");
    expect(text).not.toContain("to withdraw, or");
    expect(text).not.toContain("Safe");
  });

  it("says what to do about a Safe", async () => {
    const safe = { ...item, place: "safe" as const };
    const text = await show({ money: [safe, { ...safe, undeployed: true }] });
    expect(text).toContain("use that key as its signer in another Safe app");
    expect(text).toContain("For a Safe that is not deployed, write to");
    expect(text).not.toContain("must be deployed first");
  });

  it("sends to support for a wallet no longer used", async () => {
    const old = { ...item, place: "inactive-wallet" as const };
    const text = await show({ money: [old] });
    expect(text).toContain("For a wallet no longer used, write to");
    expect(text).not.toContain("Export the key");
  });

  it("is not mentioned for a network that is on", async () => {
    const text = await show({ money: [{ ...item, switchedOff: false }] });
    expect(text).toContain("to withdraw, or");
    expect(text).not.toContain("Switched off");
  });
});

it("shows the small rests that stay", async () => {
  const rest = {
    verdict: "accepted" as const,
    chainId: 1,
    network: "Ethereum",
    place: "wallet" as const,
    address: "0x1",
    symbol: "ETH",
    amount: "0.0001",
    raw: "1",
  };
  const text = await show({ leftovers: [rest] });
  expect(text).toContain("Small rests that stay behind");
  expect(text).toContain("0.0001 ETH");
});

it("names what could not be read", async () => {
  const text = await show({
    unreadableNetworks: ["Base", "Optimism"],
    switchedOffNetworks: ["Fantom"],
    tooManyTokens: ["Polygon"],
    plan: { ...EMPTY.plan, unreadable: true },
    debtForSupport: true,
    feesNeeded: [{ network: "Arbitrum", symbol: "ETH", amount: null }],
  });
  for (const part of [
    "Could not be read: Base, Optimism.",
    "no sign that you used them: Fantom.",
    "More than 100 added tokens on Polygon",
    "The plan and invoices could not be read.",
    "Extra usage was not paid",
    "We could not read the network fee on Arbitrum.",
  ]) {
    expect(text).toContain(part);
  }
});

it.each([
  ["live", "The paid plan is active."],
  ["live", "There is no refund for the rest of the period."],
  ["unpaid", "A subscription nobody paid for is still open."],
] as const)("explains a plan that is %s: %s", async (state, part) => {
  expect(await show({ plan: { ...EMPTY.plan, state } })).toContain(part);
});

it("opens Held payments only for the active organization", async () => {
  active.id = "org-2";
  const text = await show({ payments: [{ kind: "held", network: "Tempo" }] });
  expect(text).toContain("switch to this organization");
  expect(container.querySelector("a")).toBeNull();
});

it("says that a price could not be read", async () => {
  const text = await show({
    money: [
      {
        verdict: "unreadable",
        chainId: 1,
        network: "Ethereum",
        place: "wallet",
        address: "0x1",
        symbol: "USDC",
        tokenAddress: "0xa",
        amount: "1",
        raw: "1000",
      },
    ],
  });
  expect(text).toContain("Its price could not be read");
});

it("shows 20 of many tokens, then all", async () => {
  const money = Array.from({ length: 30 }, (_, index) => ({
    verdict: "confirm" as const,
    chainId: 101,
    network: "Solana",
    place: "wallet" as const,
    address: "a",
    symbol: `mint-with-a-long-name-${index}`,
    tokenAddress: `mint-with-a-long-name-${index}`,
    amount: "1",
    raw: "1000",
  }));
  const text = await show({ money });
  expect(text).toContain("mint-with-a-long-name-19");
  expect(text).not.toContain("mint-with-a-long-name-20");
  expect(text).toContain("Wallets cannot withdraw on Solana");
  await act(async () => container.querySelector("button")?.click());
  expect(container.textContent).toContain("mint-with-a-long-name-29");
});

it("says when the check failed", async () => {
  const text = await show(new Error("Too many attempts."));
  expect(text).toContain("Too many attempts.");
  contents.mockResolvedValue(EMPTY);
  await act(async () => {
    container.querySelector("button")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(container.textContent).toBe(EMPTY_TEXT);
});

it("lists the money, how to move it, and tokens without a price apart", async () => {
  const base = {
    chainId: 1,
    network: "Ethereum",
    address: "0x1234567890abcdef",
  };
  const text = await show({
    money: [
      {
        ...base,
        verdict: "blocks",
        place: "safe",
        undeployed: true,
        symbol: "USDC",
        tokenAddress: "0xa",
        amount: "12.5",
        raw: "1000",
        usd: 12.5,
      },
      {
        ...base,
        verdict: "confirm",
        place: "inactive-wallet",
        symbol: "ODD",
        tokenAddress: "0xb",
        amount: "0.0000000001",
        raw: "1000",
      },
    ],
    feesNeeded: [{ network: "Ethereum", symbol: "ETH", amount: "0.0012" }],
  });
  expect(text).toContain(
    "12.5 USDC (about $12.50) on Ethereum, Safe 0x1234...cdef"
  );
  expect(text.indexOf("12.5 USDC")).toBeLessThan(
    text.indexOf("Tokens without a known price")
  );
  expect(text).toContain("less than 0.000001 ODD");
  expect(text).toContain(
    "A Safe that is not deployed yet must be deployed first."
  );
  expect(text).toContain("For a wallet no longer used, write to");
  expect(text).toContain("needs about 0.0012 more ETH on Ethereum");
  expect(text).not.toContain("Solana");
});

it("shows plan, invoices, payments and what KeeperHub owes", async () => {
  const text = await show({
    plan: {
      state: "ending",
      periodEnd: "2027-01-31T00:00:00.000Z",
      chargesUsageLater: true,
      unreadable: false,
    },
    invoices: [
      { id: "i", amountDue: 1250, currency: "usd", url: "https://pay/i" },
    ],
    payments: [
      { kind: "transaction", network: "Base", hash: "0xabcdef0123456789" },
      { kind: "held", network: "Tempo" },
    ],
    owedUsdc: "0.05",
  });
  expect(text).toContain("runs until January 31, 2027");
  expect(text).toContain(
    "Extra usage this period is charged on January 31, 2027"
  );
  expect(text).toContain("An invoice of $12.50 is open.");
  expect(text).toContain("not confirmed yet on Base (0xabcd...6789)");
  expect(text).toContain("owes this organization 0.05 USDC");
  const links = [...container.querySelectorAll("a")].map((a) =>
    a.getAttribute("href")
  );
  expect(links).toEqual([
    "/held-payments",
    "https://pay/i",
    "/settings/org-1/billing",
  ]);
});
