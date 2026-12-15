import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// Only lib/org-wallets/ may touch organization_wallets and
// wallet_creation_requests. Fixtures (tests/,
// scripts/, lib/test-data/) write rows directly and are not scanned.

const ROOT = process.cwd();
const SCANNED_DIRS = [
  "app",
  "components",
  "hooks",
  "keeperhub-events",
  "keeperhub-executor",
  "keeperhub-metrics-collector",
  "keeperhub-scheduler",
  "lib",
  "plugins",
  "protocols",
];
const ALLOWED_PREFIXES = [
  "lib/org-wallets/",
  "lib/test-data/",
  // Table definition and its re-export.
  "lib/db/schema-extensions.ts",
  "lib/db/schema.ts",
];
const SKIPPED_DIRS = new Set(["node_modules", ".next", "dist"]);
const SOURCE_FILE = /\.(ts|tsx)$/;
const TEST_FILE = /\.test\.(ts|tsx)$/;
const WALLET_TABLE =
  /\borganizationWallets\b|\borganization_wallets\b|\bwalletCreationRequests\b|\bwallet_creation_requests\b/;

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIPPED_DIRS.has(name)) {
      continue;
    }
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      files.push(...sourceFiles(path));
    } else if (SOURCE_FILE.test(name) && !TEST_FILE.test(name)) {
      files.push(relative(ROOT, path));
    }
  }
  return files;
}

const scanned = SCANNED_DIRS.flatMap((dir) => sourceFiles(join(ROOT, dir)));

describe("wallet engine boundary", () => {
  it("scans the app and executor sources", () => {
    expect(scanned).toContain("lib/web3/wallet-helpers.ts");
    expect(scanned).toContain("keeperhub-executor/startup-checks.ts");
  });

  it("only lib/org-wallets reads or writes organization_wallets", () => {
    const offenders = scanned
      .filter((path) => !ALLOWED_PREFIXES.some((p) => path.startsWith(p)))
      .filter((path) =>
        WALLET_TABLE.test(readFileSync(join(ROOT, path), "utf8"))
      );
    expect(offenders).toEqual([]);
  });
});
