import { describe, expect, it } from "vitest";
import {
  applyErrorClassHint,
  classifyExecutionError,
  isDefaultClassification,
  userOrSystemErrorClass,
} from "@/lib/errors/classify";
import { DEFAULT_SYSTEM_ERROR_CODE } from "@/lib/errors/error-codes";
import {
  ExecutionErrorType,
  isPlatformErrorType,
} from "@/lib/errors/execution-error-type";
import { statusForErrorType } from "@/lib/errors/execution-status";
import { ErrorCategory } from "@/lib/logging";

describe("isDefaultClassification", () => {
  it("is true for null, empty, or unmatched messages (the catch-all default)", () => {
    expect(isDefaultClassification(classifyExecutionError(null))).toBe(true);
    expect(isDefaultClassification(classifyExecutionError(""))).toBe(true);
    expect(
      isDefaultClassification(
        classifyExecutionError("something no rule matches")
      )
    ).toBe(true);
  });

  it("is false for a matched user rule", () => {
    expect(
      isDefaultClassification(
        classifyExecutionError("Unresolved template reference {{x}}")
      )
    ).toBe(false);
  });

  it("is false for a matched system rule", () => {
    expect(
      isDefaultClassification(classifyExecutionError("Execution timed out"))
    ).toBe(false);
  });
});

