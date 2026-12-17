#!/usr/bin/env tsx

/**
 * Rewrites canonical.json and hash.txt for every case under
 * tests/fixtures/workflow-canonical from its input.json, using the real
 * sanitizer and canonical function. Usage: pnpm tsx scripts/generate-workflow-canonical-fixtures.ts
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildFixture,
  FIXTURES_DIR,
  fixtureNames,
  readFixtureInput,
} from "../tests/fixtures/workflow-canonical/build";

for (const name of fixtureNames()) {
  const { canonical, hash } = buildFixture(readFixtureInput(name));
  writeFileSync(join(FIXTURES_DIR, name, "canonical.json"), canonical);
  writeFileSync(join(FIXTURES_DIR, name, "hash.txt"), hash);
}
