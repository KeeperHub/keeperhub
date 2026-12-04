/**
 * KeeperHub Extensions
 *
 * Registers KeeperHub-specific field renderers, integration handlers,
 * branding, and component slots using the extension registry system.
 *
 * This file should be imported early in the app lifecycle to ensure
 * extensions are registered before components are rendered.
 */

import { useAtomValue } from "jotai";
import { Info } from "lucide-react";
import { KeeperHubLogo } from "@/components/icons/keeperhub-logo";
import { SendGridConnectionSection } from "@/components/settings/sendgrid-connection-section";
import { Web3WalletSection } from "@/components/settings/web3-wallet-section";
import { Label } from "@/components/ui/label";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { AbiEventArgsField } from "@/components/workflow/config/abi-event-args-field";
import { AbiEventSelectField } from "@/components/workflow/config/abi-event-select-field";
import { AbiWithAutoFetchField } from "@/components/workflow/config/abi-with-auto-fetch-field";
import { ArgsListField } from "@/components/workflow/config/args-list-field";
import { ArrayInputField } from "@/components/workflow/config/array-input-field";
import { CallListField } from "@/components/workflow/config/call-list-field";
import { ChainSelectField } from "@/components/workflow/config/chain-select-field";
import { CodeEditorField } from "@/components/workflow/config/code-editor-field";
import { EventListField } from "@/components/workflow/config/event-list-field";
import { GasLimitMultiplierField } from "@/components/workflow/config/gas-limit-multiplier-field";
import { PagerDutyPreviewField } from "@/components/workflow/config/pagerduty-preview-field";
import {
  PagerDutyBackupConnectionField,
  PagerDutyEscalationPolicyField,
  PagerDutyFromEmailNotice,
  PagerDutyPriorityField,
  PagerDutyServiceField,
  PagerDutyTestNodeButton,
  PagerDutyTriggerNodeField,
} from "@/components/workflow/config/pagerduty-resource-field";
// Imported statically: client-only like this file, and a jsdom test renders it.
import {
  ProtocolBoolField,
  protocolBoolFieldValue,
} from "@/components/workflow/config/protocol-fields/protocol-bool-field";
import { RpcConfigSelectField } from "@/components/workflow/config/rpc-config-select-field";
import {
  EditorChangeNotice,
  SendModeField,
  useEditorNotice,
} from "@/components/workflow/config/send-mode-field";
import { TOGGLE_FIELD_RENDERERS } from "@/components/workflow/config/toggle-field-renderers";
import { TokenSelectField } from "@/components/workflow/config/token-select-field";
import { UnixTimeField } from "@/components/workflow/config/unix-time-field";
import { integrationsAtom } from "@/lib/integrations-store";
import {
  normalizeProtocolArrayValue,
  serializeProtocolArrayValue,
  solidityArrayItemType,
} from "@/lib/protocol-array-value";
import {
  type FieldRendererContext,
  registerBranding,
  registerFieldRenderer,
  registerIntegrationFormHandler,
} from "@/lib/workflow/editor/extension-registry";
import { chooseNetwork } from "@/lib/workflow/editor/send-mode-editor";
import { evaluateShowWhen } from "@/lib/workflow/editor/show-when";
import { RPC_SELECTION_FIELD_TYPE } from "@/lib/workflow/rpc-selection-field";
import { nodesAtom } from "@/lib/workflow/store";

// ============================================================================
// Register Custom Field Renderers
// ============================================================================

/**
 * ABI with Auto-Fetch Field
 * Allows users to paste an ABI or auto-fetch it from Etherscan
 */
