import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { calls, connections, pending } = vi.hoisted(() => ({
  calls: { sync: [] as string[], plan: [] as string[] },
  connections: [] as Record<string, unknown>[],
  pending: [] as (() => Promise<void>)[],
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => Promise<void>) => {
    pending.push(task);
  },
}));
vi.mock("@/lib/github/app", () => ({
  getGitHubAppConfig: () => ({ webhookSecret: "secret" }),
}));
vi.mock("@/lib/github/sync", () => ({
  syncConnection: (id: string) => {
    calls.sync.push(id);
    return Promise.resolve();
  },
  planPullRequest: (connection: { id: string }, sha: string) => {
    calls.plan.push(`${connection.id}:${sha}`);
    return Promise.resolve();
  },
}));
vi.mock("@/lib/github/connection", () => ({
  releaseManagedWorkflows: () => Promise.resolve(),
}));
vi.mock("@/lib/security/audit-log", () => ({
  recordAuditEvent: () => Promise.resolve(),
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => Promise.resolve(connections) }),
    }),
  },
}));

import { POST } from "@/app/api/github/webhook/route";

function delivery(event: string, payload: unknown, secret = "secret"): Request {
  const body = JSON.stringify(payload);
  return new Request("http://x.test/api/github/webhook", {
    method: "POST",
    headers: {
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
    body,
  });
}

async function deliver(request: Request): Promise<number> {
  const response = await POST(request);
  for (const task of pending.splice(0)) {
    await task();
  }
  return response.status;
}

const pr = (headRepo: number | null) => ({
  action: "opened",
  installation: { id: 42 },
  repository: { id: 7 },
  pull_request: {
    head: { sha: "head", repo: headRepo === null ? null : { id: headRepo } },
    base: { ref: "main" },
  },
});

describe("GitHub webhook", () => {
  beforeEach(() => {
    calls.sync.length = 0;
    calls.plan.length = 0;
    connections.length = 0;
    connections.push({ id: "conn", branch: "main" });
  });

  it("rejects a delivery not signed with the app's secret", async () => {
    expect(
      await deliver(delivery("push", { ref: "refs/heads/main" }, "other"))
    ).toBe(401);
    expect(calls.sync).toEqual([]);
  });

  it("rejects a body over the limit before reading it all", async () => {
    const huge = "x".repeat(5 * 1024 * 1024 + 1);
    const request = new Request("http://x.test/api/github/webhook", {
      method: "POST",
      body: huge,
    });
    expect(await deliver(request)).toBe(413);
  });

  it("syncs a push to the linked branch only", async () => {
    const base = { installation: { id: 42 }, repository: { id: 7 } };
    expect(
      await deliver(delivery("push", { ...base, ref: "refs/heads/main" }))
    ).toBe(202);
    await deliver(delivery("push", { ...base, ref: "refs/heads/feature" }));
    expect(calls.sync).toEqual(["conn"]);
  });

  it("plans pull requests from the repository, not from forks", async () => {
    await deliver(delivery("pull_request", pr(7)));
    await deliver(delivery("pull_request", pr(99)));
    await deliver(delivery("pull_request", pr(null)));
    expect(calls.plan).toEqual(["conn:head"]);
  });

  it("does nothing for an installation no organization linked", async () => {
    connections.length = 0;
    await deliver(
      delivery("push", {
        installation: { id: 1 },
        repository: { id: 2 },
        ref: "refs/heads/main",
      })
    );
    expect(calls.sync).toEqual([]);
  });
});
