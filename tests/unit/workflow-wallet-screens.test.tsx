// @vitest-environment jsdom
import { atom } from "jotai";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  checkWorkflowWallet: vi.fn(),
  saveWorkflowWallet: vi.fn(),
  fetchWorkflowWallet: vi.fn(),
  fetchWalletAssignments: vi.fn(),
}));

vi.mock("@/lib/wallet/wallet-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wallet/wallet-api")>()),
  checkWorkflowWallet: m.checkWorkflowWallet,
  saveWorkflowWallet: m.saveWorkflowWallet,
  fetchWorkflowWallet: m.fetchWorkflowWallet,
  fetchWalletAssignments: m.fetchWalletAssignments,
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { useActiveOrganization: () => ({ data: { id: "org_1" } }) },
}));
vi.mock("@/lib/hooks/use-org-data", () => ({
  useProjects: () => ({
    data: [{ id: "p1", name: "Treasury ops" }],
    isLoading: false,
    hasError: false,
    refetch: async () => undefined,
  }),
}));
vi.mock("@/lib/workflow/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/workflow/store")>()),
  currentWorkflowIdAtom: atom("wf1"),
  currentWorkflowNameAtom: atom("Payroll"),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), info: vi.fn() } }));
const nav = vi.hoisted(() => ({ pathname: "/settings/org_1/wallets" }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => nav.pathname,
}));

import { WorkflowWalletDialog } from "@/components/org-wallets/workflow-wallet-dialog";
import {
  filterAssignments,
  NO_FILTERS,
  WorkflowAssignments,
} from "@/components/settings/hub/wallets/workflow-assignments";
import {
  keptSetting,
  WorkflowWalletField,
} from "@/components/workflow/config/workflow-wallet-field";
import {
  useOpenWorkflowWallet,
  workflowWalletRevisionAtom,
} from "@/lib/wallet/use-open-workflow-wallet";
import type {
  WalletAssignment,
  WalletAssignments,
  WalletChoice,
  WorkflowWallet,
} from "@/lib/wallet/wallet-api";

const WALLETS: WalletChoice[] = [
  {
    id: "p",
    label: "Primary",
    address: `0x${"1".repeat(40)}`,
    isPrimary: true,
  },
  {
    id: "k",
    label: "Keepers",
    address: `0x${"2".repeat(40)}`,
    isPrimary: false,
  },
  {
    id: "t",
    label: "Treasury",
    address: `0x${"3".repeat(40)}`,
    isPrimary: false,
  },
];

function row(over: Partial<WalletAssignment>): WalletAssignment {
  return {
    workflowId: "wf",
    name: "Workflow",
    projectId: null,
    enabled: true,
    deactivatedAt: null,
    triggerType: "Schedule",
    walletId: "p",
    fallbackWalletId: null,
    lastRunWalletId: null,
    lastRunUsedFallback: false,
    lastRunFallbackChainIds: [],
    ...over,
  };
}

function assignments(over: Partial<WalletAssignments> = {}): WalletAssignments {
  return {
    assignments: [
      row({
        workflowId: "a",
        name: "Payroll",
        walletId: "k",
        fallbackWalletId: "t",
      }),
      row({
        workflowId: "b",
        name: "Harvest",
        projectId: "p1",
        enabled: false,
      }),
      row({ workflowId: "c", name: "Rebalance", walletId: "t" }),
    ],
    wallets: WALLETS,
    canChange: true,
    choicesOpen: true,
    planState: "open",
    safeSender: false,
    ...over,
  };
}

let container: HTMLDivElement;
let root: Root;

