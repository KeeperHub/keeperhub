import { ethers } from "ethers";
import {
  getRegisteredProtocols,
  type ProtocolContract,
} from "@/lib/protocol-registry";
import { ZERO_ADDRESS } from "@/lib/web3/address";
import { formatContractError } from "@/lib/web3/decode-revert-error";

/**
 * Who a call to a listed protocol pays, and with how much of which token.
 *
 * Read from the encoded call and our own ABIs, never from the caller's: a
 * caller can name an argument anything.
 */
export type ProtocolPayout =
  /** Every receiver is the organization, or the call names none. */
  | {
      kind: "own";
      collects?: readonly string[];
      touches?: readonly string[];
    }
  /** Pays someone else, spending these tokens; no amount when unreadable. */
  | {
      kind: "outside";
      tokens: string[];
      amount: bigint | null;
      /** The token left in the router, when nobody else is paid. */
      parked?: string;
      collects?: readonly string[];
      /** Every token whose contract the call runs. */
      touches?: readonly string[];
    }
  /** Pays someone else, or may, and the token cannot be told. */
  | { kind: "unclear" }
  /** Too many bytes or inner calls to read. */
  | { kind: "large" }
  /** A function we have no ABI for. */
  | { kind: "unread" };

const FILLS =
  "((uint256 salt, uint256 expiry, uint256 nonce, uint8 orderType, address orderToken, address yt, address maker, address makerReceiver, uint256 making, uint256 rate, uint256 failSafeRate, bytes permit) order, bytes signature, uint256 making)[]";
const LIMITS = `(address limitRouter, uint256 eps, ${FILLS} normalFills, ${FILLS} flashFills, bytes optData) limits`;
const GUESS =
  "(uint256 min, uint256 max, uint256 offchain, uint256 maxIteration, uint256 eps) guess";
const VIA =
  "address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData";
const PENDLE_IN = `(address tokenIn, uint256 amountIn, address mintSy, ${VIA}) input`;
const PENDLE_OUT = `(address tokenOut, uint256 minTokenOut, address redeemSy, ${VIA}) output`;
const ROUTES =
  "(address sold, address bought, bool stable, address factory)[] routes";
const PERMIT = "uint256 deadline, uint8 v, bytes32 r, bytes32 s";

