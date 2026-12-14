import type {
  ActionConfigFieldBase,
  IntegrationPlugin,
} from "@/plugins/registry";
import {
  amountField,
  balanceCheckSuccessOutput,
  broadcastOutput,
  bundleOutputFields,
  bundleSettingsFields,
  checkErrorOutput,
  contractAddressField,
  evmNetworkField,
  executedCallArgsOutput,
  executedCallContractAddressOutput,
  executedCallFromOutput,
  executedCallRevertedOutput,
  executedCallSponsoredOutput,
  readFailOnErrorField,
  sendModeField,
  sendRouteOutputFields,
  receiptChainIdOutput,
  simulateAtField,
  simulateTimestampOffsetField,
  simulationOutput,
  solanaNetworkField,
  sponsorGasField,
  tokenConfigField,
  tokenSymbolOutput,
  transactionLinkOutput,
  transferAmountOutput,
  transferErrorOutput,
  transferSuccessOutput,
} from "@/plugins/field-fragments";
import { UNSPONSORED_ONLY_ENABLED_WHEN } from "@/lib/web3/unsponsored-only-fields";
import type { ShowWhen } from "@/lib/workflow/editor/show-when";
import { registerIntegration } from "@/plugins/registry-core";
import {
  checkBatchReadConfig,
  checkQueryEventsConfig,
} from "./address-list-config";
import {
  CALLS_FROM_ADDRESS_LIST,
  CALLS_FROM_ARGS_LIST,
  CALLS_FROM_ROWS,
  INPUT_MODE_MIXED,
  INPUT_MODE_UNIFORM,
  SHOW_WHEN_ADDRESS_LIST,
  SHOW_WHEN_ARGS_LIST,
  SHOW_WHEN_CONTRACT_ADDRESS,
  SHOW_WHEN_ROWS,
  SHOW_WHEN_UNIFORM,
} from "./batch-read-modes";
import { Web3Icon } from "./icon";
import {
  checkReadSimulationConfig,
  checkSimulationConfig,
} from "./simulation-config";

// Single-event mode, including workflows saved before queryMode existed.
const SINGLE_EVENT_SHOW_WHEN: ShowWhen = {
  all: [
    { field: "queryMode", notEquals: "multiple" },
    { field: "queryMode", notEquals: "address-list" },
  ],
};

// Batch Write Contract is never sponsored, so its fee settings are always
// editable. Write Contract locks them while the node would be sponsored.
function priorityFeeConfigField(
  enabledWhen?: ActionConfigFieldBase["enabledWhen"]
): ActionConfigFieldBase {
  return {
    example: "3",
    helpTip:
      "Tip paid to the block builder, in gwei. Transactions in the same block are ordered by tip, so raise it when racing other senders for the same call. Leave empty to use the network default. Sponsored sends cannot carry a custom tip, so on Write Contract it is locked while the node would be sponsored (Sponsor gas on, unless Simulate at is Next block, the network is not covered, or it sends through a private mempool or a Safe), and cleared when a change locks it. A value saved while locked is not used, and the form warns about it.",
    key: "priorityFeeGwei",
    label: "Priority Fee (gwei)",
    placeholder: "Network default",
    type: "template-input",
    ...(enabledWhen ? { enabledWhen } : {}),
  };
}

function maxFeeConfigField(
  enabledWhen?: ActionConfigFieldBase["enabledWhen"]
): ActionConfigFieldBase {
  return {
    example: "50",
    helpTip:
      "Highest total fee per gas you will pay, in gwei (base fee plus tip). Higher fees are lowered to this cap. If it is below the next block's base fee, the step fails without sending, since the transaction could not be included. Leave empty for no cap. Sponsored sends cannot carry a custom fee, so on Write Contract it is locked while the node would be sponsored (Sponsor gas on, unless Simulate at is Next block, the network is not covered, or it sends through a private mempool or a Safe), and cleared when a change locks it. A value saved while locked is not used, and the form warns about it.",
    key: "maxFeeGwei",
    label: "Max Fee (gwei)",
    placeholder: "No cap",
    type: "template-input",
    ...(enabledWhen ? { enabledWhen } : {}),
  };
}

