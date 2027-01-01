import { TypedDataEncoder, verifyTypedData, Wallet } from "ethers";
import { hashTypedData } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mockSign = vi.fn();
const mockGetOrgWallet = vi.fn();

vi.mock("@/lib/agentic-wallet/sign-typed-data", () => {
  class PolicyBlockedError extends Error {
    override readonly name = "PolicyBlockedError";
  }
  class TurnkeyUpstreamError extends Error {
    override readonly name = "TurnkeyUpstreamError";
  }
  return {
    PolicyBlockedError,
    TurnkeyUpstreamError,
    signTypedDataWithTurnkey: (...args: unknown[]) => mockSign(...args),
  };
});

const mockOrgHalt = vi.hoisted(() => vi.fn());
vi.mock("@/lib/execute/org-halt-gate", () => ({
  orgHaltRefusal: (...args: unknown[]) => Promise.resolve(mockOrgHalt(...args)),
}));
vi.mock("@/lib/web3/wallet-helpers", () => ({
  getOrganizationWallet: (...args: unknown[]) => mockGetOrgWallet(...args),
}));

const mockResolveOrg = vi.hoisted(() => vi.fn());
vi.mock("@/lib/web3/resolve-org-context", () => ({
  resolveOrganizationContext: (...args: unknown[]) => mockResolveOrg(...args),
}));

vi.mock("@/lib/address-utils", () => ({
  toChecksumAddress: (addr: string) => addr,
}));

const { signTypedDataCore } = await import(
  "@/plugins/web3/steps/sign-typed-data-core"
);
const { PolicyBlockedError, TurnkeyUpstreamError } = await import(
  "@/lib/agentic-wallet/sign-typed-data"
);

const SIGNATURE = `0x${"ab".repeat(65)}`;
const WALLET = {
  walletAddress: "0xA3CD000000000000000000000000000000007Eb3",
  turnkeySubOrgId: "sub-org-1",
};

const DOMAIN = { name: "snapshot", version: "0.1.4" };
const DOMAIN_TYPE = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
];
/** Written out as Snapshot publishes it, not read from the step. */
const voteType = (choice: string) => [
  { name: "from", type: "string" },
  { name: "space", type: "string" },
  { name: "timestamp", type: "uint64" },
  { name: "proposal", type: "string" },
  { name: "choice", type: choice },
  { name: "reason", type: "string" },
  { name: "app", type: "string" },
  { name: "metadata", type: "string" },
];
const MESSAGE = {
  from: "0x0000000000000000000000000000000000000001",
  space: "example.eth",
  timestamp: 1_735_600_000,
  proposal: `0x${"11".repeat(32)}`,
  reason: "",
  app: "",
  metadata: "{}",
};

type Payload = {
  domain: Record<string, unknown>;
  types: Record<string, unknown>;
  primaryType: string;
  message: Record<string, unknown>;
};
const vote = (type = "uint32", choice: unknown = 1): Payload => ({
  domain: { ...DOMAIN },
  types: { Vote: voteType(type) },
  primaryType: "Vote",
  message: { ...MESSAGE, choice },
});
const withMessage = (changes: Record<string, unknown>): Payload => {
  const payload = vote();
  return { ...payload, message: { ...payload.message, ...changes } };
};
const withFields = (
  change: (fields: Record<string, unknown>[]) => unknown
): Payload => ({ ...vote(), types: { Vote: change(voteType("uint32")) } });

type Result = Awaited<ReturnType<typeof signTypedDataCore>>;
const sign = (typedData: unknown): Promise<Result> =>
  signTypedDataCore({
    typedData: typedData as string,
    _context: { organizationId: "org-1" },
  });
const signed = (): Payload => mockSign.mock.calls[0][2];

async function expectRefused(typedData: unknown, error: string): Promise<void> {
  expect(await sign(typedData)).toEqual({
    success: false,
    code: "VALIDATION",
    errorClass: "user",
    error,
  });
  for (const later of [
    mockResolveOrg,
    mockOrgHalt,
    mockGetOrgWallet,
    mockSign,
  ]) {
    expect(later).not.toHaveBeenCalled();
  }
}
const otherKind = (name: string): string =>
  `Refusing to sign ${name}. This step signs Snapshot votes only. Contact KeeperHub support to ask for another kind.`;
const mismatch = (what: string): string =>
  `This Snapshot vote does not match the supported format: ${what}.`;