async function render(node: React.ReactNode): Promise<void> {
  await act(async () => {
    root.render(node);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** A fresh root, so a component reads its data again on mount. */
function remount(): void {
  act(() => root.unmount());
  root = createRoot(container);
}

/** Opens a Radix select by keyboard and picks the option with this text. */
async function chooseOption(
  triggerId: string | HTMLElement,
  text: string
): Promise<void> {
  // jsdom lacks the layout calls Radix makes while it opens.
  Element.prototype.scrollIntoView ??= () => undefined;
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => undefined;
  const trigger =
    typeof triggerId === "string"
      ? (document.getElementById(triggerId) as HTMLElement)
      : triggerId;
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const option = [...document.querySelectorAll('[role="option"]')].find(
    (node) => node.textContent?.startsWith(text)
  ) as HTMLElement | undefined;
  if (!option) {
    throw new Error(`No option ${text}`);
  }
  await act(async () => {
    option.focus();
    option.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await flush();
}

/** Clicks the button with exactly this text. */
async function clickButton(text: string): Promise<void> {
  const button = [...document.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === text
  );
  if (!button) {
    throw new Error(`No button ${text}`);
  }
  await act(async () => {
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Types a code into the dialog and submits it. */
async function typeCode(code: string): Promise<HTMLInputElement> {
  const input = document.getElementById(
    "workflowWalletCode"
  ) as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )?.set;
    setter?.call(input, code);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    input.form?.requestSubmit();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await flush();
  return input;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("[]"))
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  nav.pathname = "/settings/org_1/wallets";
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const page = (): string => document.body.textContent ?? "";

describe("assignment filters", () => {
  const ids = (rows: WalletAssignment[]): string[] =>
    rows.map((r) => r.workflowId);

  it("counts a wallet where it is the wallet or the fallback", () => {
    const { chips, rows } = filterAssignments(assignments(), {
      ...NO_FILTERS,
      wallet: "t",
    });
    expect(chips.find((chip) => chip.id === "t")?.count).toBe(2);
    expect(ids(rows)).toEqual(["a", "c"]);
  });

  it("drops a wallet filter whose chip went away", () => {
    const { rows, walletFilter } = filterAssignments(
      assignments({ assignments: [row({ workflowId: "x" })] }),
      { ...NO_FILTERS, wallet: "k" }
    );
    expect(walletFilter).toBe("all");
    expect(ids(rows)).toEqual(["x"]);
  });

  it("filters by status as the sidebar reads it", () => {
    const data = assignments({
      assignments: [
        row({ workflowId: "on" }),
        row({ workflowId: "off", enabled: false }),
        row({ workflowId: "man", triggerType: "Manual", enabled: false }),
        row({ workflowId: "none", triggerType: null, enabled: false }),
        row({ workflowId: "ops", deactivatedAt: "2026-12-01T00:00:00Z" }),
        row({ workflowId: "old", triggerType: "Scheduled" }),
      ],
    });
    const by = (status: string): string[] =>
      ids(filterAssignments(data, { ...NO_FILTERS, status }).rows);
    expect(by("enabled")).toEqual(["on"]);
    expect(by("disabled")).toEqual(["off", "ops", "old"]);
    expect(by("manual")).toEqual(["man", "none"]);
  });

  it("filters by project, by on or off, and by name", () => {
    const data = assignments();
    expect(
      ids(filterAssignments(data, { ...NO_FILTERS, project: "p1" }).rows)
    ).toEqual(["b"]);
    expect(
      ids(
        filterAssignments(data, { ...NO_FILTERS, project: "no-project" }).rows
      )
    ).toEqual(["a", "c"]);
    expect(
      ids(filterAssignments(data, { ...NO_FILTERS, status: "disabled" }).rows)
    ).toEqual(["b"]);
    expect(
      ids(filterAssignments(data, { ...NO_FILTERS, status: "enabled" }).rows)
    ).toEqual(["a", "c"]);
    expect(
      ids(filterAssignments(data, { ...NO_FILTERS, query: "rebal" }).rows)
    ).toEqual(["c"]);
    expect(
      ids(filterAssignments(data, { ...NO_FILTERS, wallet: "fallback" }).rows)
    ).toEqual(["a"]);
  });
});

describe("WorkflowAssignments", () => {
  it("never calls a Manual or no-trigger workflow Off, and names a deactivated one", async () => {
    m.fetchWalletAssignments.mockResolvedValue({
      ok: true,
      data: assignments({
        assignments: [
          row({
            workflowId: "m",
            name: "Payout",
            triggerType: "Manual",
            enabled: false,
          }),
          row({
            workflowId: "n",
            name: "Draft",
            triggerType: null,
            enabled: false,
          }),
          row({
            workflowId: "d",
            name: "Stopped",
            deactivatedAt: "2026-12-01T00:00:00Z",
          }),
        ],
      }),
    });
    await render(<WorkflowAssignments organizationId="org_1" />);
    expect(page()).toContain("Manual trigger");
    expect(page()).toContain("No trigger");
    expect(page()).toContain("Schedule trigger · Deactivated");
    expect(page()).not.toContain("· Off");
    expect(page()).not.toContain("· On");
  });

  it("shows project, trigger and state, and locks the selects for members", async () => {
    m.fetchWalletAssignments.mockResolvedValue({
      ok: true,
      data: assignments({ canChange: false }),
    });
    await render(<WorkflowAssignments organizationId="org_1" />);
    expect(page()).toContain("Treasury ops · Schedule trigger · Off");
    expect(page()).toContain("Schedule trigger · On");
    expect(page()).not.toContain("· Manual");
    expect(page()).toContain("Only owners and admins");
    for (const name of ["Wallet of Payroll", "Fallback of Payroll"]) {
      const select = container.querySelector(`[aria-label^="${name}"]`);
      expect(select?.hasAttribute("disabled")).toBe(true);
    }
  });

  it("shows the latest org's list when an earlier read answers late", async () => {
    let answerFirst: (value: unknown) => void = () => undefined;
    m.fetchWalletAssignments
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerFirst = resolve;
        })
      )
      .mockResolvedValueOnce({
        ok: true,
        data: assignments({
          assignments: [row({ workflowId: "z", name: "Second org flow" })],
        }),
      });
    await render(<WorkflowAssignments organizationId="org_1" />);
    await render(<WorkflowAssignments organizationId="org_2" />);
    await act(async () => {
      answerFirst({ ok: true, data: assignments() });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(page()).toContain("Second org flow");
    expect(page()).not.toContain("Payroll");
  });

  it("keeps a save when a read sent before it answers late, and reads again", async () => {
    let answerReread: (value: unknown) => void = () => undefined;
    const afterSave = assignments();
    afterSave.assignments = afterSave.assignments.map((row) =>
      row.workflowId === "c"
        ? { ...row, walletId: "p" }
        : { ...row, name: `${row.name} (read again)` }
    );
    m.fetchWalletAssignments
      .mockResolvedValueOnce({ ok: true, data: assignments() })
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerReread = resolve;
        })
      )
      .mockResolvedValueOnce({ ok: true, data: afterSave });
    m.checkWorkflowWallet
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "wallet_not_found", message: "Wallet not found." },
      })
      .mockResolvedValueOnce({ ok: true, data: { changed: true } });
    m.saveWorkflowWallet.mockResolvedValue({
      ok: true,
      data: {
        workflowId: "c",
        walletId: "p",
        fallbackWalletId: null,
        changed: true,
      },
    });
    await render(<WorkflowAssignments organizationId="org_1" />);
    const walletOf = (name: string): HTMLElement =>
      container.querySelector(
        `[aria-label^="Wallet of ${name}"]`
      ) as HTMLElement;
    await chooseOption(walletOf("Payroll"), "Primary");
    await clickButton("Close");
    await chooseOption(walletOf("Rebalance"), "Primary");
    await typeCode("123456");
    await act(async () => {
      answerReread({ ok: true, data: assignments() });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(walletOf("Rebalance").textContent).toContain("Primary");
    // The save's own read lands, so the other rows catch up too.
    expect(page()).toContain("Payroll (read again)");
  });

  it("keeps the saved table without an alert when the read after a save fails", async () => {
    m.fetchWalletAssignments
      .mockResolvedValueOnce({ ok: true, data: assignments() })
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "network", message: "Read failed." },
      });
    m.checkWorkflowWallet.mockResolvedValue({
      ok: true,
      data: { changed: true },
    });
    m.saveWorkflowWallet.mockResolvedValue({
      ok: true,
      data: {
        workflowId: "c",
        walletId: "p",
        fallbackWalletId: null,
        changed: true,
      },
    });
    await render(<WorkflowAssignments organizationId="org_1" />);
    const walletOf = (name: string): HTMLElement =>
      container.querySelector(
        `[aria-label^="Wallet of ${name}"]`
      ) as HTMLElement;
    await chooseOption(walletOf("Rebalance"), "Primary");
    await typeCode("123456");
    expect(m.fetchWalletAssignments).toHaveBeenCalledTimes(2);
    expect(walletOf("Rebalance").textContent).toContain("Primary");
    expect(page()).not.toContain("Read failed.");
  });

  it("tells a failed plan check from being off the plan", async () => {
    m.fetchWalletAssignments.mockResolvedValue({
      ok: true,
      data: assignments({ choicesOpen: false, planState: "unknown" }),
    });
    await render(<WorkflowAssignments organizationId="org_1" />);
    expect(page()).toContain("Your plan could not be checked");
    expect(page()).not.toContain("Off the Enterprise plan");
    // The server refuses every change while the plan is unknown.
    for (const name of ["Wallet of Payroll", "Fallback of Payroll"]) {
      const select = container.querySelector(`[aria-label^="${name}"]`);
      expect(select?.hasAttribute("disabled")).toBe(true);
    }
  });
});