// Entry points our curated ABIs leave out but a raw call can use. Only the
// types must match the contract: the names are ours and say what a field is.
const EXTRA_ABI = [
  // Uniswap routers
  "function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) params) payable",
  "function exactOutput((bytes path, address recipient, uint256 amountOut, uint256 amountInMaximum) params) payable",
  "function multicall(bytes[] data) payable",
  "function multicall(uint256 deadline, bytes[] data) payable",
  "function multicall(bytes32 previousBlockhash, bytes[] data) payable",
  "function unwrapWETH9(uint256 amountMinimum) payable",
  "function unwrapWETH9(uint256 amountMinimum, address recipient) payable",
  "function sweepToken(address token, uint256 amountMinimum) payable",
  "function sweepToken(address token, uint256 amountMinimum, address recipient) payable",
  "function refundETH() payable",
  "function wrapETH(uint256 value) payable",
  "function pull(address token, uint256 value) payable",
  `function selfPermit(address token, uint256 value, ${PERMIT}) payable`,
  `function selfPermitIfNecessary(address token, uint256 value, ${PERMIT}) payable`,
  "function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline) params) payable",
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to) payable",
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
  "function swapTokensForExactTokens(uint256 amountOut, uint256 amountInMax, address[] path, address to) payable",
  "function swapTokensForExactTokens(uint256 amountOut, uint256 amountInMax, address[] path, address to, uint256 deadline)",
  // Aave
  `function supplyWithPermit(address asset, uint256 amount, address onBehalfOf, uint16 referralCode, ${PERMIT})`,
  `function repayWithPermit(address asset, uint256 amount, uint256 rateMode, address onBehalfOf, ${PERMIT})`,
  "function deposit(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)",
  // Aerodrome
  `function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, ${ROUTES}, address to, uint256 deadline)`,
  `function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, ${ROUTES}, address to, uint256 deadline)`,
  `function swapExactETHForTokens(uint256 amountOutMin, ${ROUTES}, address to, uint256 deadline) payable`,
  `function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, ${ROUTES}, address to, uint256 deadline)`,
  `function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, ${ROUTES}, address to, uint256 deadline)`,
  `function UNSAFE_swapExactTokensForTokens(uint256[] amountIn, ${ROUTES}, address to, uint256 deadline)`,
  "function addLiquidityETH(address token, bool stable, uint256 amountADesired, uint256 amountAMin, uint256 amountEthMin, address to, uint256 deadline) payable",
  // Pendle. A market, PT or YT that is sold has no limit of its own.
  "function multicall((bool allowFailure, bytes callData)[] calls)",
  `function swapExactTokenForPt(address receiver, address market, uint256 minOut, ${GUESS}, ${PENDLE_IN}, ${LIMITS}) payable`,
  `function swapExactTokenForYt(address receiver, address market, uint256 minOut, ${GUESS}, ${PENDLE_IN}, ${LIMITS}) payable`,
  `function addLiquiditySingleToken(address receiver, address market, uint256 minOut, ${GUESS}, ${PENDLE_IN}, ${LIMITS}) payable`,
  `function addLiquiditySingleTokenKeepYt(address receiver, address market, uint256 minLp, uint256 minYt, ${PENDLE_IN}) payable`,
  `function mintPyFromToken(address receiver, address yt, uint256 minOut, ${PENDLE_IN}) payable`,
  `function mintSyFromToken(address receiver, address sy, uint256 minOut, ${PENDLE_IN}) payable`,
  `function swapExactPtForToken(address receiver, address tokenIn, uint256 amountIn, ${PENDLE_OUT}, ${LIMITS})`,
  `function swapExactYtForToken(address receiver, address tokenIn, uint256 amountIn, ${PENDLE_OUT}, ${LIMITS})`,
  `function removeLiquiditySingleToken(address receiver, address tokenIn, uint256 amountIn, ${PENDLE_OUT}, ${LIMITS})`,
  `function redeemPyToToken(address receiver, address tokenIn, uint256 amountIn, ${PENDLE_OUT})`,
  `function redeemSyToToken(address receiver, address tokenIn, uint256 amountIn, ${PENDLE_OUT})`,
] as const;

