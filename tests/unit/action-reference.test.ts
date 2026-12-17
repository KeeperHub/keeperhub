import { describe, expect, it } from "vitest";
import { getProtocol } from "@/lib/protocol-registry";
import { getAllIntegrations } from "@/plugins/registry";
import {
  code,
  describeShowWhen,
  escapeText,
  GENERATED_MARKER,
  renderIndexPage,
  renderMeta,
  renderPluginPage,
} from "@/scripts/lib/action-reference";

function pageFor(type: string): string {
  const plugin = getAllIntegrations().find((entry) => entry.type === type);
  if (!plugin) {
    throw new Error(`integration ${type} is not registered`);
  }
  return renderPluginPage({ plugin, protocol: getProtocol(type) });
}

describe("escapeText", () => {
  it("keeps template tokens readable as code spans", () => {
    expect(escapeText("Use {{@n:Label.field}} here")).toBe(
      "Use `{{@n:Label.field}}` here"
    );
  });

  it("escapes pipes and markup outside code spans", () => {
    expect(escapeText("a | b <c> *d*")).toBe("a \\| b \\<c\\> \\*d\\*");
  });

  it("escapes a pipe inside a code span without touching the rest", () => {
    expect(escapeText("`a|b` and x_y")).toBe("`a\\|b` and x\\_y");
  });

  it("keeps a code span cell whole when a backslash precedes a pipe", () => {
    expect(escapeText("`a\\|b`")).toBe("`a\\\\\\|b`");
    expect(escapeText("`a\\b`")).toBe("`a\\b`");
  });

  it("replaces em dashes and spaced double hyphens", () => {
    expect(escapeText("true \u2014 on a topic")).toBe("true, on a topic");
    expect(escapeText("unknown -- test for null")).toBe(
      "unknown: test for null"
    );
  });

  it("leaves dashes inside code spans alone", () => {
    expect(escapeText("`a -- b`")).toBe("`a -- b`");
  });

  it("flattens line breaks so a cell stays on one row", () => {
    expect(escapeText("one\n  two")).toBe("one two");
  });
});

describe("code", () => {
  it("replaces a backtick that would end the span", () => {
    expect(code("a`b")).toBe("`a'b`");
  });

  it("escapes backslashes only where they precede a pipe", () => {
    expect(code("a|b")).toBe("`a\\|b`");
    expect(code("a\\|b")).toBe("`a\\\\\\|b`");
    expect(code("a\\\\|b")).toBe("`a\\\\\\\\\\|b`");
    expect(code("^\\d+$")).toBe("`^\\d+$`");
  });
});

describe("describeShowWhen", () => {
  it("describes equality, membership and nesting", () => {
    expect(describeShowWhen({ field: "mode", equals: "a" })).toBe(
      "`mode` is `a`"
    );
    expect(describeShowWhen({ field: "mode", oneOf: ["a", "b"] })).toBe(
      "`mode` is one of `a`, `b`"
    );
    expect(
      describeShowWhen({
        all: [
          { field: "x", notEquals: "1" },
          { field: "y", equals: "2" },
        ],
      })
    ).toBe("`x` is not `1` and `y` is `2`");
  });
});

describe("renderPluginPage", () => {
  it("carries the generated marker and one section per action", () => {
    const page = pageFor("discord");
    expect(page).toContain(GENERATED_MARKER);
    expect(page).toContain("Action type: `discord/send-message`");
    expect(page).toContain("| `embedColor` | `string` | No | `none` |");
  });

  it("documents protocol reads under result", () => {
    const page = pageFor("aave-v3");
    expect(page).toContain("return the value under `result`");
    expect(page).toContain("| `result` |");
  });

  it("lists protocol events", () => {
    expect(pageFor("safe")).toContain("`added-owner`");
  });

  it("is deterministic", () => {
    expect(pageFor("web3")).toBe(pageFor("web3"));
  });

  it("renders every registered action", () => {
    for (const plugin of getAllIntegrations()) {
      const page = renderPluginPage({ plugin });
      for (const action of plugin.actions) {
        expect(page).toContain(`\`${plugin.type}/${action.slug}\``);
      }
    }
  });
});

describe("renderIndexPage and renderMeta", () => {
  it("links every integration", () => {
    const plugins = getAllIntegrations();
    const index = renderIndexPage(plugins);
    for (const plugin of plugins) {
      expect(index).toContain(`(/plugins/reference/${plugin.type})`);
    }
  });

  it("quotes keys that are not identifiers", () => {
    expect(
      renderMeta([
        { key: "index", title: "Overview" },
        { key: "aave-v3", title: "Aave V3" },
      ])
    ).toBe(
      'export default {\n  index: "Overview",\n  "aave-v3": "Aave V3",\n};\n'
    );
  });
});