describe("classifyExecutionError", () => {
  describe("empty / null / unknown inputs default to system workflow_engine", () => {
    it.each([
      ["null", null],
      ["undefined", undefined],
      ["empty string", ""],
      ["whitespace only", "   \n\t  "],
      [
        "totally unmatched message",
        "something completely novel that no rule matches",
      ],
    ])("returns workflow_engine + system for %s", (_label, input) => {
      const r = classifyExecutionError(input);
      expect(r.errorCategory).toBe(ErrorCategory.WORKFLOW_ENGINE);
      expect(r.errorType).toBe("system");
    });
  });

  describe("user-config: template and variable failures", () => {
    it.each([
      "Unresolved template reference(s): {{@nodeId:Foo.bar}} (Reference left in render)",
      "Missing template variable(s) in URL: address",
      "HTTP request failed: Missing template variable(s) in URL: address",
      'Action node "abc123" has no action type configured',
    ])("classifies %s as configuration + user", (input) => {
      const r = classifyExecutionError(input);
      expect(r.errorCategory).toBe(ErrorCategory.CONFIGURATION);
      expect(r.errorType).toBe("user");
    });
  });

  describe("user-config: safe-fetch validation", () => {
    it.each([
      "safe-fetch: invalid URL",
      "safe-fetch: scheme file: not allowed",
      "blocked by SSRF policy",
      "URL is required",
    ])("classifies %s as validation + user", (input) => {
      const r = classifyExecutionError(input);
      expect(r.errorCategory).toBe(ErrorCategory.VALIDATION);
      expect(r.errorType).toBe("user");
    });
  });

  describe("user-config: refusals of what the author asked to send", () => {
    it.each([
      "Daily spending cap exceeded",
      "Daily spending cap exceeded: part of today's total is held by Send as Bundle steps",
      "Daily USDC limit exceeded: 90 USD used today, 20 USD requested, limit 100 USD",
    ])("%s: transaction + user", (message) => {
      const r = classifyExecutionError(message);
      expect(r.errorCategory).toBe(ErrorCategory.TRANSACTION);
      expect(r.errorType).toBe("user");
      expect(r.code).toBeNull();
    });

    it.each([
      "Invalid value amount: NaN",
      "Value amount must not be negative: -1",
    ])("%s: validation + user", (message) => {
      const r = classifyExecutionError(message);
      expect(r.errorCategory).toBe(ErrorCategory.VALIDATION);
      expect(r.errorType).toBe("user");
      expect(r.code).toBeNull();
    });

    it.each([
      "Code execution timed out after 60 seconds",
      "Code execution timed out after 1 second",
    ])("%s: validation + user", (message) => {
      const r = classifyExecutionError(message);
      expect(r.errorCategory).toBe(ErrorCategory.VALIDATION);
      expect(r.errorType).toBe("user");
    });
  });

  describe("user-config: workflow authoring mistakes", () => {
    it("Code execution failed: validation + user", () => {
      const r = classifyExecutionError(
        "Code execution failed: require is not defined"
      );
      expect(r.errorCategory).toBe(ErrorCategory.VALIDATION);
      expect(r.errorType).toBe("user");
    });

    it("Invalid contract address: validation + user", () => {
      const r = classifyExecutionError("Invalid contract address: ");
      expect(r.errorCategory).toBe(ErrorCategory.VALIDATION);
      expect(r.errorType).toBe("user");
    });

    it.each([
      "Failed to resolve Web3 Connection: web3Connection refers to unknown Safe 's1'",
      "Failed to resolve Web3 Connection: web3Connection Safe 's1' is on chain 8453, but this node runs on chain 1",
      "Failed to resolve Web3 Connection: web3Connection Safe 's1' is not deployed yet (status=pending)",
      "Failed to resolve Web3 Connection: web3Connection Safe 's1' has its Sender toggle off in Wallet settings. Turn it on, or pick another Web3 Connection.",
      "Failed to resolve Web3 Connection: Invalid web3Connection value 'x'",
    ])(
      "a picked sender the run cannot use: configuration + user: %s",
      (msg) => {
        const r = classifyExecutionError(msg);
        expect(r.errorCategory).toBe(ErrorCategory.CONFIGURATION);
        expect(r.errorType).toBe("user");
      }
    );

    it("a resolver fault stays system", () => {
      const r = classifyExecutionError(
        "Failed to resolve Web3 Connection: connection terminated"
      );
      expect(r.errorType).toBe("system");
    });

    it("Invalid function arguments: validation + user", () => {
      const r = classifyExecutionError(
        "Invalid function arguments: _fee.nativeFee: uint256 cannot be empty"
      );
      expect(r.errorCategory).toBe(ErrorCategory.VALIDATION);
      expect(r.errorType).toBe("user");
    });

    it("For Each: arraySource is required: configuration + user", () => {
      const r = classifyExecutionError(
        "For Each: arraySource is required. Configure a template reference to an array"
      );
      expect(r.errorCategory).toBe(ErrorCategory.CONFIGURATION);
      expect(r.errorType).toBe("user");
    });

    it("Condition references field: configuration + user", () => {
      const r = classifyExecutionError(
        'Condition references field "logs" but "logs" does not exist on the data'
      );
      expect(r.errorCategory).toBe(ErrorCategory.CONFIGURATION);
      expect(r.errorType).toBe("user");
    });

    it("No token selected: configuration + user", () => {
      const r = classifyExecutionError("No token selected to check");
      expect(r.errorCategory).toBe(ErrorCategory.CONFIGURATION);
      expect(r.errorType).toBe("user");
    });

    it("Contract call failed: transaction + user", () => {
      const r = classifyExecutionError(
        "Contract call failed: Error(This spell has already been scheduled)"
      );
      expect(r.errorCategory).toBe(ErrorCategory.TRANSACTION);
      expect(r.errorType).toBe("user");
    });

    it.each([
      "Token approval failed: execution reverted (unknown custom error)",
      "Token transfer failed: execution reverted",
      'Transaction failed: missing revert data (action="call", data=null)',
    ])("classifies %s as transaction + user", (input) => {
      const r = classifyExecutionError(input);
      expect(r.errorCategory).toBe(ErrorCategory.TRANSACTION);
      expect(r.errorType).toBe("user");
    });

    it("Invalid Ethereum address: validation + user", () => {
      const r = classifyExecutionError(
        "Invalid Ethereum address: 0x0B3d7DE83b842A78F6d4be3Ad0C66f8b86b79e06"
      );
      expect(r.errorCategory).toBe(ErrorCategory.VALIDATION);
      expect(r.errorType).toBe("user");
    });

    it.each([
      "Function 'name' not found in ABI",
      "Call at index 0: Function 'totalSupply' not found in ABI",
    ])("classifies %s as validation + user", (input) => {
      const r = classifyExecutionError(input);
      expect(r.errorCategory).toBe(ErrorCategory.VALIDATION);
      expect(r.errorType).toBe("user");
    });

    it.each([
      "Function 'balanceOf' is not in the ABI. Pick it again in Function, or check the ABI.",
      "Call 2: Function 'x' matches more than one function in the ABI. Pick the one you mean in Function.",
      'Contract Address is not a valid address: "0x12". Use a 0x address with 40 hex characters.',
      'Call 2: Contract Address has a bad checksum: "0xAb". Use the address exactly as published, or in all lower case.',
      "Contract Address is required. Enter the contract to call.",
      "Contract ABI is required. Enter Contract Address to fetch it, or tick Use manual ABI and paste it.",
      "Function is required. Pick one in Function.",
      "Call 1 has no network. Pick one for this call.",
      "Call 1 must be an object with its network, contract, ABI and function.",
      'Contract Addresses entry 2 is not a valid address: "0x12". Use a 0x address with 40 hex characters.',
      "Contract Addresses is empty. Check the node that produces it.",
      'Argument Sets entry 1: on must be true or false, got "no". Use true or false.',
      "Function Arguments has more than 64 KB of call data, the limit per call. Use smaller arguments.",
      "The calls hold more than 50,000 values, the limit per run. Use fewer entries or smaller arguments.",
      "The calls' data adds up to 10.1 MB; the limit is 10 MB per run. Use smaller arguments or fewer entries.",
      'Calls From must be "rows", "args-list" or "address-list", got "x".',
      "getReserves takes no arguments, so a list of argument sets has nothing to change between calls.",
      "pairU takes a tuple with unnamed members (p). Tuple values are given by member name, so Batch Read cannot fill this one.",
      "huge declares 1,001 parameters and tuple members; a list can call a function with up to 1,000.",
    ])("classifies Batch Read's check %s as validation + user", (input) => {
      const r = classifyExecutionError(input);
      expect(r.errorCategory).toBe(ErrorCategory.VALIDATION);
      expect(r.errorType).toBe("user");
    });

    it.each([
      "Too many calls (5001). Maximum is 5000.",
      "No calls to execute",
      "Failed to parse ABI: invalid fragment",
      "Call 2: Failed to parse ABI: invalid fragment",
      "Call 2: Invalid ABI JSON: Unexpected token",
      "Failed to encode call 1 (balanceOf): invalid address",
      "ABI must be a JSON array",
      "Call 3: ABI must be a JSON array",
      "Calls JSON is required in mixed mode",
      "Invalid Calls JSON: Unexpected end of JSON input",
      "Calls must be a JSON array of call objects",
      "Invalid Args List JSON: Unexpected token",
      "Args List must be a JSON array of arg arrays",
      "Args List entry at index 0 must be an array, got string",
    ])("classifies Batch Read's %s as validation + user", (input) => {
      const r = classifyExecutionError(input);
      expect(r.errorCategory).toBe(ErrorCategory.VALIDATION);
      expect(r.errorType).toBe("user");
    });

    it.each([
      'Multicall batch 1/1 failed: server response 502 (body="0x1 is not a valid address: x")',
      'Step "check is not a valid address: x" exceeded max retries',
      "Failed to initialize organization wallet: Function 'x' is not in the ABI",
      'Step "x takes a tuple with unnamed members" exceeded max retries',
      'Multicall batch 1/1 failed: server response 502 (body="f declares 9 parameters and tuple members")',
      "Failed to initialize organization wallet: takes no arguments, so a list of argument sets",
    ])(
      "does not relabel a platform message quoting Batch Read text: %s",
      (input) => {
        expect(
          isPlatformErrorType(classifyExecutionError(input).errorType)
        ).toBe(true);
      }
    );

    it("DATABASE_URL is not configured: configuration + user", () => {
      const r = classifyExecutionError(
        "DATABASE_URL is not configured. Please add it in Project Integrations."
      );
      expect(r.errorCategory).toBe(ErrorCategory.CONFIGURATION);
      expect(r.errorType).toBe("user");
    });

    it("Para session expired: configuration + user (more specific than generic wallet-init system rule)", () => {
      const r = classifyExecutionError(
        "Failed to initialize organization wallet: Para session expired. User must re-export from wallet settings."
      );
      expect(r.errorCategory).toBe(ErrorCategory.CONFIGURATION);
      expect(r.errorType).toBe("user");
    });
  });

  // Message shapes below are taken verbatim from production execution rows.
  // Before these rules existed they all fell through to the catch-all and
  // paged the System Error alert as if KeeperHub had failed.
  describe("user-config: wallet funding and on-chain outcomes", () => {
    it.each([
      "Insufficient USDC balance. Have: 0.5, Need: 1",
      "Insufficient ETH balance. Have: 0.05, Need: 0.051",
      "Insufficient USDT balance. Have: 0, Need: 25",
      "Insufficient SOL balance. Have: 0 lamports, Need: 5000 lamports (5000 fee)",
      "Transaction reverted: Execution reverted on chain (tx 0xbadab698fa3d746b7ba3ff6c87b6baf40271f4650be01f1118eb16)",
    ])("classifies %s as transaction + user", (input) => {
      const r = classifyExecutionError(input);
      expect(r.errorCategory).toBe(ErrorCategory.TRANSACTION);
      expect(r.errorType).toBe("user");
      expect(r.code).toBeNull();
    });

    it("Wallet has no token account for mint: configuration + user", () => {
      const r = classifyExecutionError(
        "Wallet has no token account for mint 4zMMC9srt5Ri5X14GAgXhaHii5GnPAEERYPJgZJDncDU"
      );
      expect(r.errorCategory).toBe(ErrorCategory.CONFIGURATION);
      expect(r.errorType).toBe("user");
    });

    it.each([
      'Refusing to sign "Mail". This step signs Snapshot votes only. Contact KeeperHub support to ask for another kind.',
      'Refusing to sign "Ma\u2028il". This step signs Snapshot votes only.',
      "This Snapshot vote does not match the supported format: check domain.",
      "typedData is not valid JSON: Unexpected token",
      "typedData must be an object with domain, types, primaryType, and message fields",
      "typedData payload exceeds 32768-byte limit (got 40000)",
    ])(
      "typed data that is not supported: validation + user (%s)",
      (message) => {
        const r = classifyExecutionError(message);
        expect(r.errorCategory).toBe(ErrorCategory.VALIDATION);
        expect(r.errorType).toBe("user");
      }
    );

    // The funding rules are start-anchored on purpose. An RPC exhaustion
    // message can quote a provider body that contains the same phrase, and
    // that must stay a KeeperHub-managed RPC fault rather than being
    // reattributed to the workflow author.
    it("keeps an RPC exhaustion message provider even when it quotes a balance error", () => {
      const r = classifyExecutionError(
        "RPC failed on both endpoints. Primary: Insufficient ETH balance. Have: 0.05, Need: 0.051. Fallback: timeout"
      );
      expect(r.errorCategory).toBe(ErrorCategory.NETWORK_RPC);
      expect(r.errorType).toBe("provider");
    });

    it("still defaults a genuinely unknown engine failure to system", () => {
      const r = classifyExecutionError(
        "Insufficient. balance without the expected shape"
      );
      expect(r.errorCategory).toBe(ErrorCategory.WORKFLOW_ENGINE);
      expect(r.errorType).toBe("system");
    });
  });

  describe("user-config: bad request/auth to an external endpoint (4xx)", () => {
    it.each([
      'HTTP 401: {"error":"unauthorized"}',
      "HTTP 404: Not Found",
      "HTTP 400: Bad Request",
      "HTTP request failed with status 403: Forbidden",
    ])("classifies %s as external_service + user", (input) => {
      const r = classifyExecutionError(input);
      expect(r.errorCategory).toBe(ErrorCategory.EXTERNAL_SERVICE);
      expect(r.errorType).toBe("user");
    });

    it.each(["URL is required", "HTTP request failed: URL is required"])(
      "keeps %s as validation + user (config fault, not transport)",
      (input) => {
        const r = classifyExecutionError(input);
        expect(r.errorCategory).toBe(ErrorCategory.VALIDATION);
        expect(r.errorType).toBe("user");
      }
    );

    it.each([
      "Failed to send webhook: fetch failed: getaddrinfo EAI_AGAIN events.pagerduty.com",
      "HTTP request failed: fetch failed: getaddrinfo ENOTFOUND api.example.com",
    ])(
      "keeps DNS-resolution failure %s as user (configured host does not resolve)",
      (input) => {
        const r = classifyExecutionError(input);
        expect(r.errorCategory).toBe(ErrorCategory.EXTERNAL_SERVICE);
        expect(r.errorType).toBe("user");
      }
    );
  });

  describe("external: third-party dependency failures", () => {
    it.each([
      "HTTP request failed: fetch failed: read ECONNRESET",
      "HTTP request failed: The operation was aborted",
      "Failed to send webhook: fetch failed: read ECONNRESET",
      "Failed to send webhook: socket hang up",
    ])("classifies transport failure %s as external", (input) => {
      const r = classifyExecutionError(input);
      expect(r.errorCategory).toBe(ErrorCategory.EXTERNAL_SERVICE);
      expect(r.errorType).toBe("external");
      expect(r.code).toBeNull();
    });

    it.each([
      "HTTP 500: Internal Server Error",
      "HTTP 502: Failed to send Discord message",
      "HTTP 503: Service Unavailable",
      "HTTP request failed with status 503: Service Unavailable",
    ])("classifies 5xx endpoint response %s as external", (input) => {
      const r = classifyExecutionError(input);
      expect(r.errorCategory).toBe(ErrorCategory.EXTERNAL_SERVICE);
      expect(r.errorType).toBe("external");
      expect(r.code).toBeNull();
    });
  });

  describe("user: a wallet that cannot pay, however it is wrapped", () => {
    it.each([
      "RPC failed on both endpoints. Primary: insufficient funds for intrinsic transaction cost. Fallback: insufficient funds for intrinsic transaction cost",
      "Token transfer failed: insufficient funds for gas * price + value",
      "insufficient funds for intrinsic transaction cost (transaction={}, code=INSUFFICIENT_FUNDS, version=6.13.4)",
    ])(
      "attributes an unfunded sender to the wallet, not the RPC: %s",
      (input) => {
        const r = classifyExecutionError(input);
        expect(r.errorCategory).toBe(ErrorCategory.TRANSACTION);
        expect(r.errorType).toBe("user");
        expect(r.code).toBeNull();
      }
    );

    it.each([
      'Contract call failed: RPC failed on both endpoints. Primary: insufficient funds for intrinsic transaction cost (transaction="[REDACTED-SIGNED-TX]", info={ "error": { "code": -32000, "message": "insufficient funds for gas * price + value: balance 1000, tx cost 2000, overshot 1000" } }, code=INSUFFICIENT_FUNDS). Fallback: insufficient funds for intrinsic transaction cost (transaction="[REDACTED-SIGNED-TX]", info={ "error": { "code": -32000, "message": "Insufficient funds for gas * price + value: have 1000 want 2000" } }, code=INSUFFICIENT_FUNDS)',
      'Contract call failed: Transaction send outcome could not be determined (RPC failed on both endpoints. Primary: insufficient funds for intrinsic transaction cost (transaction="[REDACTED-SIGNED-TX]", code=INSUFFICIENT_FUNDS). Fallback: insufficient funds for intrinsic transaction cost (transaction="[REDACTED-SIGNED-TX]", code=INSUFFICIENT_FUNDS))',
    ])(
      "settles a write the wallet could not pay for as a plain user error when the step declares no class: %s",
      (input) => {
        const r = applyErrorClassHint(classifyExecutionError(input), undefined);
        expect(r).toEqual({
          errorCategory: ErrorCategory.TRANSACTION,
          errorType: ExecutionErrorType.USER,
          code: null,
        });
        expect(isDefaultClassification(r)).toBe(false);
        expect(statusForErrorType(r.errorType)).toBe("error");
      }
    );

    it.each([
      '[SolanaChainAdapter] Simulation failed: {"InsufficientFundsForRent":{"account_index":1}}',
      "Solana RPC failed on both endpoints. Primary: Attempt to debit an account but found no record of a prior credit",
    ])(
      "attributes a Solana fee payer that cannot pay to the wallet: %s",
      (input) => {
        const r = classifyExecutionError(input);
        expect(r.errorCategory).toBe(ErrorCategory.TRANSACTION);
        expect(r.errorType).toBe("user");
        expect(r.code).toBeNull();
      }
    );

    it.each([
      "Safe deploy failed: the deployer wallet has no native balance to pay gas. Top up and retry.",
      "Safe deploy failed: Not enough gas to execute Safe transaction (Safe error GS010). Top up the wallet's native balance and retry.",
    ])(
      "attributes a Safe that cannot pay for its own deploy to the wallet: %s",
      (input) => {
        const r = classifyExecutionError(input);
        expect(r.errorCategory).toBe(ErrorCategory.TRANSACTION);
        expect(r.errorType).toBe("user");
        expect(r.code).toBeNull();
      }
    );

    it("still pages when an endpoint could not be reached at all", () => {
      const r = classifyExecutionError(
        "Solana RPC failed on both endpoints. Primary: request timeout. Fallback: request timeout"
      );
      expect(r.errorCategory).toBe(ErrorCategory.NETWORK_RPC);
      expect(r.errorType).toBe("provider");
      expect(r.code).toBe("N-0001");
    });
  });

  describe("a chain rejection quoted inside a failover exhaustion", () => {
    // The wrapper rules match the wrapper, not the body, so without a rule
    // above them a deterministic chain verdict would be read as an endpoint
    // outage and take N-0001's message and system_error status.
    it.each([
      "RPC failed on primary endpoint: nonce too low",
      "RPC failed on primary endpoint: replacement transaction underpriced",
      "RPC failed on primary endpoint: already known",
      "RPC failed on primary endpoint: intrinsic gas too low",
      "RPC failed on both endpoints. Primary: nonce too low. Fallback: nonce too low",
    ])("keeps %s off the network_rpc code", (input) => {
      const r = classifyExecutionError(input);
      expect(r.errorCategory).not.toBe(ErrorCategory.NETWORK_RPC);
      expect(r.code).not.toBe("N-0001");
      expect(isDefaultClassification(r)).toBe(true);
    });

    it("leaves an unwrapped chain rejection where it already landed", () => {
      const r = classifyExecutionError("nonce too low");
      expect(r).toEqual(classifyExecutionError("some unmatched failure"));
    });
  });

  describe("user: the organization's own RPC endpoint redirected", () => {
    const redirect =
      "Your RPC endpoint for Ethereum answered with a redirect, which is not followed; set it to the final https:// address";

    it("the bare error: configuration + user", () => {
      const r = classifyExecutionError(redirect);
      expect(r.errorCategory).toBe(ErrorCategory.CONFIGURATION);
      expect(r.errorType).toBe("user");
    });

    // A step that wraps it passes the error's class; the text alone does not decide.
    it.each([
      "Failed to check balance:",
      "Failed to read nonce:",
      "Failed to read token metadata:",
      "Failed to read token metadata or balance:",
    ])("%s with the step's errorClass: configuration + user", (prefix) => {
      const r = applyErrorClassHint(
        classifyExecutionError(`${prefix} ${redirect}`),
        ExecutionErrorType.USER
      );
      expect(r).toEqual({
        errorCategory: ErrorCategory.CONFIGURATION,
        errorType: "user",
        code: null,
      });
    });

    // Paths that classify by text alone (no errorClass) still read the step wrappers.
    it.each([
      "Failed to check balance:",
      "Failed to check token balance:",
      "Failed to check allowance:",
      "Failed to fetch transaction:",
      "Failed to read nonce:",
      "Failed to read token metadata:",
      "Failed to read token metadata or balance:",
      "Event query failed:",
      "Multicall batch 2/3 failed:",
    ])("%s without a class: configuration + user", (prefix) => {
      expect(classifyExecutionError(`${prefix} ${redirect}`)).toEqual({
        errorCategory: ErrorCategory.CONFIGURATION,
        errorType: "user",
        code: null,
      });
    });

    it("does not match the phrase quoted inside another error", () => {
      const r = classifyExecutionError(
        "RPC failed on both endpoints. Primary: execution reverted: Your RPC endpoint for X answered with a redirect"
      );
      expect(r.errorType).toBe("provider");
      expect(r.code).toBe("N-0001");
    });

    it.each([
      "Failed to read nonce: execution reverted: Your RPC endpoint for X answered with a redirect",
      "Contract failed: Event query failed: Your RPC endpoint for X answered with a redirect",
      "Some step failed to check balance: Your RPC endpoint for X answered with a redirect",
    ])("does not match it quoted behind a wrapper: %s", (message) => {
      expect(classifyExecutionError(message).errorType).not.toBe("user");
    });
  });

  describe("on-chain step wrappers around an unreachable RPC", () => {
    it.each([
      "Contract call failed: RPC failed on both endpoints. Primary: request timeout. Fallback: request timeout",
      "Contract call failed: RPC failed on primary endpoint: No available endpoints",
      "Contract call failed: Timeout after 30000ms",
      "Token transfer failed: RPC failed on both endpoints. Primary: HTTP 429. Fallback: HTTP 403",
      "Transaction failed: Timeout after 30000ms",
    ])("classifies a KeeperHub endpoint failure as provider: %s", (input) => {
      expect(classifyExecutionError(input)).toEqual({
        errorCategory: ErrorCategory.NETWORK_RPC,
        errorType: ExecutionErrorType.PROVIDER,
        code: "N-0001",
      });
    });

    it("classifies an organization endpoint failure as external", () => {
      expect(
        classifyExecutionError(
          "Contract call failed: Organization RPC failed on both endpoints. Primary: request timeout"
        )
      ).toEqual({
        errorCategory: ErrorCategory.NETWORK_RPC,
        errorType: ExecutionErrorType.EXTERNAL,
        code: null,
      });
    });

    it.each([
      "Contract call failed: Error(This spell has already been scheduled)",
      "Contract call failed: execution reverted (no data present; likely require(false) occurred)",
      "Contract call failed: RPC failed on both endpoints. Primary: insufficient funds for intrinsic transaction cost. Fallback: insufficient funds for intrinsic transaction cost",
      "Token transfer failed: ERC20: transfer amount exceeds balance",
    ])("keeps an on-chain failure as user: %s", (input) => {
      expect(classifyExecutionError(input).errorType).toBe(
        ExecutionErrorType.USER
      );
    });
  });

  describe("provider: KeeperHub-managed RPC failures", () => {
    it("RPC failed on both endpoints: network_rpc + provider", () => {
      const r = classifyExecutionError(
        "RPC failed on both endpoints. Primary: request timeout. Fallback: request timeout"
      );
      expect(r.errorCategory).toBe(ErrorCategory.NETWORK_RPC);
      expect(r.errorType).toBe("provider");
      expect(r.code).toBe("N-0001");
    });

    it("Failed to check balance: RPC failed: network_rpc + provider", () => {
      const r = classifyExecutionError(
        "Failed to check balance: RPC failed on both endpoints. Primary: request timeout"
      );
      expect(r.errorCategory).toBe(ErrorCategory.NETWORK_RPC);
      expect(r.errorType).toBe("provider");
    });

    // A chain with no fallback configured exhausts on `primary endpoint`, and
    // the manager's own per-attempt timeout can surface bare. Both are the
    // same KeeperHub-managed endpoint failure as the both-endpoints shape.
    it.each([
      "RPC failed on primary endpoint: Timeout after 30000ms",
      "Solana RPC failed on primary endpoint: request timeout",
      "Timeout after 30000ms",
    ])("classifies %s as network_rpc + provider + N-0001", (input) => {
      const r = classifyExecutionError(input);
      expect(r.errorCategory).toBe(ErrorCategory.NETWORK_RPC);
      expect(r.errorType).toBe("provider");
      expect(r.code).toBe("N-0001");
      expect(isDefaultClassification(r)).toBe(false);
    });

    it("keeps the reaper's execution timeout on the workflow-engine code", () => {
      const r = classifyExecutionError(
        "Execution timed out: no progress for 30 minutes"
      );
      expect(r.errorCategory).toBe(ErrorCategory.WORKFLOW_ENGINE);
      expect(r.code).toBe("E-0001");
    });

    it("leaves a timeout quoted inside a third-party response with that endpoint", () => {
      const r = classifyExecutionError("HTTP 504: Timeout after 30000ms");
      expect(r.errorCategory).toBe(ErrorCategory.EXTERNAL_SERVICE);
      expect(r.errorType).toBe("external");
      expect(r.code).toBeNull();
    });

    it("attributes a single-endpoint exhaustion that quotes a funding shortfall to the wallet", () => {
      const r = classifyExecutionError(
        "RPC failed on primary endpoint: insufficient funds for intrinsic transaction cost"
      );
      expect(r.errorCategory).toBe(ErrorCategory.TRANSACTION);
      expect(r.errorType).toBe("user");
      expect(r.code).toBeNull();
    });
  });

  describe("system: database / persistence", () => {
    it.each([
      "Database query failed: Database connection failed. Please verify your connection settings.",
      'Failed query: update "workflow_executions" set "status" = $1 where "workflow_executions"."id" = $2',
      "getaddrinfo EAI_AGAIN keeperhub-prod.cwmewmwvrqii.us-east-2.rds.amazonaws.com",
    ])("classifies %s as database + system", (input) => {
      const r = classifyExecutionError(input);
      expect(r.errorCategory).toBe(ErrorCategory.DATABASE);
      expect(r.errorType).toBe("system");
    });
  });

  describe("system: workflow engine internals", () => {
    it("Execution timed out: workflow_engine + system", () => {
      const r = classifyExecutionError(
        "Execution timed out: no progress for 30 minutes"
      );
      expect(r.errorCategory).toBe(ErrorCategory.WORKFLOW_ENGINE);
      expect(r.errorType).toBe("system");
    });

    it("Step exceeded max retries: workflow_engine + system", () => {
      const r = classifyExecutionError(
        'Step "step//./plugins/web3/steps/read-contract//readContractStep" exceeded max retries (1 retry)'
      );
      expect(r.errorCategory).toBe(ErrorCategory.WORKFLOW_ENGINE);
      expect(r.errorType).toBe("system");
    });

    it("Unknown action type: workflow_engine + system", () => {
      const r = classifyExecutionError(
        'Unknown action type: "condition". This action is not registered in the plugin system.'
      );
      expect(r.errorCategory).toBe(ErrorCategory.WORKFLOW_ENGINE);
      expect(r.errorType).toBe("system");
    });

    it("wallet saturated: configuration + user, no code", () => {
      const r = classifyExecutionError(
        "Wallet is saturated: could not acquire the nonce lock for 0xae36bc35098e24bbaed3dee86ec4653eb88a71a9:1 after 120s. Transactions from one wallet are sent one at a time, so reduce this workflow's trigger rate or spread writes across additional wallets."
      );
      expect(r.errorCategory).toBe(ErrorCategory.CONFIGURATION);
      expect(r.errorType).toBe("user");
      expect(r.code).toBeNull();
    });

    it("wallet busy (waiter limit): configuration + user, no code", async () => {
      const { WalletBusyError } = await import("@/lib/web3/nonce-manager");
      const r = classifyExecutionError(
        new WalletBusyError("0xae36bc35098e24bbaed3dee86ec4653eb88a71a9", 1, 3)
          .message
      );
      expect(r.errorCategory).toBe(ErrorCategory.CONFIGURATION);
      expect(r.errorType).toBe("user");
      expect(r.code).toBeNull();
    });
  });

  describe("system: infra / deploy / secrets", () => {
    it("Workflow terminated by SIGTERM: infrastructure + system", () => {
      const r = classifyExecutionError("Workflow terminated by SIGTERM signal");
      expect(r.errorCategory).toBe(ErrorCategory.INFRASTRUCTURE);
      expect(r.errorType).toBe("system");
    });

    it("Cannot find module: infrastructure + system", () => {
      const r = classifyExecutionError(
        "Cannot find module './credential-map'\nRequire stack:\n- /app/lib/credential-fetcher.ts"
      );
      expect(r.errorCategory).toBe(ErrorCategory.INFRASTRUCTURE);
      expect(r.errorType).toBe("system");
    });

    it("Failed to initialize organization wallet (missing Turnkey key): infrastructure + system", () => {
      const r = classifyExecutionError(
        "Failed to initialize organization wallet: TURNKEY_API_PUBLIC_KEY and TURNKEY_API_PRIVATE_KEY must be set"
      );
      expect(r.errorCategory).toBe(ErrorCategory.INFRASTRUCTURE);
      expect(r.errorType).toBe("system");
    });
  });

  describe("ErrorCategory enum exhaustiveness", () => {
    it("returns values that all belong to the ErrorCategory enum", () => {
      const allCategoryValues = new Set(Object.values(ErrorCategory));
      const samples = [
        "Unresolved template reference foo",
        "Database query failed: x",
        "Execution timed out",
        "Contract call failed: x",
        "Code execution failed: x",
        "Cannot find module foo",
        "RPC failed on both endpoints: x",
        "Failed to send webhook: x",
        "Workflow terminated by SIGTERM",
        "novel unmatched error",
      ];
      for (const s of samples) {
        const r = classifyExecutionError(s);
        expect(allCategoryValues.has(r.errorCategory)).toBe(true);
        expect(
          r.errorType === "user" ||
            r.errorType === "system" ||
            r.errorType === "external" ||
            r.errorType === "provider"
        ).toBe(true);
      }
    });
  });
});

