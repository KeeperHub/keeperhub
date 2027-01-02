/**
 * Which bundle step runs are recorded, and what each configuration and result
 * stores. The table writes themselves are in tests/db/bundle-runs.db.test.ts;
 * the results here are the step's outputs (write-contract-bundle.test.ts feeds
 * the recorder the real ones).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const h = vi.hoisted(() => ({
  claimRun: vi.fn(),
  recordSignedLate: vi.fn(),
  recordSignedWithNonce: vi.fn(),
  recordEnding: vi.fn(),
  recordEthPrice: vi.fn(),
  recordNotSent: vi.fn(),
  settleLive: vi.fn(),
  ethPrice: vi.fn(),
  logSystemError: vi.fn(),
  logWarn: vi.fn(),
}));
vi.mock("@/lib/web3/bundles/run-record", () => ({
  claimRun: h.claimRun,
  recordSignedLate: h.recordSignedLate,
  recordSignedWithNonce: h.recordSignedWithNonce,
  recordEnding: h.recordEnding,
  recordEthPrice: h.recordEthPrice,
  recordNotSent: h.recordNotSent,
}));
// The end of a step writes the hashes itself when the nonce record could not.
vi.mock("@/lib/db", () => ({
  db: { transaction: (work: (tx: unknown) => unknown) => work({}) },
}));
vi.mock("@/lib/web3/bundles/run-settle", () => ({
  settleLive: h.settleLive,
}));
vi.mock("@/lib/billing/gas-credits", () => ({
  getFreshGasTokenPriceUsd: h.ethPrice,
}));
vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logSystemError: h.logSystemError,
  logWarn: h.logWarn,
}));

import type { Tx } from "@/lib/db/tx";
import type { BundleOffer } from "@/lib/web3/bundles/run-record";
import {
  type BundleRunRecorder,
  type BundleStepResult,
  bundleRunRecorder,
} from "@/lib/web3/bundles/run-recorder";

const CONTEXT = {
  organizationId: "org-1",
  workflowId: "wf-1",
  executionId: "run-1",
  nodeId: "node-1",
  nodeName: "Keeper call",
};
const OFFER: BundleOffer = {
  chainId: 1,
  walletAddress: `0x${"aa".repeat(20)}`,
  nonce: 7,
  lastTargetBlock: 12,
  tipWei: BigInt(1),
  maxFeeWei: BigInt(2),
  projectedBaseFeeWei: null,
  gasEstimate: BigInt(3),
  gasLimit: BigInt(4),
};
const BLOCKS = [{ number: 12, tipWei: "1", hash: "0xa" }];
const TX = {
  transaction: (work: (tx: unknown) => Promise<unknown>) => work({}),
} as unknown as Tx;

function recorder(
  mode = "bundle",
  context: Record<string, unknown> = {}
): BundleRunRecorder {
  const made = bundleRunRecorder(
    { sendMode: mode },
    { ...CONTEXT, ...context }
  );
  if (!made) {
    throw new Error("not recorded");
  }
  return made;
}

/** The claim, let through: the send never waits for it. */
async function claim(run: BundleRunRecorder): Promise<void> {
  expect(run.claim(OFFER)).toBeUndefined();
  await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const write of [
    h.claimRun,
    h.recordSignedLate,
    h.recordSignedWithNonce,
    h.recordEnding,
    h.recordNotSent,
    h.settleLive,
  ]) {
    write.mockReset().mockResolvedValue(undefined);
  }
  h.ethPrice.mockResolvedValue(3000);
  vi.stubEnv("BUNDLE_AUTO_FEE_ROLLOUT", "all");
  return () => vi.unstubAllEnvs();
});