registerFieldRenderer(
  "abi-with-auto-fetch",
  ({ field, config, onUpdateConfig, disabled }) => {
    const override = field.contractAddressFieldWhen;
    const fetchElsewhere = Boolean(
      override && evaluateShowWhen(override.showWhen, config)
    );
    const contractAddressField =
      fetchElsewhere && override
        ? override.field
        : field.contractAddressField || "contractAddress";
    const networkField = field.networkField || "network";
    const value =
      (config[field.key] as string | undefined) || field.defaultValue || "";

    return (
      <div className="space-y-2" key={field.key}>
        <Label className="ml-1" htmlFor={field.key}>
          {field.label}
        </Label>
        <AbiWithAutoFetchField
          autoFetchPlaceholder={
            fetchElsewhere
              ? "ABI will be fetched automatically when Fetch ABI From and Network are set"
              : undefined
          }
          config={config}
          contractAddressField={contractAddressField}
          contractInteractionType={field.contractInteractionType}
          disabled={disabled}
          field={field}
          networkField={networkField}
          onChange={(val: unknown) => onUpdateConfig(field.key, val)}
          onUpdateConfig={onUpdateConfig}
          value={value}
        />
      </div>
    );
  }
);

/** A network select; a network without the current Send as choice sets it to Normal, with Undo. */
function NetworkSelectField({
  field,
  config,
  onUpdateConfig,
  disabled,
}: FieldRendererContext) {
  const { notice, apply, undo, canUndo, close } = useEditorNotice(
    "network",
    config,
    onUpdateConfig,
    field.key
  );
  const value =
    (config[field.key] as string | undefined) || field.defaultValue || "";

  return (
    <div className="space-y-2">
      <ProtocolFieldLabel field={field} />
      <ChainSelectField
        allowedChainIds={field.allowedChainIds}
        chainTypeFilter={field.chainTypeFilter}
        disabled={disabled}
        field={field}
        onChainChosen={(chain) =>
          apply(chooseNetwork(config, chain, field.key))
        }
        onChange={(val: unknown) => onUpdateConfig(field.key, val)}
        value={value}
      />
      <div aria-atomic="false" aria-live="polite" role="status">
        {notice && (
          <EditorChangeNotice
            action={
              disabled || !canUndo
                ? undefined
                : { label: "Undo", onClick: undo }
            }
            onClose={close}
            testId="network-send-mode-notice"
            text={notice.text}
          />
        )}
      </div>
    </div>
  );
}

registerFieldRenderer("chain-select", (context) => (
  <NetworkSelectField key={context.field.key} {...context} />
));

/**
 * RPC Config Select Field
 * Which RPC endpoints a node uses: auto, KeeperHub, or one of the
 * organization's configs for the node's network
 */
registerFieldRenderer(
  RPC_SELECTION_FIELD_TYPE,
  ({ field, config, onUpdateConfig, disabled }) => (
    <div className="space-y-2" key={field.key}>
      <ProtocolFieldLabel field={field} />
      <RpcConfigSelectField
        config={config}
        disabled={disabled}
        field={field}
        onUpdateConfig={onUpdateConfig}
      />
    </div>
  )
);

/**
 * Token Select Field
 * Toggle between supported tokens (stablecoins) and custom token address
 * In supported mode, shows multi-select of system stablecoins
 * In custom mode, shows text input for any ERC20 address
 */
registerFieldRenderer(
  "token-select",
  ({ field, config, onUpdateConfig, disabled }) => {
    const networkField = field.networkField || "network";

    return (
      <div className="space-y-2" key={field.key}>
        <ProtocolFieldLabel field={field} />
        <TokenSelectField
          config={config}
          disabled={disabled}
          field={field}
          networkField={networkField}
          onUpdateConfig={onUpdateConfig}
        />
      </div>
    );
  }
);

/**
 * ABI Event Select Field
 * Dynamic dropdown that parses ABI and shows available events (type === "event")
 */
registerFieldRenderer(
  "abi-event-select",
  ({ field, config, onUpdateConfig, disabled }) => {
    const abiField = field.abiField || "abi";
    const abiValue = (config[abiField] as string | undefined) || "";
    const value =
      (config[field.key] as string | undefined) || field.defaultValue || "";

    return (
      <div className="space-y-2" key={field.key}>
        <ProtocolFieldLabel field={field} />
        <AbiEventSelectField
          abiValue={abiValue}
          disabled={disabled}
          field={field}
          onChange={(val: unknown) => onUpdateConfig(field.key, val)}
          value={value}
        />
      </div>
    );
  }
);

