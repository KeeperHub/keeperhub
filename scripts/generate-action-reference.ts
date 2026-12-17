#!/usr/bin/env tsx

/**
 * Writes the generated action reference under docs/plugins/reference from the
 * plugin registry, the protocol definitions, SYSTEM_ACTIONS and TRIGGERS.
 * Output is deterministic: no timestamps, stable ordering. CI runs it and
 * fails when the committed pages differ.
 */

import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { getProtocol } from "@/lib/protocol-registry";
import { SYSTEM_ACTIONS, TRIGGERS } from "@/lib/mcp/workflow-schema-constants";
import { getAllIntegrations } from "@/plugins/registry";
import {
  type NodeKindInput,
  renderIndexPage,
  renderMeta,
  renderNodeKindPage,
  renderPluginPage,
} from "./lib/action-reference";

const DOCS_ROOT = path.resolve(process.cwd(), "docs");
const REFERENCE_DIR = path.join(DOCS_ROOT, "plugins", "reference");

// Integrations whose hand-written guide lives under a different file name.
const GUIDE_ALIASES: Record<string, string> = { yearn: "yearn-v3" };

function guidePathFor(slug: string): string | undefined {
  const guide = GUIDE_ALIASES[slug] ?? slug;
  return existsSync(path.join(DOCS_ROOT, "plugins", `${guide}.md`))
    ? `/plugins/${guide}`
    : undefined;
}

function systemKinds(): NodeKindInput[] {
  return Object.values(SYSTEM_ACTIONS).map((action) => ({
    key: action.actionType,
    label: action.label,
    description: action.description,
    required: action.requiredFields,
    optional: "optionalFields" in action ? action.optionalFields : {},
    outputs: action.outputFields,
    sourceHandles: "sourceHandles" in action ? action.sourceHandles : undefined,
    behavior: "behavior" in action ? action.behavior : undefined,
  }));
}

function triggerKinds(): NodeKindInput[] {
  return Object.values(TRIGGERS).map((trigger) => ({
    key: trigger.triggerType,
    label: trigger.label,
    description: trigger.description,
    required: trigger.requiredFields,
    optional: trigger.optionalFields,
    outputs: trigger.outputFields,
  }));
}

function main(): void {
  const plugins = getAllIntegrations()
    .filter((plugin) => plugin.actions.length > 0)
    .sort((a, b) => a.type.localeCompare(b.type));

  rmSync(REFERENCE_DIR, { recursive: true, force: true });
  mkdirSync(REFERENCE_DIR, { recursive: true });

  const files = new Map<string, string>();
  files.set("index.md", renderIndexPage(plugins));
  files.set(
    "system-actions.md",
    renderNodeKindPage({
      title: "System actions",
      description:
        "Condition, HTTP Request, Database Query, For Each, Collect, circuit breaker and state actions with their configuration fields and outputs.",
      intro:
        "System actions are built into the workflow engine and need no integration. Set the node's actionType to the value shown under each heading.",
      idLabel: "Action type",
      kinds: systemKinds(),
    })
  );
  files.set(
    "triggers.md",
    renderNodeKindPage({
      title: "Triggers",
      description:
        "Trigger types with their configuration fields and the outputs each one emits.",
      intro:
        "A workflow starts from one trigger node. Set the trigger node's triggerType to the value shown under each heading.",
      idLabel: "Trigger type",
      kinds: triggerKinds(),
    })
  );
  for (const plugin of plugins) {
    files.set(
      `${plugin.type}.md`,
      renderPluginPage({
        plugin,
        protocol: getProtocol(plugin.type),
        guidePath: guidePathFor(plugin.type),
      })
    );
  }

  const meta = [
    { key: "index", title: "Action Reference" },
    { key: "system-actions", title: "System Actions" },
    { key: "triggers", title: "Triggers" },
    ...[...plugins]
      .sort((a, b) => a.label.localeCompare(b.label) || a.type.localeCompare(b.type))
      .map((plugin) => ({ key: plugin.type, title: plugin.label })),
  ];
  files.set("_meta.ts", renderMeta(meta));

  for (const [name, content] of files) {
    writeFileSync(path.join(REFERENCE_DIR, name), content);
  }
  process.stdout.write(
    `Wrote ${files.size} files to ${path.relative(process.cwd(), REFERENCE_DIR)} (${readdirSync(REFERENCE_DIR).length} entries)\n`
  );
}

main();
