import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Small text needs 4.5:1. `text-muted-foreground` has, on a card and on a muted
// badge, about 3:1 and 2:1 in the dark theme, 4.3:1 and 3.9:1 in the light one.
// `text-foreground/70` has over 5:1 on both, in both themes.
const FILES = [
  "components/workflow/workflow-runs.tsx",
  "components/workflow/run-card-header.tsx",
  "components/workflow/run-pill.tsx",
  "components/workflow/run-startup.tsx",
  "components/workflow/opened-run-times.tsx",
  "components/workflow/group-heading.tsx",
  "components/workflow/start-type-label.tsx",
  "components/analytics/runs-table.tsx",
  "components/analytics/filter-popover.tsx",
  "components/analytics/runs-filters.tsx",
  "components/analytics/time-series-chart.tsx",
  "components/analytics/gas-breakdown-chart.tsx",
  "components/analytics/rpc-usage-view.tsx",
  "components/rpc/step-rpc-endpoint.tsx",
  "lib/analytics/status-display.ts",
];
const FAINT_CLASS = /(?<![\w-])text-muted-foreground/;
const FAINT_COLOR = "var(--color-muted-foreground)";

type Element = ts.JsxOpeningElement | ts.JsxSelfClosingElement;

function nodesOf(source: string): ts.Node[] {
  const file = ts.createSourceFile(
    "file.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const nodes: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    nodes.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return nodes;
}

/** Whether a color fills a chart's text, and not a dot. */
function isFill(color: ts.Node): boolean {
  const { parent } = color;
  return (
    (ts.isPropertyAssignment(parent) || ts.isJsxAttribute(parent)) &&
    parent.name.getText() === "fill"
  );
}

/** The faint greys in a file's strings: in class names, constants and helpers, not in comments. */
function faintGreysOf(source: string): string[] {
  return nodesOf(source).flatMap((node) =>
    (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node)) &&
    (FAINT_CLASS.test(node.text) || (node.text === FAINT_COLOR && isFill(node)))
      ? [node.text]
      : []
  );
}

/** Every `<name>` of a file. */
function elementsOf(path: string, name: string): Element[] {
  return nodesOf(readFileSync(path, "utf8")).filter(
    (node): node is Element =>
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      node.tagName.getText() === name
  );
}

function attributeOf(element: Element, name: string): string {
  const attribute = element.attributes.properties.find(
    (property) =>
      ts.isJsxAttribute(property) && property.name.getText() === name
  );
  return attribute?.getText() ?? "";
}

describe("text of the run screens", () => {
  it.each(FILES)("%s has no grey that is too faint to read", (file) => {
    expect(faintGreysOf(readFileSync(file, "utf8"))).toEqual([]);
  });

  it.each([
    ["a class", '<p className="text-xs text-muted-foreground" />'],
    ["a class with a state", '<p className="hover:text-muted-foreground" />'],
    ["a constant", 'const GREY = "text-muted-foreground/60";'],
    ["a template", "const grey = `text-muted-foreground`;"],
    [
      "a chart color",
      'const tick = { fill: "var(--color-muted-foreground)" };',
    ],
  ])("finds the faint grey in %s", (_, source) => {
    expect(faintGreysOf(source)).toHaveLength(1);
  });

  it.each([
    ["a comment", "// not text-muted-foreground\nconst a = 1;"],
    ["a dot", 'const dot = { color: "var(--color-muted-foreground)" };'],
    ["a border", '<p className="border-muted-foreground/50" />'],
  ])("does not mind it in %s", (_, source) => {
    expect(faintGreysOf(source)).toEqual([]);
  });

  // The input has the faint grey of its own too.
  it("overrides the grey of the search box's placeholder", () => {
    const inputs = elementsOf("components/analytics/runs-filters.tsx", "Input");
    expect(inputs).toHaveLength(1);
    expect(attributeOf(inputs[0], "className")).toContain(
      "placeholder:text-foreground/70"
    );
  });

  // The alert has the faint grey of its own; only the red error box does not use it.
  it("overrides the grey of every neutral alert in the Runs panel", () => {
    const texts = elementsOf(
      "components/workflow/workflow-runs.tsx",
      "AlertDescription"
    ).filter((text) => !isInRedAlert(text));
    expect(texts.length).toBeGreaterThan(1);
    for (const text of texts) {
      expect(attributeOf(text, "className")).toContain("text-foreground/70");
    }
  });

  it("keeps a step's type apart from its name in Analytics", () => {
    const type = elementsOf("components/analytics/runs-table.tsx", "span").find(
      (span) => span.parent.getText().endsWith("({step.nodeType})</span>")
    );
    const name = type?.parent.parent;
    if (!(type && name && ts.isJsxElement(name))) {
      throw new Error("the type is not inside the name");
    }
    expect(attributeOf(type, "className")).toContain("text-foreground/60");
    expect(attributeOf(name.openingElement, "className")).toContain(
      "text-foreground/70"
    );
  });
});

function isInRedAlert(element: Element): boolean {
  for (let node: ts.Node = element; node; node = node.parent) {
    if (
      ts.isJsxElement(node) &&
      node.openingElement.tagName.getText() === "Alert"
    ) {
      return attributeOf(node.openingElement, "variant").includes(
        "destructive"
      );
    }
  }
  return false;
}
