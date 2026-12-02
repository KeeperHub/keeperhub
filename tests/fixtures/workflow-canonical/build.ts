import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalWorkflowJson } from "@/lib/workflow/content-hash";
import { sanitizeWorkflowData } from "@/lib/workflow/editor/sanitize-nodes";

export const FIXTURES_DIR = join(import.meta.dirname);

export type FixtureInput = {
  nodes: Record<string, unknown>[];
  edges: Record<string, unknown>[];
};

export type BuiltFixture = { canonical: string; hash: string };

/** Canonical JSON and sha256 of what the server stores for a client payload */
export function buildFixture(input: FixtureInput): BuiltFixture {
  const stored = sanitizeWorkflowData(input.nodes, input.edges);
  const canonical = canonicalWorkflowJson(stored.nodes, stored.edges);
  return {
    canonical,
    hash: createHash("sha256").update(canonical).digest("hex"),
  };
}

export function fixtureNames(): string[] {
  return readdirSync(FIXTURES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

export function readFixtureInput(name: string): FixtureInput {
  return JSON.parse(
    readFileSync(join(FIXTURES_DIR, name, "input.json"), "utf8")
  ) as FixtureInput;
}

export function readFixtureFile(
  name: string,
  file: "canonical.json" | "hash.txt" | "legacy-hash.txt"
): string {
  return readFileSync(join(FIXTURES_DIR, name, file), "utf8");
}
