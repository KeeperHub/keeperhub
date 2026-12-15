// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgWalletRow } from "@/lib/wallet/types";

type Answer = { ok: true; data: { wallets: OrgWalletRow[]; addWallet: null } };

const m = vi.hoisted(() => ({
  fetchOrgWallets: vi.fn(),
  org: "org_a" as string | null,
}));

vi.mock("@/lib/wallet/wallet-api", () => ({
  fetchOrgWallets: m.fetchOrgWallets,
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: {
    useActiveOrganization: () => ({ data: m.org ? { id: m.org } : null }),
  },
}));

import { useOrgWalletLabels } from "@/components/org-wallets/use-wallet-labels";
import { useOrgEvmWallets } from "@/lib/wallet/use-org-evm-wallets";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function answer(id: string, label: string): Answer {
  return {
    ok: true,
    data: { wallets: [{ id, label } as OrgWalletRow], addWallet: null },
  };
}

// A read the test answers when it chooses.
function deferred(): {
  promise: Promise<Answer>;
  resolve: (a: Answer) => void;
} {
  let resolve: (a: Answer) => void = () => undefined;
  const promise = new Promise<Answer>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

let container: HTMLDivElement;
let root: Root;
let seen: string[] = [];

function Wallets({ org }: { org: string | null }): null {
  seen = useOrgEvmWallets(org).wallets.map((w) => w.label);
  return null;
}

function Labels(): null {
  seen = [...useOrgWalletLabels().values()];
  return null;
}

beforeEach(() => {
  container = document.createElement("div");
  root = createRoot(container);
  seen = [];
  m.org = "org_a";
  m.fetchOrgWallets.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
});

describe("useOrgEvmWallets", () => {
  it("clears the last org's wallets on a switch", async () => {
    const b = deferred();
    m.fetchOrgWallets
      .mockResolvedValueOnce(answer("a1", "Ops A"))
      .mockReturnValueOnce(b.promise);
    await act(async () => root.render(<Wallets org="org_a" />));
    expect(seen).toEqual(["Ops A"]);
    await act(async () => root.render(<Wallets org="org_b" />));
    expect(seen).toEqual([]);
    await act(async () => b.resolve(answer("b1", "Ops B")));
    expect(seen).toEqual(["Ops B"]);
  });

  it("drops the last org's answer when it lands after a switch", async () => {
    const a = deferred();
    m.fetchOrgWallets
      .mockReturnValueOnce(a.promise)
      .mockResolvedValueOnce(answer("b1", "Ops B"));
    await act(async () => root.render(<Wallets org="org_a" />));
    await act(async () => root.render(<Wallets org="org_b" />));
    expect(seen).toEqual(["Ops B"]);
    await act(async () => a.resolve(answer("a1", "Ops A")));
    expect(seen).toEqual(["Ops B"]);
  });
});

describe("useOrgWalletLabels", () => {
  it("reads the active org's labels through the same hook", async () => {
    m.fetchOrgWallets.mockResolvedValueOnce(answer("a1", "Ops A"));
    await act(async () => root.render(<Labels />));
    expect(seen).toEqual(["Ops A"]);
    expect(m.fetchOrgWallets).toHaveBeenCalledWith("org_a");
  });
});