beforeEach(() => {
  vi.clearAllMocks();
  mockResolveOrg.mockResolvedValue({
    success: true,
    organizationId: "org-1",
    userId: "user-1",
  });
  mockOrgHalt.mockReturnValue(null);
  mockGetOrgWallet.mockResolvedValue(WALLET);
  mockSign.mockResolvedValue(SIGNATURE);
});

describe("a Snapshot vote", () => {
  describe.each([
    ["uint32", 1],
    ["uint32[]", [2, 1]],
    ["string", '{"1":60,"2":40}'],
  ])("with a choice of type %s", (type, choice) => {
    const expected = {
      ...vote(type, choice),
      types: { EIP712Domain: DOMAIN_TYPE, Vote: voteType(type) },
    };

    it.each([
      ["an object", vote(type, choice)],
      ["JSON text", JSON.stringify(vote(type, choice))],
      ["an object with the domain type", expected],
    ])("is signed from %s", async (_name, input) => {
      expect(await sign(input)).toEqual({
        success: true,
        signature: SIGNATURE,
        signer: WALLET.walletAddress,
      });
      expect(mockSign).toHaveBeenCalledExactlyOnceWith(
        WALLET.turnkeySubOrgId,
        WALLET.walletAddress,
        expected
      );
    });

    it("has the same digest in ethers and viem, and a signature that recovers", async () => {
      await sign(vote(type, choice));
      const { domain, types, message } = signed();
      const { EIP712Domain: _domain, ...rest } = types as Record<
        string,
        { name: string; type: string }[]
      >;
      expect(TypedDataEncoder.hash(domain, rest, message)).toBe(
        hashTypedData(signed() as Parameters<typeof hashTypedData>[0])
      );
      const local = Wallet.createRandom();
      const signature = await local.signTypedData(domain, rest, message);
      expect(verifyTypedData(domain, rest, message, signature)).toBe(
        local.address
      );
    });
  });

  it("is built anew, without what the caller added beside it", async () => {
    const input = { ...vote(), note: "x" };
    await sign(input);
    expect(Object.keys(signed()).sort()).toEqual([
      "domain",
      "message",
      "primaryType",
      "types",
    ]);
    expect(signed().domain).not.toBe(input.domain);
    expect(signed().types).not.toBe(input.types);
  });

  it("is signed in the same way after a payload was changed", async () => {
    await sign(vote());
    signed().types.EIP712Domain = [];
    signed().domain.name = "x";
    (mockSign.mock.calls[0][2] as Payload).message.space = "x";
    mockSign.mockClear();
    await sign(vote());
    expect(signed()).toEqual({
      ...vote(),
      types: { EIP712Domain: DOMAIN_TYPE, Vote: voteType("uint32") },
    });
  });

  it("is signed with its keys in any order", async () => {
    const turned = (value: object): Record<string, unknown> =>
      Object.fromEntries(Object.entries(value).reverse());
    const { domain, message, ...rest } = vote();
    const result = await sign({
      ...rest,
      domain: turned(domain),
      message: turned(message),
    });
    expect(result.success).toBe(true);
    expect(signed()).toMatchObject({ domain, message });
  });

  it("is read once, so a value cannot change after the check", async () => {
    let reads = 0;
    const input = vote();
    Object.defineProperty(input.message, "reason", {
      enumerable: true,
      get: () => {
        reads += 1;
        return `read ${reads}`;
      },
    });
    await sign(input);
    expect(signed().message.reason).toBe("read 1");
    expect(reads).toBe(1);
  });

  it.each([
    ["timestamp", "1735600000", 1_735_600_000],
    ["choice", 0, 0],
    ["choice", 4_294_967_295, 4_294_967_295],
  ])("takes %s %j", async (field, given, sent) => {
    expect((await sign(withMessage({ [field]: given }))).success).toBe(true);
    expect(signed().message[field]).toBe(sent);
  });

  it.each([
    [[], []],
    [
      ["1", 2],
      [1, 2],
    ],
  ])("takes the list %j", async (given, sent) => {
    expect((await sign(vote("uint32[]", given))).success).toBe(true);
    expect(signed().message.choice).toEqual(sent);
  });
});