describe("applyErrorClassHint", () => {
  it("returns the classification unchanged when the hint is null/undefined", () => {
    const base = classifyExecutionError("Execution timed out");
    expect(applyErrorClassHint(base, null)).toEqual(base);
    expect(applyErrorClassHint(base, undefined)).toEqual(base);
  });

  it("returns unchanged when the hint already agrees with the classifier", () => {
    const base = classifyExecutionError("Unresolved template reference {{x}}");
    expect(applyErrorClassHint(base, "user")).toEqual(base);
  });

  it("overrides an unmatched (default-system) failure to external with no code", () => {
    // A third-party integration message the string classifier does not know.
    const base = classifyExecutionError("Failed to send Slack message: 503");
    expect(base.errorType).toBe("system");
    const hinted = applyErrorClassHint(base, "external");
    expect(hinted).toEqual({
      errorCategory: ErrorCategory.EXTERNAL_SERVICE,
      errorType: "external",
      code: null,
    });
  });

  /**
   * A message no rule recognises lands in workflow_engine, which is a
   * system-caused category: a step hinting "user" was therefore filing a
   * revoked credential alongside real executor faults, where the dashboards
   * that sum by category could not tell them apart.
   */
  it("overrides to user and re-buckets a category that means 'no rule matched'", () => {
    const base = classifyExecutionError("some novel provider message");
    expect(base.errorCategory).toBe(ErrorCategory.WORKFLOW_ENGINE);

    const hinted = applyErrorClassHint(base, "user");
    expect(hinted.errorType).toBe("user");
    expect(hinted.code).toBeNull();
    expect(hinted.errorCategory).toBe(ErrorCategory.CONFIGURATION);
  });

  /**
   * Where a rule did match, it stands. A plugin that hints "user" on every
   * non-5xx must not be able to relabel a recognised fault as somebody's
   * configuration.
   *
   * "Matched" is the code rather than the category, and these cases are why:
   * the first three carry WORKFLOW_ENGINE, which is also what an unmatched
   * message falls through to, so a rule keyed on the category re-bucketed
   * recognised executor faults as well.
   */
  it.each([
    ["Execution timed out", ErrorCategory.WORKFLOW_ENGINE, "E-0001"],
    ['Step "x" exceeded max retries', ErrorCategory.WORKFLOW_ENGINE, "E-0002"],
    ["Unknown action type: nope", ErrorCategory.WORKFLOW_ENGINE, "E-0003"],
    ["Workflow terminated by SIGTERM", ErrorCategory.INFRASTRUCTURE, "P-0003"],
  ])("keeps the category a rule matched for %s", (message, category, code) => {
    const base = classifyExecutionError(message);
    expect(base.errorCategory).toBe(category);
    expect(base.code).toBe(code);

    const hinted = applyErrorClassHint(base, "user");
    expect(hinted.errorType).toBe("user");
    expect(hinted.errorCategory).toBe(category);
  });

  it("keeps a system hint coded (classifier code, or the default)", () => {
    const coded = classifyExecutionError("Execution timed out");
    expect(applyErrorClassHint(coded, "system")).toEqual(coded);

    const uncoded = applyErrorClassHint(
      classifyExecutionError(
        "HTTP request failed: fetch failed: read ECONNRESET"
      ),
      "system"
    );
    expect(uncoded.errorType).toBe("system");
    expect(uncoded.code).toBe(DEFAULT_SYSTEM_ERROR_CODE);
  });
});

