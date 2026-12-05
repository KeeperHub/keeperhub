import {
  type ActionConfigFieldBase,
  fieldEnumValues,
  fieldJsonType,
  flattenConfigFields,
  type IntegrationPlugin,
  isDisplayOnlyField,
  isToggleField,
  type PluginAction,
  toggleDefault,
} from "@/plugins/registry";
import type { ProtocolDefinition } from "@/lib/protocol-registry";
import type { ShowWhen } from "@/lib/workflow/editor/show-when";

export const GENERATED_MARKER =
  "> This page is generated from the plugin registry. Do not edit it by hand.";

const CODE_SPAN_SPLIT = /(`[^`]*`)/;
const MARKDOWN_SPECIALS = /[\\{}<>|*_[\]]/g;
const LINE_BREAKS = /\s*\n\s*/g;
const EM_DASH = /\s*\u2014\s*/g;
const SPACED_DOUBLE_HYPHEN = /\s+--\s+/g;
const TEMPLATE_TOKEN = /\{\{[^{}`]*\}\}/g;
const PIPE = /\|/g;
const BACKSLASH_BEFORE_PIPE = /\\(?=\\*\|)/g;
const BACKTICK = /`/g;
const TYPE_SEPARATOR = " - ";

/** Escapes pipes in a code span so a table cell never splits, including after a backslash. */
function escapeCodePipes(span: string): string {
  return span.replace(BACKSLASH_BEFORE_PIPE, "\\\\").replace(PIPE, "\\|");
}

/** Plain text made safe for a markdown table cell; backtick spans pass through. */
export function escapeText(text: string): string {
  return text
    .replace(LINE_BREAKS, " ")
    .replace(TEMPLATE_TOKEN, (token) => code(token))
    .split(CODE_SPAN_SPLIT)
    .map((part) => {
      if (part.length > 1 && part.startsWith("`") && part.endsWith("`")) {
        return escapeCodePipes(part);
      }
      return part
        .replace(EM_DASH, ", ")
        .replace(SPACED_DOUBLE_HYPHEN, ": ")
        .replace(MARKDOWN_SPECIALS, "\\$&")
        .replace(BACKTICK, "\\`");
    })
    .join("")
    .trim();
}

/** A value as an inline code span that is safe inside a table cell. */
export function code(value: string): string {
  const flat = value.replace(LINE_BREAKS, " ").replace(BACKTICK, "'");
  return `\`${escapeCodePipes(flat)}\``;
}

function codeList(values: string[]): string {
  return values.map(code).join(", ");
}