const RECEIVER_NAMES = new Set([
  "to",
  "recipient",
  "receiver",
  "onbehalfof",
  "onbehalf",
  "beneficiary",
  "dst",
  "usr",
  // Pendle sends the input token here first; zero means it does not.
  "pendleswap",
  // And part of it here when the call fills limit orders.
  "limitrouter",
]);
// Pendle's own contract for them, the same on every chain.
const PENDLE_ORDERS = "0x000000000000c9b3e2c3ec88b1b4c0cd853f4321";
// Calls that take from a named owner, who must have allowed it.
const TAKES_FROM_OWNER = new Set([
  "borrow",
  "withdraw",
  "withdrawCollateral",
  "redeem",
]);
// CoW orders: the receiver sits in a hash or packed bytes, so only log them.
const HIDES_RECEIVER = new Set([
  "setPreSignature(bytes,bool)",
  "create(bytes,bool)",
]);
const OWNER_NAMES = new Set(["owner", "onbehalf", "onbehalfof"]);
const TOKEN_NAMES = new Set([
  "asset",
  "token",
  "tokenin",
  "loantoken",
  "collateraltoken",
  "tokena",
  "tokenb",
  "token0",
  "token1",
]);
const AMOUNT_NAMES = new Set([
  "amount",
  "assets",
  "amountin",
  "amountinmaximum",
  "amountinmax",
  "value",
  "amountadesired",
  "amountbdesired",
  "amount0desired",
  "amount1desired",
]);
// Uniswap's routers read this recipient as the caller.
const ROUTER_CALLER = "0x0000000000000000000000000000000000000001";
// And this one as the router itself, where anyone can sweep the tokens.
const ROUTER_ITSELF = "0x0000000000000000000000000000000000000002";
/** Stands for a dollar token with 18 decimals that the call does not name. */
export const DOLLAR_TOKEN = "dollar";
const NOT_A_STABLECOIN = "other";
const NAMES_NO_TOKEN = new Set(["mkrToSky", "unwrapWETH9"]);
// Vaults and converters of 18-decimal dollar tokens name no token. A vault
// share is worth a little more than a dollar, close enough for this limit.
const DOLLAR_PROTOCOLS = new Set(["ethena", "sky", "spark"]);
const DOLLAR_FUNCTIONS = new Set([
  "deposit",
  "mint",
  "withdraw",
  "redeem",
  "daiToUsds",
  "usdsToDai",
]);
// A Uniswap path is a token, then a fee and a token for each step. The routers
// ignore a tail that does not fit, so the last token would not be the traded one.
const PATH_RE = /^0x([0-9a-f]{40})(?:[0-9a-f]{46})*[0-9a-f]{6}([0-9a-f]{40})$/;
// All tokens of a path, without the fees between them.
const PATH_TOKENS_RE = /([0-9a-f]{40})(?:[0-9a-f]{6}|$)/g;
// Chainlink options that cannot name another receiver of the tokens.
const EVM_EXTRA_ARGS_RE = /^0x(97a657c9|181dcf10|$)/;
const TRADED_NAMES = new Set(["path", "sold", "bought", "tokenout"]);
const MULTICALL = "multicall";
// 64 KB in hex. Ethers copies the whole call for each word it reads, so twice
// the size takes four times as long.
const MAX_DATA_LENGTH = 2 * 64 * 1024 + 2;
const MAX_DEPTH = 3;
const MAX_INNER_CALLS = 500;
const UNDERSCORES_RE = /^_+|_+$/g;
const LEFT_PADDED_ADDRESS_RE = /^0x0{24}[0-9a-f]{40}$/;

const plainName = (name: string): string =>
  name.replace(UNDERSCORES_RE, "").toLowerCase();

type JsonAbi = ethers.JsonFragment[];

let contracts: Map<string, ProtocolContract[]> | null = null;
let contractsFrom = -1;
const interfaces = new Map<string, ethers.Interface>();

/**
 * Every fixed protocol address, whatever chain it is listed on.
 *
 * Contracts flagged userSpecifiedAddress are skipped: their address comes from
 * the caller at run time. Keyed on registry size, because a protocol can
 * register after the first call.
 */
function knownContracts(): Map<string, ProtocolContract[]> {
  const protocols = getRegisteredProtocols();
  if (contracts && contractsFrom === protocols.length) {
    return contracts;
  }
  contracts = new Map();
  for (const protocol of protocols) {
    for (const contract of Object.values(protocol.contracts ?? {})) {
      if (contract.userSpecifiedAddress) {
        continue;
      }
      for (const address of Object.values(contract.addresses ?? {})) {
        const key = address.toLowerCase();
        contracts.set(key, [...(contracts.get(key) ?? []), contract]);
      }
    }
  }
  contractsFrom = protocols.length;
  interfaces.clear();
  return contracts;
}

/** Our ABI for one protocol address. */
function interfaceOf(address: string): ethers.Interface | undefined {
  const own = knownContracts().get(address);
  if (!own) {
    return;
  }
  let iface = interfaces.get(address);
  if (!iface) {
    iface = new ethers.Interface(
      own.flatMap(({ abi }) => (abi ? (JSON.parse(abi) as JsonAbi) : []))
    );
    interfaces.set(address, iface);
  }
  return iface;
}

type Leaf = { name: string; type: string; value: unknown };