const web3Plugin: IntegrationPlugin = {
  type: "web3",
  egress: "fixed-host",
  label: "Web3",
  description: "Interact with blockchain networks using your KeeperHub wallet",

  icon: Web3Icon,

  // One wallet per organization
  singleConnection: true,

  // Read-only actions (check balance, read contract) don't require a wallet
  // Write actions will check for wallet at execution time
  requiresCredentials: false,

  // No form fields - wallet creation is handled by the custom form handler
  formFields: [],

  testConfig: {
    getTestFunction: async () => {
      const { testWeb3 } = await import("./test");
      return testWeb3;
    },
  },

  actions: [
    {
      slug: "check-balance",
      label: "Get Native Token Balance",
      description: "Get native token balance (ETH, MATIC, etc.) of any address",
      category: "Web3",
      stepFunction: "checkBalanceStep",
      stepImportPath: "check-balance",
      outputFields: [
        balanceCheckSuccessOutput(),
        {
          field: "balance",
          description: "Balance in ETH (human-readable)",
        },
        {
          field: "balanceWei",
          description: "Balance in Wei (smallest unit)",
        },
        {
          field: "address",
          description: "The address that was checked",
        },
        checkErrorOutput(),
      ],
      configFields: [
        {
          key: "network",
          label: "Network",
          type: "chain-select",
          // No chainType filter: getBalance is supported on EVM and Solana.
          placeholder: "Select network",
          required: true,
        },
        {
          key: "address",
          label: "Address",
          type: "template-input",
          placeholder: "0x... / Solana address / {{NodeName.address}}",
          example: "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
          required: true,
        },
        readFailOnErrorField(),
      ],
    },
    {
      slug: "check-token-balance",
      label: "Get ERC20 Token Balance",
      description: "Get ERC20 token balance of any address",
      category: "Web3",
      stepFunction: "checkTokenBalanceStep",
      stepImportPath: "check-token-balance",
      outputFields: [
        balanceCheckSuccessOutput(),
        {
          field: "balance",
          description: "Token balance object",
        },
        {
          field: "balance.balance",
          description: "The token balance amount (human-readable string)",
        },
        {
          field: "balance.balanceRaw",
          description: "The token balance in raw units (string)",
        },
        {
          field: "balance.symbol",
          description: "The token symbol (e.g., USDC)",
        },
        {
          field: "balance.decimals",
          description: "The token decimals",
        },
        {
          field: "balance.name",
          description: "The token name",
        },
        {
          field: "balance.tokenAddress",
          description: "The token contract address",
        },
        {
          field: "address",
          description: "The wallet address that was checked",
        },
        {
          field: "addressLink",
          description: "Explorer link to the wallet address",
        },
        checkErrorOutput(),
      ],
      configFields: [
        evmNetworkField(),
        {
          key: "address",
          label: "Address",
          type: "template-input",
          placeholder: "0x... or {{NodeName.address}}",
          example: "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
          required: true,
        },
        tokenConfigField(),
        readFailOnErrorField(),
      ],
    },
    {
      slug: "get-spl-token-balance",
      label: "Get SPL Token Balance",
      description: "Get SPL token balance of any Solana address",
      category: "Web3",
      stepFunction: "getSplTokenBalanceStep",
      stepImportPath: "get-spl-token-balance",
      outputFields: [
        balanceCheckSuccessOutput(),
        {
          field: "balance",
          description: "Token balance object",
        },
        {
          field: "balance.balance",
          description: "The token balance amount (human-readable string)",
        },
        {
          field: "balance.balanceRaw",
          description: "The token balance in raw units (string)",
        },
        {
          field: "balance.symbol",
          description: "The token symbol (e.g., USDC)",
        },
        {
          field: "balance.decimals",
          description: "The token decimals",
        },
        {
          field: "balance.name",
          description: "The token name",
        },
        {
          field: "balance.tokenAddress",
          description: "The token mint address",
        },
        {
          field: "address",
          description: "The wallet address that was checked",
        },
        {
          field: "addressLink",
          description: "Explorer link to the wallet address",
        },
        checkErrorOutput(),
      ],
      configFields: [
        solanaNetworkField(),
        {
          key: "address",
          label: "Address",
          type: "template-input",
          placeholder: "Solana address or {{NodeName.address}}",
          example: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
          required: true,
        },
        {
          key: "tokenConfig",
          label: "Token",
          type: "token-select",
          networkField: "network",
          example:
            '{"mode":"custom","customToken":{"address":"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v","symbol":"USDC"}}',
          required: true,
        },
        readFailOnErrorField(),
      ],
    },
    {
      slug: "transfer-funds",
      label: "Transfer Native Token",
      description:
        "Transfer native tokens (ETH, MATIC, etc.) from your wallet to a recipient address",
      category: "Web3",
      requiresCredentials: true,
      stepFunction: "transferFundsStep",
      stepImportPath: "transfer-funds",
      outputFields: [
        transferSuccessOutput(),
        {
          field: "transactionHash",
          description: "The transaction hash of the successful transfer",
        },
        receiptChainIdOutput(),
        ...sendRouteOutputFields(),
        transferErrorOutput(),
      ],
      configFields: [
        {
          key: "network",
          label: "Network",
          type: "chain-select",
          // Native transfer works on any native-token chain (EVM + Solana),
          // so no chainType filter here - the adapter routes by chainId.
          placeholder: "Select network",
          required: true,
        },
        sendModeField("web3/transfer-funds"),
        {
          key: "amount",
          label: "Amount",
          type: "template-input",
          placeholder: "0.1 or {{NodeName.amount}}",
          example: "0.1",
          required: true,
        },
        {
          key: "recipientAddress",
          label: "Recipient Address",
          type: "template-input",
          placeholder: "0x... or {{NodeName.address}}",
          example: "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
          required: true,
        },
        {
          type: "group",
          label: "Advanced",
          defaultExpanded: false,
          fields: [
            {
              key: "gasLimitMultiplier",
              label: "Gas Limit",
              type: "gas-limit-multiplier",
              networkField: "network",
              actionSlug: "transfer-funds",
              ignoredWhenSponsored: true,
            },
            sponsorGasField(),
          ],
        },

      ],
    },
    {
      slug: "transfer-token",
      label: "Transfer ERC20 Token",
      description: "Transfer ERC20 tokens on your desired EVM chain",
      category: "Web3",
      requiresCredentials: true,
      stepFunction: "transferTokenStep",
      stepImportPath: "transfer-token",
      outputFields: [
        transferSuccessOutput(),
        {
          field: "transactionHash",
          description: "The transaction hash of the successful transfer",
        },
        receiptChainIdOutput(),
        transactionLinkOutput(),
        transferAmountOutput(),
        tokenSymbolOutput(),
        {
          field: "recipient",
          description: "The recipient address",
        },
        {
          field: "executedCall.functionName",
          description:
            "Function that actually executed on the token contract, recovered by tracing the transaction. Identical for sponsored and direct sends.",
        },
        executedCallContractAddressOutput(),
        executedCallArgsOutput(),
        executedCallFromOutput(),
        executedCallSponsoredOutput(),
        executedCallRevertedOutput(),
        ...sendRouteOutputFields(),
        transferErrorOutput(),
      ],
      configFields: [
        evmNetworkField(),
        sendModeField("web3/transfer-token"),
        tokenConfigField(),
        amountField(),
        {
          key: "recipientAddress",
          label: "Recipient Address",
          type: "template-input",
          placeholder: "0x... or {{NodeName.address}}",
          example: "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
          required: true,
        },
        {
          type: "group",
          label: "Advanced",
          defaultExpanded: false,
          fields: [
            {
              key: "gasLimitMultiplier",
              label: "Gas Limit",
              type: "gas-limit-multiplier",
              networkField: "network",
              actionSlug: "transfer-token",
              ignoredWhenSponsored: true,
            },
            sponsorGasField(),
          ],
        },

      ],
    },
    {
      slug: "transfer-spl-token",
      label: "Transfer SPL Token",
      description:
        "Transfer SPL tokens on Solana from your wallet to a recipient address",
      category: "Web3",
      requiresCredentials: true,
      stepFunction: "transferSplTokenStep",
      stepImportPath: "transfer-spl-token",
      outputFields: [
        transferSuccessOutput(),
        {
          field: "transactionHash",
          description: "The transaction signature of the successful transfer",
        },
        transactionLinkOutput(),
        transferAmountOutput(),
        {
          field: "mint",
          description: "The SPL token mint address",
        },
        {
          field: "decimals",
          description: "The mint's decimals, read from the mint account",
        },
        {
          field: "recipient",
          description: "The recipient wallet address",
        },
        {
          field: "recipientTokenAccount",
          description:
            "The recipient's associated token account that received the transfer",
        },
        {
          field: "createdRecipientAccount",
          description:
            "Whether the recipient's token account was created by this transfer (the sender pays its rent)",
        },
        transferErrorOutput(),
      ],
      configFields: [
        solanaNetworkField(),
        {
          // Keyed "mint" rather than "mintAddress" on purpose: the field
          // renderer treats any key ending in "address" as an EVM address,
          // applying checksum formatting and an Ethereum-only address book to
          // what is a base58 mint.
          key: "mint",
          label: "Token Mint",
          type: "template-input",
          placeholder: "Mint address or {{NodeName.mint}}",
          example: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
          helpTip:
            "The SPL token's mint address (base58). Decimals are read from the mint account at execution time.",
          required: true,
        },
        amountField(),
        {
          // No isAddressField: it would validate against an Ethereum address
          // pattern and reject every valid base58 Solana address.
          key: "recipientAddress",
          label: "Recipient Address",
          type: "template-input",
          placeholder: "Solana address or {{NodeName.address}}",
          example: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
          required: true,
        },
      ],
    },
    {
      slug: "send-raw-solana-instruction",
      label: "Send Raw Solana Instruction",
      description:
        "Build and submit an arbitrary Solana transaction from raw instructions (programId, accounts, data). A low-level escape hatch with no spend limit: instructions run with the organization wallet's full authority, so treat it as trusted access to move the wallet's SOL and tokens.",
      category: "Web3",
      requiresCredentials: true,
      stepFunction: "sendRawSolanaInstructionStep",
      stepImportPath: "send-raw-solana-instruction",
      outputFields: [
        {
          field: "success",
          description: "Whether the transaction succeeded",
        },
        {
          field: "transactionHash",
          description: "The transaction signature of the submitted transaction",
        },
        transactionLinkOutput(),
        {
          field: "gasUsedUnits",
          description: "Compute units consumed by the transaction",
        },
        {
          field: "effectiveGasPrice",
          description:
            "Compute unit price in micro-lamports, if the transaction set one",
        },
        {
          field: "instructionCount",
          description: "Number of instructions submitted in the transaction",
        },
        {
          field: "error",
          description: "Error message if the transaction failed",
        },
      ],
      configFields: [
        solanaNetworkField(),
        {
          key: "instructions",
          label: "Instructions",
          type: "json-editor",
          placeholder:
            '[{ "programId": "...", "accounts": [{ "pubkey": "...", "isSigner": false, "isWritable": true }], "data": "<base64 or 0x-hex>" }]',
          helpTip:
            "A JSON array of Solana instructions. Each entry has a base58 programId, an ordered accounts array (pubkey plus isSigner/isWritable flags), and instruction data as standard base64 or 0x-hex. Only the organization wallet may be marked isSigner, and it is always the fee payer. Any instruction here executes with the wallet's full authority, including moving its SOL or tokens, so use with caution.",
          required: true,
        },
        {
          key: "maxSol",
          label: "Max SOL to Move",
          type: "template-input",
          placeholder: "0.5 or {{NodeName.maxSol}}",
          example: "0.5",
          helpTip:
            "The maximum SOL this transaction is permitted to move out of the organization wallet. Charged against the organization's daily value cap before the transaction is built, and enforced against the simulated balance change before it is submitted: if the simulation shows a larger outflow, the transaction is rejected rather than sent. Required, because the value an arbitrary instruction moves cannot be determined from the instruction data alone.",
          required: true,
        },
      ],
    },
    {
      slug: "call-solana-program-anchor",
      label: "Call Solana Program (Anchor)",
      description:
        "Call an Anchor program instruction on Solana using its IDL for typed encoding. Signed and paid by the organization wallet, so any instruction it can express executes with the wallet's full authority - treat it as trusted spending access.",
      category: "Web3",
      requiresCredentials: true,
      stepFunction: "callSolanaProgramStep",
      stepImportPath: "call-solana-program",
      outputFields: [
        {
          field: "success",
          description: "Whether the instruction call succeeded",
        },
        {
          field: "transactionHash",
          description: "The transaction signature of the submitted transaction",
        },
        transactionLinkOutput(),
        {
          field: "gasUsedUnits",
          description: "Compute units consumed by the transaction",
        },
        {
          field: "effectiveGasPrice",
          description:
            "Compute unit price in micro-lamports, if the transaction set one",
        },
        {
          field: "instruction",
          description: "The Anchor instruction name that was called",
        },
        {
          field: "error",
          description: "Error message if the call failed",
        },
      ],
      configFields: [
        solanaNetworkField(),
        {
          key: "programId",
          label: "Program ID",
          type: "template-input",
          placeholder: "Program address (base58) or {{NodeName.programId}}",
          example: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
          helpTip:
            "The base58 address of the Anchor program to call. Must match the address in the IDL.",
          required: true,
        },
        {
          key: "idl",
          label: "Anchor IDL",
          type: "json-editor",
          placeholder:
            '{ "address": "...", "metadata": {...}, "instructions": [...], "types": [...] }',
          helpTip:
            "The program's Anchor IDL as JSON (Anchor 0.30 or newer, with per-instruction discriminators). Paste the published IDL. Used to encode the instruction and its typed arguments.",
          required: true,
        },
        {
          key: "instruction",
          label: "Instruction",
          type: "template-input",
          placeholder: "Instruction name, e.g. initialize",
          helpTip:
            "The name of the instruction to call, exactly as it appears in the IDL (snake_case).",
          required: true,
        },
        {
          key: "args",
          label: "Arguments",
          type: "json-editor",
          placeholder: '{ "amount": "1000000", "authority": "<base58>" }',
          helpTip:
            "A JSON object of the instruction's arguments keyed by name. Integers wider than 32 bits may be passed as strings, pubkeys as base58 strings, and bytes as 0x-hex, base64, or a byte array.",
        },
        {
          key: "accounts",
          label: "Accounts",
          type: "json-editor",
          placeholder: '{ "authority": "<base58>", "tokenAccount": "<base58>" }',
          helpTip:
            "A JSON object mapping each account name in the IDL instruction to its base58 pubkey. Accounts with a fixed address in the IDL (e.g. system program) are filled automatically, and a signer slot left empty defaults to the organization wallet. Only the organization wallet may sign.",
        },
        {
          key: "maxSol",
          label: "Max SOL to Move",
          type: "template-input",
          placeholder: "0.5 or {{NodeName.maxSol}}",
          example: "0.5",
          helpTip:
            "The maximum SOL this instruction is permitted to move out of the organization wallet. Charged against the organization's daily value cap before the transaction is built, and enforced against the simulated balance change before it is submitted: if the simulation shows a larger outflow, the transaction is rejected rather than sent. Required, because an Anchor instruction can move lamports through a CPI that does not appear in its encoded arguments.",
          required: true,
        },
      ],
    },
    {
      slug: "read-solana-account",
      label: "Read Solana Account",
      description:
        "Read the raw account info (owner, lamports, data) for a Solana address. Read-only - no wallet or credentials required.",
      category: "Web3",
      stepFunction: "readSolanaAccountStep",
      stepImportPath: "read-solana-account",
      outputFields: [
        {
          field: "success",
          description:
            "Whether the read succeeded. Also true when failOnError is off and a failed read was softened; `exists` is null and `error` is set.",
        },
        {
          field: "exists",
          description:
            "Whether the account exists on-chain. Null on a soft-failed (failOnError=false) read, where the answer is unknown -- test for null before treating it as absent.",
        },
        {
          field: "owner",
          description: "The base58 address of the program that owns the account",
        },
        {
          field: "lamports",
          description: "Number of lamports assigned to the account",
        },
        {
          field: "executable",
          description: "Whether the account's data contains a loaded program",
        },
        {
          field: "rentEpoch",
          description: "The account's rent epoch, if applicable",
        },
        {
          field: "dataBase64",
          description: "The account's raw data, base64-encoded",
        },
        {
          field: "dataLength",
          description: "Length of the account's raw data in bytes",
        },
        {
          field: "addressLink",
          description: "Explorer link to view the account",
        },
        {
          field: "error",
          description:
            "Error message if the read failed. Also set when failOnError is off and a failed read was softened into success=true.",
        },
      ],
      configFields: [
        solanaNetworkField(),
        {
          key: "accountAddress",
          label: "Account Address",
          type: "template-input",
          placeholder: "Solana address or {{NodeName.address}}",
          example: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
          required: true,
        },
        readFailOnErrorField(),
      ],
    },
    {
      slug: "read-solana-program-anchor",
      label: "Read Solana Program (Anchor)",
      description:
        "Read a Solana account and decode it against an Anchor program's IDL. Read-only - no wallet or credentials required.",
      category: "Web3",
      stepFunction: "readSolanaProgramStep",
      stepImportPath: "read-solana-program",
      outputFields: [
        {
          field: "success",
          description:
            "Whether the read succeeded. Also true when failOnError is off and a failed read was softened; `result` is null and `error` is set.",
        },
        {
          field: "result",
          description: "The decoded account fields, per the IDL's account type",
        },
        {
          field: "owner",
          description: "The base58 address of the program that owns the account",
        },
        {
          field: "lamports",
          description: "Number of lamports assigned to the account",
        },
        {
          field: "addressLink",
          description: "Explorer link to view the account",
        },
        {
          field: "error",
          description:
            "Error message if the read or decode failed. Also set when failOnError is off and a failed read was softened into success=true.",
        },
      ],
      configFields: [
        solanaNetworkField(),
        {
          key: "accountAddress",
          label: "Account Address",
          type: "template-input",
          placeholder: "Solana address or {{NodeName.address}}",
          example: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
          helpTip: "The data account to read and decode - not the program's own address.",
          required: true,
        },
        {
          key: "programId",
          label: "Program ID",
          type: "template-input",
          placeholder: "Program address (base58) or {{NodeName.programId}}",
          example: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
          helpTip:
            "The base58 address of the Anchor program that owns this account. Verified against the account's actual owner before decoding.",
          required: true,
        },
        {
          key: "idl",
          label: "Anchor IDL",
          type: "json-editor",
          placeholder:
            '{ "address": "...", "metadata": {...}, "instructions": [...], "accounts": [...], "types": [...] }',
          helpTip:
            "The program's Anchor IDL as JSON (Anchor 0.30 or newer, with per-account discriminators). Paste the published IDL. Used to decode the account's raw data.",
          required: true,
        },
        {
          key: "accountType",
          label: "Account Type",
          type: "template-input",
          placeholder: "Account type name, e.g. Vault",
          helpTip:
            "The name of the account type to decode as, exactly as it appears in the IDL's accounts array.",
          required: true,
        },
        readFailOnErrorField(),
      ],
    },
    {
      slug: "query-solana-program-events",
      label: "Query Solana Program Events",
      description:
        "Query historical Solana program events for backfill/reconciliation, paging backward through recent signatures",
      category: "Web3",
      stepFunction: "querySolanaProgramEventsStep",
      stepImportPath: "query-solana-program-events",
      outputFields: [
        {
          field: "success",
          description:
            "Whether the query succeeded. Also true when failOnError is off and a failed query was softened; the data fields are null and `error` is set.",
        },
        {
          field: "events",
          description:
            "Array of events found, each with signature, slot, blockTime, and either a decoded eventName/args (Anchor IDL provided) or raw log lines (no IDL)",
        },
        {
          field: "oldestSignature",
          description: "The oldest signature scanned in this query",
        },
        {
          field: "newestSignature",
          description: "The newest signature scanned in this query",
        },
        {
          field: "signatureCount",
          description: "Number of signatures scanned",
        },
        {
          field: "eventCount",
          description: "Number of events returned",
        },
        {
          field: "truncated",
          description:
            "Whether the scan hit its page/signature cap before exhausting the window - if true, more history may exist behind nextBeforeSignature",
        },
        {
          field: "nextBeforeSignature",
          description:
            "Pass this as beforeSignature on a follow-up call to continue paging further back",
        },
        {
          field: "failedSignatureCount",
          description:
            "Number of signatures whose transaction could not be fetched even after retrying - their true event count is unknown and is not included in events or eventCount",
        },
        {
          field: "otherEventNamesSeen",
          description:
            "When eventName is set, the distinct names of other decoded events that were filtered out - empty if nothing else was seen, useful for catching an eventName typo",
        },
        {
          field: "error",
          description:
            "Error message if the query failed. Also set when failOnError is off and a failed query was softened into success=true.",
        },
      ],
      configFields: [
        solanaNetworkField(),
        {
          key: "programId",
          label: "Program ID",
          type: "template-input",
          placeholder: "Program address (base58) or {{NodeName.programId}}",
          example: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
          required: true,
        },
        {
          key: "idl",
          label: "Anchor IDL",
          type: "json-editor",
          placeholder:
            '{ "address": "...", "metadata": {...}, "instructions": [...], "events": [...] }',
          helpTip:
            "The program's Anchor IDL as JSON. Used to decode event args. If omitted or invalid, events are returned as raw log lines instead of decoded fields.",
        },
        {
          key: "eventName",
          label: "Event Name",
          type: "template-input",
          placeholder: "Event name, e.g. Transfer",
          helpTip:
            "Only return events with this name (as it appears in the IDL's events array). Requires a valid Anchor IDL. Leave empty to return all decoded events.",
        },
        {
          type: "group",
          label: "Pagination",
          defaultExpanded: true,
          fields: [
            {
              key: "signatureLookback",
              label: "Signature Lookback",
              type: "template-input",
              placeholder: "Number of signatures to scan (default: 1000)",
              helpTip:
                "How many recent signatures to scan backward from beforeSignature (or the newest signature). Default: 1000. Capped at 10000 per call.",
            },
            {
              key: "beforeSignature",
              label: "Before Signature",
              type: "template-input",
              placeholder: "Signature to page backward from (exclusive)",
              helpTip:
                "Start scanning just older than this signature. Pass a previous call's nextBeforeSignature here to continue a backfill. Defaults to the newest signature.",
            },
            {
              key: "untilSignature",
              label: "Until Signature",
              type: "template-input",
              placeholder: "Signature to stop at (exclusive lower bound)",
              helpTip:
                "Stop scanning just before this signature - it is not itself included in the results. Leave empty to stop only at the Signature Lookback cap.",
            },
          ],
        },
        readFailOnErrorField(),
      ],
    },
    {
      slug: "read-contract",
      validateConfig: checkReadSimulationConfig,
      label: "Read Contract",
      description: "Read data from a smart contract (view/pure functions)",
      category: "Web3",
      stepFunction: "readContractStep",
      stepImportPath: "read-contract",
      outputFields: [
        {
          field: "success",
          description:
            "Whether the contract call succeeded. Also true when failOnError is off and a failed read (RPC error or revert) was softened; check `error` to tell them apart.",
        },
        {
          field: "result",
          description:
            "The contract function return value (structured based on ABI outputs). Null on a soft-failed (failOnError=false) read.",
        },
        {
          field: "error",
          description:
            "Error message if the call failed. Also set when failOnError is off and a failed read was softened into success=true. Match this string in a downstream Condition node (contains/matchesRegex) to filter known errors from ones that should alert.",
        },
        simulationOutput(),
      ],
      configFields: [
        evmNetworkField(),
        contractAddressField(),
        {
          key: "abi",
          label: "Contract ABI",
          type: "abi-with-auto-fetch",
          contractAddressField: "contractAddress",
          contractInteractionType: "read",
          networkField: "network",
          rows: 6,
          required: true,
        },
        {
          key: "abiFunction",
          label: "Function",
          type: "abi-function-select",
          abiField: "abi",
          placeholder: "Select a function",
          required: true,
        },
        {
          key: "functionArgs",
          label: "Function Arguments",
          type: "abi-function-args",
          abiField: "abi",
          abiFunctionField: "abiFunction",
        },
        {
          key: "callerAddress",
          label: "Caller Address",
          type: "template-input",
          placeholder: "Optional - 0x... or {{NodeName.address}}",
          helpTip:
            "Optional. The address this read is made from - some contracts answer differently depending on who asks. Nothing is signed or sent from it, and a write is never sent from this address, so take care before gating a transfer on an answer obtained as someone else. Leave empty to keep the current behaviour.",
          isAddressField: true,
        },
        readFailOnErrorField(
          "When off, a failed read passes a soft error to the next node instead of failing the run, so one bad item in a For Each loop does not abort it. This covers the call itself and the ABI, function and arguments you send. Only problems that leave the step with nowhere to call - an invalid address, an unknown network, unresolved RPC config, or, with Simulate at set to Next block or At a time, an RPC that cannot simulate a future block - still fail the run."
        ),
        {
          type: "group",
          label: "Advanced",
          defaultExpanded: false,
          fields: [
            {
              defaultValue: "latest",
              helpTip:
                "Latest block checks the call against the latest block. Next block checks it as if the next block had already arrived. At a time checks it as if a block at the time you give had arrived, for example to ask whether a call will work once a cooldown ends. Next block and At a time need an RPC that can simulate a future block.",
              key: "simulateAt",
              label: "Simulate at",
              options: [
                { label: "Latest block", value: "latest" },
                { label: "Next block", value: "next-block" },
                { label: "At a time", value: "time" },
              ],
              type: "select",
            },
            simulateTimestampOffsetField(),
            {
              editorRenderer: "unix-time",
              helpTip:
                "Unix seconds, such as 1796126400, or a date with a time zone, such as 2026-12-01T12:00:00Z. Can be a template. The check runs on the latest state with this time as the block time, and the first block number that cannot be earlier. Transactions sent before then are not seen. A time in the past checks the next block.",
              key: "simulateTime",
              label: "Time",
              placeholder: "1796126400",
              showWhen: { field: "simulateAt", equals: "time" },
              type: "template-input",
            },
          ],
        },
      ],
    },
    {
      slug: "get-transaction",
      label: "Get Transaction",
      description:
        "Fetch full transaction details by hash, including sender, recipient, value, and calldata",
      category: "Web3",
      stepFunction: "getTransactionStep",
      stepImportPath: "get-transaction",
      outputFields: [
        {
          field: "success",
          description:
            "Whether the transaction was found. Also true when failOnError is off and a failed lookup (RPC error, or no such transaction) was softened; every detail field is null and `error` is set.",
        },
        {
          field: "hash",
          description: "The transaction hash",
        },
        {
          field: "from",
          description: "Sender address",
        },
        {
          field: "to",
          description: "Recipient address (null for contract creation)",
        },
        {
          field: "value",
          description: "Value sent in ETH (human-readable)",
        },
        {
          field: "input",
          description: "Transaction input data (calldata)",
        },
        {
          field: "nonce",
          description: "Transaction nonce",
        },
        {
          field: "gasLimit",
          description:
            "Gas limit for the transaction (EVM only; 0 for Solana, which has no comparable ceiling)",
        },
        {
          field: "computeUnitsConsumed",
          description:
            "Solana only: actual compute units consumed by the transaction",
        },
        {
          field: "blockNumber",
          description: "Block number (null if pending)",
        },
        {
          field: "transactionLink",
          description: "Explorer link to the transaction",
        },
        {
          field: "fromLink",
          description: "Explorer link to the sender address",
        },
        {
          field: "toLink",
          description: "Explorer link to the recipient address",
        },
        {
          field: "error",
          description:
            "Error message if the lookup failed. Also set when failOnError is off and a failed lookup was softened into success=true.",
        },
      ],
      configFields: [
        {
          key: "network",
          label: "Network",
          type: "chain-select",
          // No chainType filter: supports EVM and Solana transaction lookups.
          placeholder: "Select network",
          required: true,
        },
        {
          key: "transactionHash",
          label: "Transaction Hash",
          type: "template-input",
          placeholder: "0x... / Solana signature / {{NodeName.transactionHash}}",
          example:
            "0x5c504ed432cb51138bcf09aa5e8a410dd4a1e204ef84bfed1be16dfba1b22060",
          required: true,
        },
        readFailOnErrorField(),
      ],
    },
    {
      slug: "get-transaction-receipt",
      label: "Get Transaction Receipt",
      description:
        "Read a transaction's receipt: status, gas used, fee and every log it emitted, decoded where the event is known",
      category: "Web3",
      stepFunction: "getTransactionReceiptStep",
      stepImportPath: "get-transaction-receipt",
      outputFields: [
        {
          field: "success",
          description:
            "Whether the receipt was read. A reverted transaction is still a success with status reverted. Also true when failOnError is off and a failed read was softened; every detail field is null, logs is empty and `error` is set.",
        },
        {
          field: "status",
          description: "success or reverted",
        },
        { field: "hash", description: "The transaction hash" },
        { field: "blockNumber", description: "Block the transaction is in" },
        { field: "blockHash", description: "Hash of that block" },
        {
          field: "transactionIndex",
          description: "Position of the transaction in its block",
        },
        { field: "from", description: "Sender address" },
        {
          field: "to",
          description: "Recipient address (null for a contract deployment)",
        },
        {
          field: "contractAddress",
          description: "Address of the deployed contract, or null",
        },
        { field: "gasUsed", description: "Gas used, as a decimal string" },
        {
          field: "effectiveGasPrice",
          description: "Price paid per gas in wei, as a decimal string",
        },
        {
          field: "fee",
          description: "gasUsed times effectiveGasPrice, in wei",
        },
        {
          field: "logCount",
          description:
            "Logs that matched the filters, before the Max logs cap. 0 for a reverted transaction.",
        },
        {
          field: "truncated",
          description: "True when more logs matched than Max logs allows",
        },
        {
          field: "logs",
          description:
            "Each log: logIndex, address, topics, data, removed, decoded ({ eventName, signature, args }, or null) and decodingSource (user, known, explorer, 4byte, or null). Empty for a reverted transaction.",
        },
        {
          field: "eventsByName",
          description:
            "Log indexes per decoded event name, e.g. { Transfer: [3, 5] }",
        },
        checkErrorOutput(),
      ],
      configFields: [
        evmNetworkField(),
        {
          key: "transactionHash",
          label: "Transaction Hash",
          type: "template-input",
          placeholder: "0x... or {{Trigger.transactionHash}}",
          example:
            "0x5c504ed432cb51138bcf09aa5e8a410dd4a1e204ef84bfed1be16dfba1b22060",
          helpTip:
            "Under an Event trigger, reference the trigger's transactionHash to read every log of the transaction that fired it.",
          required: true,
        },
        {
          type: "group",
          label: "Decoding",
          defaultExpanded: false,
          fields: [
            {
              key: "abis",
              label: "Contract ABIs",
              type: "template-textarea",
              valueFormat: "json",
              acceptsJsonArray: true,
              rows: 4,
              placeholder: '[{"address": "0x...", "abi": [...]}]',
              helpTip:
                "Optional ABIs to decode the logs of specific contracts. They are tried first; common token, vault and Safe events are decoded without one.",
            },
            {
              key: "autoFetchAbis",
              label: "Look up unknown events",
              type: "switch",
              defaultValue: "true",
              helpText:
                "Decode remaining logs with the block explorer ABI of the emitting contract (up to 20 contracts), then with public event signatures.",
            },
          ],
        },
        {
          type: "group",
          label: "Filters",
          defaultExpanded: false,
          fields: [
            {
              key: "filterAddresses",
              label: "Emitting Addresses",
              type: "template-input",
              placeholder: "0x..., 0x... (empty keeps every address)",
              helpTip:
                "Keep only logs emitted by these contracts. Separate entries with commas or reference a JSON array.",
            },
            {
              key: "filterEvents",
              label: "Events",
              type: "template-input",
              placeholder: "Transfer, ExecutionSuccess or topic0 hashes",
              helpTip:
                "Keep only logs whose decoded event name or topic0 is listed. Separate entries with commas.",
            },
            {
              key: "maxLogs",
              label: "Max Logs",
              type: "number",
              min: 1,
              max: 2000,
              step: 1,
              defaultValue: "500",
              helpTip:
                "Most logs returned, up to 2000. When more match, the first ones are kept and truncated is true.",
            },
          ],
        },
        readFailOnErrorField(),
      ],
    },
    {
      slug: "get-nonce",
      label: "Get Address Nonce",
      description:
        "Get the transaction count (nonce) of any address, with both the mined and pending counts to spot stuck transactions",
      category: "Web3",
      stepFunction: "getNonceStep",
      stepImportPath: "get-nonce",
      outputFields: [
        {
          field: "success",
          description:
            "Whether the nonce read succeeded. Also true when failOnError is off and a failed read was softened; the nonce fields are null and `error` is set.",
        },
        {
          field: "nonce",
          description:
            "Transaction count at the selected block tag, which is also the next nonce the address will use",
        },
        {
          field: "blockTag",
          description:
            "The block tag the nonce was read at (latest or pending)",
        },
        {
          field: "address",
          description: "The address that was checked",
        },
        {
          field: "latestNonce",
          description:
            "Transaction count at the latest block, counting mined transactions only",
        },
        {
          field: "pendingNonce",
          description:
            "Transaction count including transactions still waiting in the mempool",
        },
        {
          field: "pendingCount",
          description:
            "Transactions submitted but not yet mined (pendingNonce minus latestNonce, never negative). A value that stays above 0 can mean a stuck transaction.",
        },
        checkErrorOutput(),
      ],
      configFields: [
        evmNetworkField(),
        {
          key: "address",
          label: "Address",
          type: "template-input",
          placeholder: "0x... or {{NodeName.address}}",
          example: "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
          required: true,
        },
        {
          key: "blockTag",
          label: "Block Tag",
          type: "select",
          options: [
            {
              value: "latest",
              label: "Latest (mined transactions only)",
            },
            {
              value: "pending",
              label: "Pending (includes mempool transactions)",
            },
          ],
          defaultValue: "latest",
          helpTip:
            "Which count the nonce output reports. Both counts are always returned as latestNonce and pendingNonce.",
        },
        readFailOnErrorField(),
      ],
    },
    {
      slug: "decode-calldata",
      label: "Decode Calldata",
      description:
        "Decode raw transaction calldata into human-readable function calls with parameter names and values",
      category: "Web3",
      stepFunction: "decodeCalldataStep",
      stepImportPath: "decode-calldata",
      outputFields: [
        {
          field: "success",
          description: "Whether decoding succeeded",
        },
        {
          field: "selector",
          description: "4-byte function selector (e.g., 0xa9059cbb)",
        },
        {
          field: "functionName",
          description:
            "Decoded function name (e.g., transfer), or null if unknown",
        },
        {
          field: "functionSignature",
          description:
            "Full function signature (e.g., transfer(address,uint256)), or null if unknown",
        },
        {
          field: "parameters",
          description: "Array of decoded parameters with name, type, and value",
        },
        {
          field: "decodingSource",
          description:
            "How the function was identified: explorer, 4byte, manual-abi, selector-only, or none",
        },
        {
          field: "error",
          description: "Error message if decoding failed",
        },
      ],
      configFields: [
        {
          key: "calldata",
          label: "Calldata",
          type: "template-input",
          placeholder: "0x... or {{NodeName.calldata}}",
          example:
            "0xa9059cbb0000000000000000000000001234567890abcdef1234567890abcdef12345678000000000000000000000000000000000000000000000000000000003b9aca00",
          required: true,
        },
        {
          key: "contractAddress",
          label: "Contract Address",
          type: "template-input",
          placeholder:
            "0x... or {{NodeName.contractAddress}} (optional, for ABI lookup)",
          example: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
        },
        {
          key: "network",
          label: "Network",
          type: "chain-select",
          chainTypeFilter: "evm",
          placeholder: "Select network (required if contract address provided)",
        },
        {
          type: "group",
          label: "Advanced",
          defaultExpanded: false,
          fields: [
            {
              key: "abi",
              label: "ABI Override",
              type: "template-textarea",
              valueFormat: "json",
              placeholder: "Paste ABI JSON to use instead of auto-fetching",
              rows: 4,
            },
          ],
        },
      ],
    },
    {
      slug: "assess-risk",
      label: "Assess Transaction Risk",
      description:
        "AI-powered risk assessment that analyzes transaction calldata, value, and context to produce a risk score with detailed factors",
      category: "Web3",
      stepFunction: "assessRiskStep",
      stepImportPath: "assess-risk",
      outputFields: [
        {
          field: "success",
          description: "Whether the assessment completed",
        },
        {
          field: "riskLevel",
          description: "Risk level: low, medium, high, or critical",
        },
        {
          field: "riskScore",
          description: "Numeric risk score from 0 (safe) to 100 (critical)",
        },
        {
          field: "factors",
          description: "Array of identified risk factors",
        },
        {
          field: "decodedFunction",
          description: "The decoded function signature, or null if unknown",
        },
        {
          field: "reasoning",
          description: "AI-generated explanation of the risk assessment",
        },
        {
          field: "error",
          description:
            "Error message if assessment failed (riskLevel will be critical)",
        },
      ],
      configFields: [
        {
          key: "calldata",
          label: "Transaction Calldata",
          type: "template-input",
          placeholder: "0x... or {{NodeName.calldata}}",
          example:
            "0xa9059cbb0000000000000000000000001234567890abcdef1234567890abcdef12345678ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
          required: true,
        },
        {
          key: "contractAddress",
          label: "Contract Address",
          type: "template-input",
          placeholder: "0x... or {{NodeName.contractAddress}}",
          example: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
        },
        {
          key: "value",
          label: "Transaction Value",
          type: "template-input",
          placeholder: "0 or {{NodeName.value}}",
          example: "0",
        },
        {
          key: "chain",
          label: "Network",
          type: "chain-select",
          chainTypeFilter: "evm",
          placeholder: "Select network",
        },
        {
          key: "senderAddress",
          label: "Sender Address",
          type: "template-input",
          placeholder: "0x... or {{NodeName.sender}}",
        },
      ],
    },
    {
      slug: "query-events",
      label: "Query Contract Events",
      description:
        "Query historical smart contract events across a block range with automatic batching, optionally filtered by indexed argument values at the RPC. Can watch several events across several contracts in one node and return them as one merged list.",
      category: "Web3",
      stepFunction: "queryEventsStep",
      stepImportPath: "query-events",
      validateConfig: checkQueryEventsConfig,
      outputFields: [
        {
          field: "success",
          description:
            "Whether the query succeeded. Also true when failOnError is off and a failed query was softened; the data fields are null and `error` is set.",
        },
        {
          field: "events",
          description:
            "Array of decoded event objects with blockNumber, transactionHash, logIndex, and args. With multiple events or a contract address list, each object also carries contractAddress and eventName, and the list is ordered by blockNumber then logIndex across every entry.",
        },
        {
          field: "fromBlock",
          description: "Actual start block used",
        },
        {
          field: "toBlock",
          description:
            "Actual end block used (resolved from latest). With multiple events or a contract address list, a latest end stops a few blocks behind the head so every entry is scanned through the same block.",
        },
        {
          field: "eventCount",
          description:
            "Number of events returned. Counts events matching the indexed argument filter when one is set, not every occurrence of the event. With multiple events or a contract address list, counts the merged list.",
        },
        {
          field: "error",
          description:
            "Error message if the query failed. Also set when failOnError is off and a failed query was softened into success=true.",
        },
      ],
      configFields: [
        {
          key: "queryMode",
          label: "Query Mode",
          type: "select",
          options: [
            { value: "single", label: "Single event" },
            { value: "multiple", label: "Multiple events or contracts" },
            { value: "address-list", label: "One event, many contracts" },
          ],
          defaultValue: "single",
          helpTip:
            "Single event: one contract and one event. Multiple: a list of contract and event pairs on the selected network, each with its own ABI and optional filter, returned as one merged event list. One event, many contracts: one event on a list of contract addresses known at run time, for example from an earlier node.",
        },
        evmNetworkField(),
        {
          ...contractAddressField(),
          showWhen: SINGLE_EVENT_SHOW_WHEN,
        },
        {
          key: "abi",
          label: "Contract ABI",
          type: "abi-with-auto-fetch",
          contractAddressField: "contractAddress",
          contractInteractionType: "read",
          networkField: "network",
          rows: 6,
          required: true,
          showWhen: SINGLE_EVENT_SHOW_WHEN,
        },
        {
          key: "contractAddresses",
          label: "Contract Addresses",
          type: "template-textarea",
          rows: 3,
          required: true,
          placeholder: "{{@nodeId:Label.values}} or [\"0x...\", \"0x...\"]",
          helpTip:
            "A JSON array of contract addresses, usually a reference to an array from an earlier node. Up to 5,000 addresses; each is checked before any query runs and a repeated address is queried once.",
          showWhen: { field: "queryMode", equals: "address-list" },
        },
        {
          key: "abiFetchAddress",
          label: "Fetch ABI From",
          type: "template-input",
          placeholder: "0x... (one contract with the same ABI)",
          helpTip:
            "Optional. Only used to fetch the ABI; this contract is not queried unless it is in Contract Addresses.",
          showWhen: { field: "queryMode", equals: "address-list" },
        },
        {
          key: "abi",
          label: "Contract ABI",
          type: "abi-with-auto-fetch",
          contractAddressField: "abiFetchAddress",
          contractInteractionType: "read",
          networkField: "network",
          rows: 6,
          required: true,
          showWhen: { field: "queryMode", equals: "address-list" },
        },
        {
          key: "eventName",
          label: "Event Name",
          type: "abi-event-select",
          abiField: "abi",
          placeholder: "Select an event",
          required: true,
          showWhen: { field: "queryMode", notEquals: "multiple" },
        },
        {
          key: "eventArgs",
          label: "Filter by Indexed Arguments",
          type: "abi-event-args",
          abiField: "abi",
          abiEventField: "eventName",
          helpTip:
            "Optional. Filters at the RPC, so only matching logs are fetched. Only indexed parameters can be filtered this way. Omit a parameter to match any value for it.",
          showWhen: { field: "queryMode", notEquals: "multiple" },
        },
        {
          key: "eventQueries",
          label: "Events",
          type: "event-list-builder",
          required: true,
          contractInteractionType: "read",
          networkField: "network",
          helpTip:
            "Up to 20 contract and event pairs, all on the network above. Each has its own contract address, ABI, event and optional indexed argument filter. Events without a filter on the same contract share one RPC call.",
          showWhen: { field: "queryMode", equals: "multiple" },
        },
        {
          type: "group",
          label: "Block Range",
          defaultExpanded: true,
          fields: [
            {
              key: "blockCount",
              label: "Block Lookback",
              type: "template-input",
              placeholder: "Number of blocks to look back (default: 6500)",
              helpTip:
                "How many blocks to scan backwards from the end block. Default: 6500 (~1 day on Ethereum). Ignored if From Block is set.",
            },
            {
              key: "fromBlock",
              label: "From Block",
              type: "template-input",
              placeholder: "Start block number",
              helpTip:
                "Explicit start block. If set, Block Lookback is ignored.",
            },
            {
              key: "toBlock",
              label: "To Block",
              type: "template-input",
              placeholder: "End block number (default: latest)",
              helpTip:
                "End block for the query. Defaults to the latest block if left empty.",
            },
          ],
        },
        readFailOnErrorField(),
      ],
    },
    {
      slug: "query-transactions",
      label: "Query Transaction History",
      description:
        "Query historical transactions to a contract filtered by function calls and optionally by argument values. Uses block explorer APIs to find transactions when event logs are not available.",
      category: "Web3",
      stepFunction: "queryTransactionsStep",
      stepImportPath: "query-transactions",
      outputFields: [
        {
          field: "success",
          description:
            "Whether the query succeeded. Also true when failOnError is off and a failed query was softened; the data fields are null and `error` is set.",
        },
        {
          field: "transactions",
          description:
            "Array of decoded transaction objects with hash, from, value, blockNumber, timestamp, functionName, and args",
        },
        {
          field: "fromBlock",
          description: "Actual start block used",
        },
        {
          field: "toBlock",
          description: "Actual end block used",
        },
        {
          field: "totalFetched",
          description:
            "Total transactions fetched from explorer before filtering",
        },
        {
          field: "matchCount",
          description:
            "Number of transactions matching the function and argument filters",
        },
        {
          field: "contractAddressLink",
          description: "Block explorer link for the contract",
        },
        {
          field: "error",
          description:
            "Error message if the query failed. Also set when failOnError is off and a failed query was softened into success=true.",
        },
      ],
      configFields: [
        evmNetworkField(),
        contractAddressField(),
        {
          key: "abi",
          label: "Contract ABI",
          type: "abi-with-auto-fetch",
          contractAddressField: "contractAddress",
          networkField: "network",
          rows: 6,
          required: true,
        },
        {
          key: "abiFunction",
          label: "Function",
          type: "abi-function-select",
          abiField: "abi",
          functionFilter: "write",
          placeholder: "Select a function to filter by",
          required: true,
        },
        {
          key: "functionArgs",
          label: "Function Arguments",
          type: "abi-function-args",
          abiField: "abi",
          abiFunctionField: "abiFunction",
          helpTip:
            "Optional: filter by specific argument values. Leave empty to match all calls to the selected function.",
        },
        {
          type: "group",
          label: "Block Range",
          defaultExpanded: true,
          fields: [
            {
              key: "blockCount",
              label: "Block Lookback",
              type: "template-input",
              placeholder: "Number of blocks to look back (default: 6500)",
              helpTip:
                "How many blocks to scan backwards from the end block. Default: 6500 (~1 day on Ethereum). Ignored if From Block is set.",
            },
            {
              key: "fromBlock",
              label: "From Block",
              type: "template-input",
              placeholder: "Start block number",
              helpTip:
                "Explicit start block. If set, Block Lookback is ignored.",
            },
            {
              key: "toBlock",
              label: "To Block",
              type: "template-input",
              placeholder: "End block number (default: latest)",
              helpTip:
                "End block for the query. Defaults to the latest block if left empty.",
            },
          ],
        },
        readFailOnErrorField(),
      ],
    },
    {
      slug: "batch-read-contract",
      label: "Batch Read Contract",
      description:
        "Call one contract function with many argument sets, or on a list of contracts, in a single RPC call using Multicall3",
      category: "Web3",
      stepFunction: "batchReadContractStep",
      stepImportPath: "batch-read-contract",
      validateConfig: checkBatchReadConfig,
      outputFields: [
        {
          field: "success",
          description:
            "Whether the batch call succeeded. Also true when failOnError is off and a failed batch was softened; `results` is null and `error` is set. A single call reverting is reported in its own `results` entry and is unaffected by that setting.",
        },
        {
          field: "results",
          description:
            "Array of results in call order, each with { success, result, error? }. Null on a soft-failed (failOnError=false) batch.",
        },
        {
          field: "totalCalls",
          description: "Total number of calls executed",
        },
        {
          field: "error",
          description:
            "Error message if the entire batch failed. Also set when failOnError is off and a failed batch was softened into success=true.",
        },
      ],
      configFields: [
        {
          key: "inputMode",
          label: "Input Mode",
          type: "select",
          options: [
            {
              value: INPUT_MODE_UNIFORM,
              label: "Same function, multiple args",
            },
            {
              value: INPUT_MODE_MIXED,
              label: "Different contracts/functions",
            },
          ],
          defaultValue: INPUT_MODE_UNIFORM,
          required: true,
          helpTip:
            "Same function: one function called with many argument sets, or on a list of contracts (e.g. done() on every spell). Different contracts: each call has its own network, contract, function, and args.",
        },
        {
          key: "network",
          label: "Network",
          type: "chain-select",
          chainTypeFilter: "evm",
          placeholder: "Select network",
          required: true,
          showWhen: SHOW_WHEN_UNIFORM,
        },
        {
          key: "callsFrom",
          label: "Calls From",
          type: "select",
          options: [
            { value: CALLS_FROM_ROWS, label: "Rows I add here" },
            { value: CALLS_FROM_ARGS_LIST, label: "A list of argument sets" },
            {
              value: CALLS_FROM_ADDRESS_LIST,
              label: "A list of contract addresses",
            },
          ],
          defaultValue: CALLS_FROM_ROWS,
          helpTip:
            "Rows: add each call here. A list: take the calls from a JSON array, usually an earlier node's output, one call per entry, in order.",
          showWhen: SHOW_WHEN_UNIFORM,
        },
        {
          key: "contractAddress",
          label: "Contract Address",
          type: "template-input",
          placeholder: "0x... or {{NodeName.contractAddress}}",
          example: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
          required: true,
          showWhen: SHOW_WHEN_CONTRACT_ADDRESS,
        },
        {
          key: "contractAddresses",
          label: "Contract Addresses",
          type: "template-textarea",
          rows: 3,
          required: true,
          acceptsJsonArray: true,
          placeholder: '{{@node1:Label.result}} or ["0xabc...", "0xdef..."]',
          helpText:
            "One call per address, in order, all on the network above. Up to 5,000 addresses.",
          showWhen: SHOW_WHEN_ADDRESS_LIST,
        },
        {
          key: "abiFetchAddress",
          label: "Fetch ABI From",
          type: "template-input",
          placeholder: "0x... one contract with the same ABI (optional)",
          isAddressField: true,
          helpText:
            "Only used to fetch the ABI; it is not called. Or tick Use manual ABI and paste it.",
          showWhen: SHOW_WHEN_ADDRESS_LIST,
        },
        {
          key: "abi",
          label: "Contract ABI",
          type: "abi-with-auto-fetch",
          contractAddressField: "contractAddress",
          contractAddressFieldWhen: {
            field: "abiFetchAddress",
            showWhen: SHOW_WHEN_ADDRESS_LIST,
          },
          contractInteractionType: "read",
          networkField: "network",
          rows: 6,
          required: true,
          showWhen: SHOW_WHEN_UNIFORM,
        },
        {
          key: "abiFunction",
          label: "Function",
          type: "abi-function-select",
          abiField: "abi",
          placeholder: "Select a function",
          required: true,
          showWhen: SHOW_WHEN_UNIFORM,
        },
        {
          key: "argsList",
          label: "Args List",
          type: "args-list-builder",
          abiField: "abi",
          abiFunctionField: "abiFunction",
          helpTip:
            "Add argument sets for each call. Each row represents one call with the selected function's parameters.",
          showWhen: SHOW_WHEN_ROWS,
        },
        {
          key: "argsFromList",
          label: "Argument Sets",
          type: "template-textarea",
          rows: 3,
          required: true,
          acceptsJsonArray: true,
          placeholder:
            '{{@node1:Label.result}} or [["0xabc...", 5], ["0xdef...", 6]]',
          helpText:
            'One call per entry, in order. An entry is the call\'s arguments in order, e.g. ["0xabc...", 5]. For a function with one plain argument (address, number, string, bool, bytes or bytes32), an entry can be the bare value. A tuple is an object keyed by its member names. Up to 5,000 entries.',
          showWhen: SHOW_WHEN_ARGS_LIST,
        },
        {
          key: "functionArgs",
          label: "Function Arguments",
          type: "abi-function-args",
          abiField: "abi",
          abiFunctionField: "abiFunction",
          helpText:
            "These arguments go to every contract in the list. Fill in each one; only a string may be left blank.",
          showWhen: SHOW_WHEN_ADDRESS_LIST,
        },
        {
          key: "calls",
          label: "Calls",
          type: "call-list-builder",
          required: true,
          functionFilter: "read",
          contractInteractionType: "read",
          helpTip:
            "Add contract calls to batch. Each call has its own network, contract address, ABI, function, and arguments.",
          showWhen: { field: "inputMode", equals: INPUT_MODE_MIXED },
        },
        {
          type: "group",
          label: "Advanced",
          defaultExpanded: false,
          fields: [
            {
              key: "batchSize",
              label: "Batch Size",
              type: "number",
              placeholder: "100",
              defaultValue: "100",
              min: 1,
              max: 500,
              helpTip:
                "Maximum calls per Multicall3 request. Lower values reduce RPC payload size.",
            },
          ],
        },
        readFailOnErrorField(
          "When off, a failed read passes a soft error to the next node instead of failing the run: a failed batch, a problem with the ABI, function or arguments, a bad Argument Sets entry, an empty list ([]) or one over the size limits. Only problems that leave the step with nowhere to call still fail the run: a missing or unknown network, unresolved RPC config, a missing or invalid Contract Address, or a Contract Addresses that is blank, not a list or has a bad entry. In Different contracts/functions mode, so does a call that is not an object or has no valid network or address."
        ),
      ],
    },
    {
      slug: "batch-write-contract",
      validateConfig: checkSimulationConfig,
      label: "Batch Write Contract",
      description:
        "Send multiple write calls as a single on-chain transaction via Multicall3. Each call carries its own contract, ABI, and function. Every call executes with msg.sender set to the Multicall3 contract, not your organization wallet: any call whose behavior depends on msg.sender (an approve() sets Multicall3's allowance, not the wallet's; an ownerOnly-style check fails) will not behave like a direct call from your wallet.",
      category: "Web3",
      requiresCredentials: true,
      stepFunction: "batchWriteContractStep",
      stepImportPath: "batch-write-contract",
      outputFields: [
        {
          field: "success",
          description:
            "Whether the step completed. True for a real successful broadcast. Also true when failOnError is off and an execution failure (signer/RPC/whole-batch revert) was softened; check `error` to tell them apart.",
        },
        {
          field: "transactionHash",
          description:
            "The transaction hash of the batch write. Present on a successful broadcast. Absent on a soft-failed (failOnError=false) call, on a revert, and on a pre-broadcast failure.",
        },
        {
          field: "chainId",
          description: "Chain the transaction was broadcast on.",
        },
        transactionLinkOutput(),
        {
          field: "gasUsed",
          description: "Gas cost in wei for the whole batch",
        },
        {
          field: "gasUsedUnits",
          description: "Gas units consumed by the whole batch",
        },
        {
          field: "effectiveGasPrice",
          description: "Effective gas price paid",
        },
        {
          field: "results",
          description:
            "Per-call outcome in call order: [{ success, result, error? }], decoded from a pre-broadcast simulation of the same batch this transaction executes.",
        },
        {
          field: "totalCalls",
          description: "Total number of calls in the batch",
        },
        {
          field: "error",
          description:
            "Error message if the batch failed, or the softened error when failOnError is off",
        },
        {
          field: "rejection",
          description:
            "Classified revert kind when the batch was rejected on-chain, when it could be determined",
        },
        simulationOutput(),
        {
          field: "resultsSimulation",
          description:
            "With Next block, the predicted block the per-call check before the send ran against. It differs from simulation when a new block or slot came before the send, which then checked again.",
        },
        ...sendRouteOutputFields(),
        broadcastOutput(),
      ],
      configFields: [
        evmNetworkField(),
        sendModeField("web3/batch-write-contract"),
        {
          key: "calls",
          label: "Calls",
          type: "call-list-builder",
          required: true,
          functionFilter: "write",
          contractInteractionType: "write",
          hideNetworkColumn: true,
          helpTip:
            "Each call carries its own contract address, ABI, and function; args is positional and must match that call's selected function. All calls still run on this action's single selected Network above and broadcast as one signed transaction, with msg.sender set to the Multicall3 contract, not your wallet. Avoid batching msg.sender-gated calls (like approve()) here, since they would grant Multicall3 the allowance or permission, not your organization wallet.",
        },
        {
          key: "isolateCallFailures",
          label: "Isolate Call Failures",
          type: "select",
          options: [
            {
              value: "true",
              label: "On, a failed call does not block the rest",
            },
            {
              value: "false",
              label: "Off, any failed call reverts the entire batch",
            },
          ],
          defaultValue: "true",
          helpTip:
            "When on, one call reverting does not block the others: the transaction still succeeds and the failed call is reported in `results`. When off, any single call reverting reverts the entire batch, and since this transaction races the state read that produced `calls`, a job already worked by someone else can revert the whole batch.",
        },
        {
          key: "failOnError",
          label: "Fail workflow on error",
          type: "fail-on-error-switch",
          defaultValue: "true",
          helpTip:
            "When off, a failed batch send (signer/RPC error, or the whole tx reverting) passes a soft error to the next node instead of failing the run. Config/validation problems (bad ABI, missing function, malformed calls JSON) always fail the run regardless of this setting. With Simulate at set to Next block, an RPC that cannot simulate the next block also always fails the run.",
        },
        {
          type: "group",
          label: "Advanced",
          defaultExpanded: false,
          fields: [
            {
              key: "gasLimitMultiplier",
              label: "Gas Limit",
              type: "gas-limit-multiplier",
              networkField: "network",
              actionSlug: "batch-write-contract",
            },
            priorityFeeConfigField(),
            maxFeeConfigField(),
            simulateAtField(),
            simulateTimestampOffsetField(),
          ],
        },
      ],
    },
    {
      slug: "approve-token",
      label: "Approve ERC20 Token",
      description:
        "Approve a spender contract to spend ERC20 tokens on behalf of your wallet (required before swaps and DeFi interactions)",
      category: "Web3",
      requiresCredentials: true,
      stepFunction: "approveTokenStep",
      stepImportPath: "approve-token",
      outputFields: [
        {
          field: "success",
          description: "Whether the approval succeeded",
        },
        {
          field: "transactionHash",
          description: "The transaction hash of the approval",
        },
        receiptChainIdOutput(),
        transactionLinkOutput(),
        {
          field: "gasUsed",
          description: "Gas cost in wei",
        },
        {
          field: "approvedAmount",
          description:
            'The approved amount (human-readable, or "unlimited" for max approval)',
        },
        {
          field: "spender",
          description: "The spender address that was approved",
        },
        tokenSymbolOutput(),
        {
          field: "executedCall.functionName",
          description:
            "Function that actually executed on the token contract, recovered by tracing the transaction. Identical for sponsored and direct sends.",
        },
        executedCallContractAddressOutput(),
        executedCallArgsOutput(),
        executedCallFromOutput(),
        executedCallSponsoredOutput(),
        executedCallRevertedOutput(),
        ...sendRouteOutputFields(),
        {
          field: "error",
          description: "Error message if the approval failed",
        },
      ],
      configFields: [
        evmNetworkField(),
        sendModeField("web3/approve-token"),
        tokenConfigField(),
        {
          key: "spenderAddress",
          label: "Spender Address",
          type: "template-input",
          placeholder: "0x... or {{NodeName.address}}",
          example: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
          required: true,
        },
        {
          key: "amount",
          label: "Amount",
          type: "template-input",
          placeholder: '100.50 or "max" for unlimited',
          example: "max",
          required: true,
        },
        {
          type: "group",
          label: "Advanced",
          defaultExpanded: false,
          fields: [
            {
              key: "gasLimitMultiplier",
              label: "Gas Limit",
              type: "gas-limit-multiplier",
              networkField: "network",
              actionSlug: "approve-token",
              ignoredWhenSponsored: true,
            },
            sponsorGasField(),
          ],
        },

      ],
    },
    {
      slug: "check-allowance",
      label: "Check ERC20 Allowance",
      description:
        "Check the current ERC20 token spending allowance granted by an owner to a spender",
      category: "Web3",
      stepFunction: "checkAllowanceStep",
      stepImportPath: "check-allowance",
      outputFields: [
        {
          field: "success",
          description:
            "Whether the allowance check succeeded. Also true when failOnError is off and a failed read was softened; the allowance fields are null and `error` is set.",
        },
        {
          field: "allowance",
          description: "Current allowance in human-readable format",
        },
        {
          field: "allowanceRaw",
          description: "Current allowance in raw units (wei string)",
        },
        tokenSymbolOutput(),
        checkErrorOutput(),
      ],
      configFields: [
        evmNetworkField(),
        tokenConfigField(),
        {
          key: "ownerAddress",
          label: "Owner Address",
          type: "template-input",
          placeholder: "0x... or {{NodeName.address}}",
          example: "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
          required: true,
        },
        {
          key: "spenderAddress",
          label: "Spender Address",
          type: "template-input",
          placeholder: "0x... or {{NodeName.address}}",
          example: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
          required: true,
        },
        readFailOnErrorField(),
      ],
    },
    {
      slug: "check-approval-exploits",
      label: "Check Known Approval Exploits",
      description:
        "Match supplied token and spender pairs against Revoke.cash's public known approval exploit list on the selected chain. This does not discover approvals, read allowances or Permit2 state, or certify safety; not_listed means only that no match exists in the retrieved list revision.",
      category: "Web3",
      stepFunction: "checkApprovalExploitsStep",
      stepImportPath: "check-approval-exploits",
      outputFields: [
        {
          field: "success",
          description:
            "Whether the lookup completed. Also true when failOnError is off and a failed lookup was softened; lookupStatus remains error and result fields remain null.",
        },
        {
          field: "lookupStatus",
          description:
            "complete when the full source snapshot was checked, otherwise error",
        },
        {
          field: "results",
          description:
            "One result per supplied pair with its input index, token, spender, matched or not_listed status, and every matching incident. Incident amount is historical source data, not the wallet's value at risk.",
        },
        {
          field: "matchedPairCount",
          description:
            "Number of supplied pairs whose spender matched at least one incident on the selected chain",
        },
        {
          field: "chainCoverage",
          description:
            "Coverage of the selected chain in the retrieved source revision: chainId, incidentCount, and unique listedAddressCount. Zero counts mean the source has no entries for that chain, so not_listed provides no chain-specific evidence.",
        },
        {
          field: "source",
          description:
            "Revoke.cash exploit-list repository, exact commit revision, and retrieval time",
        },
        {
          field: "coverage",
          description:
            "Explicit limits of the lookup, including that not_listed is not a safety verdict",
        },
        {
          field: "error",
          description:
            "Error message when lookupStatus is error, including softened failures",
        },
      ],
      configFields: [
        evmNetworkField(),
        {
          key: "approvalPairs",
          label: "Token and Spender Pairs",
          type: "json-editor",
          placeholder:
            '[{"tokenAddress":"0x...","spenderAddress":"0x..."}]',
          example:
            '[{"tokenAddress":"0x6B175474E89094C44Da98b954EedeAC495271d0F","spenderAddress":"0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45"}]',
          helpTip:
            "JSON array with 1 to 100 tokenAddress and spenderAddress pairs. Template references may be used inside the JSON string. Token addresses keep results tied to the approval being checked; exploit matching uses spender address plus the selected chain.",
          required: true,
        },
        readFailOnErrorField(),
      ],
    },
    {
      slug: "write-contract",
      validateConfig: checkSimulationConfig,
      label: "Write Contract",
      description: "Write data to a smart contract (state-changing functions)",
      category: "Web3",
      requiresCredentials: true,
      stepFunction: "writeContractStep",
      stepImportPath: "write-contract",
      outputFields: [
        {
          field: "success",
          description:
            "Whether the step completed. True for a real successful write. Also true when failOnError is off and an execution failure (signer/RPC/revert) was softened; check `error` to tell the two apart.",
        },
        {
          field: "transactionHash",
          description:
            "The transaction hash of the write. Present on a successful write, and also on a genuine (non-softened) on-chain revert, since the transaction still reached the chain. Absent on a soft-failed (failOnError=false) call and on a pre-broadcast failure (signer/RPC/config error).",
        },
        receiptChainIdOutput(),
        {
          field: "result",
          description: "The contract function return value (if any)",
        },
        {
          field: "executedCall.functionName",
          description:
            "Function that actually executed on the target contract, recovered by tracing the transaction. Identical for sponsored and direct sends.",
        },
        executedCallContractAddressOutput(),
        executedCallArgsOutput(),
        executedCallFromOutput(),
        executedCallSponsoredOutput(),
        executedCallRevertedOutput(),
        ...sendRouteOutputFields(),
        ...bundleOutputFields(),
        {
          field: "error",
          description:
            "Error message if the call failed. Also set when failOnError is off and an execution failure was softened into success=true, e.g. 'Contract call failed: Error(Splitter/kicked-too-soon)'. Match this string in a downstream Condition node (contains/matchesRegex) to filter known errors from ones that should alert.",
        },
        simulationOutput(),
        broadcastOutput(),
      ],
      configFields: [
        evmNetworkField(),
        sendModeField("web3/write-contract"),
        ...bundleSettingsFields(),
        contractAddressField(),
        {
          key: "abi",
          label: "Contract ABI",
          type: "abi-with-auto-fetch",
          contractAddressField: "contractAddress",
          contractInteractionType: "write",
          networkField: "network",
          rows: 6,
          required: true,
        },
        {
          key: "abiFunction",
          label: "Function",
          type: "abi-function-select",
          abiField: "abi",
          functionFilter: "write",
          placeholder: "Select a function",
          required: true,
        },
        {
          key: "ethValue",
          label: "Payable Value",
          type: "protocol-eth-value",
          placeholder: "payableAmount",
          helpTip:
            "Amount of native token (e.g. ETH, MATIC) to send with this payable function call. Specified in whole units, not wei.",
          showWhen: {
            computed: "abiFunctionMutability",
            abiField: "abi",
            functionField: "abiFunction",
            equals: "payable",
          },
        },
        {
          key: "functionArgs",
          label: "Function Arguments",
          type: "abi-function-args",
          abiField: "abi",
          abiFunctionField: "abiFunction",
        },
        {
          key: "failOnError",
          label: "Fail workflow on error",
          type: "fail-on-error-switch",
          defaultValue: "true",
          helpTip:
            "When off, a failed send (signer/RPC error or an on-chain revert) passes a soft error to the next node instead of failing the run. Config/validation problems (bad ABI, missing function, unresolved RPC) always fail the run regardless of this setting. With Simulate at set to Next block, an RPC that cannot simulate the next block also always fails the run.",
        },
        {
          type: "group",
          label: "Advanced",
          defaultExpanded: false,
          fields: [
            {
              key: "gasLimitMultiplier",
              label: "Gas Limit",
              type: "gas-limit-multiplier",
              networkField: "network",
              actionSlug: "write-contract",
              ignoredWhenSponsored: true,
            },
            priorityFeeConfigField(UNSPONSORED_ONLY_ENABLED_WHEN),
            maxFeeConfigField(UNSPONSORED_ONLY_ENABLED_WHEN),
            sponsorGasField(),
            simulateAtField(),
            simulateTimestampOffsetField(),
          ],
        },

      ],
    },
    {
      slug: "paid-request",
      label: "Paid Request (x402)",
      description:
        "Call an HTTP endpoint that may require x402 payment. When the endpoint answers 402, the quoted USDC is paid on Base from the org's Turnkey wallet and the request is retried with the payment. Free responses pass through without signing.",
      category: "Web3",
      requiresCredentials: true,
      egress: "user-destination",
      stepFunction: "paidRequestStep",
      stepImportPath: "paid-request",
      outputFields: [
        {
          field: "success",
          description: "Whether the request completed",
        },
        {
          field: "paid",
          description:
            "Whether the endpoint answered 402 and was paid. False when the response was free.",
        },
        {
          field: "status",
          description: "HTTP status of the final response",
        },
        {
          field: "data",
          description: "Parsed body of the final response",
        },
        {
          field: "amountUsdc",
          description:
            "USDC amount paid, present only when paid is true",
        },
        {
          field: "payTo",
          description:
            "Payee address the quote paid to, present only when paid is true",
        },
        {
          field: "nonce",
          description:
            "EIP-3009 authorization nonce of the payment, present only when paid is true",
        },
        {
          field: "paymentResponse",
          description:
            "Decoded PAYMENT-RESPONSE settlement from the seller, present when the seller returns one after a payment",
        },
        {
          field: "error",
          description: "Error message if the request failed",
        },
        {
          field: "code",
          description:
            "Machine-readable error code: VALIDATION | FEATURE_DISABLED | LISTED_WORKFLOW | NO_WALLET | DAILY_CAP | POLICY_BLOCKED | UPSTREAM | HTTP | UNKNOWN",
        },
      ],
      configFields: [
        {
          key: "url",
          label: "URL",
          type: "template-input",
          placeholder: "https://api.example.com/paid-endpoint",
          example: "https://api.example.com/paid-endpoint",
          required: true,
        },
        {
          key: "method",
          label: "Method",
          type: "select",
          options: [
            { value: "GET", label: "GET" },
            { value: "POST", label: "POST" },
            { value: "PUT", label: "PUT" },
            { value: "PATCH", label: "PATCH" },
            { value: "DELETE", label: "DELETE" },
          ],
          defaultValue: "POST",
        },
        {
          key: "headers",
          label: "Headers",
          type: "template-textarea",
          valueFormat: "json",
          placeholder: '{ "Content-Type": "application/json" }',
          rows: 3,
          helpTip:
            "Request headers as a JSON object. The PAYMENT-SIGNATURE header is set automatically when a 402 is paid.",
        },
        {
          key: "body",
          label: "Body",
          type: "template-textarea",
          placeholder: '{"key": "value"}',
          rows: 4,
          helpTip: "Request body, sent verbatim. Ignored for GET and HEAD.",
        },
        {
          key: "maxPriceUsdc",
          label: "Max Price (USDC)",
          type: "text",
          placeholder: "0.25",
          example: "0.25",
          required: true,
          literalOnly: true,
          helpTip:
            "The maximum USDC this step will pay for one request. Set it here, as a literal: a quote above this is refused, a 100 USDC per-payment ceiling applies regardless, and an organization-wide daily cap bounds all Paid Request payments together.",
        },
        {
          key: "expectedPayTo",
          label: "Expected Payee",
          type: "text",
          placeholder: "0x...",
          required: true,
          literalOnly: true,
          clearOnForeignCopy: true,
          helpTip:
            "Required. Only a quote paying to this address is accepted; any other payee is refused. Type the address yourself: a duplicate into another organization, or an import, clears it, so a copied step cannot pay an address the copying author never typed.",
          isAddressField: true,
        },
        {
          key: "timeout",
          label: "Timeout (seconds)",
          type: "template-input",
          placeholder: "5",
          helpTip:
            "Per-request timeout in seconds. Defaults to 5, clamped to 1-30.",
        },
      ],
    },
    {
      slug: "sign-typed-data",
      label: "Sign Typed Data (EIP-712)",
      description:
        "Produce an EIP-712 signature over a typed-data payload using the org's Turnkey-backed wallet, for off-chain signed intents. Fund-moving authorizations (permits, transfer authorizations, delegations) are refused on this step.",
      category: "Web3",
      requiresCredentials: true,
      stepFunction: "signTypedDataStep",
      stepImportPath: "sign-typed-data",
      outputFields: [
        {
          field: "success",
          description: "Whether the signing succeeded",
        },
        {
          field: "signature",
          description:
            "65-byte 0x-prefixed secp256k1 signature with Ethereum v+27 parity offset",
        },
        {
          field: "signer",
          description:
            "EIP-55 checksummed address of the signer (the org's wallet)",
        },
        {
          field: "error",
          description: "Error message if signing failed",
        },
        {
          field: "code",
          description:
            "Machine-readable error code: VALIDATION | NO_WALLET | POLICY_BLOCKED | UPSTREAM | UNKNOWN",
        },
      ],
      configFields: [
        {
          key: "typedData",
          label: "EIP-712 Typed Data",
          type: "json-editor",
          placeholder:
            '{"domain": {...}, "types": {...}, "primaryType": "...", "message": {...}}',
          required: true,
        },
      ],
    },
  ],
};

// Auto-register on import
registerIntegration(web3Plugin);

export default web3Plugin;
