import { describe, expect, it } from "vitest";
import { deleteBlockers } from "@/lib/org/delete-blockers";
import type {
  DeleteContents,
  MoneyItem,
} from "@/lib/org/delete-contents-types";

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
    chargesUsageLater: true,
    unreadable: false,
  },
  invoices: [],
  debtForSupport: false,
  owedUsdc: "5",
};
const money = (verdict: MoneyItem["verdict"]): MoneyItem => ({
  verdict,
  chainId: 1,
  network: "Ethereum",
  place: "wallet",
  address: "0x1",
  symbol: "ETH",
  amount: "1",
  raw: "1000",
});
const plan = (change: Partial<DeleteContents["plan"]>) => ({
  plan: { ...EMPTY.plan, ...change },
});

describe("what stops a delete", () => {
  it.each<[string, Partial<DeleteContents>, string[]]>([
    ["nothing, also with money KeeperHub owes", {}, []],
    ["money", { money: [money("blocks")] }, ["money"]],
    ["not a token without a known price", { money: [money("confirm")] }, []],
    ["an unread balance", { money: [money("unreadable")] }, ["unreadable"]],
    ["an unread network", { unreadableNetworks: ["Base"] }, ["unreadable"]],
    ["not a switched-off network", { switchedOffNetworks: ["Base"] }, []],
    ["an unread plan", plan({ unreadable: true }), ["unreadable"]],
    ["too many tokens", { tooManyTokens: ["Base"] }, ["too-many-tokens"]],
    ["a plan", plan({ state: "live" }), ["plan"]],
    ["a plan nobody paid for", plan({ state: "unpaid" }), ["plan"]],
    ["not a cancelled plan", plan({ state: "ending" }), []],
    [
      "an invoice",
      { invoices: [{ id: "i", amountDue: 1, currency: "usd", url: null }] },
      ["invoices"],
    ],
    ["a debt", { debtForSupport: true }, ["debt"]],
  ])("%s", (_, change, expected) => {
    expect(deleteBlockers({ ...EMPTY, ...change })).toEqual(expected);
  });

  it("keeps to the very asset that was accepted, up to its amount", () => {
    const token = { ...money("blocks"), tokenAddress: "0xa" };
    const accepted = [
      { chainId: 1, address: "0x1", tokenAddress: "0xa", raw: "1000" },
    ];
    const blocks = (change: Partial<MoneyItem>): string[] =>
      deleteBlockers(
        { ...EMPTY, money: [{ ...token, ...change }] },
        { accepted }
      );
    expect(blocks({})).toEqual([]);
    expect(blocks({ raw: "1001" })).toEqual(["money"]);
    expect(blocks({ chainId: 10 })).toEqual(["money"]);
    expect(blocks({ address: "0x2" })).toEqual(["money"]);
    expect(blocks({ tokenAddress: "0xb" })).toEqual(["money"]);
    expect(blocks({ tokenAddress: undefined })).toEqual(["money"]);
  });

  it("leaves out only what was just sent and settles by itself", () => {
    const sentSince = new Date("2026-12-28T12:00:00Z");
    const payment = (kind: "transaction" | "held" | "payg", sentAt?: string) =>
      deleteBlockers(
        { ...EMPTY, payments: [{ kind, network: "Base", sentAt }] },
        { sentSince }
      );
    const fresh = "2026-12-28T12:00:00.000Z";
    expect(payment("transaction", fresh)).toEqual([]);
    expect(payment("payg", fresh)).toEqual([]);
    expect(payment("transaction", "2026-12-28T11:59:59.000Z")).toEqual([
      "payments",
    ]);
    expect(payment("transaction")).toEqual(["payments"]);
    expect(payment("held", fresh)).toEqual(["payments"]);
    expect(
      deleteBlockers({
        ...EMPTY,
        payments: [{ kind: "payg", network: "Base", sentAt: fresh }],
      })
    ).toEqual(["payments"]);
  });
});