function leavesOf(param: ethers.ParamType, value: unknown): Leaf[] {
  if (param.baseType === "array" && param.arrayChildren) {
    const child = param.arrayChildren;
    return [...(value as Iterable<unknown>)].flatMap((item) =>
      leavesOf(child, item).map((leaf) =>
        leaf.name === "" ? { ...leaf, name: param.name } : leaf
      )
    );
  }
  if (param.baseType === "tuple" && param.components) {
    const items = [...(value as Iterable<unknown>)];
    return param.components.flatMap((child, i) => leavesOf(child, items[i]));
  }
  return [{ name: param.name, type: param.type, value }];
}

/** An address, also when it is carried as bytes for another chain. */
function addressIn(leaf: Leaf): string {
  const text = String(leaf.value).toLowerCase();
  return LEFT_PADDED_ADDRESS_RE.test(text) ? `0x${text.slice(26)}` : text;
}

const lower = (value: unknown): string => String(value).toLowerCase();
const isZero = (value: unknown): boolean => lower(value) === ZERO_ADDRESS;

/** The first and last token of a swap, or null for a path no router reads. */
function swapEnds(
  name: string,
  leaves: readonly Leaf[]
): { sold?: string; bought?: string } | null {
  const path = leaves.filter((leaf) => leaf.name === "path");
  if (path[0]?.type === "bytes") {
    const ends = PATH_RE.exec(lower(path[0].value));
    if (!ends) {
      return null;
    }
    const [first, last] = [`0x${ends[1]}`, `0x${ends[2]}`];
    // exactOutput writes its path from the bought token back to the sold one.
    return name === "exactOutput"
      ? { sold: last, bought: first }
      : { sold: first, bought: last };
  }
  const named = (...wanted: string[]) =>
    leaves.filter((leaf) => wanted.includes(plainName(leaf.name)));
  const sold = path[0] ?? named("sold", "tokenin")[0];
  const bought = path.at(-1) ?? named("bought", "tokenout").at(-1);
  return {
    sold: sold && lower(sold.value),
    bought: bought && lower(bought.value),
  };
}

function tokensOf(name: string, leaves: readonly Leaf[]): string[] {
  // A Morpho market names two tokens; only one of them moves.
  const unused = name.endsWith("Collateral") ? "loantoken" : "collateraltoken";
  return leaves
    .filter((leaf) => {
      const plain = plainName(leaf.name);
      return (
        leaf.type === "address" && plain !== unused && TOKEN_NAMES.has(plain)
      );
    })
    .map((leaf) => lower(leaf.value));
}

/** Every token a call runs the contract of, also in the middle of a path. */
function touchedTokens(leaves: readonly Leaf[]): string[] {
  return leaves.flatMap((leaf) => {
    const plain = plainName(leaf.name);
    const value = lower(leaf.value);
    if (plain === "path" && leaf.type === "bytes") {
      return [...value.slice(2).matchAll(PATH_TOKENS_RE)].map(
        ([, token]) => `0x${token}`
      );
    }
    const isToken = TOKEN_NAMES.has(plain) || TRADED_NAMES.has(plain);
    return isToken && leaf.type === "address" ? [value] : [];
  });
}

type ParsedCall = { fragment: ethers.FunctionFragment; args: ethers.Result };

type Call = {
  contract: string;
  own: ReadonlySet<string>;
  /** False when the organization's addresses could not be loaded. */
  knowsOwn: boolean;
  /** Tokens whose code we trust not to sweep the router. */
  trusted: ReadonlySet<string>;
  /** How many inner calls may still be read, on every level together. */
  left: { calls: number };
};

