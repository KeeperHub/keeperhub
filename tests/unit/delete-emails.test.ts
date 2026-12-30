import { expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const send = vi.hoisted(() => vi.fn(async (_: object) => true));
vi.mock("@/lib/email", () => ({ sendNoticeEmail: send }));
vi.mock("@/lib/org/delete-request", () => ({}));

import type {
  DeleteContents,
  MoneyItem,
} from "@/lib/org/delete-contents-types";
import { sendGivenUpEmail, stillInTheWay } from "@/lib/org/delete-emails";
import type { DeleteRequest } from "@/lib/org/delete-request";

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
const item = (
  verdict: MoneyItem["verdict"],
  symbol: string,
  raw = "5"
): MoneyItem => ({
  verdict,
  chainId: 1,
  network: "Ethereum",
  place: "wallet",
  address: "0x1",
  tokenAddress: symbol,
  symbol,
  amount: raw,
  raw,
});

it("lists only what is in the way, not what was accepted", () => {
  const lines = stillInTheWay(
    { ...EMPTY, money: [item("blocks", "OLD"), item("blocks", "NEW")] },
    [{ chainId: 1, address: "0x1", tokenAddress: "OLD", raw: "5" }]
  );
  expect(lines).toEqual(["Withdraw 5 NEW in the wallet 0x1 on Ethereum"]);
});

it.each<[string, Partial<MoneyItem>, string]>([
  ["a wallet", {}, "export the key under Wallets and use another wallet"],
  ["a Safe", { place: "safe" }, "the signer of this Safe in another Safe app"],
  [
    "a Safe not deployed",
    { place: "safe", undeployed: true },
    "write to human",
  ],
  ["an old wallet", { place: "inactive-wallet" }, "write to human"],
])(
  "never says to withdraw from %s on a switched-off network",
  (_, more, how) => {
    const money = [{ ...item("blocks", "FTM"), switchedOff: true, ...more }];
    const [line] = stillInTheWay({ ...EMPTY, money }, []);
    expect(line).toContain(how);
    expect(line).not.toMatch(/^Withdraw/);
  }
);

it("does not send to the wallet page for Solana", () => {
  const money = [{ ...item("blocks", "SOL"), chainId: 101 }];
  const [line] = stillInTheWay({ ...EMPTY, money }, []);
  expect(line).toContain("with a workflow or the exported key");
});

it("names each thing that could not be read", () => {
  const lines = stillInTheWay(
    {
      ...EMPTY,
      money: [item("unreadable", "TOK")],
      unreadableNetworks: ["Base", "Polygon"],
      plan: { ...EMPTY.plan, unreadable: true },
    },
    []
  );
  expect(lines).toHaveLength(3);
  expect(lines[0]).toContain("Base, Polygon");
  expect(lines[0]).toContain("no longer exists, write to human@keeperhub.com");
  expect(lines[1]).toContain("the plan and the invoices");
  expect(lines[2]).toContain("the price of 5 TOK in the wallet 0x1");
});

it("says what to do about payments, bills and too many tokens", () => {
  const lines = stillInTheWay(
    {
      ...EMPTY,
      payments: [
        { kind: "held", network: "Tempo" },
        { kind: "payg", network: "Base" },
      ],
      plan: { ...EMPTY.plan, state: "live" },
      invoices: [{ id: "i", amountDue: 1, currency: "usd", url: null }],
      debtForSupport: true,
      tooManyTokens: ["Base"],
    },
    []
  ).join("\n");
  expect(lines).toContain("Cancel the held payment on Tempo, or send it if");
  expect(lines).toContain("A payment on Base is not settled yet");
  expect(lines).toContain("Cancel the paid plan");
  expect(lines).toContain("Pay the open invoices");
  expect(lines).toContain("human@keeperhub.com");
  expect(lines).toContain(
    "more added tokens than we read on Base: write to human@keeperhub.com"
  );
});

it("stops after 20 lines and says how many more there are", () => {
  const money = Array.from({ length: 23 }, (_, n) => item("blocks", `T${n}`));
  const lines = stillInTheWay({ ...EMPTY, money }, []);
  expect(lines).toHaveLength(21);
  expect(lines.at(-1)).toBe("And 3 more, listed in the app");
});

it.each([
  [["Withdraw 5 TOK"], "something was still in the way"],
  [[], "the last try could not be finished"],
])("says why it gave up: %j", async (lines, why) => {
  const request = { emails: ["a@test"] } as DeleteRequest;
  await sendGivenUpEmail({ request, organizationName: "Acme" }, lines);
  expect(JSON.stringify(send.mock.lastCall)).toContain(why);
});
