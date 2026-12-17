import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  canonicalWorkflowJson,
  hashWorkflowDefinition,
  legacyHashWorkflowDefinition,
} from "@/lib/workflow/content-hash";
import { sanitizeWorkflowData } from "@/lib/workflow/editor/sanitize-nodes";
import {
  buildFixture,
  type FixtureInput,
  fixtureNames,
  readFixtureFile,
  readFixtureInput,
} from "../fixtures/workflow-canonical/build";

// Fixtures are plain JSON for external consumers; regenerate with scripts/generate-workflow-canonical-fixtures.ts.
const names = fixtureNames();
const hashOf = (name: string): string => readFixtureFile(name, "hash.txt");
const sanitize = (input: FixtureInput): FixtureInput =>
  sanitizeWorkflowData(input.nodes, input.edges);

const SAME_AS_MINIMAL = [
  "key-order-shuffled",
  "status-running",
  "status-error",
];

type Position = { x: number; y: number };
const positionsOf = (input: FixtureInput): Position[] =>
  sanitize(input).nodes.map((n) => n.position as Position);

describe("workflow canonical fixtures", () => {
  it("has the expected cases", () => {
    expect(names).toEqual(
      expect.arrayContaining([
        "minimal",
        "condition-no-ids",
        "condition-with-ids",
        "templates",
        "multiple-triggers",
        "positions",
        "no-positions",
        "key-order-shuffled",
        "status-running",
        "status-error",
        "edges-ui-fields",
        "tricky-strings",
        "tricky-unicode",
        "tricky-numbers",
        "proto-key",
      ])
    );
  });

  describe.each(names)("%s", (name) => {
    const input = readFixtureInput(name);

    it("is up to date with the real sanitizer and canonical function", () => {
      const built = buildFixture(input);
      expect(readFixtureFile(name, "canonical.json")).toBe(built.canonical);
      expect(hashOf(name)).toBe(built.hash);
    });

    it("hash.txt is the sha256 of the canonical.json bytes", () => {
      expect(hashOf(name)).toBe(
        createHash("sha256")
          .update(readFixtureFile(name, "canonical.json"))
          .digest("hex")
      );
    });

    it("legacy hash matches the one the old implementation produced", () => {
      const stored = sanitize(input);
      expect(legacyHashWorkflowDefinition(stored.nodes, stored.edges)).toBe(
        readFixtureFile(name, "legacy-hash.txt")
      );
    });

    it("sanitizes idempotently", () => {
      const once = sanitize(input);
      expect(sanitize(once)).toEqual(once);
    });

    it("sanitizes deterministically", () => {
      expect(sanitize(input)).toEqual(sanitize(structuredClone(input)));
    });

    it("hashes the same before and after a second sanitize", () => {
      const once = sanitize(input);
      const twice = sanitize(once);
      expect(hashWorkflowDefinition(twice.nodes, twice.edges)).toBe(
        hashOf(name)
      );
    });

    it("passes through the sanitizer unchanged except position and status", () => {
      const canonical = JSON.parse(
        readFixtureFile(name, "canonical.json")
      ) as FixtureInput;
      const out = sanitize(canonical);
      const stripped = out.nodes.map((node) => {
        const { position: _position, ...rest } = node;
        const { status: _status, ...data } = rest.data as Record<
          string,
          unknown
        >;
        return { ...rest, data };
      });
      expect(stripped).toEqual(canonical.nodes);
      expect(out.edges).toEqual(canonical.edges);
      expect(canonicalWorkflowJson(out.nodes, out.edges)).toBe(
        readFixtureFile(name, "canonical.json")
      );
    });
  });

  it("hashes key order and run status variants equal to the base", () => {
    for (const name of SAME_AS_MINIMAL) {
      expect(hashOf(name)).toBe(hashOf("minimal"));
    }
  });

  it("gives every other case a distinct hash", () => {
    const others = names.filter(
      (n) => n === "minimal" || !SAME_AS_MINIMAL.includes(n)
    );
    expect(new Set(others.map(hashOf)).size).toBe(others.length);
  });

  it("changes the hash when meaningful content changes", () => {
    const base = sanitize(readFixtureInput("minimal"));
    const baseHash = hashWorkflowDefinition(base.nodes, base.edges);
    const edited = structuredClone(base);
    (
      (edited.nodes[1].data as Record<string, unknown>).config as Record<
        string,
        unknown
      >
    ).network = "8453";
    const rewired = { nodes: base.nodes, edges: [] };
    const renamed = structuredClone(base);
    renamed.nodes[1].id = "a2";
    for (const changed of [edited, rewired, renamed]) {
      expect(hashWorkflowDefinition(changed.nodes, changed.edges)).not.toBe(
        baseHash
      );
    }
  });

  it("ignores position and edge styling in the hash", () => {
    const base = sanitize(readFixtureInput("minimal"));
    const moved = structuredClone(base);
    moved.nodes[0].position = { x: 900, y: 900 };
    moved.edges[0].style = { stroke: "red" };
    expect(hashWorkflowDefinition(moved.nodes, moved.edges)).toBe(
      hashOf("minimal")
    );
  });
});