/** Tokens this call takes out of the router, all that is there. */
function collected(
  name: string,
  leaves: readonly Leaf[],
  sold: string | undefined,
  amounts: readonly bigint[]
): readonly string[] | undefined {
  if (name === "unwrapWETH9") {
    return wrappedNativeTokens();
  }
  if (name === "sweepToken") {
    return [lower(leaves[0].value)];
  }
  if (name === "refundETH") {
    return [];
  }
  // Uniswap's routers read an amount of zero as their whole balance, but a
  // price limit can stop the swap early and leave the rest behind.
  const hasPriceLimit = leaves.some(
    (leaf) => leaf.name === "sqrtPriceLimitX96" && String(leaf.value) !== "0"
  );
  const sellsAll =
    !hasPriceLimit &&
    amounts.length > 0 &&
    amounts.every((a) => a === BigInt(0));
  return sold && sellsAll ? [sold] : undefined;
}

function knownPayout(
  parsed: ParsedCall,
  { contract, own, knowsOwn }: Call
): ProtocolPayout[] {
  if (HIDES_RECEIVER.has(parsed.fragment.format())) {
    return [{ kind: "unread" }];
  }
  const { name } = parsed.fragment;
  const items = [...parsed.args];
  const leaves = parsed.fragment.inputs.flatMap((param, i) =>
    leavesOf(param, items[i])
  );
  const receivers = leaves.filter(
    (leaf) =>
      RECEIVER_NAMES.has(plainName(leaf.name)) &&
      (leaf.type === "address" || leaf.type.startsWith("bytes"))
  );
  const amounts = leaves
    .filter((leaf) => AMOUNT_NAMES.has(plainName(leaf.name)))
    .map((leaf) => BigInt(String(leaf.value)));
  const fillsOrders = leaves.some((leaf) => leaf.name === "makerReceiver");
  const outside = receivers
    .filter((leaf) => !(leaf.name === "pendleSwap" && isZero(leaf.value)))
    .filter(
      (leaf) =>
        leaf.name !== "limitRouter" ||
        (fillsOrders && lower(leaf.value) !== PENDLE_ORDERS)
    )
    .map(addressIn)
    .filter((address) => !own.has(address));
  const options = leaves.find((leaf) => leaf.name === "extraArgs");
  if (options && !EVM_EXTRA_ARGS_RE.test(lower(options.value))) {
    outside.push(lower(options.value));
  }
  const ends = swapEnds(name, leaves);
  const collects = collected(name, leaves, ends?.sold, amounts);
  const touches = touchedTokens(leaves);
  // pull() names nobody: it moves the tokens into the router.
  const isPull = name === "pull";
  // Stopping a stream names who was paid until now.
  if (name === "deleteFlow" || (outside.length === 0 && !isPull)) {
    return [ends ? { kind: "own", collects, touches } : { kind: "unclear" }];
  }
  if (!ends) {
    return [{ kind: "unclear" }];
  }
  // Someone else's position, such as a client's: not the organization's money.
  const owner = leaves.find((leaf) => OWNER_NAMES.has(plainName(leaf.name)));
  if (
    owner &&
    TAKES_FROM_OWNER.has(name) &&
    knowsOwn &&
    !own.has(lower(owner.value))
  ) {
    return [{ kind: "own" }];
  }
  // A message to another chain that carries no tokens.
  if (name === "ccipSend" && amounts.length === 0) {
    return [{ kind: "own" }];
  }
  // Counted by the daily native limit instead: no token is named or spent.
  if (
    parsed.fragment.payable &&
    leaves.every((leaf) => receivers.includes(leaf))
  ) {
    return [{ kind: "own" }];
  }

  const tokens = ends.sold ? [ends.sold] : tokensOf(name, leaves);
  if (tokens.length === 0) {
    if (NAMES_NO_TOKEN.has(name)) {
      tokens.push(NOT_A_STABLECOIN);
    } else if (DOLLAR_FUNCTIONS.has(name) && dollarContracts().has(contract)) {
      tokens.push(DOLLAR_TOKEN);
    } else {
      return [{ kind: "unclear" }];
    }
  }
  const sized = name === "mint" || name === "redeem";
  const shares = leaves.find((leaf) => sized && leaf.name === "shares");
  if (shares && tokens[0] === DOLLAR_TOKEN) {
    amounts.push(BigInt(String(shares.value)));
  }
  if (tokens.length > 1 && tokens.length === amounts.length) {
    const spent = tokens.flatMap((token, n): ProtocolPayout[] =>
      amounts[n] > BigInt(0)
        ? [{ kind: "outside", tokens: [token], amount: amounts[n] }]
        : []
    );
    if (spent.length > 0) {
      return spent;
    }
  }
  // Summed: one call can carry a list of amounts.
  const amount = amounts.reduce((a, b) => a + b, BigInt(0));
  const isParked = outside.every(
    (address) => address === ROUTER_ITSELF || address === contract
  );
  const left = isPull ? tokens[0] : ends.bought;
  return [
    {
      kind: "outside",
      tokens,
      // Zero means the size was given another way, such as Morpho's shares.
      amount: amount > BigInt(0) ? amount : null,
      parked: isParked ? left : undefined,
      collects: isParked ? collects : undefined,
      touches,
    },
  ];
}