/**
 * ABI Event Args Field
 * One input per indexed parameter of the selected event, with the ones no
 * topic can match on disabled rather than offered and left to fail at the RPC.
 */
registerFieldRenderer(
  "abi-event-args",
  ({ field, config, onUpdateConfig, disabled }) => {
    const rawAbi = config[field.abiField || "abi"];
    const abiValue = typeof rawAbi === "string" ? rawAbi : "";
    const rawEvent = config[field.abiEventField || "eventName"];
    const eventValue = typeof rawEvent === "string" ? rawEvent : "";
    // Passed through as stored: the step accepts the filter as a JSON string
    // or as an object, and the field reads both.
    const rawValue = config[field.key];
    const value =
      rawValue === undefined || rawValue === null || rawValue === ""
        ? (field.defaultValue ?? "")
        : rawValue;

    return (
      <div className="space-y-2" key={field.key}>
        <ProtocolFieldLabel field={field} />
        <AbiEventArgsField
          abiValue={abiValue}
          disabled={disabled}
          eventValue={eventValue}
          field={field}
          onChange={(val: unknown) => onUpdateConfig(field.key, val)}
          value={value}
        />
      </div>
    );
  }
);

/**
 * Gas Limit Multiplier Field
 * Number input with dynamic chain default display and helper text
 */
registerFieldRenderer(
  "gas-limit-multiplier",
  ({ field, config, onUpdateConfig, disabled }) => {
    const value =
      (config[field.key] as string | undefined) || field.defaultValue || "";

    return (
      <div className="space-y-2" key={field.key}>
        <Label className="ml-1" htmlFor={field.key}>
          {field.label}
        </Label>
        <GasLimitMultiplierField
          config={config}
          disabled={disabled}
          field={field}
          onChange={(val: unknown) => onUpdateConfig(field.key, val)}
          value={value}
        />
      </div>
    );
  }
);

/**
 * Code Editor Field
 * Monaco-based JavaScript editor for the Code plugin
 */
registerFieldRenderer(
  "code-editor",
  ({ field, config, onUpdateConfig, disabled }) => {
    const value =
      (config[field.key] as string | undefined) || field.defaultValue || "";

    return (
      <div className="space-y-2" key={field.key}>
        <ProtocolFieldLabel field={field} />
        <CodeEditorField
          disabled={disabled}
          label={field.label}
          onChange={(val: unknown) => onUpdateConfig(field.key, val)}
          placeholder={field.placeholder}
          value={value}
        />
      </div>
    );
  }
);

/**
 * JSON Editor Field
 * Monaco-based JSON editor for structured data input
 */
registerFieldRenderer(
  "json-editor",
  ({ field, config, onUpdateConfig, disabled }) => {
    const value =
      (config[field.key] as string | undefined) || field.defaultValue || "";

    return (
      <div className="space-y-2" key={field.key}>
        <ProtocolFieldLabel field={field} />
        <CodeEditorField
          disabled={disabled}
          height="160px"
          label={field.label}
          language="json"
          onChange={(val: unknown) => onUpdateConfig(field.key, val)}
          placeholder={field.placeholder}
          value={value}
        />
      </div>
    );
  }
);

/**
 * Call List Builder Field
 * Dynamic list of contract call rows for batch-read-contract mixed mode
 * Each row configures: network, contract address, ABI, function, and arguments
 */
registerFieldRenderer(
  "call-list-builder",
  ({ field, config, onUpdateConfig, disabled }) => {
    const value =
      (config[field.key] as string | undefined) ?? field.defaultValue ?? "";

    return (
      <div className="space-y-2" key={field.key}>
        <ProtocolFieldLabel field={field} />
        <CallListField
          actionConfig={config}
          disabled={disabled}
          field={field}
          onChange={(val: string) => onUpdateConfig(field.key, val)}
          value={value}
        />
      </div>
    );
  }
);

/**
 * Event List Builder Field
 * Dynamic list of contract and event rows for query-events multiple mode
 * Each row configures: contract address, ABI, event, and indexed argument filter
 */
