// Builder block shares as the Block builders list shows them. For information only.

import { DAY_MS } from "@/lib/utils/duration";
import { LABEL_BUILDERS } from "@/lib/web3/bundles/builder-coverage";
import { builderDisplayName } from "@/lib/web3/bundles/settings";

/** The picker notes older shares, and drops them after SHARES_MAX_AGE_MS. */
const SHARES_STALE_MS = 2 * DAY_MS;
export const SHARES_MAX_AGE_MS = 30 * DAY_MS;

/** Block shares as GET /api/chains gives them: by builder, never ops data. */
export type BuilderShares = {
  measuredAt: string;
  shares: Record<string, number>;
};

type ShareText = { text: string; srText: string; muted?: boolean };

/** A share as the picker shows it; nothing for an unmeasured one. */
export function formatShare(
  share: number | null | undefined
): ShareText | undefined {
  if (share === null || share === undefined || !Number.isFinite(share)) {
    return;
  }
  if (share <= 0) {
    return {
      text: "none in sampled blocks",
      srText: ", no blocks in the sample",
      muted: true,
    };
  }
  const percent = share < 0.01 ? "<1%" : `${Math.round(share * 100)}%`;
  const spoken = share < 0.01 ? "under 1%" : percent;
  return { text: percent, srText: `, ${spoken} of sampled blocks` };
}

const NOT_MEASURED: ShareText = {
  text: "not measured",
  srText: ", not measured",
  muted: true,
};

function builderOf(label: string): string | undefined {
  return Object.hasOwn(LABEL_BUILDERS, label)
    ? LABEL_BUILDERS[label]
    : undefined;
}

/** What a builder row shows beside its name; rows sort by rank, higher first, unranked last. */
type BuilderShareDetail = ShareText & { rank?: number };

type Measured = {
  label: string;
  index: number;
  share: number;
  ownerIndex: number;
  via: boolean;
};

/**
 * Each label's share detail. Labels reaching the same builder show the share once, on the
 * label named after it (else the first); the others read "via <that label's name>" and sort
 * just after it.
 */
export function builderShareDetails(
  labels: readonly string[],
  shares: Readonly<Record<string, number>> | undefined
): Map<string, BuilderShareDetail> {
  const details = new Map<string, BuilderShareDetail>();
  if (!shares) {
    return details;
  }
  const owners = new Map<string, number>();
  for (const [index, label] of labels.entries()) {
    const builder = builderOf(label);
    if (builder !== undefined && (label === builder || !owners.has(builder))) {
      owners.set(builder, index);
    }
  }
  const measured: Measured[] = [];
  for (const [index, label] of labels.entries()) {
    const builder = builderOf(label);
    const share = builder === undefined ? undefined : shares[builder];
    const shown = formatShare(share);
    if (builder === undefined || share === undefined || !shown) {
      continue;
    }
    // Every label with a builder registered an owner above.
    const ownerIndex = owners.get(builder) ?? index;
    if (ownerIndex === index) {
      details.set(label, shown);
    } else {
      const name = builderDisplayName(labels[ownerIndex]);
      details.set(label, {
        text: `via ${name}`,
        srText: `, reaches the same builder as ${name}`,
        muted: true,
      });
    }
    measured.push({
      label,
      index,
      share,
      ownerIndex,
      via: ownerIndex !== index,
    });
  }
  // Largest share first; a tie keeps config order; via rows right after their builder.
  measured.sort(
    (a, b) =>
      b.share - a.share ||
      a.ownerIndex - b.ownerIndex ||
      Number(a.via) - Number(b.via) ||
      a.index - b.index
  );
  for (const [position, entry] of measured.entries()) {
    const detail = details.get(entry.label);
    if (detail) {
      detail.rank = measured.length - position;
    }
  }
  if (measured.length > 0) {
    for (const label of labels) {
      if (!details.has(label)) {
        details.set(label, { ...NOT_MEASURED });
      }
    }
  }
  return details;
}

/**
 * The shares the picker may use: undefined when missing or too old.
 * The server drops shares this old too; this check covers a page left open.
 */
export function usableShares(
  shares: BuilderShares | null | undefined,
  now: number
): BuilderShares | undefined {
  const measured = shares ? Date.parse(shares.measuredAt) : Number.NaN;
  if (!(shares && Number.isFinite(measured))) {
    return;
  }
  return now - measured > SHARES_MAX_AGE_MS ? undefined : shares;
}

export const SHARES_CAPTION =
  "Share of blocks each builder built, from a sample of one day's blocks; not a chance of inclusion.";
export const SHARES_NOT_AVAILABLE = "Block shares are not available.";

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** "7 Sep 2026" in UTC, whatever the locale data or time zone. */
function utcDate(time: number): string {
  const date = new Date(time);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** The last line of the open Block builders list: the UTC date always, noted when over 2 days old. */
export function sharesCaption(
  shares: BuilderShares | undefined,
  now: number
): string {
  if (!shares) {
    return SHARES_NOT_AVAILABLE;
  }
  const measured = Date.parse(shares.measuredAt);
  const date = utcDate(measured);
  const stale = now - measured > SHARES_STALE_MS ? ", may be out of date" : "";
  return `Measured on ${date} (UTC)${stale}. ${SHARES_CAPTION}`;
}
