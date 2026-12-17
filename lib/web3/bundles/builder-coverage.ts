// Which builder built each sampled block, and how much of the chain the listed
// builders reach. Pure; for information only, it never changes where bundles go.

/** How a builder is recognised in a block: its fee recipients, then its extraData tags. */
type BuilderSignature = {
  addresses: readonly string[];
  tags: readonly string[];
};

// The first match in this order wins. Lowercase addresses; tags match the decoded extraData.
// beaverbuild builds inside BuilderNet, so its fee recipient and tag count for BuilderNet.
export const BUILDER_TAGS: Readonly<
  Record<number, Readonly<Record<string, BuilderSignature>>>
> = {
  1: {
    buildernet: {
      addresses: [
        "0xdadb0d80178819f2319190d340ce9a924f783711",
        "0x95222290dd7278aa3ddd389cc1e1d165cc4bafe5",
      ],
      tags: ["buildernet", "flashbots", "beaverbuild.org"],
    },
    titan: {
      addresses: ["0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97"],
      tags: ["titanbuilder"],
    },
    quasar: {
      addresses: ["0x396343362be2a4da1ce0c1c210945346fb82aa49"],
      tags: ["quasar"],
    },
    // Pays the proposer, so it has no fee recipient of its own: counted by its tag.
    btcs: { addresses: [], tags: ["btcs"] },
    eureka: {
      addresses: ["0xfb74767c1ce1aada0a0e114441173b57f8c1571b"],
      tags: ["eurekabuilder"],
    },
  },
};

/**
 * Whether a builder's share can be shown: it is known by a fee recipient. A share
 * counted by an extraData tag alone (btcs) is not, since any builder can write the tag.
 */
export function hasFeeRecipient(chainId: number, builder: string): boolean {
  const signatures = Object.hasOwn(BUILDER_TAGS, chainId)
    ? BUILDER_TAGS[chainId]
    : undefined;
  return (
    signatures !== undefined &&
    Object.hasOwn(signatures, builder) &&
    signatures[builder].addresses.length > 0
  );
}

/**
 * The builder each bundle label reaches, keyed by label (not URL).
 * flashbots and beaverbuild forward bundles into BuilderNet.
 */
export const LABEL_BUILDERS: Readonly<Record<string, string>> = {
  flashbots: "buildernet",
  buildernet: "buildernet",
  titan: "titan",
  beaverbuild: "buildernet",
  quasar: "quasar",
  btcs: "btcs",
  eureka: "eureka",
};

export const COVERAGE_WINDOW_BLOCKS = 7200;
export const COVERAGE_STRIDE = 12;
const COVERAGE_CONCURRENCY = 2;
export const COVERAGE_READ_TIMEOUT_MS = 5000;
/** A read can take 2 x 5 s (primary, then fallback), so a run may pass this by about 10 s. */
export const COVERAGE_DEADLINE_MS = 180_000;
/** A run counts only with this share of its planned reads... */
const MIN_READ_SHARE = 0.8;
/** ...and fewer failed reads than this share of those it made. */
const MAX_FAILED_SHARE = 0.05;
/** Coverage below this for LOW_RUNS_TO_ALERT runs in a row is low... */
export const COVERAGE_LOW = 0.75;
const LOW_RUNS_TO_ALERT = 2;
/** ...and it is ok again only at this or above. */
const COVERAGE_RECOVERED = 0.78;
/** A builder's tag beside an unknown fee recipient on this % of blocks read is low too; ok again only at none. */
const TAG_ONLY_LOW_PERCENT = 1;
/** extraData is 32 bytes on mainnet; only that much is decoded. */
const EXTRA_DATA_DECODED_BYTES = 32;
const TOP_UNATTRIBUTED = 10;
const TAG_MAX_LENGTH = 32;