describe("which steps are recorded", () => {
  it.each<[string, Record<string, unknown>, boolean]>([
    ["unset", {}, false],
    ["normal transaction", { sendMode: "transaction" }, false],
    ["private relay", { sendMode: "private-relay" }, false],
    ["the old private flag", { usePrivateMempool: true }, false],
    ["Bundle", { sendMode: "bundle" }, true],
    ["Bundle and public", { sendMode: "bundle-and-public" }, true],
    ["a template", { sendMode: "{{@a:B.mode}}" }, false],
    ["an unknown value", { sendMode: "bundles" }, false],
  ])("Send as %s", (_name, config, recorded) => {
    expect(bundleRunRecorder(config, CONTEXT) !== undefined).toBe(recorded);
  });

  it.each([
    [undefined, false],
    ["", false],
    ["off", false],
    ["all", true],
    ["orgs:org-1", true],
    ["orgs:org-0, org-1", true],
    ["orgs:org-2", false],
    ["orgs:", false],
    ["percent:100", false],
    ["nonsense", false],
  ])("rollout %s", (rollout, recorded) => {
    vi.stubEnv("BUNDLE_AUTO_FEE_ROLLOUT", rollout);
    expect(
      bundleRunRecorder({ sendMode: "bundle" }, CONTEXT) !== undefined
    ).toBe(recorded);
  });

  it.each(["organizationId", "workflowId", "executionId", "nodeId"])(
    "not without %s (a direct call)",
    (missing) => {
      expect(
        bundleRunRecorder(
          { sendMode: "bundle" },
          { ...CONTEXT, [missing]: undefined }
        )
      ).toBeUndefined();
      expect(bundleRunRecorder({ sendMode: "bundle" }, undefined)).toBe(
        undefined
      );
    }
  );
});

const MODES = ["bundle", "bundle-and-public"] as const;
const LEVELS: [string, Record<string, unknown>, string][] = [
  ["at the top level", {}, "run-1::node-1"],
  ["on loop pass 0", { loopPass: 0 }, "run-1::node-1"],
  ["on loop pass 2", { loopPass: 2 }, "run-1:@2:node-1"],
  ["in For Each item 0", { iterationIndex: 0 }, "run-1:0:node-1"],
  ["in For Each item 3", { iterationIndex: 3 }, "run-1:3:node-1"],
  [
    "in For Each item 3 on loop pass 2",
    { iterationIndex: 3, loopPass: 2 },
    "run-1:3@2:node-1",
  ],
];

describe("the row's key", () => {
  it.each(
    MODES.flatMap((mode) =>
      LEVELS.map(([where, context, ref]) => ({ mode, where, context, ref }))
    )
  )("$mode $where", async ({ mode, context, ref }) => {
    await claim(recorder(mode, context));
    expect(h.claimRun).toHaveBeenCalledWith(
      {
        ref,
        organizationId: "org-1",
        workflowId: "wf-1",
        nodeId: "node-1",
        stepName: "Keeper call",
        executionId: "run-1",
        sendMode: mode,
        feeMode: "manual",
      },
      OFFER
    );
  });

  it.each([undefined, ""])(
    "a step without a name (%s) uses its id",
    async (nodeName) => {
      await claim(recorder("bundle", { nodeName }));
      expect(h.claimRun.mock.calls[0][0].stepName).toBe("node-1");
    }
  );
});

const builders = (...accepted: (boolean | null)[]) =>
  accepted.map((each, index) => ({ name: `b${index}`, accepted: each }));
const copy = (accepted: boolean | null) => ({
  publicCopy: { hash: "0xa", accepted },
});

