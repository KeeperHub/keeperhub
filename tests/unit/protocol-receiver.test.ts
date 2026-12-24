import { ethers } from "ethers";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const ORG_WALLET = "0x1111111111111111111111111111111111111111";
const ORG_SAFE = "0x2222222222222222222222222222222222222222";
const OUTSIDER = "0x9999999999999999999999999999999999999999";
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const DAI = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const ROUTER = "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45";
const AAVE_POOL = "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2";
const SUSDS = "0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD";
const POSITIONS = "0xC36442b4a4522E871399CD717aBDD847Ab11FE88";
const CCIP_ROUTER = "0x80226fc0Ee2b096224EeAc085Bb9a8cba1146f7D";
const ROUTER_ITSELF = "0x0000000000000000000000000000000000000002";
const AERODROME = "0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43";
const PENDLE = "0x888888888889758F76e7103c6CbF23ABbF58F946";
const MORPHO = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
const FRAX_MINTER = "0x7Bc6bad540453360F744666D625fec0ee1320cA3";
const SUPERFLUID = "0xcfA132E353cB4E398080B9700609bb008eceB125";
const UNLISTED = "0x3333333333333333333333333333333333333333";

// Mainnets list only stablecoins, like here (scripts/seed/supported-token-configs.ts).
// Tokens and Safes are both read with select().from(table).where().
vi.mock("@/lib/db/schema", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/schema")>()),
}));
const loadSafes = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", async () => {
  const { safeWallets } = await import("@/lib/db/schema");
  return {
    db: {
      select: () => ({
        from: (table: unknown) => ({
          where: () =>
            Promise.resolve(
              table === safeWallets
                ? loadSafes()
                : [
                    {
                      tokenAddress: USDC.toLowerCase(),
                      decimals: 6,
                      symbol: "USDC",
                      isStablecoin: true,
                    },
                  ]
            ),
        }),
      }),
    },
  };
});
const loadWallet = vi.hoisted(() => vi.fn());
vi.mock("@/lib/web3/wallet-helpers", () => ({
  getOrganizationWalletAddress: loadWallet,
}));
const logSecurityEvent = vi.hoisted(() => vi.fn());
vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logSecurityEvent,
}));

import { encodedCall } from "@/lib/execute/protocol-receiver";
import {
  checkStablecoinContractCall,
  checkStablecoinContractCallBatch,
} from "@/lib/execute/stablecoin-cap";
import { getRegisteredProtocols } from "@/lib/protocol-registry";

const SWAP =
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256)";
const SUPPLY =
  "function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)";
const MINT =
  "function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline) params) payable";
const dollars = (count: number): bigint => BigInt(count) * BigInt(1_000_000);

function encode(signature: string, args: unknown[]): string {
  const iface = new ethers.Interface([signature]);
  const [fragment] = iface.fragments as ethers.FunctionFragment[];
  return iface.encodeFunctionData(fragment, args);
}

function swap(recipient: string, amount: bigint, tokenIn = USDC): string {
  return encode(SWAP, [[tokenIn, WETH, 500, recipient, amount, 0, 0]]);
}

function multicall(calls: string[]): string {
  return encode("function multicall(bytes[] data) payable", [calls]);
}

function v2Swap(to: string, amount: bigint): string {
  return encode(
    "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to) payable",
    [amount, 0, [USDC, UNLISTED], to]
  );
}

function aerodromeSwap(to: string, amount: bigint): string {
  return encode(
    "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, (address from, address to, bool stable, address factory)[] routes, address to, uint256 deadline)",
    [amount, 0, [[USDC, UNLISTED, false, UNLISTED]], to, 9_999_999_999]
  );
}

function ccipSend(
  tokens: [string, bigint][],
  receiver = OUTSIDER,
  extraArgs = "0x"
): string {
  return encode(
    "function ccipSend(uint64 destinationChainSelector, (bytes receiver, bytes data, (address token, uint256 amount)[] tokenAmounts, address feeToken, bytes extraArgs) message) payable",
    [
      1,
      [
        ethers.zeroPadValue(receiver, 32),
        "0x",
        tokens,
        ethers.ZeroAddress,
        extraArgs,
      ],
    ]
  );
}

const EXACT_INPUT =
  "function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) params) payable";
const EXACT_OUTPUT =
  "function exactOutput((bytes path, address recipient, uint256 amountOut, uint256 amountInMaximum) params) payable";
const path = (...tokens: string[]): string =>
  ethers.solidityPacked(
    tokens.flatMap((_, i) => (i ? ["uint24", "address"] : ["address"])),
    tokens.flatMap((token, i) => (i ? [500, token] : [token]))
  );
const sweep = (token: string, to: string): string =>
  encode(
    "function sweepToken(address token, uint256 amountMinimum, address recipient) payable",
    [token, 0, to]
  );
const unwrap = (to: string): string =>
  encode(
    "function unwrapWETH9(uint256 amountMinimum, address recipient) payable",
    [0, to]
  );
const ROUTES =
  "(address from, address to, bool stable, address factory)[] routes";
const ROUTE = [[USDC, WETH, false, UNLISTED]];
const VIA =
  "address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData";
const pendleMint = (receiver: string, via: string = ethers.ZeroAddress) =>
  encode(
    `function mintSyFromToken(address receiver, address SY, uint256 minSyOut, (address tokenIn, uint256 netTokenIn, address tokenMintSy, ${VIA}) input) payable`,
    [
      receiver,
      UNLISTED,
      0,
      [USDC, dollars(5000), USDC, via, [0, ethers.ZeroAddress, "0x", false]],
    ]
  );