const NON_PRINTABLE = /[\p{C}\uFFFD]/gu;
const SPACES = /\s+/g;
const HEX = /^[0-9a-fA-F]*$/;
const URL_PATTERN = /\b(?:https?|wss?):\/\/\S+/gi;
const SCHEMELESS_URL_PATTERN = /\/\/\S+/g;
// A whole host token: [IPv6], name with a letter or punycode TLD, IPv4, localhost, or a
// dotless name with a port. Anchored and unambiguous, so a test is linear.
const HOST_TOKEN =
  /^(?:\[[0-9a-f:.]+\](?::\d+)?|(?:[a-z0-9-]+\.)+(?:[a-z]{2,}|xn--[a-z0-9-]+)(?::\d+)?|(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?|localhost(?::\d+)?|[a-z0-9-]+:\d+)$/i;
const HOST_CHAR = /[a-z0-9.:[\]-]/i;
const PATH_START = /[/?#]/;
const NON_SPACE_RUN = /\S+/g;
const PORT_ONLY = /^\d+$/;
// A host name is at most 253 characters; with a port or brackets a little more.
const HOST_MAX_LENGTH = 270;

/** Where the host before `end` starts in `token`, or -1 when no host ends there. */
function hostStart(token: string, end: number): number {
  let start = end;
  while (
    start > 0 &&
    end - start < HOST_MAX_LENGTH &&
    HOST_CHAR.test(token[start - 1])
  ) {
    start -= 1;
  }
  const run = token.slice(start, end);
  if (run !== "" && HOST_TOKEN.test(run)) {
    return start;
  }
  // A prefix such as "rpc:" or "x:y:" before the host: the first colon a host follows.
  for (
    let colon = run.indexOf(":");
    colon !== -1;
    colon = run.indexOf(":", colon + 1)
  ) {
    const rest = run.slice(colon + 1);
    if (!PORT_ONLY.test(rest) && HOST_TOKEN.test(rest)) {
      return start + colon + 1;
    }
  }
  return -1;
}

/** One token: from the first separator a host ends at, the rest is "/[path]". */
function scrubToken(token: string, dropHost: boolean): string {
  // A walk back stops at the previous separator, so the token is read about once.
  for (let at = 0; at < token.length; at++) {
    if (!PATH_START.test(token[at])) {
      continue;
    }
    const start = hostStart(token, at);
    if (start >= 0) {
      const host = dropHost ? "[host]" : token.slice(start, at);
      return `${token.slice(0, start)}${host}/[path]`;
    }
  }
  if (!dropHost) {
    return token;
  }
  // A bare host at the end, maybe in punctuation: "(host.example)", "via/host.example".
  let end = token.length;
  while (end > 0 && !HOST_CHAR.test(token[end - 1])) {
    end -= 1;
  }
  const start = hostStart(token, end);
  return start < 0
    ? token
    : `${token.slice(0, start)}[host]${token.slice(end)}`;
}

/**
 * Each whitespace-separated token's path, query or fragment after a host becomes
 * "/[path]"; with `dropHost` the host itself (bare or not) becomes "[host]". Linear.
 */
export function scrubHosts(text: string, dropHost: boolean): string {
  return text.replace(NON_SPACE_RUN, (token) => scrubToken(token, dropHost));
}

/** The first 32 bytes of extraData as text: UTF-8, non-printable as spaces, collapsed, lowercase. */
export function decodeExtraData(hex: string): string {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || !HEX.test(clean)) {
    return "";
  }
  const bytes = new Uint8Array(
    Math.min(clean.length / 2, EXTRA_DATA_DECODED_BYTES)
  );
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(clean.slice(index * 2, index * 2 + 2), 16);
  }
  return new TextDecoder("utf-8")
    .decode(bytes)
    .replace(NON_PRINTABLE, " ")
    .replace(SPACES, " ")
    .trim()
    .toLowerCase();
}

/** The block's builder (fee recipient; tag for one without), or one only its tag names. */
type BlockAttribution = {
  builder?: string;
  tagOnly?: string;
  tag: string;
};