// Each way a sent bundle ends, by whether a public copy is out.
const ENDINGS: {
  name: string;
  result: BundleStepResult;
  stored: [result: string, reason: string | null];
  live: boolean;
}[] = [
  {
    name: "landed",
    result: { success: true, included: true, transactionHash: "0xa" },
    stored: ["won", null],
    live: true,
  },
  {
    name: "landed, its copy refused by every RPC",
    result: {
      success: true,
      included: true,
      transactionHash: "0xa",
      ...copy(false),
    },
    stored: ["won", null],
    live: true,
  },
  {
    name: "reverted in a block",
    result: { success: false, included: true, transactionHash: "0xa" },
    stored: ["not-counted", "reverted"],
    live: true,
  },
  ...["not-picked", "no-longer-needed", "not-checked"].map((reason) => ({
    name: reason,
    result: {
      success: true,
      included: false,
      notIncludedReason: reason,
      builders: builders(true, false),
    },
    stored: ["not-counted", "cannot-tell"] as [string, string],
    live: false,
  })),
  {
    name: "refused by every builder",
    result: {
      success: false,
      included: false,
      builders: builders(false, false),
    },
    stored: ["not-counted", "builder-without-offer"],
    live: false,
  },
  {
    name: "answered unclearly by one builder",
    result: {
      success: false,
      included: false,
      builders: builders(false, null),
    },
    stored: ["not-counted", "cannot-tell"],
    live: false,
  },
  {
    name: "sent to no builder",
    result: { success: false, included: false, builders: [] },
    stored: ["not-counted", "cannot-tell"],
    live: false,
  },
  ...[true, null].flatMap((accepted) => [
    {
      name: `public copy landed (accepted ${accepted})`,
      result: {
        success: true,
        included: true,
        transactionHash: "0xa",
        ...copy(accepted),
      },
      stored: ["not-counted", "public-won"] as [string, string],
      live: true,
    },
    {
      name: `public copy reverted (accepted ${accepted})`,
      result: {
        success: false,
        included: true,
        transactionHash: "0xa",
        ...copy(accepted),
      },
      stored: ["not-counted", "public-lost"] as [string, string],
      live: true,
    },
    {
      name: `public copy open (accepted ${accepted})`,
      result: {
        success: true,
        included: false,
        pending: true,
        transactionHash: "0xa",
        ...copy(accepted),
      },
      stored: ["not-counted", "public-pending"] as [string, string],
      live: false,
    },
    {
      name: `public copy replaced (accepted ${accepted})`,
      result: { success: false, included: false, ...copy(accepted) },
      stored: ["not-counted", "cannot-tell"] as [string, string],
      live: false,
    },
  ]),
];

describe("a sent run's result", () => {
  it.each(
    MODES.flatMap((mode) =>
      LEVELS.flatMap(([where, context, ref]) =>
        ENDINGS.map((ending) => ({ mode, where, context, ref, ...ending }))
      )
    )
  )(
    "$mode $where: $name",
    async ({ mode, context, ref, result, stored, live }) => {
      const run = recorder(mode, context);
      await claim(run);
      await run.signed(TX, BLOCKS);
      await run.finish({ route: mode, ...result });
      expect(h.recordNotSent).not.toHaveBeenCalled();
      expect(h.recordEnding).toHaveBeenCalledTimes(1);
      const [key, at, ending] = h.recordEnding.mock.calls[0];
      expect(at).toBe(OFFER);
      expect(key).toMatchObject({ ref, sendMode: mode });
      expect([ending.result, ending.reason]).toEqual(stored);
      expect(ending.builders).toEqual(result.builders ?? []);
      expect(ending.publicHash).toBe(
        result.publicCopy?.accepted === false
          ? undefined
          : result.publicCopy?.hash
      );
      // Only what was mined has a cost now; the sweep finds the rest.
      expect(h.settleLive).toHaveBeenCalledTimes(live ? 1 : 0);
      if (live) {
        expect(h.settleLive.mock.calls[0].slice(0, 2)).toEqual([
          OFFER,
          { ref, hash: "0xa" },
        ]);
      }
      expect(h.recordEthPrice).toHaveBeenCalledWith(key, OFFER, "3000");
      expect(h.logSystemError).not.toHaveBeenCalled();
    }
  );

  it("keeps each block's bundle hash from the first builder that gave one", async () => {
    const run = recorder();
    await claim(run);
    await run.signed(TX, [...BLOCKS, { number: 13, tipWei: "1", hash: "0xb" }]);
    run.answered(12, [
      { builder: "b0", delivery: "refused" },
      { builder: "b1", delivery: "accepted", bundleHash: "0x1" },
      { builder: "b2", delivery: "accepted", bundleHash: "0x2" },
    ]);
    run.answered(13, [{ builder: "b0", delivery: "unknown" }]);
    await run.finish({ success: true, included: false });
    expect(h.recordEnding.mock.calls[0][2].blocks).toEqual([
      {
        ...BLOCKS[0],
        bundleHash: "0x1",
        answers: [
          { name: "b0", accepted: false },
          { name: "b1", accepted: true },
          { name: "b2", accepted: true },
        ],
      },
      {
        number: 13,
        tipWei: "1",
        hash: "0xb",
        answers: [{ name: "b0", accepted: null }],
      },
    ]);
  });

  it("is stored without a dollar price when none can be read", async () => {
    h.ethPrice.mockRejectedValue(new Error("stale"));
    const run = recorder();
    await claim(run);
    await run.signed(TX, BLOCKS);
    await run.finish({ success: true, included: false });
    expect(h.recordEnding).toHaveBeenCalledTimes(1);
    expect(h.recordEthPrice).not.toHaveBeenCalled();
    expect(h.logSystemError).not.toHaveBeenCalled();
  });

  it.each([Number.POSITIVE_INFINITY, Number.NaN])(
    "stores no dollar price that is not a number: %s",
    async (price) => {
      h.ethPrice.mockResolvedValue(price);
      const run = recorder();
      await claim(run);
      await run.signed(TX, BLOCKS);
      await run.finish({ success: true, included: false });
      expect(h.recordEthPrice).not.toHaveBeenCalled();
    }
  );

  it("writes the hashes at the end while the claim is still out at signing", async () => {
    let through: () => void = () => undefined;
    h.claimRun.mockReturnValue(
      new Promise<void>((resolve) => {
        through = resolve;
      })
    );
    const run = recorder();
    run.claim(OFFER);
    await run.signed(TX, BLOCKS);
    expect(h.recordSignedWithNonce).not.toHaveBeenCalled();
    const end = run.finish({ success: true, included: false });
    through();
    await end;
    expect(h.recordSignedLate.mock.calls[0].slice(2)).toEqual([BLOCKS, false]);
    expect(h.recordEnding).toHaveBeenCalledTimes(1);
  });

  it.each(ENDINGS)("a repeat decides nothing: $name", async ({ result }) => {
    const run = recorder();
    run.replayed();
    await run.finish(result);
    expect(h.recordEnding).not.toHaveBeenCalled();
    expect(h.recordNotSent).not.toHaveBeenCalled();
    expect(h.settleLive).not.toHaveBeenCalled();
  });
});