const FILL = [
  [1, 1, 1, 0, USDC, UNLISTED, OUTSIDER, OUTSIDER, 1, 1, 1, "0x"],
  "0x",
  1,
];
const pendleSwap = (limitRouter: string, fills: unknown[]) => {
  const orders =
    "((uint256 salt, uint256 expiry, uint256 nonce, uint8 orderType, address token, address YT, address maker, address receiver, uint256 makingAmount, uint256 lnImpliedRate, uint256 failSafeRate, bytes permit) order, bytes signature, uint256 makingAmount)[]";
  return encode(
    `function swapExactTokenForPt(address receiver, address market, uint256 minPtOut, (uint256 guessMin, uint256 guessMax, uint256 guessOffchain, uint256 maxIteration, uint256 eps) guess, (address tokenIn, uint256 netTokenIn, address tokenMintSy, ${VIA}) input, (address limitRouter, uint256 epsSkipMarket, ${orders} normalFills, ${orders} flashFills, bytes optData) limit) payable`,
    [
      ORG_WALLET,
      UNLISTED,
      0,
      [0, 1, 0, 1, 1],
      [
        USDC,
        dollars(5000),
        USDC,
        ethers.ZeroAddress,
        [0, ethers.ZeroAddress, "0x", false],
      ],
      [limitRouter, 0, fills, [], "0x"],
    ]
  );
};
const pull = encode("function pull(address token, uint256 value) payable", [
  USDC,
  dollars(5000),
]);
const permit = (token: string): string =>
  encode(
    "function selfPermit(address token, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s) payable",
    [token, dollars(5000), 1, 27, ethers.id("r"), ethers.id("s")]
  );
const morphoWithdraw = (onBehalf: string, receiver: string): string =>
  encode(
    "function withdraw((address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, uint256 assets, uint256 shares, address onBehalf, address receiver)",
    [[USDC, WETH, UNLISTED, UNLISTED, 1], dollars(5000), 0, onBehalf, receiver]
  );
const position = (weth: bigint, usdc: bigint): string =>
  encode(MINT, [
    [USDC, WETH, 500, 0, 0, usdc, weth, 0, 0, OUTSIDER, 9_999_999_999],
  ]);
const collectFees = (to: string): string =>
  encode(
    "function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max) params) payable",
    [[1, to, 1, 1]]
  );

function check(
  contractAddress: string,
  calldata: string | undefined,
  chainId = 1
) {
  return checkStablecoinContractCall({
    organizationId: "org_1",
    chainId,
    contractAddress,
    // What the caller's ABI claims; only the calldata may matter.
    functionName: "harmless",
    inputTypes: [],
    args: [],
    calldata,
    context: "test",
  });
}