registerFieldRenderer(
  "event-list-builder",
  ({ field, config, onUpdateConfig, disabled }) => (
    <div className="space-y-2" key={field.key}>
      <ProtocolFieldLabel field={field} />
      <EventListField
        actionConfig={config}
        disabled={disabled}
        field={field}
        onChange={(val: string) => onUpdateConfig(field.key, val)}
        value={config[field.key] ?? field.defaultValue ?? ""}
      />
    </div>
  )
);

/**
 * Args List Builder Field
 * Dynamic list of argument sets for batch-read-contract uniform mode
 * Each row shows labeled inputs based on the selected function's ABI signature
 */
registerFieldRenderer(
  "args-list-builder",
  ({ field, config, onUpdateConfig, disabled }) => {
    const abiField = field.abiField || "abi";
    const functionField = field.abiFunctionField || "abiFunction";
    const abiValue = (config[abiField] as string | undefined) ?? "";
    const functionValue = (config[functionField] as string | undefined) ?? "";
    const value =
      (config[field.key] as string | undefined) ?? field.defaultValue ?? "";

    return (
      <div className="space-y-2" key={field.key}>
        <Label className="ml-1" htmlFor={field.key}>
          {field.label}
        </Label>
        <ArgsListField
          abiValue={abiValue}
          disabled={disabled}
          field={field}
          functionValue={functionValue}
          onChange={(val: string) => onUpdateConfig(field.key, val)}
          value={value}
        />
      </div>
    );
  }
);

/**
 * Shared label for protocol fields. Shows the field label, required asterisk,
 * and an info tooltip with helpTip text and optional docs link.
 */
function ProtocolFieldLabel({
  field,
}: {
  field: {
    key: string;
    label: string;
    required?: boolean;
    helpTip?: string;
    docUrl?: string;
  };
}): React.ReactNode {
  const hasDocUrl = Boolean(field.docUrl);

  const infoIcon = (
    <Info
      className={`h-3.5 w-3.5 shrink-0 text-muted-foreground ${hasDocUrl ? "cursor-pointer hover:text-primary" : "cursor-help"}`}
    />
  );

  const handleInfoClick = (): void => {
    if (field.docUrl) {
      window.open(field.docUrl, "_blank", "noopener,noreferrer");
    }
  };

  return (
    <Label className="ml-1 flex items-center gap-1.5" htmlFor={field.key}>
      {field.label}
      {field.required && <span className="text-red-500">*</span>}
      {field.helpTip && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              className="inline-flex"
              onClick={handleInfoClick}
              type="button"
            >
              {infoIcon}
            </button>
          </TooltipTrigger>
          <TooltipContent
            className={`max-w-xs whitespace-pre-line ${hasDocUrl ? "cursor-pointer" : ""}`}
            onClick={handleInfoClick}
            side="top"
          >
            {field.helpTip}
          </TooltipContent>
        </Tooltip>
      )}
    </Label>
  );
}

/**
 * Protocol Address Field
 * Address input with checksum display, validation, and address book support
 */
registerFieldRenderer(
  "protocol-address",
  ({ field, config, onUpdateConfig, disabled }) => {
    const { ProtocolAddressField } =
      require("@/components/workflow/config/protocol-fields/protocol-address-field") as typeof import("@/components/workflow/config/protocol-fields/protocol-address-field");
    const value =
      (config[field.key] as string | undefined) || field.defaultValue || "";

    return (
      <div className="space-y-2" key={field.key}>
        <ProtocolFieldLabel field={field} />
        <ProtocolAddressField
          config={config}
          disabled={disabled}
          fieldKey={field.key}
          onChange={(val: unknown) => onUpdateConfig(field.key, val)}
          placeholder={field.placeholder}
          value={value}
        />
      </div>
    );
  }
);

/**
 * Protocol Uint Field
 * Numeric text input with non-negative integer validation
 */