/**
 * Tokens parked in the router are fine once a later call sends them on, unless
 * something in between could take them: another payment, or a token we do not
 * know, whose own code could sweep the router.
 */
function settleParked(
  payouts: ProtocolPayout[],
  trusted: ReadonlySet<string>
): ProtocolPayout[] {
  const parked = new Set<string>();
  const left: ProtocolPayout[] = [];
  for (const payout of payouts) {
    const isParking = payout.kind === "outside" && payout.parked !== undefined;
    if (payout.kind !== "own" && !isParking) {
      if (parked.size > 0) {
        return payouts;
      }
      left.push(payout);
      continue;
    }
    const { collects = [], touches = [] } = payout;
    const waiting = [...parked].filter((token) => !collects.includes(token));
    const isKnown = touches.length > 0 || payout.collects !== undefined;
    const isRisky = touches.some(
      (token) => !trusted.has(token) && waiting.some((other) => other !== token)
    );
    if (waiting.length > 0 && (!isKnown || isRisky)) {
      return payouts;
    }
    for (const token of collects) {
      parked.delete(token);
    }
    if (isParking && payout.parked) {
      parked.add(payout.parked);
    }
  }
  // The last entry tells an outer multicall that something ran in here.
  return parked.size > 0 ? payouts : [...left, { kind: "own" }];
}

/** The length of a multicall's list, which is its last argument. */
function countInner(fragment: ethers.FunctionFragment, data: string): number {
  // Nothing there: ethers cannot read the list either.
  const word = (at: number): number =>
    Number(`0x${data.slice(at, at + 64)}`) || 0;
  const start = 10;
  const offset = word(start + 64 * (fragment.inputs.length - 1));
  return word(start + 2 * offset);
}

const functions = new WeakMap<
  ethers.Interface,
  Map<string, ethers.FunctionFragment>
>();
/** By selector. Ethers' own lookup hashes every signature again each time. */
function functionsOf(
  iface: ethers.Interface
): Map<string, ethers.FunctionFragment> {
  let known = functions.get(iface);
  if (!known) {
    known = new Map();
    for (const fragment of iface.fragments) {
      if (fragment instanceof ethers.FunctionFragment) {
        known.set(fragment.selector, fragment);
      }
    }
    functions.set(iface, known);
  }
  return known;
}

/**
 * A normal call holds each byte once, but the entries of a list can point at
 * the same bytes, which takes seconds to read. Ethers allows that 1024 times.
 */
function decode(
  fragment: ethers.FunctionFragment,
  data: string
): ethers.Result {
  ethers.AbiCoder._setDefaultMaxInflation(1);
  try {
    const coder = ethers.AbiCoder.defaultAbiCoder();
    return coder.decode(fragment.inputs, `0x${data.slice(10)}`);
  } finally {
    ethers.AbiCoder._setDefaultMaxInflation(1024);
  }
}

