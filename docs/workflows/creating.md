---
title: "Creating Workflows"
description: "Step-by-step guide to building workflows with the visual node-based editor."
---

# Creating Workflows

There are several ways to create a KeeperHub workflow. The visual builder in the browser is the most direct path; for AI agents and terminal-driven workflows, you can also create them programmatically:

- [**Visual builder**](/workflows/creating) (this guide): design workflows on a node canvas in the KeeperHub web app.
- [**MCP server**](/agent/mcp-server): AI agents call `create_workflow` over the Model Context Protocol to build workflows from natural language.
- [**Claude Code plugin**](/agent/claude-code-plugin): bundles the MCP server plus skills so you can ask Claude Code to "create a workflow that..." inside the terminal.
- [**`kh` CLI**](/cli): scriptable workflow management for CI and headless environments.

The rest of this page covers the visual builder.

## Getting Started

1. Click **New Workflow** at the top of the left sidebar
2. Give the workflow a name and description in the **Properties** panel on the right (the panel has Properties, Code, and Runs tabs)
3. The visual canvas opens with zoom controls and the AI assistant

## The Workflow Canvas

### Navigation

- **Zoom**: Use the +/- buttons in the bottom-left, or scroll to zoom
- **Pan**: Click and drag on empty canvas space to move around
- **Fit**: Click the fit button to center all nodes in view

### Top Toolbar

| Button | Function |
|--------|----------|
| + | Add a new node |
| Undo/Redo | Undo or redo recent changes |
| Save | Save current workflow state |
| Download | Export the workflow as JSON. See [Import/Export](/workflows/import-export). |
| Lock | Lock workflow to prevent edits |
| Run | Execute the workflow manually |

## Adding Nodes

Add nodes to your workflow using any of these methods:

### Method 1: Toolbar Button
Click the **+** button in the top toolbar to open the node picker.

### Method 2: Context Menu
Right-click anywhere on the canvas to open a context menu with node options.

### Method 3: Edge Dragging
Drag from an existing node's output connector (the dot on the right side) to create a new connected node.

## Connecting Nodes

Nodes have connector points:
- **Input** (left side): Receives data from previous nodes
- **Output** (right side): Sends data to subsequent nodes

To connect nodes:
1. Click and hold on a node's output connector
2. Drag to another node's input connector
3. Release to create the connection

Connections show the data flow direction with a curved line between nodes.

## Configuring Nodes

Click any node to open the configuration panel on the right side of the screen.

### Common Configuration Fields

| Field | Description |
|-------|-------------|
| Service | The type of service (Web3, Email, Discord, etc.) |
| Connection | Your configured connection for this service |
| Network | Blockchain network (for Web3 nodes) |
| Address | Wallet or contract address (for Web3 nodes) |
| Label | Display name for this node |
| Description | Optional notes |
| Enabled | Toggle to activate/deactivate this node |

### Trigger Configuration

For trigger nodes, you'll also configure specific settings based on the trigger type. When creating workflows programmatically via the API, use the exact `triggerType` and config keys shown below:

| Trigger Label | `triggerType` value | Required config keys | Optional config keys |
|---------------|---------------------|----------------------|----------------------|
| Manual   | `"Manual"`   | (none) | (none) |
| Schedule | `"Schedule"` | `scheduleCron` | `scheduleTimezone` |
| Webhook  | `"Webhook"`  | (none) | `webhookSchema`, `webhookMockRequest` |
| Event    | `"Event"`    | `network`, `contractAddress`, `contractABI`, `eventName` | (none) |
| Block    | `"Block"`    | `network`, `blockInterval` | `skipIfRunning` (EVM networks), `runOnMissedSlot` (Ethereum Mainnet, Sepolia and Hoodi, Block Interval 1); each `"true"` or `"false"` (JSON `true` and `false` are accepted too), see [Block Trigger](/keepers/configuration#block-trigger) |
| Function Call | `"Function Call"` | `network`, `contractAddress`, `contractABI`, `functionName` | `functionArgs` (JSON array of argument filters, `""` matches any value), `scope` (`"direct"`), see [Function Call Trigger](/keepers/configuration#function-call-trigger) |

> **Note for API users:** The `triggerType` must match the Pascal-case string exactly (e.g., `"Schedule"`, not `"cron"`). The canonical list, including any future additions, is returned under the `triggers` map of [`GET /api/mcp/schemas`](/api/workflows#list-action-schemas).

### Condition Configuration

Condition nodes evaluate expressions and branch the workflow into **true** and **false** paths. Use the **Visual** builder for point-and-click rule creation, or switch to **Expression** mode to write JavaScript-style expressions (regex objects such as `new RegExp(...)` or `/.../.test(...)` are not supported; use `matchesRegex`).

#### Visual Builder

Each rule has a left operand, an operator, and (for binary operators) a right operand. Operands accept literal values or template references like `{{@nodeId:Label.field}}`, except a regex pattern, which must be typed.

Combine multiple rules with **AND** / **OR** logic toggles, and nest groups for complex conditions.

#### Operators

| Operator | Label | Type | Description |
| -------- | ----- | ---- | ----------- |
| `==` | soft equals | Comparison | Loose equality (type coercion) |
| `===` | equals | Comparison | Same value; plain decimals by magnitude ("1.0" equals 1) |
| `!=` | soft not equals | Comparison | Loose inequality |
| `!==` | not equals | Comparison | Different value; plain decimals by magnitude ("1.0" equals 1) |
| `>` | greater than | Comparison | Greater than; plain decimals by magnitude |
| `>=` | greater than or equal | Comparison | Greater than or equal; plain decimals by magnitude |
| `<` | less than | Comparison | Less than; plain decimals by magnitude |
| `<=` | less than or equal | Comparison | Less than or equal; plain decimals by magnitude |
| `contains` | contains | String | Left operand contains right operand |
| `startsWith` | starts with | String | Left operand starts with right operand |
| `endsWith` | ends with | String | Left operand ends with right operand |
| `matchesRegex` | matches regex | String | Left operand matches the regular expression in the right operand, anywhere in the text unless anchored with `^` and `$` |
| `notMatchesRegex` | does not match regex | String | Left operand does not match the regular expression in the right operand |
| `isEmpty` | is empty | Existence | Value is null, undefined, or empty string |
| `isNotEmpty` | is not empty | Existence | Value is not null, undefined, or empty string |
| `exists` | exists | Existence | Value is not null and not undefined |
| `doesNotExist` | does not exist | Existence | Value is null or undefined |
| `isNull` | is null | Existence | Value is strictly null (undefined does not match) |
| `isNotNull` | is not null | Existence | Value is anything except null (undefined still matches) |
| `isUndefined` | is undefined | Existence | Value is strictly undefined (null does not match) |
| `isNotUndefined` | is not undefined | Existence | Value is anything except undefined (null still matches) |

**Matches regex:** tests the text against a regular expression, anywhere in the text unless you
anchor it: `^` marks the start and `$` the end. Start the pattern with `(?i)` to ignore case.
**Does not match regex** is the opposite test (`!matchesRegex(...)` in Expression mode), with the
same rules.

- **Values:** numbers and `true`/`false` are tested as their text, and so is `null`: `^n` matches a
  null field. If the field can be null, add an **is not null** rule. A number is written the way
  JavaScript prints it, so a very large or very small one is tested in exponent form (`1e21` as
  `1e+21`), and a number above 2^53 may not keep its digits (2^60 is tested as
  `1152921504606847000`); send such amounts as text. This also applies when the condition compares
  large integers exactly: the regex test still sees ordinary numbers. A list or object fails the
  run. (Filter Array differs: `null` and booleans are items it can't test, which fail the step
  unless it is set to skip them.)
- **Syntax:** patterns use [RE2 syntax](https://github.com/google/re2/wiki/Syntax), which is
  close to JavaScript's. Lookahead and lookbehind, back-references such as `\1`, and `\u` escapes
  (write `\x{00e9}` for `é`) are not supported and get a message naming them; other refused
  syntax quotes RE2's own message. `\s` does not match a non-breaking space.
- **Visual builder:** type the pattern exactly as it should run, e.g. `^0x[0-9a-fA-F]{40}$`;
  spaces at either end are trimmed (write `[ ]` or `\x20` to match one). Leave out quotes and
  JavaScript's `/.../i` around it: a pattern that is one quoted string, or slashes with flags or
  regex syntax inside, is refused. A plain path such as `/api/` is fine. To match a quote, put a
  backslash before it; to match `{{`, write `\{\{`. A pattern that cannot run shows an error under
  the rule. The pattern cannot come from another node; to look for text from another node,
  use **contains** or **starts with**.
- **Expression mode:** write `matchesRegex({{@nodeId:Label.field}}, "^0x[0-9a-fA-F]{40}$")`.
  Inside the quotes, double each backslash: `"^\\d+$"` for `^\d+$`. A single backslash before
  anything but a quote, `n`, `r` or `t` is refused rather than silently changing the pattern.
- **Limits:** see the table below. Matching never backtracks, so a regex test cannot hold up a
  run for more than a few seconds.
- **Exported code:** code export does not include regex tests. A Condition that uses one is
  exported as code that throws an error when it is reached, so port that test by hand.

**Regex limits.** "Steps" is the size of the compiled pattern: about one per character, more for
ranges and groups, and `{n}` copies its piece n times.

| Limit | Applies to | Value | Past it |
|---|---|---|---|
| Pattern size | each pattern | 512 characters, 1,000 steps | error under the rule; the workflow won't save |
| Regex tests | each Condition | 16 | the workflow won't save |
| Condition length | each Condition with a regex test | 10,000 characters, each `{{...}}` reference counting as about 4 | the workflow won't save |
| Enabled Conditions with a regex test | the workflow | 32 | error on each regex Condition; the workflow won't save |
| Their total length | the workflow | 100,000 characters, counted as above | error on each regex Condition; the workflow won't save |
| Total pattern size | enabled Conditions of the workflow | about 2,000 pattern characters, fewer with `{n}` repeats | error on each regex Condition; the workflow won't save |
| Text tested | each value | 4,096 characters | the run fails |
| Matching | each Condition check | 5,000,000 steps x characters tested | the run fails |
| Matching | each run, loops included | 10,000,000 | the run fails |

- **Total pattern size:** each distinct pattern costs 2,000 per character plus 400 per step to
  prepare, and a workflow's Conditions may cost 5,000,000 together. Every enabled Condition
  counts, even on a branch a run does not take: its rules when it has them, otherwise its text. A
  pattern used in several places counts once, when its text is identical (`(?i)^0x` and `^0x` are
  two). Filter Array patterns do not count. Each run prepares them all once, at its start, from
  its 10,000,000, so it keeps at least 5,000,000 to test values.
- **Run budget:** shared by every regex test in a run. A For Each can test about 5,100 addresses
  against `^0x[0-9a-fA-F]{40}$` (46 steps x 42 characters each), or about 2,150 transaction hashes
  against `^0x[0-9a-f]{64}$` (70 x 66 each), less what the run's patterns cost to prepare. For
  more, use Filter Array, which has its own budget per node. For a long allow-list, a few `equals`
  rules joined with OR also work.
- **Saving:** an enabled Condition with a regex test that would fail any run reaching it (a
  pattern that cannot run, more than 16 tests, too long), or the workflow over one of its totals
  above, stops the workflow saving until it is fixed; the editor shows why, a total on every
  regex Condition. A save through the API reports the first problem on one node. Conditions
  without a
  regex test save as before. A workflow that runs anyway (one saved before these limits, or a
  copy) with a regex Condition over 10,000 characters, or over one of the totals, fails at its
  start, before any step runs.
- A value that is missing, or comes from a node that did not run, fails the run; add an **exists**
  rule before it.

**What counts as a number:** an operand is compared by magnitude only when it is a
plain decimal - an optional sign, digits, and at most one point, such as `42`, `-0.50` or
`1000000000000000000`. A JavaScript number is read through the shortest decimal that prints it
back, so one large or small enough to print in exponent form is not one. Hex and exponent form are
outside the grammar, and the visual builder agrees: it quotes such a value rather than emitting a
bare number. Whitespace is outside the grammar too, but the builder trims what you type before it
decides, so `  42  ` still emits a bare `42`. An operand that keeps its spaces reaches a comparison
through template resolution or a hand-written expression, not through the builder.

**Outside that grammar the comparison is JavaScript's own, which is not numeric.** Two strings are
then ordered character by character. For text meant to be read that way - a word, an ISO date -
that is the answer you want. For a number written in a form the grammar does not cover it is an
answer about spelling, which can disagree with magnitude, and it still runs a branch. A pair of
different types usually produces no answer at all: `<`, `===` and `>` are false at once, so a
Condition branching on all three takes no branch.

```
"0x10" vs "16"                        <  true    ===  false    >  false
"1e18" vs "1000000000000000000"       <  false   ===  false    >  true
"0x10" vs 16                          <  false   ===  false    >  false
1e21   vs "1000000000000000000000"    <  false   ===  false    >  false
" 1"   vs 1                           <  false   ===  false    >  false
""     vs 0                           <  false   ===  false    >  false
```

`"0x10" < "16"` is true because `"0"` sorts before `"1"`, and `"1e18" > "1000000000000000000"` is
true because `"e"` sorts after `"0"`. Write the value as a plain decimal and both go away.

The last row is the one to watch, because a template that resolves to blank produces it without
anyone writing an odd literal. `""` is not a decimal, so the pair falls to JavaScript, which reads
a blank string as `0`: against `0` that is the all-false case, and against any other number the
comparison answers as though the field held zero. Guard the field with `isNotEmpty` in an earlier
clause rather than letting the comparison decide - `exists` will not catch it, since a blank string
is neither null nor undefined.

**A digit field is read as a quantity, not as a spelling.** `===` and `!==` ask the same question
the ordering operators ask, so two spellings of one number are one value: `007` equals `7`, `1.50`
equals `1.5`, `+5` equals `5`. For a quantity that is the answer you want, and it is what stops a
formatter's `1.0` against an author's `1` leaving `<`, `===` and `>` false at once. For an
identifier that happens to be digits - a zero-padded order number, an invoice reference, a token id
- it is not: two references that spell the same number compare equal, and no comparison operator
reads the spelling. Nor did one before: the builder emits a value that looks like a number bare, so
a rule reading `id === 00123` never matched a stored `"00123"` either, whatever the id was. If a
rule has to tell `007` from `7`, keep the field in a form the grammar does not read as a number - a
prefix is enough - since the string operators read text but none of them is an exact match.

**When to use `doesNotExist` vs `isNull` / `isUndefined`:** `exists` and `doesNotExist` treat null and undefined the same, which is the right choice for most checks (for example, a node output field that may or may not be present). Reach for `isNull`, `isNotNull`, `isUndefined`, or `isNotUndefined` only when you need to tell null and undefined apart, since these match one but not the other.

**Referencing a field that may be absent:** the existence operators are also the only ones that accept a field path that is not present on the upstream output at all. Every other operator fails the run when the path is missing, so that a mistyped reference is caught rather than quietly satisfying a comparison. Put an existence operator in the first clause of an AND group to guard the clauses after it. See [Runtime resolution](/workflows/templating#runtime-resolution) in the templating reference for the full rules.

**When to use soft vs strict equality:** `===` does not mean type-strict. Two plain decimals compare by magnitude under both operators, so `"1.0"`, `"1"` and `1` are one value either way, and a string `"0"` against a number `0` matches under both. They part company only where one side is not a number: `"0"` against `false` matches under `==` and does not under `===`. Most blockchain data arrives as strings, so soft equality is the default for new conditions.

#### Expression Mode

Expression mode allows you to write raw JavaScript condition expressions for advanced logic. In addition to the comparison and logical operators in the Visual Builder, you can use arithmetic operators for calculations:

| Operator | Description |
| -------- | ----------- |
| `+` | Addition |
| `-` | Subtraction |
| `*` | Multiplication |
| `/` | Division |
| `%` | Modulo (remainder) |
| `**` | Exponentiation (power) |

**Example expressions:**

- `{{@CheckBalance:Balance.value}} * 2 > 100` - Check if double the balance exceeds 100
- `{{@GetPrice:Price.usd}} ** 2 >= 10000` - Check if price squared is at least 10,000
- `({{@GetAmount:Amount.wei}} / 1000000000000000000) >= 0.5` - Convert wei to ETH and check threshold
- `{{@GetRewards:Rewards.amount}} % 10 === 0` - Check if rewards are divisible by 10

Expression mode also supports JavaScript methods, array indexing, and property access for complex logic.

A condition opens in the Visual Builder only if the builder would write exactly the same text. Otherwise (for example, an expression on several lines or with different spacing) it opens in Expression mode, so opening it never changes what it does. Switching it to Visual shows an empty builder, and any change there replaces the expression.

#### Dual Output Paths

Condition nodes have two output handles:

- **true**: downstream nodes connected here execute when the condition passes (API `sourceHandle: "true"`)
- **false**: downstream nodes connected here execute when the condition fails (API `sourceHandle: "false"`)

Connect different branches to each handle to create if/else logic in a single node.

### Programmatic Edge Creation (sourceHandle)

When creating edges via the API that originate from branching nodes, you **must** specify the `sourceHandle` to indicate which path the edge follows:

| Node type | `sourceHandle` values | When to use |
|-----------|---------------------|-------------|
| **Condition** | `"true"`, `"false"` | Required on all outgoing edges |
| **For Each** | `"loop"`, `"done"` | Required on all outgoing edges |
| All others | (none) | Omit entirely |

The visual canvas additionally enforces two For Each connection conventions: the `"done"` handle is intended to terminate at a **Collect** node that aggregates iteration results, and the `"loop"` handle is intended to enter the loop body (not a Collect node). The API does not currently reject edges that violate these conventions, but workflows that follow them produce predictable executor behavior.

## Template Syntax Reference

KeeperHub uses a powerful template syntax to reference outputs from upstream nodes dynamically. The pattern is `{{@nodeId:Label.field}}`.

**Features:**
- **Dot notation** for nested fields: `{{@http-1:Fetch Data.data.price}}`
- **Array indexing**: `{{@query-1:Get Users.items[0].id}}`
- **Built-in variables**: Access system state with `{{@__system:System.unixTimestamp}}`, `{{@__system:System.unixTimestampMs}}`, or `{{@__system:System.isoTimestamp}}`

**Example usage in a Condition node:**
To check if a balance from a previous "Check Balance" node (ID: `check-balance`) is greater than 1000:
`{{@check-balance:Check Balance.balance}} > 1000`

## Managing Connections

Before using certain node types, set up connections:

1. Open Settings from the user menu
2. Under Organization, select **Connections**
3. Add connections for services you need:
   - Web3 wallets
   - Email providers
   - Discord webhooks
   - Slack (bot token)
   - Telegram (bot token)

## Enabling and Running

### Enable Individual Nodes
Each node has an **Enabled** toggle in its configuration panel. Disabled nodes are skipped during execution.

### Test Your Workflow
Click the green **Run** button to execute the workflow immediately. This is useful for testing before enabling scheduled execution.

### Delete Nodes
Click **Delete** in the node configuration panel to remove a node and its connections.

## Saving Workflows

- Workflows automatically save when you make changes
- Use the **Save** button to force-save current state
- Invalid configurations prevent saving until fixed
- The **Download** button exports the workflow as JSON, which you can re-upload from the workflows list to clone or share. See [Import/Export](/workflows/import-export) for the format and use cases.

## Using AI to Create Workflows

The **Ask AI...** input at the bottom of the canvas lets you describe your automation in natural language:

1. Click the input field or use the keyboard shortcut
2. Describe what you want to automate
3. The AI will suggest nodes and configurations
4. Review and adjust the generated workflow

### Example Prompts

- "Alert me on Discord when my wallet balance drops below 0.1 ETH"
- "Every hour, check if a contract's totalSupply changed and email me"
- "When someone sends ETH to my wallet, log it to Slack"

## Importing from the Hub

If you'd rather start from a community template than build from scratch, see the [Hub](/workflows/hub).

## Workflow States

| State | Description |
|-------|-------------|
| Draft | Workflow is being edited, not running |
| Active | Workflow is enabled and will execute on triggers |
| Paused | Workflow exists but all triggers are disabled |

## Best Practices

1. **Test on Sepolia first**: Use the testnet before deploying to Mainnet
2. **Name your nodes clearly**: Use descriptive labels for easy understanding
3. **Start simple**: Begin with one trigger and one action, then add complexity
4. **Check your connections**: Ensure all required connections are configured before enabling
5. **Review the Run output**: Check execution logs after running to verify behavior