registerFieldRenderer(
  "protocol-uint",
  ({ field, config, onUpdateConfig, disabled }) => {
    const { ProtocolUintField } =
      require("@/components/workflow/config/protocol-fields/protocol-uint-field") as typeof import("@/components/workflow/config/protocol-fields/protocol-uint-field");
    const value =
      (config[field.key] as string | undefined) || field.defaultValue || "";
    const solidityType = (field as Record<string, unknown>).solidityType as
      | string
      | undefined;

    return (
      <div className="space-y-2" key={field.key}>
        <ProtocolFieldLabel field={field} />
        <ProtocolUintField
          disabled={disabled}
          fieldKey={field.key}
          onChange={(val: unknown) => onUpdateConfig(field.key, val)}
          placeholder={field.placeholder}
          solidityType={solidityType}
          value={value}
        />
      </div>
    );
  }
);

/**
 * Protocol Int Field
 * Numeric text input with signed integer validation
 */
registerFieldRenderer(
  "protocol-int",
  ({ field, config, onUpdateConfig, disabled }) => {
    const { ProtocolIntField } =
      require("@/components/workflow/config/protocol-fields/protocol-int-field") as typeof import("@/components/workflow/config/protocol-fields/protocol-int-field");
    const value =
      (config[field.key] as string | undefined) || field.defaultValue || "";
    const solidityType = (field as Record<string, unknown>).solidityType as
      | string
      | undefined;

    return (
      <div className="space-y-2" key={field.key}>
        <ProtocolFieldLabel field={field} />
        <ProtocolIntField
          disabled={disabled}
          fieldKey={field.key}
          onChange={(val: unknown) => onUpdateConfig(field.key, val)}
          placeholder={field.placeholder}
          solidityType={solidityType}
          value={value}
        />
      </div>
    );
  }
);

/**
 * Protocol ETH Value Field
 * Decimal number input for native ETH value (e.g. "0.1", "1.5")
 */
registerFieldRenderer(
  "protocol-eth-value",
  ({ field, config, onUpdateConfig, disabled }) => {
    const { ProtocolEthValueField } =
      require("@/components/workflow/config/protocol-fields/protocol-eth-value-field") as typeof import("@/components/workflow/config/protocol-fields/protocol-eth-value-field");
    const value =
      (config[field.key] as string | undefined) || field.defaultValue || "";

    return (
      <div className="space-y-2" key={field.key}>
        <ProtocolFieldLabel field={field} />
        <ProtocolEthValueField
          disabled={disabled}
          fieldKey={field.key}
          onChange={(val: unknown) => onUpdateConfig(field.key, val)}
          placeholder={field.placeholder}
          value={value}
        />
      </div>
    );
  }
);

/**
 * Protocol Bool Field
 * Select dropdown for true/false, switches to text input for template variables
 */
registerFieldRenderer(
  "protocol-bool",
  ({ field, config, onUpdateConfig, disabled }) => {
    const { value, unrecognized } = protocolBoolFieldValue(
      config[field.key],
      field.defaultValue
    );

    return (
      <div className="space-y-2" key={field.key}>
        <ProtocolFieldLabel field={field} />
        <ProtocolBoolField
          disabled={disabled}
          fieldKey={field.key}
          onChange={(val: unknown) => onUpdateConfig(field.key, val)}
          unrecognized={unrecognized}
          value={value}
        />
      </div>
    );
  }
);

/**
 * Protocol Bytes Field
 * Hex text input with 0x-prefix validation
 */
registerFieldRenderer(
  "protocol-bytes",
  ({ field, config, onUpdateConfig, disabled }) => {
    const { ProtocolBytesField } =
      require("@/components/workflow/config/protocol-fields/protocol-bytes-field") as typeof import("@/components/workflow/config/protocol-fields/protocol-bytes-field");
    const value =
      (config[field.key] as string | undefined) || field.defaultValue || "";
    const solidityType = (field as Record<string, unknown>).solidityType as
      | string
      | undefined;

    return (
      <div className="space-y-2" key={field.key}>
        <ProtocolFieldLabel field={field} />
        <ProtocolBytesField
          disabled={disabled}
          fieldKey={field.key}
          onChange={(val: unknown) => onUpdateConfig(field.key, val)}
          placeholder={field.placeholder}
          solidityType={solidityType}
          value={value}
        />
      </div>
    );
  }
);