function table(headers: string[], rows: string[][]): string {
  const head = `| ${headers.join(" | ")} |`;
  const divider = `| ${headers.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => `| ${row.join(" | ")} |`);
  return [head, divider, ...body].join("\n");
}

function frontmatter(title: string, description: string): string {
  return `---\ntitle: ${JSON.stringify(title)}\ndescription: ${JSON.stringify(description)}\n---`;
}

export function describeShowWhen(showWhen: ShowWhen): string {
  if ("all" in showWhen) {
    return showWhen.all.map(describeShowWhen).join(" and ");
  }
  if ("computed" in showWhen) {
    switch (showWhen.computed) {
      case "abiFunctionMutability":
        return `the selected ABI function is ${showWhen.equals}`;
      case "sponsorshipSupported":
        return "the network supports gas sponsorship";
      case "notSponsored":
        return "the send is not sponsored";
      case "simulatesNextBlock":
        return "the simulation runs at the next block";
      default:
        return "a computed condition holds";
    }
  }
  if ("oneOf" in showWhen) {
    return `${code(showWhen.field)} is one of ${codeList(showWhen.oneOf)}`;
  }
  if ("notEquals" in showWhen) {
    return `${code(showWhen.field)} is not ${code(showWhen.notEquals)}`;
  }
  return `${code(showWhen.field)} is ${code(showWhen.equals)}`;
}

function typeCell(field: ActionConfigFieldBase): string {
  return code(field.solidityType ?? fieldJsonType(field.type));
}

function requiredCell(field: ActionConfigFieldBase): string {
  if (!field.required) {
    return "No";
  }
  return field.showWhen ? "Yes, when shown" : "Yes";
}

function defaultCell(field: ActionConfigFieldBase): string {
  if (isToggleField(field.type)) {
    return code(String(toggleDefault(field)));
  }
  if (field.defaultValue === undefined || field.defaultValue === "") {
    return "";
  }
  return code(field.defaultValue);
}

function allowedCell(field: ActionConfigFieldBase): string {
  if (field.type === "chain-select") {
    return field.allowedChainIds?.length
      ? `chain ids ${codeList(field.allowedChainIds)}`
      : "a chain id";
  }
  const enumValues = fieldEnumValues(field);
  if (enumValues) {
    return codeList(enumValues);
  }
  if (field.options?.length) {
    const values = codeList(field.options.map((option) => option.value));
    return field.type === "select" ? `${values}, or a template` : values;
  }
  const bounds: string[] = [];
  if (field.min !== undefined) {
    bounds.push(`min ${field.min}`);
  }
  if (field.max !== undefined) {
    bounds.push(`max ${field.max}`);
  }
  return bounds.join(", ");
}

function descriptionCell(field: ActionConfigFieldBase): string {
  const parts = [field.label];
  const help = field.helpText ?? field.helpTip;
  if (help) {
    parts.push(help);
  }
  const text = parts.map((part) => part.trim().replace(/[.\s]+$/, "")).join(". ");
  const when = field.showWhen
    ? ` Shown when ${describeShowWhen(field.showWhen)}.`
    : "";
  return `${escapeText(`${text}.`)}${when}`;
}

/** The fields a workflow author sets: no hidden or display-only entries. */
export function visibleFields(action: PluginAction): ActionConfigFieldBase[] {
  return flattenConfigFields(action.configFields).filter(
    (field) => !(field.hidden || isDisplayOnlyField(field.type))
  );
}

function renderInputs(fields: ActionConfigFieldBase[]): string {
  if (fields.length === 0) {
    return "This action takes no configuration fields.";
  }
  return table(
    ["Field", "Type", "Required", "Default", "Allowed values", "Description"],
    fields.map((field) => [
      code(field.key),
      typeCell(field),
      requiredCell(field),
      defaultCell(field),
      allowedCell(field),
      descriptionCell(field),
    ])
  );
}

function renderOutputs(action: PluginAction): string {
  const outputs = action.outputFields ?? [];
  if (outputs.length === 0) {
    return "This action declares no output fields.";
  }
  return table(
    ["Output", "Description"],
    outputs.map((output) => [
      code(output.field),
      escapeText(output.description),
    ])
  );
}

function connectionLine(
  plugin: IntegrationPlugin,
  action: PluginAction
): string {
  const required = action.requiresCredentials ?? plugin.requiresCredentials ?? true;
  if (!required) {
    return plugin.optionalConnection
      ? "Connection: optional."
      : "Connection: not required.";
  }
  const type = action.credentialIntegrationType ?? plugin.type;
  return `Connection: required (${code(type)}).`;
}

function renderAction(
  plugin: IntegrationPlugin,
  action: PluginAction
): string {
  const actionType = `${plugin.type}/${action.slug}`;
  const lines = [
    `## ${escapeText(action.label)}`,
    "",
    `Action type: ${code(actionType)}. ${connectionLine(plugin, action)}`,
    "",
    escapeText(action.description),
    "",
    "### Inputs",
    "",
    renderInputs(visibleFields(action)),
    "",
    "### Outputs",
    "",
    renderOutputs(action),
  ];
  if (action.docUrl) {
    lines.push("", `External documentation: ${action.docUrl}`);
  }
  return lines.join("\n");
}

function chainsCell(addresses: Record<string, string>): string {
  const ids = Object.keys(addresses);
  return ids.length > 0 ? codeList(ids) : "";
}

function renderProtocol(def: ProtocolDefinition): string {
  const contracts = Object.values(def.contracts);
  const lines: string[] = [];
  if (contracts.length > 0) {
    lines.push(
      "## Contracts",
      "",
      table(
        ["Contract", "Chain ids"],
        contracts.map((contract) => [
          escapeText(contract.label),
          contract.userSpecifiedAddress
            ? "any (the address is set on the node)"
            : chainsCell(contract.addresses),
        ])
      )
    );
  }
  const events = def.events ?? [];
  if (events.length > 0) {
    lines.push(
      "",
      "## Events",
      "",
      "Events a workflow can listen for with an Event trigger.",
      "",
      table(
        ["Event", "Slug", "Event name", "Parameters"],
        events.map((event) => [
          escapeText(event.label),
          code(event.slug),
          code(event.eventName),
          event.inputs
            .map((input) =>
              code(`${input.type}${input.indexed ? " indexed" : ""} ${input.name}`)
            )
            .join(", "),
        ])
      )
    );
  }
  return lines.join("\n");
}

const PROTOCOL_READ_NOTE =
  "Read actions return the value under `result`: a single unnamed output is `result`, a named one is `result.<name>`, and several outputs are `result.<name>` each. Reference it as `{{@nodeId:Label.result}}`. Integer Solidity types are passed as decimal strings.";

export type PluginPageInput = {
  plugin: IntegrationPlugin;
  protocol?: ProtocolDefinition;
  /** Path of the hand-written guide for this integration, when one exists. */
  guidePath?: string;
};

export function renderPluginPage(input: PluginPageInput): string {
  const { plugin, protocol, guidePath } = input;
  const title = `${plugin.label} action reference`;
  const sections: string[] = [
    frontmatter(
      title,
      `Action types, configuration fields and outputs for the ${plugin.label} integration.`
    ),
    "",
    `# ${escapeText(title)}`,
    "",
    GENERATED_MARKER,
    "",
    escapeText(plugin.description),
    "",
  ];
  if (guidePath) {
    sections.push(`For guidance and examples see the [${escapeText(plugin.label)} guide](${guidePath}).`, "");
  }
  sections.push(
    "Set `actionType` in a node's config to the action type shown under each heading. See the [workflow definition](/workflows/definition) page for the node format.",
    ""
  );
  if (protocol) {
    sections.push(PROTOCOL_READ_NOTE, "");
  }
  sections.push(
    table(
      ["Action", "Action type"],
      plugin.actions.map((action) => [
        escapeText(action.label),
        code(`${plugin.type}/${action.slug}`),
      ])
    ),
    ""
  );
  for (const action of plugin.actions) {
    sections.push(renderAction(plugin, action), "");
  }
  if (protocol) {
    const protocolSection = renderProtocol(protocol);
    if (protocolSection) {
      sections.push(protocolSection, "");
    }
  }
  return `${sections.join("\n").trimEnd()}\n`;
}