describe("proto-key fixture", () => {
  it("keeps the key in the current hash and not in the legacy one", () => {
    const stored = sanitize(readFixtureInput("proto-key"));
    const stripped = structuredClone(stored);
    const config = (stripped.nodes[1].data as { config: object }).config;
    Reflect.deleteProperty(config, "__proto__");
    expect(hashWorkflowDefinition(stored.nodes, stored.edges)).not.toBe(
      hashWorkflowDefinition(stripped.nodes, stripped.edges)
    );
    expect(legacyHashWorkflowDefinition(stored.nodes, stored.edges)).toBe(
      legacyHashWorkflowDefinition(stripped.nodes, stripped.edges)
    );
  });
});

describe("derived condition ids", () => {
  const conditionGroup = (input: FixtureInput): Record<string, unknown> => {
    const node = sanitize(input).nodes.find((n) => n.id === "c1") ?? {};
    const config = (node.data as Record<string, unknown>).config as Record<
      string,
      unknown
    >;
    return (config.conditionConfig as Record<string, unknown>).group as Record<
      string,
      unknown
    >;
  };

  const collect = (group: Record<string, unknown>): string[] =>
    [group.id as string].concat(
      (group.rules as Record<string, unknown>[]).flatMap((item) =>
        "rules" in item ? collect(item) : [item.id as string]
      )
    );

  it("derives group and rule ids from the node id and tree position", () => {
    const group = conditionGroup(readFixtureInput("condition-no-ids"));
    expect(collect(group)).toEqual([
      "c1-g0",
      "c1-g0-r0",
      "c1-g0-g1",
      "c1-g0-g1-r0",
      "c1-g0-g1-g1",
      "c1-g0-g1-g1-r0",
      "c1-g0-r2",
    ]);
  });

  it("keeps existing ids", () => {
    expect(
      collect(conditionGroup(readFixtureInput("condition-with-ids")))
    ).toEqual(["g-root", "r-a", "g-inner", "r-b"]);
  });

  it("never derives an id that an existing id already holds", () => {
    const input = structuredClone(readFixtureInput("condition-no-ids"));
    const node = input.nodes[1] as {
      data: { config: Record<string, unknown> };
    };
    const group = (
      node.data.config.conditionConfig as {
        group: { rules: Record<string, unknown>[] };
      }
    ).group;
    group.rules[0].id = "c1-g0-r2";
    const ids = collect(conditionGroup(input));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("c1-g0-r2");
  });

  it("derives ids for an array-shaped group and a root-level group", () => {
    const rule = { leftOperand: "a", operator: "===", rightOperand: "1" };
    const arrayShaped: FixtureInput = {
      nodes: [
        {
          id: "c1",
          type: "action",
          data: {
            config: {
              actionType: "Condition",
              conditionConfig: { group: [rule, rule] },
            },
          },
        },
      ],
      edges: [],
    };
    const rootLevel: FixtureInput = {
      nodes: [
        {
          id: "c1",
          type: "action",
          data: {
            config: {
              actionType: "Condition",
              group: { logic: "OR", rules: [rule] },
            },
          },
        },
      ],
      edges: [],
    };
    expect(collect(conditionGroup(arrayShaped))).toEqual([
      "c1-g0",
      "c1-g0-r0",
      "c1-g0-r1",
    ]);
    expect(collect(conditionGroup(rootLevel))).toEqual(["c1-g0", "c1-g0-r0"]);
    for (const input of [arrayShaped, rootLevel]) {
      expect(sanitize(sanitize(input))).toEqual(sanitize(input));
    }
  });
});

describe("auto-layout", () => {
  const distinct = (positions: Position[]): number =>
    new Set(positions.map((p) => `${p.x},${p.y}`)).size;

  it("lays out nodes sent without positions", () => {
    const positions = positionsOf(readFixtureInput("no-positions"));
    expect(distinct(positions)).toBe(positions.length);
  });

  it("lays out nodes that all share one position, as before", () => {
    for (const at of [
      { x: 0, y: 0 },
      { x: 40, y: 40 },
    ]) {
      const input = structuredClone(readFixtureInput("no-positions"));
      for (const node of input.nodes) {
        node.position = { ...at };
      }
      expect(distinct(positionsOf(input))).toBe(input.nodes.length);
    }
  });

  it("keeps distinct positions a caller sent", () => {
    expect(positionsOf(readFixtureInput("positions"))).toEqual([
      { x: 0, y: 0 },
      { x: 300, y: 120 },
      { x: 300, y: 120 },
    ]);
  });

  it("lays out deterministically and does not lay out again", () => {
    const input = structuredClone(readFixtureInput("no-positions"));
    for (const node of input.nodes) {
      node.position = { x: 0, y: 0 };
    }
    const once = sanitize(input);
    expect(sanitize(structuredClone(input))).toEqual(once);
    expect(sanitize(once)).toEqual(once);
  });
});