/** Protocol scalar-array field with one typed editor row per item. */
registerFieldRenderer(
  "protocol-array",
  ({ field, config, onUpdateConfig, disabled }) => {
    const value = normalizeProtocolArrayValue(
      config[field.key],
      field.solidityType
    );
    const itemType = field.solidityType
      ? solidityArrayItemType(field.solidityType)
      : "value";

    return (
      <div className="space-y-2" key={field.key}>
        <ProtocolFieldLabel field={field} />
        <ArrayInputField
          disabled={disabled}
          fieldKey={field.key}
          itemType={itemType}
          onChange={(val: unknown[]) =>
            onUpdateConfig(field.key, serializeProtocolArrayValue(val))
          }
          value={value}
        />
      </div>
    );
  }
);

/**
 * Protocol Tuple Array Field
 * Structured array builder for tuple[] inputs (e.g. CCIP tokenAmounts).
 * Delegates to ArrayInputField + TupleInputField for add/remove items with
 * per-component typed fields instead of raw JSON text input.
 */
registerFieldRenderer(
  "protocol-tuple-array",
  ({ field, config, onUpdateConfig, disabled }) => {
    const value = normalizeProtocolArrayValue(
      config[field.key],
      field.solidityType
    );
    const components = field.tupleComponents ?? [];
    const itemType = field.solidityType
      ? solidityArrayItemType(field.solidityType)
      : "tuple";

    return (
      <div className="space-y-2" key={field.key}>
        <ProtocolFieldLabel field={field} />
        <ArrayInputField
          components={components}
          disabled={disabled}
          fieldKey={field.key}
          itemType={itemType}
          onChange={(val: unknown[]) =>
            onUpdateConfig(field.key, serializeProtocolArrayValue(val))
          }
          value={value}
        />
      </div>
    );
  }
);

// On/off toggles: Fail workflow on error, plain switches and Sponsor gas.
for (const [type, renderer] of Object.entries(TOGGLE_FIELD_RENDERERS)) {
  registerFieldRenderer(type, renderer);
}

// "Send as" on write steps: a select drawn with chain-aware options.
registerFieldRenderer(
  "send-mode",
  ({ field, config, onUpdateConfig, disabled }) => (
    <SendModeField
      config={config}
      disabled={disabled}
      field={field}
      key={field.key}
      onUpdateConfig={onUpdateConfig}
    />
  )
);

// Bundle settings: drawn by Send as in one box under it, so nothing here.
registerFieldRenderer("bundle-setting", () => null);

// Read Contract's "At a time": the time with what it reads as, its hint under it.
const SIMULATE_TIME_HINT =
  "Unix seconds, such as 1796126400, or a date with a time zone, such as 2026-12-01T12:00:00Z. Can be a template, such as {{Next work time.result}}. The check runs on the latest state with this time as the block time, and the first block number that cannot be earlier. Transactions sent before then are not seen. A time in the past checks the next block.";

registerFieldRenderer(
  "unix-time",
  ({ field, config, onUpdateConfig, disabled }) => (
    <UnixTimeField
      disabled={disabled}
      emptyError="Enter a time, or set Simulate at to Latest block."
      fieldKey={field.key}
      hints={[SIMULATE_TIME_HINT]}
      key={field.key}
      label={field.label}
      onChange={(next) => onUpdateConfig(field.key, next)}
      placeholder={field.placeholder}
      value={config[field.key]}
    />
  )
);

// ============================================================================
// Register Custom Integration Form Handlers
// ============================================================================

/**
 * Web3 Wallet Integration
 * Shows the wallet creation/management UI instead of a standard form
 */
registerIntegrationFormHandler("web3", ({ onSuccess, closeAll }) => (
  <Web3WalletSection
    closeAll={closeAll}
    onSuccess={onSuccess}
    showDelete={false}
  />
));