describe("a run that sent nothing", () => {
  const NOTED = [
    "gas-too-high",
    "wallet-too-low",
    "value-cap",
    "call-failed",
  ] as const;
  it.each([
    {
      name: "behind an earlier offer",
      result: { success: true, route: "skipped-in-flight", included: false },
      reason: "earlier-offer-open",
    },
    {
      name: "before Not before",
      result: { success: true, route: "waiting", included: false },
      reason: "too-early",
    },
    {
      name: "paused",
      result: {
        success: true,
        route: "waiting",
        included: false,
        paused: true,
      },
      reason: "paused",
    },
    {
      name: "the pause unread",
      result: {
        success: true,
        route: "waiting",
        included: false,
        switchUnread: true,
      },
      reason: "switch-unread",
    },
    {
      name: "refused with no name",
      result: { success: false },
      reason: "refused",
    },
    { name: "threw", result: undefined, reason: "refused" },
    ...NOTED.map((noted) => ({
      name: noted,
      result: { success: false },
      noted,
      reason: noted,
    })),
    {
      name: "close enough to send, but the gas is too high",
      result: { success: true, route: "waiting", included: false },
      noted: "gas-too-high" as const,
      reason: "gas-too-high",
    },
    {
      name: "a pause says more than an earlier note",
      result: {
        success: true,
        route: "waiting",
        included: false,
        paused: true,
      },
      noted: "gas-too-high" as const,
      reason: "paused",
    },
    {
      name: "an unread pause says more than an earlier note",
      result: {
        success: true,
        route: "waiting",
        included: false,
        switchUnread: true,
      },
      noted: "gas-too-high" as const,
      reason: "switch-unread",
    },
  ] as {
    name: string;
    result: BundleStepResult | undefined;
    noted?: (typeof NOTED)[number];
    reason: string;
  }[])("$name: $reason", async ({ result, noted, reason }) => {
    for (const mode of MODES) {
      h.recordNotSent.mockClear();
      const run = recorder(mode);
      if (noted) {
        run.notSent(noted);
      }
      await run.finish(result);
      expect(h.recordNotSent.mock.calls).toEqual([
        [
          expect.objectContaining({ sendMode: mode }),
          reason,
          {
            offer: undefined,
            blocks: [],
            ...(reason === "refused" && { detail: expect.any(String) }),
          },
        ],
      ]);
    }
    expect(h.recordEnding).not.toHaveBeenCalled();
    expect(h.settleLive).not.toHaveBeenCalled();
  });

  it.each<[string, string | undefined, string]>([
    ["plain text", "Wallet busy, don't retry", "Wallet busy, don't retry"],
    [
      "a URL",
      "RPC https://rpc.example/v2/key failed",
      "RPC [REDACTED-URL] failed",
    ],
    [
      "a quoted value",
      'invalid (argument="value", value="my-secret", code=BAD)',
      'invalid (argument="...", value="...", code=BAD)',
    ],
    ["single quotes", "can't read 'my-secret' here", `can't read "..." here`],
    ["backticks", "bad `my-secret` here", 'bad "..." here'],
    ["a quote that never ends", 'bad "my-secret', 'bad "..."'],
    [
      "a bearer token",
      "401 Authorization: Bearer sk_live_abc",
      "# Authorization ...",
    ],
    [
      "an address without scheme",
      "fetch failed eth.alchemy.com/v2/AbCd now",
      "fetch failed [address] now",
    ],
    [
      "one with a port",
      "fetch failed eth.example.com:8545/AbCd",
      "fetch failed [address]",
    ],
    [
      "a host without a name",
      "refused localhost:8545/AbCd",
      "refused [address]",
    ],
    ["an IP address", "refused 10.0.0.1:8545/AbCd", "refused [address]"],
    [
      "a path or a pair of words",
      "and/or in lib/bundles/send",
      "and/or in lib/bundles/send",
    ],
    ...((
      [
        [
          "escaped quotes",
          String.raw`bad (value="{\"token\":\"SECRET\"}")`,
          'bad (value="...")',
        ],
        ["an escape at the cut", 'bad "SECRET\\', 'bad "..."'],
        [
          "an apostrophe inside quotes",
          "bad 'my SECRET isn't ok' now",
          'bad "..." now',
        ],
        [
          "a query without a path",
          "failed host.com?apikey=SECRET",
          "failed [address]",
        ],
        ["a fragment", "failed host.com#SECRET", "failed [address]"],
        [
          "an IP address without a port",
          "failed 10.0.0.1/SECRET",
          "failed [address]",
        ],
        [
          "an IPv6 address",
          "failed [::1]:8545/SECRET now",
          "failed [address] now",
        ],
        [
          "a host without port or dot",
          "failed localhost/SECRET",
          "failed [address]",
        ],
        [
          "a user and password",
          "failed user:SECRET@host now",
          "failed [address] now",
        ],
        [
          "an email address",
          "no account for me@example.com",
          "no account for [address]",
        ],
        [
          "a key header",
          "sent x-api-key: SECRET now",
          "sent x-api-key ... now",
        ],
        ["a key with =", "sent api key=SECRET", "sent api key ..."],
        ["a key after is", "api key is sk_live_SECRET", "api key ..."],
        ["a short name", "sent pwd=SECRET", "sent pwd ..."],
        ["a digest", "authorization: Digest SECRET", "authorization ..."],
        [
          "a key after its name",
          "Invalid API key sk_live_SECRET",
          "Invalid API key ...",
        ],
        ["a token", "token : SECRET", "token ..."],
        ["a secret", "client_secret=SECRET", "client_secret ..."],
        ["a password", "Password: SECRET", "Password ..."],
        [
          "an authorization",
          "Authorization: Basic SECRET",
          "Authorization ...",
        ],
        ["a basic login", "sent Basic SECRET", "sent Basic ..."],
        ["a bearer login", "sent bearer SECRET", "sent bearer ..."],
        ["a key in a path", "POST /v3/%K 429", "POST /v#/... #"],
        [
          "escaped slashes",
          String.raw`failed https:\/\/rpc.example.com\/eth\/%K now`,
          "failed [REDACTED-URL] now",
        ],
        [
          "an encoded address",
          "failed https%3A%2F%2Frpc.example.com%2F%K now",
          "failed [REDACTED-URL] now",
        ],
        [
          "a key among words",
          "project id %K exceeded its rate limit",
          "project id ... exceeded its rate limit",
        ],
        ["a bot's path", "bot123456:%K/sendMessage", "bot#:.../sendMessage"],
        [
          "a signed token",
          "jwt eyJhbGciOi.eyJzdWIiOi.abcDEFxyz invalid",
          "jwt ... invalid",
        ],
        ["auth", "sent auth=SECRET", "sent auth ..."],
        ["pass", "sent pass=SECRET", "sent pass ..."],
        ["a passphrase", "passphrase: SECRET", "passphrase ..."],
        ["creds", "sent creds=SECRET", "sent creds ..."],
        ["a credential", "credential %K rejected", "credential ... rejected"],
        ["a session", "sid=SECRET", "sid ..."],
        ["a session's name", "sessionId=SECRET", "sessionId ..."],
        [
          "a key without digits after its name",
          "invalid api key abcdefghijKLMNOPQRSTuvwxyz",
          "invalid api key ...",
        ],
      ] as [string, string, string][]
    ).map(([name, error, detail]) => [
      name,
      error.replace("%K", "aB3dEfGh1jKlmN0pQrStUv9xYz2aBcDe"),
      detail,
    ]) as [string, string, string][]),
    [
      "a word of 19 characters with digits in two places",
      "route a1b2cdefghijklmnopq down",
      "route a#b#cdefghijklmnopq down",
    ],
    [
      "a word of 20 characters with digits in two places",
      "route a1b2cdefghijklmnopqr down",
      "route ... down",
    ],
    [
      "the long name of an error",
      "reverted ERC20InsufficientAllowanceError",
      "reverted ERC#InsufficientAllowanceError",
    ],
    [
      "a long hex number",
      `block 0x${"1a".repeat(32)} not found`,
      "block # not found",
    ],
    [
      "words about a key",
      "The token balance is too low",
      "The token balance is too low",
    ],
    ["numbers and hex", "nonce 12 of 0xabcd", "nonce # of #"],
    ["a zero byte", `bad ${String.fromCharCode(0)}byte`, "bad byte"],
    ["a long text", "x".repeat(1_000_000), "x".repeat(200)],
    ["a secret behind the part that is read", `"${"x".repeat(5000)}`, '"..."'],
    ["no error", undefined, "The step failed unexpectedly"],
  ])(
    "keeps the cause without what it names: %s",
    async (_name, error, detail) => {
      await recorder().finish({ success: false, error });
      expect(h.recordNotSent.mock.calls[0][2]).toMatchObject({ detail });
    }
  );

  // Each could make a pattern run for very long.
  it.each(["x", "key", "a.", "a@", "key ", "-", '"', "'", "\\", "1:", "[:"])(
    "reads a million characters of %j fast",
    async (part) => {
      const started = performance.now();
      await recorder().finish({
        success: false,
        error: part.repeat(1_000_000 / part.length),
      });
      expect(performance.now() - started).toBeLessThan(1000);
      expect(h.recordNotSent).toHaveBeenCalledTimes(1);
    }
  );

  it("hands over what it had signed, for the nonce record to be asked", async () => {
    const run = recorder();
    await claim(run);
    await run.signed(TX, BLOCKS);
    await run.finish(undefined);
    expect(h.recordNotSent.mock.calls[0].slice(1)).toEqual([
      "refused",
      {
        offer: OFFER,
        blocks: BLOCKS,
        detail: "The step failed unexpectedly",
      },
    ]);
  });

  it("gives its claim back only once the claim is through", async () => {
    let claimed: () => void = () => undefined;
    h.claimRun.mockReturnValue(
      new Promise<void>((resolve) => {
        claimed = resolve;
      })
    );
    const run = recorder();
    run.claim(OFFER);
    const finish = run.finish({ success: false });
    await Promise.resolve();
    expect(h.recordNotSent).not.toHaveBeenCalled();
    claimed();
    await finish;
    expect(h.recordNotSent).toHaveBeenCalledTimes(1);
  });
});

