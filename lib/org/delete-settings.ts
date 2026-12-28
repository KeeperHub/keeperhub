import { DAY_MS, MINUTE_MS } from "@/lib/utils/duration";

/**
 * Settings that only a test environment may have: real organizations must be
 * kept for the full time, and test money must never count as money.
 */
const TEST_ONLY = ["ORG_DELETE_TEST_NETWORKS", "ORG_DELETE_KEPT_MINUTES"];
const TEST_HOSTS = /^(localhost|127\.0\.0\.1|app-pr-\d+\.keeperhub\.com)$/;
const KEPT_MS = 30 * DAY_MS;

/** Whether test networks count like main networks. */
export const countsTestNetworks = (): boolean =>
  process.env.ORG_DELETE_TEST_NETWORKS === "true";

/** The shorter time a test environment keeps a deleted organization for. */
export function shorterKeptMs(): number | null {
  const minutes = Number(process.env.ORG_DELETE_KEPT_MINUTES);
  return Number.isInteger(minutes) && minutes > 0 ? minutes * MINUTE_MS : null;
}

/** How long a deleted organization can be restored, before it is erased. */
export const keptMs = (): number => shorterKeptMs() ?? KEPT_MS;

/** At the start of the app: refuses to run with a test setting elsewhere. */
export function assertNoTestSettings(): void {
  const set = TEST_ONLY.filter((name) => process.env[name]);
  if (set.length === 0) {
    return;
  }
  const url = process.env.BETTER_AUTH_URL ?? "";
  const host = URL.canParse(url) ? new URL(url).hostname : "";
  if (!TEST_HOSTS.test(host)) {
    throw new Error(
      `Only a test environment may set ${set.join(", ")} (BETTER_AUTH_URL is not one)`
    );
  }
}