/**
 * SendGrid Email Integration
 * Shows login requirement for anonymous users to prevent token abuse
 */
registerIntegrationFormHandler("sendgrid", ({ config, updateConfig }) => (
  <SendGridConnectionSection config={config} updateConfig={updateConfig} />
));

// ============================================================================
// Register Branding
// ============================================================================

registerBranding({
  logo: KeeperHubLogo,
  appName: "KeeperHub",
});

// Export a flag to indicate extensions are loaded
export const KEEPERHUB_EXTENSIONS_LOADED = true;

/** Narrow an unknown config value to the string the pickers expect. */
function configString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * PagerDuty pickers and preview.
 *
 * All three read `config.integrationId` - the connection selected on the node
 * - and fetch through the server, so no PagerDuty credential reaches the
 * browser. The node stores ids only; the names shown come from PagerDuty on
 * every load, so a renamed service or policy needs no migration.
 */
registerFieldRenderer(
  "pagerduty-service-select",
  ({ field, config, onUpdateConfig, disabled }) => (
    <div className="space-y-2" key={field.key}>
      <Label className="ml-1" htmlFor={field.key}>
        {field.label}
        {field.required && <span className="ml-0.5 text-red-500">*</span>}
      </Label>
      <PagerDutyServiceField
        disabled={disabled}
        integrationId={configString(config.integrationId) || undefined}
        onChange={(value) => onUpdateConfig(field.key, value)}
        value={configString(config[field.key])}
      />
      {field.helpText && (
        <p className="text-muted-foreground text-xs">{field.helpText}</p>
      )}
    </div>
  )
);

registerFieldRenderer(
  "pagerduty-escalation-policy-select",
  ({ field, config, onUpdateConfig, disabled }) => (
    <div className="space-y-2" key={field.key}>
      <Label className="ml-1" htmlFor={field.key}>
        {field.label}
      </Label>
      <PagerDutyEscalationPolicyField
        disabled={disabled}
        integrationId={configString(config.integrationId) || undefined}
        onChange={(value) => onUpdateConfig(field.key, value)}
        value={configString(config[field.key])}
      />
      {field.helpText && (
        <p className="text-muted-foreground text-xs">{field.helpText}</p>
      )}
    </div>
  )
);

registerFieldRenderer("pagerduty-test-node", ({ field, config, disabled }) => (
  <div className="space-y-2" key={field.key}>
    <Label className="ml-1">{field.label}</Label>
    <PagerDutyTestNodeButton
      disabled={disabled}
      integrationId={configString(config.integrationId) || undefined}
      serviceId={configString(config.pagerdutyServiceId) || undefined}
    />
  </div>
));

registerFieldRenderer("pagerduty-from-email-notice", ({ field, config }) => (
  <PagerDutyFromEmailNotice
    integrationId={configString(config.integrationId) || undefined}
    key={field.key}
    nodeFromEmail={configString(config.fromEmail) || undefined}
  />
));

registerFieldRenderer("pagerduty-preview", ({ field, config, disabled }) => (
  <div className="space-y-2" key={field.key}>
    <Label className="ml-1">{field.label}</Label>
    <PagerDutyPreviewFieldConnected config={config} disabled={disabled} />
  </div>
));

/**
 * The explicit dedup keys every Trigger Incident node on this canvas uses.
 *
 * Two nodes sharing a key share one PagerDuty alert, and a Resolve on either
 * closes it for both. That is occasionally what somebody wants and usually a
 * copy-paste, and it is invisible at run time because PagerDuty merges the
 * events rather than complaining.
 */
function PagerDutyPreviewFieldConnected({
  config,
  disabled,
}: {
  config: Record<string, unknown>;
  disabled?: boolean;
}) {
  // Every Trigger Incident node's explicit key, this one included: the config
  // a field renderer gets carries no node id, so there is nothing to exclude
  // itself by. The preview counts a key as shared once it appears twice.
  const nodes = useAtomValue(nodesAtom);
  const siblingDedupKeys = nodes
    .filter(
      (node) => node.data?.config?.actionType === "pagerduty/trigger-incident"
    )
    .map((node) => configString(node.data?.config?.dedupKey).trim())
    .filter(Boolean);

  return (
    <PagerDutyPreviewField
      config={config}
      disabled={disabled}
      siblingDedupKeys={siblingDedupKeys}
    />
  );
}