function payoutOf(
  iface: ethers.Interface,
  data: string,
  call: Call,
  depth: number
): ProtocolPayout[] {
  const selector = lower(data.slice(0, 10));
  const fragment =
    functionsOf(extraInterface()).get(selector) ??
    functionsOf(iface).get(selector);
  if (!fragment) {
    return [{ kind: "unread" }];
  }
  const isMulticall = fragment.name === MULTICALL;
  if (isMulticall) {
    call.left.calls -= countInner(fragment, data);
  }
  if (call.left.calls < 0 || (isMulticall && depth >= MAX_DEPTH)) {
    return [{ kind: "unclear" }];
  }
  try {
    // Fails when the last padding is cut off; a contract runs that call.
    const args = decode(fragment, data);
    if (!isMulticall) {
      return knownPayout({ fragment, args }, call);
    }
    // Pendle wraps each inner call with a flag; the others list plain bytes.
    const inner = [...(args.at(-1) as Iterable<unknown>)].map((item) =>
      String(typeof item === "string" ? item : (item as unknown[])[1])
    );
    return settleParked(
      inner.flatMap((one) => payoutOf(iface, one, call, depth + 1)),
      call.trusted
    );
  } catch {
    return [{ kind: "unclear" }];
  }
}

function addressesIn(slugs: ReadonlySet<string>): string[] {
  return getRegisteredProtocols()
    .filter((protocol) => slugs.has(protocol.slug))
    .flatMap((protocol) => Object.values(protocol.contracts ?? {}))
    .filter((contract) => !contract.userSpecifiedAddress)
    .flatMap((contract) => Object.values(contract.addresses ?? {}))
    .map(lower);
}

const dollarContracts = (): Set<string> =>
  new Set(addressesIn(DOLLAR_PROTOCOLS));
const wrappedNativeTokens = (): string[] => addressesIn(new Set(["wrapped"]));

let extra: ethers.Interface | null = null;
function extraInterface(): ethers.Interface {
  extra ??= new ethers.Interface(EXTRA_ABI);
  return extra;
}

/** True for a fixed address of a listed protocol, on any chain. */
export function isProtocolContract(address: string | undefined): boolean {
  return address !== undefined && knownContracts().has(address.toLowerCase());
}

/**
 * The payouts of one call to a listed protocol contract, one per inner call of
 * a multicall. Payments settled at home are left out; "own" entries can
 * remain. `orgAddresses` are the organization's wallet and Safes.
 */
export function protocolPayouts(params: {
  contractAddress: string;
  data: string;
  orgAddresses: ReadonlySet<string>;
  trustedTokens: ReadonlySet<string>;
}): ProtocolPayout[] {
  const iface = interfaceOf(params.contractAddress.toLowerCase());
  if (!iface) {
    return [];
  }
  if (params.data.length > MAX_DATA_LENGTH) {
    return [{ kind: "large" }];
  }
  const own = new Set([...params.orgAddresses, ROUTER_CALLER]);
  const contract = params.contractAddress.toLowerCase();
  const knowsOwn = params.orgAddresses.size > 0;
  const call: Call = {
    contract,
    own,
    knowsOwn,
    trusted: new Set([...params.trustedTokens, ...wrappedNativeTokens()]),
    left: { calls: MAX_INNER_CALLS },
  };
  const payouts = payoutOf(iface, params.data, call, 0);
  return call.left.calls < 0 ? [{ kind: "large" }] : payouts;
}

export function isCalldata(data: string | undefined): data is string {
  return Boolean(data?.startsWith("0x") && data.length >= 10);
}

/** The call as it will be encoded, or why it cannot be. */
export function encodedCall(
  functionAbi: { name: string },
  args: readonly unknown[]
): { calldata?: string; encodeError?: string } {
  try {
    const iface = new ethers.Interface([functionAbi as ethers.JsonFragment]);
    return { calldata: iface.encodeFunctionData(functionAbi.name, [...args]) };
  } catch (error) {
    return {
      encodeError: formatContractError(error, undefined, "Reason").slice(
        0,
        300
      ),
    };
  }
}