export function attributeBlock(
  signatures: Readonly<Record<string, BuilderSignature>>,
  block: { miner: string; extraData: string }
): BlockAttribution {
  const miner = block.miner.toLowerCase();
  const tag = decodeExtraData(block.extraData);
  for (const [builder, signature] of Object.entries(signatures)) {
    if (signature.addresses.includes(miner)) {
      return { builder, tag };
    }
  }
  for (const [builder, signature] of Object.entries(signatures)) {
    if (signature.tags.some((needle) => tag.includes(needle))) {
      return signature.addresses.length === 0
        ? { builder, tag }
        : { tagOnly: builder, tag };
    }
  }
  return { tag };
}

export type CoverageSummary = {
  blocksRead: number;
  /** Share of read blocks each reached builder built (0 to 1), by builder. */
  shares: Record<string, number>;
  /** Share of read blocks built by any builder a listed label reaches. */
  coverage: number;
  /** Blocks of no reached builder; an unreached builder's are listed by its name. */
  unattributed: number;
  tagOnly: Record<string, number>;
  topUnattributed: { tag: string; count: number }[];
  /** Listed labels with no builder mapping: no share. */
  unmappedLabels: string[];
};

/** The builders the labels reach on this chain, and the labels that reach none. */
function reachedBuilders(
  signatures: Readonly<Record<string, BuilderSignature>>,
  labels: readonly string[]
): { builders: string[]; unmapped: string[] } {
  const builders: string[] = [];
  const unmapped: string[] = [];
  for (const label of labels) {
    const builder = Object.hasOwn(LABEL_BUILDERS, label)
      ? LABEL_BUILDERS[label]
      : undefined;
    if (builder === undefined || !Object.hasOwn(signatures, builder)) {
      unmapped.push(label);
    } else if (!builders.includes(builder)) {
      builders.push(builder);
    }
  }
  return { builders, unmapped };
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

const NOT_SAFE_ASCII = /[^\x20-\x7e]|[<>|`]/g;

/** A tag safe to store and log: printable ASCII without <>|`, no URLs, hosts or paths, capped. */
function safeTag(tag: string): string {
  const text = scrubHosts(
    tag
      .replace(NOT_SAFE_ASCII, " ")
      .replace(URL_PATTERN, "[url]")
      .replace(SCHEMELESS_URL_PATTERN, "[url]"),
    true
  )
    .replace(SPACES, " ")
    .trim();
  return text === "" ? "(empty)" : text.slice(0, TAG_MAX_LENGTH);
}

export function summarizeBlocks(
  signatures: Readonly<Record<string, BuilderSignature>>,
  labels: readonly string[],
  blocks: readonly { miner: string; extraData: string }[]
): CoverageSummary {
  const { builders, unmapped } = reachedBuilders(signatures, labels);
  const built = new Map<string, number>();
  const tagOnly: Record<string, number> = {};
  const unknownTags = new Map<string, number>();
  let unattributed = 0;
  for (const block of blocks) {
    const result = attributeBlock(signatures, block);
    if (result.builder && builders.includes(result.builder)) {
      built.set(result.builder, (built.get(result.builder) ?? 0) + 1);
      continue;
    }
    unattributed += 1;
    if (result.tagOnly && builders.includes(result.tagOnly)) {
      tagOnly[result.tagOnly] = (tagOnly[result.tagOnly] ?? 0) + 1;
    } else {
      // A builder no listed label reaches is named instead of its tag.
      const key = safeTag(result.builder ?? result.tagOnly ?? result.tag);
      unknownTags.set(key, (unknownTags.get(key) ?? 0) + 1);
    }
  }
  const total = blocks.length;
  const shares: Record<string, number> = {};
  let reached = 0;
  for (const builder of builders) {
    const count = built.get(builder) ?? 0;
    reached += count;
    shares[builder] = total === 0 ? 0 : round4(count / total);
  }
  const topUnattributed = [...unknownTags.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TOP_UNATTRIBUTED)
    .map(([tag, count]) => ({ tag, count }));
  return {
    blocksRead: total,
    shares,
    coverage: total === 0 ? 0 : round4(reached / total),
    unattributed,
    tagOnly,
    topUnattributed,
    unmappedLabels: unmapped,
  };
}

/** The blocks to read: every stride-th block of the window, newest first, at most window / stride. */
export function planSample(
  toBlock: number,
  window = COVERAGE_WINDOW_BLOCKS,
  stride = COVERAGE_STRIDE
): number[] {
  // Bounded by count too: past 2^53, block - stride can round back to block.
  const most = Math.ceil(window / stride);
  const blocks: number[] = [];
  let block = toBlock;
  while (block > toBlock - window && block >= 0 && blocks.length < most) {
    blocks.push(block);
    block -= stride;
  }
  return blocks;
}

export type SampledBlock = { miner: string; extraData: string };

export type SampleResult = {
  planned: number;
  blocks: SampledBlock[];
  failed: number;
  /** Reads never made: the deadline stopped the run first. */
  missing: number;
  firstError?: unknown;
};

/** Reads the planned blocks, `concurrency` at a time, until done or the deadline; a throw is a failed read. */
export async function sampleBlocks(options: {
  blocks: readonly number[];
  readBlock: (block: number) => Promise<SampledBlock>;
  now: () => number;
  deadlineMs?: number;
  concurrency?: number;
}): Promise<SampleResult> {
  const {
    blocks,
    readBlock,
    now,
    deadlineMs = COVERAGE_DEADLINE_MS,
    concurrency = COVERAGE_CONCURRENCY,
  } = options;
  const stopAt = now() + deadlineMs;
  const read: SampledBlock[] = [];
  let failed = 0;
  let next = 0;
  let firstError: unknown;
  const worker = async (): Promise<void> => {
    while (next < blocks.length && now() < stopAt) {
      const block = blocks[next];
      next += 1;
      try {
        read.push(await readBlock(block));
      } catch (error) {
        failed += 1;
        firstError ??= error;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, concurrency) }, () => worker())
  );
  return {
    planned: blocks.length,
    blocks: read,
    failed,
    missing: blocks.length - read.length - failed,
    firstError,
  };
}

/** The reads a full window plans; a run is judged against this, not its own plan. */
const FULL_SAMPLE = Math.ceil(COVERAGE_WINDOW_BLOCKS / COVERAGE_STRIDE);

/** Why a sample does not count, or undefined when it does. */
export function rejectSample(sample: SampleResult): string | undefined {
  const made = sample.blocks.length + sample.failed;
  if (made > 0 && sample.failed / made >= MAX_FAILED_SHARE) {
    return `${sample.failed} of ${made} block reads failed`;
  }
  if (sample.blocks.length < FULL_SAMPLE * MIN_READ_SHARE) {
    const why =
      sample.planned < FULL_SAMPLE
        ? `only ${sample.planned} in the window`
        : `${sample.missing} not reached before the deadline`;
    return `read ${sample.blocks.length} of ${FULL_SAMPLE} blocks (${why})`;
  }
  return;
}

export type RunState = "ok" | "failed";
export type CoverageState = "ok" | "low";

/** The stored alert state; runState is null until a run finishes. */
export type AlertState = {
  runState: RunState | null;
  coverageState: CoverageState;
  lowRuns: number;
};

export type AlertTransition = {
  next: AlertState;
  run?: "failed" | "recovered";
  coverage?: "low" | "recovered";
};

/** What the alert state reads of an accepted run. */
export type RunCoverage = Pick<
  CoverageSummary,
  "coverage" | "blocksRead" | "tagOnly"
>;

/** Builders whose tag sat beside an unknown fee recipient on 1% or more of the blocks read. */
export function tagOnlyOverLimit(run: RunCoverage): [string, number][] {
  return Object.entries(run.tagOnly).filter(
    ([, count]) => count * 100 >= run.blocksRead * TAG_ONLY_LOW_PERCENT
  );
}

function tagOnlyRecovered(run: RunCoverage): boolean {
  return Object.values(run.tagOnly).every((count) => count === 0);
}

/**
 * The alert state after a run: the accepted run, or undefined for a failed one. A failed
 * run alerts unless the last one failed too, and keeps lowRuns; a first ok run is silent.
 * A run is low below 75% coverage or with a tag-only builder at 1%; ok again at 78% with
 * no tag-only block.
 */
export function nextAlertState(
  previous: AlertState | undefined,
  accepted: RunCoverage | undefined
): AlertTransition {
  const prev: AlertState = previous ?? {
    runState: null,
    coverageState: "ok",
    lowRuns: 0,
  };
  if (accepted === undefined) {
    const run = prev.runState === "failed" ? undefined : "failed";
    return { next: { ...prev, runState: "failed" }, run };
  }
  const run = prev.runState === "failed" ? "recovered" : undefined;
  const tagOnlyLow = tagOnlyOverLimit(accepted).length > 0;
  const low = accepted.coverage < COVERAGE_LOW || tagOnlyLow;
  const lowRuns = low ? prev.lowRuns + 1 : 0;
  let coverageState: CoverageState = prev.coverageState;
  if (prev.coverageState === "ok" && lowRuns >= LOW_RUNS_TO_ALERT) {
    coverageState = "low";
  } else if (
    prev.coverageState === "low" &&
    accepted.coverage >= COVERAGE_RECOVERED &&
    tagOnlyRecovered(accepted)
  ) {
    coverageState = "ok";
  }
  let coverageChange: AlertTransition["coverage"];
  if (coverageState !== prev.coverageState) {
    coverageChange = coverageState === "low" ? "low" : "recovered";
  }
  return {
    next: { runState: "ok", coverageState, lowRuns },
    run,
    coverage: coverageChange,
  };
}

const ERROR_MAX_LENGTH = 300;
// Long RPC text is cut before the other passes run, so they stay cheap.
const ERROR_SCAN_LENGTH = 2000;
const CONTROL = /[\p{C}\p{Zl}\p{Zp}]/gu;
// userinfo before a host ("user:secret@"); starts only where a run of its characters starts.
const USERINFO_PATTERN =
  /(?<![\w.~%!$&*+,;=:-])[\w.~%!$&*+,;=:-]+@(?=\[|[a-z0-9])/gi;
const LONE_HIGH_SURROGATE_AT_END = /[\uD800-\uDBFF]$/;

/** The error's string code, else its name when not plain "Error" (a timeout: "TimeoutError"). */
function errorKind(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") {
    return code;
  }
  return error instanceof Error && error.name !== "Error"
    ? error.name
    : undefined;
}

/** A run error safe to store: code (or name) and message on one line, no URLs or paths, capped. */
export function scrubRunError(
  error: unknown,
  urls: readonly (string | null | undefined)[]
): string {
  const kind = errorKind(error);
  const message = error instanceof Error ? error.message : String(error);
  let text = kind ? `${kind}: ${message}` : message;
  for (const url of urls) {
    if (url) {
      text = text.split(url).join("[rpc]");
    }
  }
  text = scrubHosts(
    text
      .slice(0, ERROR_SCAN_LENGTH)
      .replace(CONTROL, " ")
      .replace(USERINFO_PATTERN, "[auth]@")
      .replace(URL_PATTERN, "[url]")
      .replace(SCHEMELESS_URL_PATTERN, "[url]"),
    false
  );
  if (text.length <= ERROR_MAX_LENGTH) {
    return text;
  }
  // A cut between a surrogate pair would leave half a character.
  const cut = text
    .slice(0, ERROR_MAX_LENGTH - 3)
    .replace(LONE_HIGH_SURROGATE_AT_END, "");
  return `${cut}...`;
}