registerFieldRenderer(
  "pagerduty-backup-connection-select",
  ({ field, config, onUpdateConfig, disabled }) => (
    <div className="space-y-2" key={field.key}>
      <Label className="ml-1" htmlFor={field.key}>
        {field.label}
      </Label>
      <PagerDutyBackupConnectionFieldConnected
        disabled={disabled}
        onChange={(value) => onUpdateConfig(field.key, value)}
        value={configString(config[field.key])}
      />
      {field.helpText && (
        <p className="text-muted-foreground text-xs">{field.helpText}</p>
      )}
    </div>
  )
);

/** Reads the org's connections from the store the editor already keeps loaded. */
function PagerDutyBackupConnectionFieldConnected({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const connections = useAtomValue(integrationsAtom);
  return (
    <PagerDutyBackupConnectionField
      connections={connections.map((connection) => ({
        id: connection.id,
        name: connection.name,
        type: connection.type,
      }))}
      disabled={disabled}
      onChange={onChange}
      value={value}
    />
  );
}

registerFieldRenderer(
  "pagerduty-priority-select",
  ({ field, config, onUpdateConfig, disabled }) => (
    <div className="space-y-2" key={field.key}>
      <Label className="ml-1" htmlFor={field.key}>
        {field.label}
      </Label>
      <PagerDutyPriorityField
        disabled={disabled}
        integrationId={configString(config.integrationId) || undefined}
        onChange={(value) => onUpdateConfig(field.key, value)}
        value={configString(config[field.key])}
      />
      {field.helpText && (
        <p className="text-muted-foreground text-xs">{field.helpText}</p>
      )}
    </div>
  )
);

registerFieldRenderer(
  "pagerduty-trigger-node-select",
  ({ field, config, onUpdateConfig, disabled }) => (
    <div className="space-y-2" key={field.key}>
      <Label className="ml-1" htmlFor={field.key}>
        {field.label}
      </Label>
      <PagerDutyTriggerNodeFieldConnected
        currentDedupKey={configString(config.dedupKey)}
        currentServiceId={configString(config.pagerdutyServiceId)}
        disabled={disabled}
        onChange={(value) => onUpdateConfig(field.key, value)}
        value={configString(config[field.key])}
      />
      {field.helpText && (
        <p className="text-muted-foreground text-xs">{field.helpText}</p>
      )}
    </div>
  )
);

/**
 * The Trigger Incident nodes on this canvas.
 *
 * Their ids are what the dedup key is derived from, so the acknowledge or
 * resolve closes the alert that trigger opened even on a branch where the
 * trigger node never ran.
 */
function PagerDutyTriggerNodeFieldConnected({
  value,
  disabled,
  currentServiceId,
  currentDedupKey,
  onChange,
}: {
  value: string;
  disabled?: boolean;
  currentServiceId?: string;
  currentDedupKey?: string;
  onChange: (value: string) => void;
}) {
  const nodes = useAtomValue(nodesAtom);
  const triggerNodes = nodes
    .filter(
      (node) => node.data?.config?.actionType === "pagerduty/trigger-incident"
    )
    .map((node) => ({
      id: node.id,
      label: node.data?.label || "Trigger Incident",
      // Carried so the picker can catch a service or dedup key that will not
      // match what that trigger opened.
      serviceId: configString(node.data?.config?.pagerdutyServiceId),
      dedupKey: configString(node.data?.config?.dedupKey),
    }));

  return (
    <PagerDutyTriggerNodeField
      currentDedupKey={currentDedupKey}
      currentServiceId={currentServiceId}
      disabled={disabled}
      nodes={triggerNodes}
      onChange={onChange}
      value={value}
    />
  );
}
