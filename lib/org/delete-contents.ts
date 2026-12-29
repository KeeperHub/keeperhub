import "server-only";

import { inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { chains } from "@/lib/db/schema";
import type {
  DeleteContents,
  MoneyItem,
} from "@/lib/org/delete-contents-types";
import {
  amountOf,
  amountText,
  amountToSend,
  judgeCoin,
  judgeToken,
  tokenPrice,
} from "@/lib/org/delete-money-rules";
import { countsTestNetworks } from "@/lib/org/delete-settings";
import {
  type FoundHolding,
  type NetworkHoldings,
  readHoldings,
} from "@/lib/org/read-holdings";
import { readOpenPayments } from "@/lib/org/read-open-payments";
import { readUnpaid } from "@/lib/org/read-unpaid";
import { DEFILLAMA_CHAIN_SLUGS } from "@/lib/scan/price/defillama";
import {
  askAssetPrices,
  type PriceAnswer,
  priceKey,
} from "@/lib/wallet/asset-prices";
import { isTempoChain } from "@/lib/wallet/build-withdrawable-assets";
import { SOLANA_MAINNET_CHAIN_ID } from "@/lib/wallet/raw-balances";
import { paysFeeInToken } from "@/lib/web3/drain-amount";

const USDC_DECIMALS = 6;

function judge(
  network: NetworkHoldings,
  holding: FoundHolding,
  { prices, answered }: PriceAnswer
): MoneyItem | null {
  const { chainId, tokenAddress, raw, decimals, place } = holding;
  const coinUsd = isTempoChain(chainId) ? 1 : prices[priceKey(chainId)];
  let usd: number | undefined;
  let verdict: ReturnType<typeof judgeToken>;
  if (tokenAddress) {
    const price = tokenPrice({
      usd: prices[priceKey(chainId, tokenAddress)],
      answered,
      covered: chainId in DEFILLAMA_CHAIN_SLUGS,
      onOurList: holding.onOurList,
      isStablecoin: holding.isStablecoin,
    });
    usd = price.kind === "known" ? price.usd : undefined;
    verdict = judgeToken(holding, price, network.fees.token * (coinUsd ?? 0));
  } else {
    usd = coinUsd;
    verdict = judgeCoin(holding, network.fees.coin);
  }
  if (raw === BigInt(0)) {
    return null;
  }
  return {
    verdict,
    chainId,
    network: network.name,
    ...(network.switchedOff ? { switchedOff: true } : {}),
    place: place.kind,
    address: place.address,
    ...(place.undeployed ? { undeployed: true } : {}),
    ...(tokenAddress ? { tokenAddress } : {}),
    symbol: holding.symbol,
    amount: amountText(raw, decimals),
    raw: raw.toString(),
    ...(usd === undefined ? {} : { usd: amountOf(raw, decimals) * usd }),
  };
}

/** Safes first, then tokens; the coin pays for all of that, so it goes last. */
function step(item: MoneyItem): number {
  if (item.place === "safe") {
    return 0;
  }
  return item.tokenAddress ? 1 : 2;
}

/** What the main wallet lacks to pay for moving everything that must go. */
function missingFee(
  network: NetworkHoldings,
  items: MoneyItem[]
): DeleteContents["feesNeeded"] {
  const { chainId, reserve, name, symbol } = network;
  // Nothing can be withdrawn on Solana here, and Tempo has no coin.
  if (chainId === SOLANA_MAINNET_CHAIN_ID || isTempoChain(chainId)) {
    return [];
  }
  const paidInCoin = items.filter(
    (item) =>
      item.chainId === chainId &&
      // KeeperHub cannot deploy a Safe on a switched-off network.
      !(item.switchedOff && item.undeployed) &&
      item.verdict === "blocks" &&
      (item.place === "safe" ||
        (item.place === "wallet" &&
          item.tokenAddress &&
          !paysFeeInToken(chainId, item.tokenAddress)))
  );
  if (paidInCoin.length === 0) {
    return [];
  }
  if (!reserve) {
    return [{ network: name, symbol, amount: null }];
  }
  const coin = network.holdings.find(
    ({ place, tokenAddress }) => place.kind === "wallet" && !tokenAddress
  );
  const has = coin ? amountOf(coin.raw, coin.decimals) : 0;
  const toDeploy = new Set(
    paidInCoin.flatMap((item) => (item.undeployed ? [item.address] : []))
  );
  const needs = paidInCoin.reduce(
    (sum, item) => sum + (item.place === "safe" ? reserve.safe : reserve.token),
    toDeploy.size * reserve.deploy
  );
  return needs > has
    ? [{ network: name, symbol, amount: amountToSend(needs - has) }]
    : [];
}

async function networkNames(ids: number[]): Promise<Map<number, string>> {
  if (ids.length === 0) {
    return new Map();
  }
  const rows = await db
    .select({ chainId: chains.chainId, name: chains.name })
    .from(chains)
    .where(inArray(chains.chainId, ids));
  return new Map(rows.map((row) => [row.chainId, row.name]));
}

/** Everything the Owner still has to empty, end or pay. Only reads. */
export async function readContents(
  organizationId: string
): Promise<DeleteContents> {
  const testNetworks = countsTestNetworks();
  const [[payments, holdings], unpaid] = await Promise.all([
    // In this order: a payment on a switched-off network shows it was used.
    readOpenPayments(organizationId, { testNetworks }).then(
      async (found) =>
        [
          found,
          await readHoldings(organizationId, {
            testNetworks,
            paymentsOn: found.networks,
          }),
        ] as const
    ),
    readUnpaid(organizationId),
  ]);
  const all = holdings.networks.flatMap((network) => network.holdings);
  const answer = await askAssetPrices([
    ...holdings.networks.map(({ chainId }) => ({ chainId })),
    ...all.flatMap(({ chainId, tokenAddress }) =>
      tokenAddress ? [{ chainId, tokenAddress }] : []
    ),
  ]);
  const found = holdings.networks
    .flatMap((network) =>
      network.holdings.map((holding) => judge(network, holding, answer))
    )
    .filter((item) => item !== null)
    .sort((a, b) => step(a) - step(b));
  const money = found.filter(({ verdict }) => verdict !== "accepted");
  const names = await networkNames([
    ...new Set([
      ...payments.open.flatMap(({ chainId }) => chainId ?? []),
      ...payments.unreadable,
    ]),
  ]);
  const nameOf = (chainId: number | null): string =>
    chainId === null
      ? "an unknown network"
      : (names.get(chainId) ?? `Network ${chainId}`);

  return {
    money,
    leftovers: found.filter(({ verdict }) => verdict === "accepted"),
    unreadableNetworks: [
      ...new Set([
        ...holdings.unreadable.map(({ name }) => name),
        ...payments.unreadable.map(nameOf),
      ]),
    ],
    switchedOffNetworks: holdings.switchedOff,
    tooManyTokens: holdings.tooManyTokens,
    feesNeeded: holdings.networks.flatMap((network) =>
      missingFee(network, money)
    ),
    payments: payments.open.map((payment) => ({
      kind: payment.kind === "run" ? ("transaction" as const) : payment.kind,
      network: nameOf(payment.chainId),
      ...("hash" in payment && payment.hash ? { hash: payment.hash } : {}),
      ...("sentAt" in payment && payment.sentAt
        ? { sentAt: payment.sentAt.toISOString() }
        : {}),
    })),
    plan: {
      state: unpaid.plan,
      periodEnd: unpaid.periodEnd?.toISOString() ?? null,
      chargesUsageLater: unpaid.chargesUsageLater,
      unreadable: unpaid.unreadable,
    },
    invoices: unpaid.invoices,
    debtForSupport: unpaid.debtForSupport,
    owedUsdc:
      unpaid.owedRaw > BigInt(0)
        ? amountText(unpaid.owedRaw, USDC_DECIMALS)
        : null,
  };
}