describe("paying outsiders through a listed protocol", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loadWallet.mockResolvedValue(ORG_WALLET);
    loadSafes.mockResolvedValue([{ safeAddress: ORG_SAFE }]);
  });

  it.each([
    ["a swap", ROUTER, swap(OUTSIDER, dollars(1_000_000))],
    [
      "a deposit for someone else",
      AAVE_POOL,
      encode(SUPPLY, [USDC, dollars(5000), OUTSIDER, 0]),
    ],
    [
      "a withdrawal of everything",
      AAVE_POOL,
      encode("function withdraw(address asset, uint256 amount, address to)", [
        USDC,
        ethers.MaxUint256,
        OUTSIDER,
      ]),
    ],
    [
      "a vault deposit, whose token is not named",
      SUSDS,
      encode("function deposit(uint256 assets, address receiver)", [
        ethers.parseEther("5000"),
        OUTSIDER,
      ]),
    ],
    [
      "a vault payout sized in shares",
      SUSDS,
      encode(
        "function redeem(uint256 shares, address receiver, address owner)",
        [ethers.parseEther("5000"), OUTSIDER, ORG_WALLET]
      ),
    ],
    ["an Aerodrome swap", AERODROME, aerodromeSwap(OUTSIDER, dollars(5000))],
    [
      "tokens pulled into the router, where anyone can take them",
      ROUTER,
      encode("function pull(address token, uint256 value) payable", [
        USDC,
        dollars(5000),
      ]),
    ],
    [
      "a swap that leaves the result in the router",
      ROUTER,
      swap(ROUTER_ITSELF, dollars(5000)),
    ],
    [
      "a V2 swap to the router's own address",
      ROUTER,
      v2Swap(ROUTER, dollars(5000)),
    ],
    [
      "a swap parked in the router when another token is sent on",
      ROUTER,
      multicall([
        swap(ROUTER_ITSELF, dollars(5000)),
        encode("function sweepToken(address token, uint256 amountMinimum)", [
          USDC,
          0,
        ]),
      ]),
    ],
    [
      "a swap parked in the router and unwrapped to someone else",
      ROUTER,
      multicall([
        swap(ROUTER_ITSELF, dollars(5000)),
        encode(
          "function unwrapWETH9(uint256 amountMinimum, address recipient)",
          [0, OUTSIDER]
        ),
      ]),
    ],
    [
      "a Pendle multicall to someone else",
      PENDLE,
      encode(
        "function multicall((bool allowFailure, bytes callData)[] calls)",
        [
          [
            [
              false,
              encode(
                "function mintPyFromSy(address receiver, address YT, uint256 netSyIn, uint256 minPyOut)",
                [OUTSIDER, UNLISTED, 1, 0]
              ),
            ],
          ],
        ]
      ),
    ],
    [
      "a path swap our ABI leaves out",
      ROUTER,
      encode(
        "function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) params) payable",
        [
          [
            ethers.solidityPacked(
              ["address", "uint24", "address"],
              [USDC, 500, WETH]
            ),
            OUTSIDER,
            dollars(5000),
            0,
          ],
        ]
      ),
    ],
    [
      "a new liquidity position for someone else",
      POSITIONS,
      encode(MINT, [
        [
          USDC,
          WETH,
          500,
          0,
          0,
          dollars(5000),
          1,
          0,
          0,
          OUTSIDER,
          9_999_999_999,
        ],
      ]),
    ],
    [
      "one payment split over a list of amounts",
      CCIP_ROUTER,
      ccipSend(Array.from({ length: 5 }, () => [USDC, dollars(90)])),
    ],
    [
      "a stablecoin supply for someone else, sized in shares",
      MORPHO,
      encode(
        "function supply((address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, uint256 assets, uint256 shares, address onBehalf, bytes data)",
        [[USDC, WETH, UNLISTED, UNLISTED, 1], 0, dollars(5000), OUTSIDER, "0x"]
      ),
    ],
    [
      "a multicall",
      ROUTER,
      encode("function multicall(bytes[] data) payable", [
        [swap(ORG_WALLET, dollars(1)), swap(OUTSIDER, dollars(5000))],
      ]),
    ],
    [
      "one payment split over a multicall",
      ROUTER,
      encode("function multicall(bytes[] data) payable", [
        Array.from({ length: 5 }, () => swap(OUTSIDER, dollars(90))),
      ]),
    ],
    [
      "a path with junk after the last token",
      ROUTER,
      encode(EXACT_OUTPUT, [
        [path(WETH, USDC) + UNLISTED.slice(2), OUTSIDER, 1, dollars(5000)],
      ]),
    ],
    [
      "a path read backwards, as exactOutput does",
      ROUTER,
      encode(EXACT_OUTPUT, [[path(WETH, USDC), OUTSIDER, 1, dollars(5000)]]),
    ],
    [
      "junk in the path that names another token to collect",
      ROUTER,
      multicall([
        encode(EXACT_INPUT, [
          [
            path(USDC, WETH) + UNLISTED.slice(2),
            ROUTER_ITSELF,
            dollars(5000),
            0,
          ],
        ]),
        sweep(UNLISTED, ORG_WALLET),
      ]),
    ],
    [
      "parked tokens swept to someone else before the wallet collects",
      ROUTER,
      multicall([
        swap(ROUTER_ITSELF, dollars(5000)),
        sweep(WETH, OUTSIDER),
        unwrap(ORG_WALLET),
      ]),
    ],
    [
      "parked tokens swapped to someone else before the wallet collects",
      ROUTER,
      multicall([
        swap(ROUTER_ITSELF, dollars(5000)),
        swap(OUTSIDER, BigInt(0), WETH),
        unwrap(ORG_WALLET),
      ]),
    ],
    [
      "parked tokens swapped into another that stays in the router",
      ROUTER,
      multicall([
        swap(ROUTER_ITSELF, dollars(5000)),
        encode(EXACT_INPUT, [[path(WETH, UNLISTED), ROUTER_ITSELF, 0, 0]]),
        unwrap(ORG_WALLET),
      ]),
    ],
    [
      "parked tokens next to a call we cannot read",
      ROUTER,
      multicall([
        swap(ROUTER_ITSELF, dollars(5000)),
        encode("function mystery(address a)", [OUTSIDER]),
        unwrap(ORG_WALLET),
      ]),
    ],
    [
      "tokens collected before they are parked",
      ROUTER,
      multicall([unwrap(ORG_WALLET), swap(ROUTER_ITSELF, dollars(5000))]),
    ],
    [
      "a swap to the zero address",
      ROUTER,
      swap(ethers.ZeroAddress, dollars(5000)),
    ],
    [
      "fees collected to the position manager itself",
      POSITIONS,
      multicall([collectFees(ethers.ZeroAddress), unwrap(ORG_WALLET)]),
    ],
    [
      "a multicall nested too deep to read",
      ROUTER,
      [1, 2, 3, 4].reduce(
        (call) => multicall([call]),
        swap(ORG_WALLET, dollars(1))
      ),
    ],
    [
      "tokens sent to another chain with options we cannot read",
      CCIP_ROUTER,
      ccipSend([[USDC, dollars(5000)]], ORG_WALLET, "0x1f3b3aba00"),
    ],
    [
      "an Aerodrome swap to ETH",
      AERODROME,
      encode(
        `function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, ${ROUTES}, address to, uint256 deadline)`,
        [dollars(5000), 0, ROUTE, OUTSIDER, 1]
      ),
    ],
    ["a Pendle mint", PENDLE, pendleMint(OUTSIDER)],
    [
      "a Pendle mint through a contract the caller picks",
      PENDLE,
      pendleMint(ORG_WALLET, OUTSIDER),
    ],
    [
      "an address that is not one",
      ROUTER,
      swap(OUTSIDER, dollars(5000)).replace(
        `${"0".repeat(24)}${OUTSIDER.slice(2)}`,
        `${"f".repeat(24)}${OUTSIDER.slice(2)}`
      ),
    ],
    [
      "Pendle orders filled through a contract the caller picks",
      PENDLE,
      pendleSwap(OUTSIDER, [FILL]),
    ],
    [
      "a swap of the rest that a price limit can stop early",
      ROUTER,
      multicall([
        swap(ROUTER_ITSELF, dollars(5000)),
        encode(SWAP, [[WETH, USDC, 500, ORG_WALLET, 0, 0, 1]]),
      ]),
    ],
    [
      "an unknown token bought while tokens are parked",
      ROUTER,
      multicall([
        swap(ROUTER_ITSELF, dollars(5000)),
        encode(SWAP, [[WETH, UNLISTED, 500, ROUTER_ITSELF, 1, 0, 0]]),
        sweep(UNLISTED, ORG_WALLET),
        unwrap(ORG_WALLET),
      ]),
    ],
    [
      "an unknown token bought for the wallet while tokens are parked",
      ROUTER,
      multicall([
        swap(ROUTER_ITSELF, dollars(5000)),
        encode(SWAP, [[WETH, UNLISTED, 500, ORG_WALLET, 1, 0, 0]]),
        unwrap(ORG_WALLET),
      ]),
    ],
    [
      "an unknown token hidden in an inner multicall while tokens are parked",
      ROUTER,
      multicall([
        swap(ROUTER_ITSELF, dollars(5000)),
        multicall([swap(ORG_WALLET, BigInt(1), UNLISTED)]),
        unwrap(ORG_WALLET),
      ]),
    ],
    [
      "an unknown token sold first and again while tokens are parked",
      ROUTER,
      multicall([
        encode(SWAP, [[UNLISTED, USDC, 500, ROUTER_ITSELF, 1, 0, 0]]),
        swap(ROUTER_ITSELF, dollars(5000)),
        encode(SWAP, [[UNLISTED, USDC, 500, ROUTER_ITSELF, 1, 0, 0]]),
        sweep(USDC, ORG_WALLET),
        unwrap(ORG_WALLET),
      ]),
    ],
    [
      "an unknown token bought twice, with other tokens parked in between",
      ROUTER,
      multicall([
        encode(SWAP, [[USDC, UNLISTED, 500, ROUTER_ITSELF, 1, 0, 0]]),
        swap(ROUTER_ITSELF, dollars(5000)),
        encode(SWAP, [[USDC, UNLISTED, 500, ROUTER_ITSELF, 1, 0, 0]]),
        unwrap(ORG_WALLET),
        sweep(UNLISTED, ORG_WALLET),
      ]),
    ],
    [
      "an unknown token in the middle of a path while tokens are parked",
      ROUTER,
      multicall([
        swap(ROUTER_ITSELF, dollars(5000)),
        encode(EXACT_INPUT, [
          [path(USDC, UNLISTED, WETH), ROUTER_ITSELF, 1, 0],
        ]),
        unwrap(ORG_WALLET),
      ]),
    ],
    [
      "a swap to Pendle's order contract",
      ROUTER,
      swap("0x000000000000c9B3E2C3Ec88B1B4c0cD853f4321", dollars(5000)),
    ],
    [
      "an unknown token called while tokens are parked",
      ROUTER,
      multicall([pull, permit(UNLISTED), sweep(USDC, ORG_WALLET)]),
    ],
    [
      "an unknown token swept while tokens are parked",
      ROUTER,
      multicall([pull, sweep(UNLISTED, ORG_WALLET), sweep(USDC, ORG_WALLET)]),
    ],
    [
      "an unknown token sold while tokens are parked",
      ROUTER,
      multicall([
        pull,
        swap(ORG_WALLET, BigInt(1), UNLISTED),
        sweep(USDC, ORG_WALLET),
      ]),
    ],
    [
      "a withdrawal of its own position to someone else",
      MORPHO,
      morphoWithdraw(ORG_WALLET, OUTSIDER),
    ],
    [
      "a position for someone else with too much of the stablecoin",
      POSITIONS,
      position(BigInt(1), dollars(5000)),
    ],
  ])("refuses %s", async (_name, contract, calldata) => {
    expect(await check(contract, calldata)).toMatchObject({
      kind: "denied",
      error: expect.stringMatching(
        /outside your organization|waiting in the router/
      ),
    });
    expect(logSecurityEvent).toHaveBeenCalledWith(
      "protocol_payout_refused",
      expect.objectContaining({ organizationId: "org_1" })
    );
  });

  it.each([
    ["a swap to the wallet", ROUTER, swap(ORG_WALLET, dollars(1_000_000))],
    ["a swap to a Safe", ROUTER, swap(ORG_SAFE, dollars(1_000_000))],
    [
      "a swap the router pays to its caller",
      ROUTER,
      swap("0x0000000000000000000000000000000000000001", dollars(5000)),
    ],
    [
      "a deposit for itself",
      AAVE_POOL,
      encode(SUPPLY, [USDC, dollars(5000), ORG_WALLET, 0]),
    ],
    ["a small payment", ROUTER, swap(OUTSIDER, dollars(50))],
    [
      "a small vault payout",
      SUSDS,
      encode(
        "function withdraw(uint256 assets, address receiver, address owner)",
        [ethers.parseEther("50"), OUTSIDER, ORG_WALLET]
      ),
    ],
    [
      "a small vault payout sized in shares",
      SUSDS,
      encode(
        "function redeem(uint256 shares, address receiver, address owner)",
        [ethers.parseEther("50"), OUTSIDER, ORG_WALLET]
      ),
    ],
    [
      "an Aerodrome swap to the wallet",
      AERODROME,
      aerodromeSwap(ORG_WALLET, dollars(5000)),
    ],
    [
      "a V2 swap to the wallet, into a token we do not list",
      ROUTER,
      v2Swap(ORG_WALLET, dollars(5000)),
    ],
    [
      "a swap to ETH for itself, through the router",
      ROUTER,
      multicall([
        swap(ROUTER_ITSELF, dollars(5000)),
        encode(
          "function unwrapWETH9(uint256 amountMinimum, address recipient)",
          [0, ORG_WALLET]
        ),
      ]),
    ],
    ["a cross-chain message without tokens", CCIP_ROUTER, ccipSend([])],
    [
      "an Aave liquidation, which names the borrower",
      AAVE_POOL,
      encode(
        "function liquidationCall(address collateralAsset, address debtAsset, address user, uint256 debtToCover, bool receiveAToken)",
        [WETH, USDC, OUTSIDER, dollars(5000), false]
      ),
    ],
    [
      "WETH collateral for someone else in a USDC market",
      MORPHO,
      encode(
        "function supplyCollateral((address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, uint256 assets, address onBehalf, bytes data)",
        [
          [USDC, WETH, UNLISTED, UNLISTED, 1],
          ethers.parseEther("1"),
          OUTSIDER,
          "0x",
        ]
      ),
    ],
    [
      "a new liquidity position for itself, in tokens we do not list",
      POSITIONS,
      encode(MINT, [
        [UNLISTED, OUTSIDER, 500, 0, 0, 1, 1, 0, 0, ORG_WALLET, 9_999_999_999],
      ]),
    ],
    [
      "another token, which has no limit",
      ROUTER,
      swap(OUTSIDER, ethers.parseEther("10"), WETH),
    ],
    [
      "a contract that is not a listed protocol",
      UNLISTED,
      swap(OUTSIDER, dollars(1_000_000)),
    ],
    [
      "a swap in two steps through the router",
      ROUTER,
      multicall([
        swap(ROUTER_ITSELF, dollars(5000)),
        encode(EXACT_INPUT, [[path(WETH, UNLISTED), ORG_WALLET, 0, 0]]),
      ]),
    ],
    [
      "a permit and a swap in one multicall",
      ROUTER,
      multicall([
        encode(
          "function selfPermit(address token, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s) payable",
          [USDC, dollars(5000), 1, 27, ethers.id("r"), ethers.id("s")]
        ),
        swap(ROUTER_ITSELF, dollars(5000)),
        unwrap(ORG_WALLET),
      ]),
    ],
    [
      "tokens pulled in and swapped for the wallet",
      ROUTER,
      multicall([
        encode("function pull(address token, uint256 value) payable", [
          USDC,
          dollars(5000),
        ]),
        swap(ORG_WALLET, BigInt(0)),
      ]),
    ],
    [
      "fees collected to the wallet",
      POSITIONS,
      multicall([collectFees(ORG_WALLET)]),
    ],
    [
      "tokens sent to the wallet on another EVM chain",
      CCIP_ROUTER,
      ccipSend([[USDC, dollars(5000)]], ORG_WALLET, "0x97a657c900"),
    ],
    [
      "an Aerodrome swap from ETH",
      AERODROME,
      encode(
        `function swapExactETHForTokens(uint256 amountOutMin, ${ROUTES}, address to, uint256 deadline) payable`,
        [0, ROUTE, ORG_WALLET, 1]
      ),
    ],
    ["a Pendle mint for itself", PENDLE, pendleMint(ORG_WALLET)],
    [
      "ETH staked for someone else, which the native limit counts",
      FRAX_MINTER,
      encode("function submitAndDeposit(address recipient) payable", [
        OUTSIDER,
      ]),
    ],
    [
      "ending a payment stream to someone else",
      SUPERFLUID,
      encode(
        "function deleteFlow(address token, address sender, address receiver, bytes userData)",
        [USDC, ORG_WALLET, OUTSIDER, "0x"]
      ),
    ],
    [
      "Pendle orders filled through Pendle's own contract",
      PENDLE,
      pendleSwap("0x000000000000c9B3E2C3Ec88B1B4c0cD853f4321", [FILL]),
    ],
    ["a Pendle swap without orders", PENDLE, pendleSwap(OUTSIDER, [])],
    [
      "a withdrawal of a client's position to the client",
      MORPHO,
      morphoWithdraw(OUTSIDER, OUTSIDER),
    ],
    [
      "borrowing for a client who allowed it",
      AAVE_POOL,
      encode(
        "function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf)",
        [USDC, dollars(5000), 2, 0, OUTSIDER]
      ),
    ],
    [
      "a small position for someone else, next to another token",
      POSITIONS,
      position(ethers.parseEther("1"), dollars(50)),
    ],
    [
      "a small swap to ETH for someone else",
      ROUTER,
      multicall([swap(ROUTER_ITSELF, dollars(50)), unwrap(OUTSIDER)]),
    ],
    [
      "two listed tokens sold for ETH in one multicall",
      ROUTER,
      multicall([
        swap(ROUTER_ITSELF, dollars(5000)),
        encode(SWAP, [[DAI, WETH, 500, ROUTER_ITSELF, 1, 0, 0]]),
        unwrap(ORG_WALLET),
      ]),
    ],
    [
      "its own swap to ETH followed by a small payment",
      ROUTER,
      multicall([
        swap(ROUTER_ITSELF, dollars(5000)),
        unwrap(ORG_WALLET),
        swap(OUTSIDER, dollars(20)),
      ]),
    ],
    [
      "a swap split over two pools, into a token we do not list",
      ROUTER,
      multicall([
        encode(SWAP, [
          [USDC, UNLISTED, 500, ROUTER_ITSELF, dollars(5000), 0, 0],
        ]),
        encode(SWAP, [
          [USDC, UNLISTED, 3000, ROUTER_ITSELF, dollars(5000), 0, 0],
        ]),
        sweep(UNLISTED, ORG_WALLET),
      ]),
    ],
    [
      "a split swap into a token we do not list, partly through WETH",
      ROUTER,
      multicall([
        encode(SWAP, [
          [USDC, UNLISTED, 500, ROUTER_ITSELF, dollars(5000), 0, 0],
        ]),
        encode(EXACT_INPUT, [
          [path(USDC, WETH, UNLISTED), ROUTER_ITSELF, dollars(5000), 0],
        ]),
        sweep(UNLISTED, ORG_WALLET),
      ]),
    ],
    [
      "a swap split over two pools, to ETH, with the rest refunded",
      ROUTER,
      multicall([
        swap(ROUTER_ITSELF, dollars(5000)),
        swap(ROUTER_ITSELF, dollars(5000)),
        encode("function refundETH() payable", []),
        unwrap(ORG_WALLET),
      ]),
    ],
  ])("allows %s", async (_name, contract, calldata) => {
    expect(await check(contract, calldata)).toEqual({ kind: "allowed" });
  });

  it.each([ROUTER.slice(2), ethers.getIcapAddress(ROUTER)])(
    "knows the protocol when its address is written as %s",
    async (address) => {
      expect(await check(address, swap(OUTSIDER, dollars(5000)))).toMatchObject(
        { kind: "denied" }
      );
    }
  );

  // The router runs these, although a strict decoder does not read them.
  it.each([
    [
      "a swap",
      encode(EXACT_INPUT, [[path(USDC, WETH), OUTSIDER, dollars(5000), 0]]),
      21,
    ],
    ["an inner multicall", multicall([swap(OUTSIDER, dollars(5000))]), 28],
    // Known from the protocol's own ABI, not from our extra list.
    ["a single swap", swap(OUTSIDER, dollars(5000)), 32],
  ])("refuses %s whose last zeros are cut off", async (_name, call, zeros) => {
    const cut = call.slice(0, -2 * zeros);
    expect(call.endsWith("00".repeat(zeros))).toBe(true);

    expect(await check(ROUTER, multicall([cut]))).toMatchObject({
      kind: "denied",
    });
  });

  it("refuses a multicall whose inner call sits before the list", async () => {
    const back = ethers.toBeHex(ethers.MaxUint256 - BigInt(31), 32).slice(2);
    const word = (value: number): string => ethers.toBeHex(value, 32).slice(2);
    const call = `${multicall([]).slice(0, 10)}${word(32)}${word(1)}${back}`;

    for (const data of [call, multicall([call])]) {
      expect(await check(ROUTER, data)).toMatchObject({ kind: "denied" });
    }
    expect(logSecurityEvent).toHaveBeenCalledTimes(2);
  });

  it("trusts the supported stablecoins and known tokens of the call's chain", async () => {
    const cbBTC = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf";
    const wrapped = "0x4200000000000000000000000000000000000006";
    const call = multicall([
      swap(ROUTER_ITSELF, dollars(5000)),
      encode(EXACT_INPUT, [[path(cbBTC, wrapped), ROUTER_ITSELF, 1, 0]]),
      swap(ROUTER_ITSELF, dollars(1)),
      unwrap(ORG_WALLET),
    ]);
    const baseRouter = "0x2626664c2603336E57B271c5C0b26F421741e481";

    // The mock lists USDC by its mainnet address, which Base's own list lacks.
    expect(await check(baseRouter, call, 8453)).toEqual({ kind: "allowed" });
  });

  it("allows CoW orders, whose receiver is hidden, and reports them", async () => {
    const orders: [string, string][] = [
      [
        "0x9008D19f58AAbD9eD0D60971565AA8510560ab41",
        encode("function setPreSignature(bytes orderUid, bool signed)", [
          `0x${"11".repeat(56)}`,
          true,
        ]),
      ],
      [
        "0xfdaFc9d1902f4e0b84f65F49f244b32b31013b74",
        encode("function create(bytes params, bool dispatch)", ["0x", true]),
      ],
    ];
    for (const [contract, call] of orders) {
      expect(await check(contract, call)).toEqual({ kind: "allowed" });
      expect(logSecurityEvent).toHaveBeenLastCalledWith(
        "protocol_call_unread",
        expect.objectContaining({ selector: call.slice(0, 10) })
      );
    }
    expect(logSecurityEvent).toHaveBeenCalledTimes(2);
  });

  it("knows wrapped native tokens on chains without a token list", async () => {
    const wrapped = getRegisteredProtocols().find((p) => p.slug === "wrapped");
    const native = Object.values(wrapped?.contracts ?? {})
      .flatMap((contract) => Object.entries(contract.addresses))
      .find(([chain]) => !["1", "10", "8453", "42161"].includes(chain));
    const token = native?.[1] ?? "";
    const call = multicall([
      swap(ROUTER_ITSELF, dollars(5000)),
      encode(EXACT_INPUT, [[path(USDC, token, WETH), ROUTER_ITSELF, 1, 0]]),
      unwrap(ORG_WALLET),
    ]);

    expect(token).toMatch(/^0x/);
    expect(await check(ROUTER, call)).toEqual({ kind: "allowed" });
  });

  it("allows exactly the limit", async () => {
    const limit = swap(OUTSIDER, dollars(100));
    expect(await check(ROUTER, limit)).toEqual({ kind: "allowed" });
    const above = swap(OUTSIDER, dollars(100) + BigInt(1));
    expect(await check(ROUTER, above)).toMatchObject({ kind: "denied" });
  });

  it("says so when an outsider is paid", async () => {
    expect(await check(ROUTER, swap(OUTSIDER, dollars(5000)))).toMatchObject({
      error: expect.stringContaining("more stablecoin than"),
    });
    expect(logSecurityEvent).toHaveBeenLastCalledWith(
      "protocol_payout_refused",
      expect.objectContaining({ reason: "over" })
    );

    const collect = collectFees(ethers.ZeroAddress);
    expect(await check(POSITIONS, collect)).toMatchObject({
      error: expect.stringContaining("cannot read which token"),
    });
  });

  it("says when only the waiting tokens exceed the limit", async () => {
    const call = multicall([
      pull,
      swap(ORG_WALLET, BigInt(1), UNLISTED),
      sweep(USDC, ORG_WALLET),
    ]);

    const withSmallPayment = multicall([
      swap(ROUTER_ITSELF, dollars(5000)),
      swap(OUTSIDER, dollars(1)),
      unwrap(ORG_WALLET),
    ]);

    for (const data of [call, withSmallPayment]) {
      expect(await check(ROUTER, data)).toMatchObject({
        error: expect.stringContaining("waiting in the router"),
      });
    }
  });

  it.each([
    ["wallet", loadWallet, ORG_WALLET],
    ["Safes", loadSafes, ORG_SAFE],
  ])(
    "does not take its own position for a client's when its %s fail to load",
    async (_name, load, owner) => {
      load.mockRejectedValue(new Error("database down"));

      expect(
        await check(MORPHO, morphoWithdraw(owner, OUTSIDER))
      ).toMatchObject({
        kind: "denied",
        error: expect.stringContaining("could not check"),
      });
    }
  );

  it("allows converting MKR to SKY for someone else, which is no stablecoin", async () => {
    const converter = getRegisteredProtocols()
      .flatMap((protocol) => Object.values(protocol.contracts))
      .find((contract) => contract.abi?.includes("mkrToSky"));
    const [address] = Object.values(converter?.addresses ?? {});
    const call = encode("function mkrToSky(address usr, uint256 mkrAmt)", [
      OUTSIDER,
      ethers.parseEther("5000"),
    ]);

    expect(await check(address, call)).toEqual({ kind: "allowed" });
  });

  // Written apart from our list, so a slip in one shows up here.
  it.each([
    [ROUTER, "exactInput((bytes,address,uint256,uint256))"],
    [ROUTER, "exactOutput((bytes,address,uint256,uint256))"],
    [ROUTER, "unwrapWETH9(uint256)"],
    [ROUTER, "unwrapWETH9(uint256,address)"],
    [ROUTER, "sweepToken(address,uint256)"],
    [ROUTER, "sweepToken(address,uint256,address)"],
    [ROUTER, "pull(address,uint256)"],
    [
      ROUTER,
      "swapExactTokensForTokens(uint256,uint256,address[],address,uint256)",
    ],
    [ROUTER, "swapTokensForExactTokens(uint256,uint256,address[],address)"],
    [
      ROUTER,
      "swapTokensForExactTokens(uint256,uint256,address[],address,uint256)",
    ],
    [
      AAVE_POOL,
      "supplyWithPermit(address,uint256,address,uint16,uint256,uint8,bytes32,bytes32)",
    ],
    [
      AAVE_POOL,
      "repayWithPermit(address,uint256,uint256,address,uint256,uint8,bytes32,bytes32)",
    ],
    [AAVE_POOL, "deposit(address,uint256,address,uint16)"],
    [
      AERODROME,
      "swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256,uint256,(address,address,bool,address)[],address,uint256)",
    ],
    [
      AERODROME,
      "swapExactTokensForETHSupportingFeeOnTransferTokens(uint256,uint256,(address,address,bool,address)[],address,uint256)",
    ],
    [
      AERODROME,
      "addLiquidityETH(address,bool,uint256,uint256,uint256,address,uint256)",
    ],
  ])("reads %s %s", async (contract, signature) => {
    await check(contract, ethers.id(signature).slice(0, 10) + "0".repeat(1280));
    expect(logSecurityEvent).not.toHaveBeenCalledWith(
      "protocol_call_unread",
      expect.anything()
    );
  });

  it("allows a function it has no ABI for, and reports it", async () => {
    const call = encode("function mystery(address a)", [OUTSIDER]);
    expect(await check(ROUTER, call)).toEqual({ kind: "allowed" });
    expect(logSecurityEvent).toHaveBeenCalledExactlyOnceWith(
      "protocol_call_unread",
      expect.objectContaining({ selector: call.slice(0, 10) })
    );
  });

  it("names the argument that cannot be encoded", () => {
    const abi = {
      type: "function",
      name: "setUserEMode",
      inputs: [{ name: "categoryId", type: "uint8" }],
    };
    expect(encodedCall(abi, ["999"]).encodeError).toMatch(
      /^Reason: value out-of-bounds .*categoryId.*999/
    );
    const long = encodedCall(abi, ["9".repeat(1000)]).encodeError;
    expect(long).toHaveLength(300);
    expect(encodedCall(abi, ["1"])).toEqual({
      calldata: encode("function setUserEMode(uint8 categoryId)", [1]),
    });
  });

  // Reading these took 17 seconds before there was a limit.
  it.each([
    ["one level", (inner: string): string => inner],
    ["nested", (inner: string): string => multicall([inner])],
  ])(
    "refuses a list whose entries share their bytes, %s",
    async (_name, wrap) => {
      const word = (value: number): string =>
        ethers.toBeHex(value, 32).slice(2);
      const shared = "00".repeat(30_720);
      const call = `${multicall([]).slice(0, 10)}${word(32)}${word(960)}${word(960 * 32).repeat(960)}${word(30_720)}${shared}`;
      const start = performance.now();

      expect(await check(ROUTER, wrap(call))).toMatchObject({ kind: "denied" });
      expect(performance.now() - start).toBeLessThan(3000);
    }
  );

  it("refuses a call larger than 64 KB", async () => {
    const call =
      encode("function refundETH() payable", []) + "00".repeat(64 * 1024);
    // Also when the addresses are unknown: trying again would not help.
    loadWallet.mockRejectedValue(new Error("no wallet"));
    expect(await check(ROUTER, call)).toMatchObject({
      error: expect.stringContaining("too large"),
    });
  });

  // Before the limits these took between 2 and 20 seconds.
  const list = (count: number, item = ""): string => {
    const word = (value: number): string => ethers.toBeHex(value, 32).slice(2);
    const body = item.padEnd(Math.ceil(item.length / 64) * 64, "0");
    return `${multicall([]).slice(0, 10)}${word(32)}${word(count)}${word(count * 32).repeat(count)}${word(item.length / 2)}${body}`;
  };
  it.each([
    ["1,000 empty calls", multicall(new Array(1000).fill("0x"))],
    ["2,000 entries that share one empty call", list(2000)],
    ["400 shared unknown calls", list(400, "deadbeef")],
    [
      "shared calls, nested",
      multicall([multicall(new Array(2).fill(list(400, "deadbeef")))]),
    ],
    ["two entries that share 2,000 empty calls", list(2, list(2000).slice(2))],
    [
      "a long path, shared and nested",
      list(2, list(2, swap(OUTSIDER, dollars(1)).slice(2)).slice(2)),
    ],
    [
      "an ordinary list of 200 swaps",
      multicall(new Array(200).fill(swap(ORG_WALLET, dollars(1)))),
    ],
  ])("reads %s quickly", async (_name, call) => {
    const start = performance.now();
    await check(ROUTER, call);
    expect(performance.now() - start).toBeLessThan(3000);
  });

  it("counts inner calls on every level together", async () => {
    const refund = encode("function refundETH() payable", []);
    const some = (count: number): string =>
      multicall(new Array(count).fill(refund));
    expect(await check(ROUTER, some(500))).toEqual({ kind: "allowed" });
    const withDeadline = encode(
      "function multicall(uint256 deadline, bytes[] data) payable",
      [1, new Array(501).fill(refund)]
    );
    for (const call of [
      some(501),
      withDeadline,
      multicall([some(250), some(250)]),
    ]) {
      expect(await check(ROUTER, call)).toMatchObject({
        error: expect.stringContaining("too large"),
      });
    }
  });

  it("refuses a call that holds the same bytes twice", async () => {
    const long = swap(ORG_WALLET, dollars(1)).slice(2);
    expect(await check(ROUTER, list(1, long))).toEqual({ kind: "allowed" });
    expect(await check(ROUTER, list(2, long))).toMatchObject({
      kind: "denied",
    });
  });

  it("stops reading as soon as there are too many calls", async () => {
    const refund = encode("function refundETH() payable", []);
    const many = multicall(new Array(300).fill(refund));
    const decoded = vi.spyOn(ethers.AbiCoder.prototype, "decode");
    await check(ROUTER, multicall(new Array(501).fill(refund)));
    expect(decoded).not.toHaveBeenCalled();
    // The outer list and the first inner one are read, the rest is not.
    await check(ROUTER, multicall([many, many, refund]));
    expect(decoded.mock.calls.length).toBeLessThan(310);
    decoded.mockRestore();
  });

  it("reads a function whatever the case of its selector", async () => {
    const call = swap(OUTSIDER, dollars(5000));
    const upper = `0x${call.slice(2).toUpperCase()}`;
    expect(await check(ROUTER, upper)).toMatchObject({ kind: "denied" });
  });

  it("leaves ethers' own limit as it was", async () => {
    await check(ROUTER, multicall(["0xdeadbeef"]));
    const shared = `0x${list(20, "11".repeat(640)).slice(10)}`;
    const coder = ethers.AbiCoder.defaultAbiCoder();
    expect(coder.decode(["bytes[]"], shared)[0]).toHaveLength(20);
  });

  it("reads an honest call of almost 64 KB", async () => {
    const hops = new Array(2700).fill(WETH);
    const call = encode(EXACT_INPUT, [[path(USDC, ...hops), ORG_WALLET, 1, 0]]);
    expect(call.length / 2).toBeGreaterThan(60 * 1024);
    expect(await check(ROUTER, call)).toEqual({ kind: "allowed" });
  });

  it("looks functions up without hashing the list again each time", async () => {
    await check(ROUTER, multicall(["0xdeadbeef"]));
    const hashed = vi.spyOn(
      ethers.FunctionFragment.prototype,
      "selector",
      "get"
    );
    await check(ROUTER, multicall(new Array(50).fill("0xdeadbeef")));
    expect(hashed.mock.calls.length).toBeLessThan(5);
    hashed.mockRestore();
  });

  it("allows honest calls nested as deep as we read", async () => {
    const swaps = new Array(100).fill(swap(ORG_WALLET, dollars(1)));
    const call = multicall([multicall([multicall(swaps)])]);
    expect(await check(ROUTER, call)).toEqual({ kind: "allowed" });
  });

  it("reports unread calls once, however many there are", async () => {
    const mystery = encode("function mystery(address a)", [OUTSIDER]);
    const call = multicall([mystery, mystery, mystery]);
    expect(await check(ROUTER, call)).toEqual({ kind: "allowed" });
    expect(logSecurityEvent).toHaveBeenCalledOnce();
  });

  it("says so when a call could not be encoded, and logs no payout", async () => {
    expect(await check(ROUTER, undefined)).toMatchObject({
      kind: "denied",
      error: expect.stringContaining("could not be encoded"),
    });
    expect(logSecurityEvent).not.toHaveBeenCalled();
  });

  it("allows every protocol write action that pays the organization", async () => {
    const receiver =
      /^_?(to|recipient|receiver|onBehalfOf|onBehalf|owner|usr|sender|from)_?$/;
    let calls = 0;
    const refused: string[] = [];
    // A different address in each field, so none passes by accident.
    const sample = (type: ethers.ParamType, inRoute = false): unknown => {
      if (type.baseType === "array" && type.arrayChildren) {
        return [sample(type.arrayChildren)];
      }
      if (type.components) {
        const isRoute = type.components.some((c) => c.name === "factory");
        return type.components.map((c) => sample(c, isRoute));
      }
      if (type.type === "address") {
        calls += 1;
        return !inRoute && receiver.test(type.name)
          ? ORG_WALLET
          : ethers.toBeHex(BigInt(OUTSIDER) + BigInt(calls), 20);
      }
      if (type.type === "bytes" && type.name === "receiver") {
        return ethers.zeroPadValue(ORG_WALLET, 32);
      }
      if (type.type.startsWith("bytes")) {
        return type.type === "bytes" ? "0x" : ethers.zeroPadBytes("0x01", 32);
      }
      return type.type === "bool" ? true : 100;
    };
    for (const protocol of getRegisteredProtocols()) {
      for (const action of protocol.actions) {
        const contract = protocol.contracts[action.contract];
        if (
          action.type !== "write" ||
          contract.userSpecifiedAddress ||
          !contract.abi
        ) {
          continue;
        }
        const iface = new ethers.Interface(contract.abi);
        const fragment = iface.fragments.find(
          (f): f is ethers.FunctionFragment =>
            f.type === "function" &&
            (f as ethers.FunctionFragment).name === action.function
        );
        if (!fragment) {
          continue;
        }
        const data = iface.encodeFunctionData(
          fragment,
          fragment.inputs.map((input) => sample(input))
        );
        const [address] = Object.values(contract.addresses);
        if ((await check(address, data)).kind !== "allowed") {
          refused.push(`${protocol.slug}/${action.slug}`);
        }
      }
    }
    expect(calls).toBeGreaterThan(50);
    expect(refused).toEqual([]);
  });

  it("applies to each call of a sequence", async () => {
    const call = (calldata: string) => ({
      contractAddress: ROUTER,
      functionName: "exactInputSingle",
      inputTypes: ["tuple"],
      args: [],
      calldata,
    });
    expect(
      await checkStablecoinContractCallBatch({
        organizationId: "org_1",
        chainId: 1,
        context: "test",
        calls: [
          call(swap(ORG_WALLET, dollars(5000))),
          call(swap(OUTSIDER, dollars(5000))),
        ],
      })
    ).toMatchObject({ kind: "denied", index: 1 });
  });
});