function splitTyped(text: string): { type: string; description: string } {
  const index = text.indexOf(TYPE_SEPARATOR);
  if (index === -1) {
    return { type: "", description: text };
  }
  return {
    type: text.slice(0, index),
    description: text.slice(index + TYPE_SEPARATOR.length),
  };
}

function typedRows(
  required: Record<string, string>,
  optional: Record<string, string>,
  includeRequiredColumn: boolean
): string[][] {
  const row = (key: string, text: string, isRequired: boolean): string[] => {
    const { type, description } = splitTyped(text);
    return [
      code(key),
      type ? code(type) : "",
      ...(includeRequiredColumn ? [isRequired ? "Yes" : "No"] : []),
      escapeText(description),
    ];
  };
  return [
    ...Object.entries(required).map(([key, text]) => row(key, text, true)),
    ...Object.entries(optional).map(([key, text]) => row(key, text, false)),
  ];
}

export type NodeKindInput = {
  key: string;
  label: string;
  description: string;
  required: Record<string, string>;
  optional: Record<string, string>;
  outputs: Record<string, string>;
  sourceHandles?: readonly string[];
  behavior?: string;
};

function renderNodeKind(kind: NodeKindInput, idLabel: string): string {
  const lines = [
    `## ${escapeText(kind.label)}`,
    "",
    `${idLabel}: ${code(kind.key)}.`,
    "",
    escapeText(kind.description),
  ];
  if (kind.behavior) {
    lines.push("", escapeText(kind.behavior));
  }
  if (kind.sourceHandles?.length) {
    lines.push("", `Source handles: ${codeList([...kind.sourceHandles])}.`);
  }
  const inputRows = typedRows(kind.required, kind.optional, true);
  lines.push("", "### Inputs", "");
  lines.push(
    inputRows.length > 0
      ? table(["Field", "Type", "Required", "Description"], inputRows)
      : "This node takes no configuration fields."
  );
  const outputRows = typedRows(kind.outputs, {}, false);
  lines.push("", "### Outputs", "");
  lines.push(
    outputRows.length > 0
      ? table(["Output", "Type", "Description"], outputRows)
      : "This node declares no output fields."
  );
  return lines.join("\n");
}

export function renderNodeKindPage(options: {
  title: string;
  description: string;
  intro: string;
  idLabel: string;
  kinds: NodeKindInput[];
}): string {
  const sections = [
    frontmatter(options.title, options.description),
    "",
    `# ${escapeText(options.title)}`,
    "",
    GENERATED_MARKER,
    "",
    escapeText(options.intro),
    "",
  ];
  for (const kind of options.kinds) {
    sections.push(renderNodeKind(kind, options.idLabel), "");
  }
  return `${sections.join("\n").trimEnd()}\n`;
}

export function renderIndexPage(plugins: IntegrationPlugin[]): string {
  const rows = plugins.map((plugin) => [
    `[${escapeText(plugin.label)}](/plugins/reference/${plugin.type})`,
    String(plugin.actions.length),
    plugin.requiresCredentials === false ? "Not required" : "Required",
  ]);
  const total = plugins.reduce((sum, plugin) => sum + plugin.actions.length, 0);
  return `${[
    frontmatter(
      "Action reference",
      "Every integration action, system action and trigger with its configuration fields and outputs."
    ),
    "",
    "# Action reference",
    "",
    GENERATED_MARKER,
    "",
    `This reference lists ${total} actions across ${plugins.length} integrations, with the exact action type, configuration keys, defaults, allowed values and output paths each one uses. Use it when you write a workflow definition by hand or through the API. For the surrounding JSON see the [workflow definition](/workflows/definition) page.`,
    "",
    "Outputs are referenced from later nodes as `{{@nodeId:Label.output}}`; see the [templating reference](/workflows/templating).",
    "",
    "## Workflow building blocks",
    "",
    "- [System actions](/plugins/reference/system-actions): Condition, HTTP Request, Database Query, For Each, Collect, circuit breakers and workflow state.",
    "- [Triggers](/plugins/reference/triggers): the trigger types and the outputs each one emits.",
    "",
    "## Integrations",
    "",
    table(["Integration", "Actions", "Connection"], rows),
  ].join("\n")}\n`;
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function renderMeta(
  entries: Array<{ key: string; title: string }>
): string {
  const lines = entries.map(
    ({ key, title }) =>
      `  ${IDENTIFIER.test(key) ? key : JSON.stringify(key)}: ${JSON.stringify(title)},`
  );
  return `export default {\n${lines.join("\n")}\n};\n`;
}