describe("a vote with one thing changed", () => {
  const domainWith = (changes: object): Payload => ({
    ...vote(),
    domain: { ...DOMAIN, ...changes },
  });
  const typesWith = (changes: object): Payload => ({
    ...vote(),
    types: { Vote: voteType("uint32"), ...changes },
  });

  it.each([
    ["version", domainWith({ version: "0.1.5" })],
    ["a chain", domainWith({ chainId: 1 })],
    [
      "a contract",
      domainWith({
        verifyingContract: "0x0000000000000000000000000000000000000001",
      }),
    ],
    ["no version", { ...vote(), domain: { name: "snapshot" } }],
  ])("in the domain is refused: %s", async (_name, payload) => {
    await expectRefused(payload, mismatch("check domain"));
  });

  it.each([
    ["another type name", { ...vote(), types: { Ballot: voteType("uint32") } }],
    [
      "the order",
      withFields(([from, space, ...rest]) => [space, from, ...rest]),
    ],
    ["a field's type", { ...vote(), types: { Vote: voteType("uint64") } }],
    ["one field less", withFields((fields) => fields.slice(0, -1))],
    [
      "one field more",
      withFields((fields) => [...fields, { name: "to", type: "address" }]),
    ],
    [
      "a key in a field",
      withFields(([from, ...rest]) => [{ ...from, indexed: true }, ...rest]),
    ],
    ["another type", typesWith({ Extra: [{ name: "to", type: "address" }] })],
    ["the domain type", typesWith({ EIP712Domain: DOMAIN_TYPE.slice(0, 1) })],
    ["fields that are not a list", typesWith({ Vote: { 0: "from" } })],
  ])("in the types is refused: %s", async (_name, payload) => {
    await expectRefused(payload, mismatch("check types"));
  });

  it("names the domain first when the types differ too", async () => {
    await expectRefused(
      { ...domainWith({ chainId: 1 }), types: {} },
      mismatch("check domain")
    );
  });

  it("in the message is refused when a field is missing or added", async () => {
    const { metadata: _metadata, ...message } = vote().message;
    await expectRefused(
      { ...vote(), message },
      mismatch('"message.metadata" is missing')
    );
    await expectRefused(
      withMessage({ privacy: "" }),
      mismatch('"message.privacy" is not supported')
    );
    await expectRefused(
      withMessage({ [`a\nb${"x".repeat(200)}`]: "" }),
      mismatch(`"message.ab${"x".repeat(78)}..." is not supported`)
    );
    await expectRefused(
      JSON.stringify(vote()).replace('"Vote":', '"__proto__":{},"Vote":'),
      mismatch("check types")
    );
    await expectRefused(
      JSON.stringify(vote()).replace('"space":', '"__proto__":{},"space":'),
      mismatch('"message.__proto__" is not supported')
    );
  });

  it.each([
    ...[-1, 1.5, 2 ** 32, 2 ** 53, "1e3", "0x1", "", " 1", true, null, [1]].map(
      (value) => ["choice", value, "uint32"] as const
    ),
    ["timestamp", 2 ** 53, "uint64"],
    ["timestamp", "18446744073709551615", "uint64"],
    ["reason", 5, "string"],
    ["reason", null, "string"],
    ["reason", "\ud800", "string"],
  ] as const)("is refused with %s %j", async (field, value, type) => {
    await expectRefused(
      withMessage({ [field]: value }),
      mismatch(`"message.${field}" must be ${type}`)
    );
  });

  it.each([[[1, 2 ** 32]], [[1, null]], ["[1,2]"], [1], [null]])(
    "is refused with %j as a list of choices",
    async (choice) => {
      await expectRefused(
        vote("uint32[]", choice),
        mismatch('"message.choice" must be uint32[]')
      );
    }
  );
});