describe("a failing write", () => {
  it.each([
    "claimRun",
    "recordSignedWithNonce",
    "recordEnding",
    "recordEthPrice",
  ] as const)("%s is logged, never thrown", async (name) => {
    h[name].mockRejectedValueOnce(new Error("db down"));
    const run = recorder();
    await claim(run);
    await run.signed(TX, BLOCKS);
    await run.finish({
      success: true,
      included: true,
      transactionHash: "0xa",
    });
    expect(h.logSystemError).toHaveBeenCalledTimes(1);
  });

  it("a landing that cannot be read is a warning: the sweep reads it later", async () => {
    h.settleLive.mockRejectedValueOnce(new Error("rpc down"));
    const run = recorder();
    await claim(run);
    await run.signed(TX, BLOCKS);
    await run.finish({
      success: true,
      included: true,
      transactionHash: "0xa",
    });
    expect(h.recordEnding).toHaveBeenCalledTimes(1);
    expect(h.logSystemError).not.toHaveBeenCalled();
    expect(h.logWarn).toHaveBeenCalledTimes(1);
  });

  it.each(["settleLive", "ethPrice"] as const)(
    "a network that never answers is not logged as a slow database: %s",
    async (name) => {
      vi.useFakeTimers();
      try {
        h[name].mockReturnValue(new Promise(() => undefined));
        const run = recorder();
        run.claim(OFFER);
        await run.signed(TX, BLOCKS);
        const finish = run.finish({
          success: true,
          included: true,
          transactionHash: "0xa",
        });
        await vi.advanceTimersByTimeAsync(4500);
        await finish;
        expect(h.logSystemError).not.toHaveBeenCalled();
        expect(h.logWarn).toHaveBeenCalledTimes(name === "settleLive" ? 1 : 0);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it.each([
    [493, true],
    [494, false],
    [9000, false],
  ])("a node id of %i characters is recorded: %s", (length, recorded) => {
    const made = bundleRunRecorder(
      { sendMode: "bundle" },
      { ...CONTEXT, nodeId: "n".repeat(length) }
    );
    expect(made !== undefined).toBe(recorded);
  });

  // Nothing else frees the workflow from a database that never answers.
  it.each<[string, "recordEnding" | "recordNotSent", BundleStepResult]>([
    [
      "a sent run",
      "recordEnding",
      { success: true, included: true, transactionHash: "0xa" },
    ],
    ["a run that sent nothing", "recordNotSent", { success: false }],
  ])("holds the step for 5 s at most: %s", async (_name, write, result) => {
    h[write].mockReturnValue(new Promise(() => undefined));
    const run = recorder();
    await claim(run);
    await run.signed(TX, BLOCKS);
    vi.useFakeTimers();
    try {
      const ended = vi.fn();
      const finishing = run.finish(result).then(ended);
      await vi.advanceTimersByTimeAsync(4999);
      expect(ended).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await finishing;
      expect(h.logSystemError).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is logged as the database's own code and message, without the query's parameters", async () => {
    const cause = Object.assign(new Error("canceling statement"), {
      code: "57014",
    });
    h.claimRun.mockRejectedValueOnce(
      new Error("Failed query: insert ... params: secret", { cause })
    );
    await claim(recorder());
    expect(h.logSystemError.mock.calls[0][2].message).toBe(
      "57014: canceling statement"
    );
    h.claimRun.mockRejectedValueOnce(
      new Error("Failed query: insert ... params: secret")
    );
    await claim(recorder());
    expect(h.logSystemError.mock.calls[1][2].message).toBe("query failed");
  });

  it("recordNotSent is logged, never thrown", async () => {
    h.recordNotSent.mockRejectedValueOnce(new Error("db down"));
    await recorder().finish({ success: false });
    expect(h.logSystemError).toHaveBeenCalledTimes(1);
  });
});