describe("WorkflowWalletDialog", () => {
  const props = {
    workflowId: "wf1",
    workflowName: "Payroll",
    wallets: WALLETS,
    current: { walletId: "k", fallbackWalletId: "t" },
    onCancel: vi.fn(),
    onSaved: vi.fn(),
  };

  it("names the change, and shows the Safe notice before any code", async () => {
    m.checkWorkflowWallet.mockResolvedValue({
      ok: true,
      data: {
        changed: true,
        notice: "Steps on the default Web3 Connection keep the Safe.",
      },
    });
    await render(
      <WorkflowWalletDialog
        {...props}
        next={{ walletId: "k", fallbackWalletId: null }}
      />
    );
    expect(page()).toContain("Remove the fallback of Payroll?");
    expect(page()).toContain("keep the Safe");
    expect(m.checkWorkflowWallet).toHaveBeenCalledWith("wf1", {
      walletId: "k",
      fallbackWalletId: null,
    });
  });

  it("says a refused change up front, without asking for a code", async () => {
    const onRefused = vi.fn();
    m.checkWorkflowWallet.mockResolvedValue({
      ok: false,
      error: { code: "wallet_not_found", message: "Wallet not found." },
    });
    await render(
      <WorkflowWalletDialog
        {...props}
        next={{ walletId: "p", fallbackWalletId: "t" }}
        onRefused={onRefused}
      />
    );
    expect(page()).toContain("Change the wallet of Payroll?");
    expect(page()).toContain("Wallet not found.");
    expect(document.getElementById("workflowWalletCode")).toBeNull();
    expect(onRefused).toHaveBeenCalledTimes(1);
  });

  it("links to authenticator setup when none is enrolled, keeping the screen behind", async () => {
    const onRefused = vi.fn();
    m.checkWorkflowWallet.mockResolvedValue({
      ok: false,
      error: { code: "mfa_not_enrolled", message: "Set up an authenticator." },
    });
    await render(
      <WorkflowWalletDialog
        {...props}
        next={{ walletId: "k", fallbackWalletId: "p" }}
        onRefused={onRefused}
      />
    );
    expect(page()).toContain("Change the fallback of Payroll?");
    expect(
      document.querySelector('a[href="/settings/security"]')
    ).not.toBeNull();
    expect(document.getElementById("workflowWalletCode")).toBeNull();
    expect(onRefused).not.toHaveBeenCalled();
  });

  it("says when the wallets are already saved, without asking for a code", async () => {
    const onRefused = vi.fn();
    m.checkWorkflowWallet.mockResolvedValue({
      ok: true,
      data: { changed: false },
    });
    await render(
      <WorkflowWalletDialog
        {...props}
        next={{ walletId: "p", fallbackWalletId: "t" }}
        onRefused={onRefused}
      />
    );
    expect(page()).toContain("Payroll already uses these wallets");
    expect(page()).not.toContain("Change the wallet of Payroll?");
    expect(page()).toContain("nothing to save");
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(page()).not.toContain("signing steps use");
    expect(document.getElementById("workflowWalletCode")).toBeNull();
    expect(onRefused).toHaveBeenCalledTimes(1);
  });

  it("starts the no-change title with a capital for an unnamed workflow", async () => {
    m.checkWorkflowWallet.mockResolvedValue({
      ok: true,
      data: { changed: false },
    });
    await render(
      <WorkflowWalletDialog
        {...props}
        next={{ walletId: "p", fallbackWalletId: "t" }}
        workflowName={null}
      />
    );
    expect(page()).toContain("This workflow already uses these wallets");
  });

  it("keeps a lowercase name the user typed", async () => {
    m.checkWorkflowWallet.mockResolvedValue({
      ok: true,
      data: { changed: false },
    });
    await render(
      <WorkflowWalletDialog
        {...props}
        next={{ walletId: "p", fallbackWalletId: "t" }}
        workflowName="wstETH rebalance"
      />
    );
    expect(page()).toContain("wstETH rebalance already uses these wallets");
  });

  it("saves with the server's answer, and shows its notice when the check showed none", async () => {
    const { toast } = await import("sonner");
    const onSaved = vi.fn();
    m.checkWorkflowWallet.mockRejectedValue(new Error("offline"));
    m.saveWorkflowWallet.mockResolvedValue({
      ok: true,
      data: {
        workflowId: "wf1",
        walletId: "p",
        fallbackWalletId: "t",
        changed: true,
        notice: "Steps on the default Web3 Connection keep the Safe.",
      },
    });
    await render(
      <WorkflowWalletDialog
        {...props}
        next={{ walletId: "p", fallbackWalletId: "t" }}
        onSaved={onSaved}
      />
    );
    await typeCode("654321");
    expect(onSaved).toHaveBeenCalledWith({
      walletId: "p",
      fallbackWalletId: "t",
    });
    expect(toast.success).toHaveBeenCalledWith("Payroll saved.");
    expect(toast.info).toHaveBeenCalledWith(
      "Steps on the default Web3 Connection keep the Safe."
    );
  });

  it("does not show the Safe notice twice when the check already showed it", async () => {
    const { toast } = await import("sonner");
    const notice = "Steps on the default Web3 Connection keep the Safe.";
    m.checkWorkflowWallet.mockResolvedValue({
      ok: true,
      data: { changed: true, notice },
    });
    m.saveWorkflowWallet.mockResolvedValue({
      ok: true,
      data: {
        workflowId: "wf1",
        walletId: "p",
        fallbackWalletId: "t",
        changed: true,
        notice,
      },
    });
    await render(
      <WorkflowWalletDialog
        {...props}
        next={{ walletId: "p", fallbackWalletId: "t" }}
      />
    );
    await typeCode("654321");
    expect(toast.success).toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it("clears a wrong code and gives the field focus back", async () => {
    m.checkWorkflowWallet.mockResolvedValue({
      ok: true,
      data: { changed: true },
    });
    m.saveWorkflowWallet.mockResolvedValue({
      ok: false,
      error: { code: "mfa_code_invalid", message: "That code is not right." },
    });
    await render(
      <WorkflowWalletDialog
        {...props}
        next={{ walletId: "p", fallbackWalletId: "t" }}
      />
    );
    const input = await typeCode("123456");
    expect(m.saveWorkflowWallet).toHaveBeenCalledWith("wf1", {
      walletId: "p",
      fallbackWalletId: "t",
      code: "123456",
    });
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(page()).toContain("That code is not right.");
  });
});

describe("WorkflowWalletField", () => {
  function setting(over: Partial<WorkflowWallet> = {}): WorkflowWallet {
    return {
      workflowId: "wf1",
      walletId: "k",
      fallbackWalletId: "t",
      canChange: true,
      walletChoices: ["p", "k", "t"],
      fallbackChoices: ["p", "k", "t"],
      wallets: WALLETS,
      planState: "open",
      safeSender: false,
      ...over,
    };
  }

  it("stays hidden with one wallet", async () => {
    m.fetchWorkflowWallet.mockResolvedValue({
      ok: true,
      data: setting({ wallets: [WALLETS[0]] }),
    });
    await render(<WorkflowWalletField use="falls-back" />);
    expect(
      container.querySelector('[data-testid="workflow-wallet-field"]')
    ).toBeNull();
  });

  it("is read only for members, and says how each step uses the wallets", async () => {
    m.fetchWorkflowWallet.mockResolvedValue({
      ok: true,
      data: setting({ canChange: false }),
    });
    await render(<WorkflowWalletField use="safe" />);
    expect(page()).toContain("sends from a Safe");
    expect(page()).toContain("Owners and admins can change them.");
    expect(
      document.getElementById("workflowWallet")?.hasAttribute("disabled")
    ).toBe(true);

    await render(<WorkflowWalletField use="no-fallback" />);
    expect(page()).toContain("never uses the fallback");
  });

  it("notes a locked plan for those who can change it", async () => {
    m.fetchWorkflowWallet.mockResolvedValue({
      ok: true,
      data: setting({ planState: "locked" }),
    });
    await render(<WorkflowWalletField use="falls-back" />);
    expect(page()).toContain("Off the Enterprise plan");
  });

  it("says where Default Sender steps send when the org sends from a Safe", async () => {
    m.fetchWorkflowWallet.mockResolvedValue({
      ok: true,
      data: setting({ walletId: "p", safeSender: true }),
    });
    await render(<WorkflowWalletField use="policy" />);
    expect(page()).toContain("sends from the Safe and never uses the fallback");

    remount();
    m.fetchWorkflowWallet.mockResolvedValue({
      ok: true,
      data: setting({ walletId: "k", safeSender: true }),
    });
    await render(<WorkflowWalletField use="policy" />);
    expect(page()).toContain("not your organization's Safe");

    remount();
    m.fetchWorkflowWallet.mockResolvedValue({
      ok: true,
      data: setting({ walletId: "k", safeSender: false }),
    });
    await render(<WorkflowWalletField use="policy" />);
    expect(page()).toContain("Applies to every EVM signing step");
  });

  it("keeps the every-step note for a fixed EOA step, even with a Safe", async () => {
    m.fetchWorkflowWallet.mockResolvedValue({
      ok: true,
      data: setting({ walletId: "p", safeSender: true }),
    });
    await render(<WorkflowWalletField use="falls-back" />);
    expect(page()).toContain("Applies to every EVM signing step");
    expect(page()).toContain("Saving asks for your authenticator code.");
  });

  it("locks the selects while the plan cannot be read", async () => {
    m.fetchWorkflowWallet.mockResolvedValue({
      ok: true,
      data: setting({ planState: "unknown" }),
    });
    await render(<WorkflowWalletField use="falls-back" />);
    expect(page()).toContain("wallets cannot be changed right now");
    expect(page()).not.toContain("Saving asks");
    for (const id of ["workflowWallet", "workflowFallbackWallet"]) {
      expect(document.getElementById(id)?.hasAttribute("disabled")).toBe(true);
    }
  });

  it("after a save, tells the toolbar and keeps the dialog's starting point", async () => {
    const { createStore, Provider } = await import("jotai");
    const store = createStore();
    m.fetchWorkflowWallet.mockResolvedValue({ ok: true, data: setting() });
    m.checkWorkflowWallet.mockResolvedValue({
      ok: true,
      data: { changed: true },
    });
    m.saveWorkflowWallet.mockResolvedValue({
      ok: true,
      data: {
        workflowId: "wf1",
        walletId: "p",
        fallbackWalletId: "t",
        changed: true,
      },
    });
    await render(
      <Provider store={store}>
        <WorkflowWalletField use="falls-back" />
      </Provider>
    );
    await chooseOption("workflowWallet", "Primary");
    expect(page()).toContain("Change the wallet of Payroll?");
    await typeCode("123456");
    expect(store.get(workflowWalletRevisionAtom)).toBe(1);
  });

  it("keeps the dialog's title when a refusal rereads the setting under it", async () => {
    const { createStore, Provider } = await import("jotai");
    const store = createStore();
    m.fetchWorkflowWallet
      .mockResolvedValueOnce({ ok: true, data: setting() })
      .mockResolvedValue({ ok: true, data: setting({ walletId: "p" }) });
    m.checkWorkflowWallet.mockResolvedValue({
      ok: false,
      error: { code: "wallet_not_found", message: "Wallet not found." },
    });
    await render(
      <Provider store={store}>
        <WorkflowWalletField use="falls-back" />
      </Provider>
    );
    await chooseOption("workflowWallet", "Primary");
    await flush();
    expect(m.fetchWorkflowWallet).toHaveBeenCalledTimes(2);
    expect(page()).toContain("Change the wallet of Payroll?");
    expect(page()).toContain("Wallet not found.");
    expect(store.get(workflowWalletRevisionAtom)).toBe(1);
  });

  it("shows the open workflow's wallets when an earlier read answers late", async () => {
    const { createStore, Provider } = await import("jotai");
    const { currentWorkflowIdAtom } = await import("@/lib/workflow/store");
    const store = createStore();
    let answerFirst: (value: unknown) => void = () => undefined;
    m.fetchWorkflowWallet
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerFirst = resolve;
        })
      )
      .mockResolvedValueOnce({
        ok: true,
        data: setting({ workflowId: "wf2", walletId: "t" }),
      });
    await render(
      <Provider store={store}>
        <WorkflowWalletField use="falls-back" />
      </Provider>
    );
    await act(async () => {
      store.set(currentWorkflowIdAtom as never, "wf2");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      answerFirst({ ok: true, data: setting() });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      container.querySelector('[data-testid="workflow-wallet-field"]')
    ).not.toBeNull();
    expect(document.getElementById("workflowWallet")?.textContent).toContain(
      "Treasury"
    );
  });

  it("keeps a newer read when an older one for the same workflow answers late", async () => {
    const { createStore, Provider } = await import("jotai");
    const store = createStore();
    let answerSecond: (value: unknown) => void = () => undefined;
    m.fetchWorkflowWallet
      .mockResolvedValueOnce({ ok: true, data: setting() })
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerSecond = resolve;
        })
      )
      .mockResolvedValueOnce({ ok: true, data: setting({ walletId: "t" }) });
    m.checkWorkflowWallet.mockResolvedValue({
      ok: false,
      error: { code: "wallet_not_found", message: "Wallet not found." },
    });
    await render(
      <Provider store={store}>
        <WorkflowWalletField use="falls-back" />
      </Provider>
    );
    // Two refusals in a row: the second reread overtakes the first.
    await chooseOption("workflowWallet", "Primary");
    await clickButton("Close");
    await chooseOption("workflowWallet", "Primary");
    await clickButton("Close");
    await act(async () => {
      answerSecond({ ok: true, data: setting() });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.getElementById("workflowWallet")?.textContent).toContain(
      "Treasury"
    );
  });

  it("keeps the shown setting when a reread fails, but not another workflow's", () => {
    const shown = setting();
    const failed = {
      ok: false as const,
      error: { code: null, message: "offline" },
    };
    expect(keptSetting(shown, failed as never, "wf1")).toBe(shown);
    expect(keptSetting(shown, failed as never, "wf2")).toBeNull();
    const fresh = setting({ walletId: "p" });
    expect(keptSetting(shown, { ok: true, data: fresh } as never, "wf1")).toBe(
      fresh
    );
  });
});

describe("useOpenWorkflowWallet", () => {
  it("reads the open workflow's wallets again after a save elsewhere", async () => {
    nav.pathname = "/workflows/wf1";
    const { createStore, Provider } = await import("jotai");
    const store = createStore();
    m.fetchWorkflowWallet.mockResolvedValue({
      ok: true,
      data: {
        workflowId: "wf1",
        walletId: "k",
        fallbackWalletId: null,
        canChange: true,
        walletChoices: [],
        fallbackChoices: [],
        wallets: WALLETS,
        planState: "open",
        safeSender: false,
      },
    });
    function Probe(): React.ReactElement {
      const open = useOpenWorkflowWallet();
      return <span data-testid="probe">{open?.wallet.label ?? "none"}</span>;
    }
    await render(
      <Provider store={store}>
        <Probe />
      </Provider>
    );
    expect(page()).toContain("Keepers");
    const reads = m.fetchWorkflowWallet.mock.calls.length;
    await act(async () => {
      store.set(workflowWalletRevisionAtom, 1);
    });
    await flush();
    expect(m.fetchWorkflowWallet.mock.calls.length).toBe(reads + 1);
  });
});