describe("another kind", () => {
  const TOKEN = { name: "USD Coin", version: "2", chainId: 8453 };

  describe.each([
    "Permit",
    "PermitTransferFrom",
    "MyPermitThing",
    "TransferWithAuthorization",
    "ReceiveWithAuthorization",
    "CancelAuthorization",
    "DelegateBySig",
    "Delegation",
    "SafeTx",
    "OrderComponents",
    "LimitOrder",
    "RfqOrder",
    "UserOperation",
    "PackedUserOperation",
    "Order",
    "Mail",
    "vote",
    "EIP712Domain",
  ])("%s", (primaryType) => {
    const types = { [primaryType]: [{ name: "to", type: "address" }] };
    const message = { to: "0x0000000000000000000000000000000000000001" };

    it.each([
      ["its own domain", { domain: TOKEN, types, primaryType, message }],
      ["no chain", { domain: { name: "Mail" }, types, primaryType, message }],
      ["the Snapshot domain", { domain: DOMAIN, types, primaryType, message }],
      ["everything else of a vote", { ...vote(), primaryType }],
    ])("is refused with %s", async (_name, payload) => {
      await expectRefused(payload, otherKind(`"${primaryType}"`));
      await expectRefused(
        JSON.stringify(payload),
        otherKind(`"${primaryType}"`)
      );
    });
  });

  it("is refused when only its name is Vote", async () => {
    await expectRefused({ ...vote(), domain: TOKEN }, otherKind('"Vote"'));
  });

  it("is named without control characters and not at any length", async () => {
    await expectRefused(
      { ...vote(), primaryType: "Mail\n\u001b[31m" },
      otherKind('"Mail[31m"')
    );
    await expectRefused(
      { ...vote(), primaryType: "x".repeat(200) },
      otherKind(`"${"x".repeat(80)}..."`)
    );
    await expectRefused(
      { ...vote(), primaryType: "\n" },
      otherKind("this message")
    );
  });
});

describe("input that is no typed data", () => {
  const SHAPE =
    "typedData must be an object with domain, types, primaryType, and message fields";

  it.each(["domain", "types", "primaryType", "message"])(
    "is refused without %s",
    async (key) => {
      const { [key as keyof Payload]: _left, ...rest } = vote();
      await expectRefused(rest, SHAPE);
      await expectRefused(JSON.stringify(rest), SHAPE);
    }
  );

  it.each([undefined, null, "null", "[]", 5])(
    "is refused: %j",
    async (input) => {
      const result = await sign(input);
      expect(result).toMatchObject({ success: false, code: "VALIDATION" });
      expect(mockSign).not.toHaveBeenCalled();
    }
  );

  it("is refused when it is not valid JSON", async () => {
    const result = await sign("{not json");
    expect(result).toMatchObject({
      code: "VALIDATION",
      errorClass: "user",
      error: expect.stringMatching(/^typedData is not valid JSON: /),
    });
    expect(await sign(withMessage({ timestamp: BigInt(1) }))).toMatchObject({
      code: "VALIDATION",
      errorClass: "user",
    });
    expect(mockSign).not.toHaveBeenCalled();
  });

  it("is refused above 32 KiB, also when it is a vote", async () => {
    const result = await sign(withMessage({ reason: "x".repeat(33 * 1024) }));
    expect(result).toMatchObject({
      code: "VALIDATION",
      errorClass: "user",
      error: expect.stringMatching(/^typedData payload exceeds 32768-byte/),
    });
    expect(mockSign).not.toHaveBeenCalled();
  });
});

describe("a vote that cannot be signed", () => {
  it("is not signed while the organization is halted", async () => {
    mockOrgHalt.mockReturnValueOnce({
      success: false,
      error: "halted",
      errorClass: "user",
      broadcastAttempted: false,
    });
    expect(await sign(vote())).toMatchObject({
      success: false,
      code: "POLICY_BLOCKED",
      error: "halted",
    });
    expect(mockOrgHalt).toHaveBeenCalledWith("org-1", "sign-typed-data");
    expect(mockSign).not.toHaveBeenCalled();
  });

  it("returns NO_WALLET when the org has no Turnkey sub-org", async () => {
    mockGetOrgWallet.mockResolvedValue({ ...WALLET, turnkeySubOrgId: null });
    expect(await sign(vote())).toMatchObject({ code: "NO_WALLET" });
    expect(mockSign).not.toHaveBeenCalled();
  });

  it("translates PolicyBlockedError to POLICY_BLOCKED", async () => {
    mockSign.mockRejectedValue(new PolicyBlockedError("policy denied"));
    expect(await sign(vote())).toMatchObject({
      code: "POLICY_BLOCKED",
      error: "policy denied",
    });
  });

  it("translates TurnkeyUpstreamError to UPSTREAM", async () => {
    mockSign.mockRejectedValue(new TurnkeyUpstreamError("timeout"));
    expect(await sign(vote())).toMatchObject({
      code: "UPSTREAM",
      errorClass: "provider",
      error: "timeout",
    });
  });
});