describe("userOrSystemErrorClass", () => {
  it("is user for an author's mistake and system otherwise, never external", () => {
    expect(
      userOrSystemErrorClass(
        "Failed to resolve Web3 Connection: web3Connection refers to unknown Safe 's1'"
      )
    ).toBe("user");
    expect(
      userOrSystemErrorClass(
        "Failed to resolve Web3 Connection: connection terminated"
      )
    ).toBe("system");
    expect(userOrSystemErrorClass("request timed out")).not.toBe("external");
  });
});

describe("provider failures", () => {
  it("keeps a provider hint as provider, with the rule's code or the default", () => {
    expect(
      applyErrorClassHint(
        classifyExecutionError("Sponsored transaction was submitted"),
        ExecutionErrorType.PROVIDER
      )
    ).toEqual({
      errorCategory: ErrorCategory.WORKFLOW_ENGINE,
      errorType: ExecutionErrorType.PROVIDER,
      code: DEFAULT_SYSTEM_ERROR_CODE,
    });
  });

  it("turns a provider classification into system on a system hint", () => {
    const r = applyErrorClassHint(
      classifyExecutionError("RPC failed on both endpoints"),
      ExecutionErrorType.SYSTEM
    );
    expect(r.errorType).toBe(ExecutionErrorType.SYSTEM);
    expect(r.code).toBe("N-0001");
  });

  it("reads a Turnkey signing refusal as provider", () => {
    expect(
      classifyExecutionError("Turnkey returned status ACTIVITY_STATUS_FAILED")
    ).toEqual({
      errorCategory: ErrorCategory.INFRASTRUCTURE,
      errorType: ExecutionErrorType.PROVIDER,
      code: "C-0003",
    });
  });

  it("keeps provider through userOrSystemErrorClass, so failOnError keeps it", () => {
    expect(userOrSystemErrorClass("RPC failed on both endpoints")).toBe(
      ExecutionErrorType.PROVIDER
    );
    expect(userOrSystemErrorClass("Database query failed: x")).toBe(
      ExecutionErrorType.SYSTEM
    );
    expect(userOrSystemErrorClass("Failed to send webhook: down")).toBe(
      ExecutionErrorType.SYSTEM
    );
  });
});
