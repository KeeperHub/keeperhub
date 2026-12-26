// @vitest-environment jsdom
// The Runs panel for a bundle step's public copy: unconfirmed runs, Pending steps, fallback reasons.
import { createStore, Provider } from "jotai";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getExecutions, getExecutionLogs } = vi.hoisted(() => ({
  getExecutions: vi.fn(),
  getExecutionLogs: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => "/workflows/wf-1",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { useActiveOrganization: () => ({ data: { id: "org-1" } }) },
}));
vi.mock("@/lib/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-client")>()),
  api: { workflow: { getExecutions, getExecutionLogs } },
}));

import { WorkflowRuns } from "@/components/workflow/workflow-runs";
import {
  LOOP_PASS_PAID_TEXT,
  loopPassPaidRunText,
  NEVER_MINED_RUN_ERROR,
  NOT_INCLUDED_REASON_TEXT,
  NOT_LANDED_PARTLY_REASON,
  publicCopyNotLandedReason,
  RUN_OUTCOME_REASON,
} from "@/lib/workflow/executor/run-outcome-keys";
import { currentWorkflowIdAtom, executionLogsAtom } from "@/lib/workflow/store";

function run(
  id: string,
  minutesAgo: number,
  extra: Record<string, unknown> = {}
) {
  const startedAt = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return {
    id,
    workflowId: "wf-1",
    userId: "u-1",
    status: "success",
    error: null,
    errorType: null,
    errorCategory: null,
    errorCode: null,
    startedAt,
    completedAt: startedAt,
    duration: "900",
    totalSteps: 3,
    completedSteps: 3,
    currentNodeId: null,
    currentNodeName: null,
    lastSuccessfulNodeId: null,
    lastSuccessfulNodeName: null,
    ranVersion: 12,
    refusals: null,
    skipReason: null,
    waiting: null,
    ...extra,
  };
}

function step(id: string, nodeName: string, nodeType: string, output: unknown) {
  const at = new Date().toISOString();
  return {
    id,
    executionId: "w3",
    nodeId: id,
    nodeName,
    nodeType,
    status: "success",
    input: {},
    output,
    error: null,
    startedAt: at,
    completedAt: at,
    duration: "120",
    iterationIndex: null,
    forEachNodeId: null,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function render(): Promise<ReturnType<typeof createStore>> {
  const store = createStore();
  store.set(currentWorkflowIdAtom, "wf-1");
  await act(async () => {
    root.render(
      <Provider store={store}>
        <WorkflowRuns />
      </Provider>
    );
  });
  await flush();
  return store;
}

function byTestId(id: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${id}"]`);
}

/** The tooltip on screen when this icon gets the keyboard focus. */
async function tooltipOf(selector: string): Promise<string> {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
  );
  const icon = container.querySelector<HTMLElement>(selector);
  const matches = icon?.matches.bind(icon);
  if (icon && matches) {
    vi.spyOn(icon, "matches").mockImplementation(
      (query) => query === ":focus-visible" || matches(query)
    );
  }
  await act(async () => {
    icon?.focus();
  });
  return document.querySelector('[role="tooltip"]')?.textContent ?? "";
}

const HASH = `0x${"ab".repeat(32)}`;

async function openRun(label: string): Promise<void> {
  const button = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(label)
  );
  await act(async () => {
    button?.click();
  });
  await flush();
}

function only(executions: unknown[]) {
  getExecutions.mockResolvedValue({
    executions,
    nextCursor: null,
    total: executions.length,
  });
}

describe("a bundle step's public copy in the Runs panel", () => {
  it("an unconfirmed run: its own label, a note naming the hash, and an Unconfirmed step", async () => {
    only([run("u1", 1, { status: "unconfirmed" })]);
    getExecutionLogs.mockResolvedValue({
      execution: { id: "u1", status: "unconfirmed", transactionHashes: [] },
      logs: [
        step("keeper", "Keeper call", "web3/write-contract", {
          success: true,
          route: "bundle-and-public",
          included: false,
          pending: true,
          transactionHash: HASH,
        }),
      ],
    });
    await render();
    expect(await tooltipOf('button[aria-label$=", unconfirmed"]')).toBe(
      "UnconfirmedA transaction was sent and is not mined yet; KeeperHub settles the run once it is mined or dropped. If it is mined, the wallet pays its gas, even if it reverts."
    );
    await openRun("Run #1");
    expect(byTestId("run-outcome-reason")?.textContent).toBe(
      `A transaction (${HASH}) was sent and is not mined yet; KeeperHub settles the run once it is mined or dropped. If it is mined, the wallet pays its gas, even if it reverts. If it stays unmined, most often its fee cap is below the base fee; it clears when the base fee falls back under it. KeeperHub does not replace it; raise Max Fee or leave it empty for later runs.`
    );
    const chip = byTestId("step-public-pending");
    expect(chip?.textContent).toBe("Unconfirmed");
    expect(chip?.getAttribute("title")).toBe(
      "Unconfirmed: this step's transaction was sent publicly and is not mined yet; KeeperHub settles the run once it is mined or dropped. If it is mined, the wallet pays its gas, even if it reverts. If it stays unmined, most often its fee cap is below the base fee; it clears when the base fee falls back under it. KeeperHub does not replace it; raise Max Fee or leave it empty for later runs."
    );
    // Never the green "Completed successfully".
    expect(
      container.querySelector('button[aria-label$=", success"]')
    ).toBeNull();
  });

  it("a not landed run says why the public fallback was not sent", async () => {
    only([
      run("n1", 1, {
        status: "not_landed",
        error: RUN_OUTCOME_REASON.not_landed,
      }),
    ]);
    getExecutionLogs.mockResolvedValue({
      execution: { id: "n1", status: "not_landed", transactionHashes: [] },
      logs: [
        step("keeper", "Keeper call", "web3/write-contract", {
          success: true,
          route: "bundle",
          included: false,
          notIncludedReason: "not-checked",
          fallbackSent: false,
          fallbackNotSentReason: "check-failed",
        }),
      ],
    });
    await render();
    await openRun("Run #1");
    const reasons = [
      ...container.querySelectorAll('[data-testid="run-outcome-step-reason"]'),
    ].map((node) => node.textContent);
    expect(reasons).toEqual([
      "It could not be checked yet, and it may still land within about a day.",
      "The public fallback was not sent: the call could not be checked.",
    ]);
    expect(container.textContent).not.toContain("would still have worked");
  });

  it("a run whose public copy was dropped: Not landed with the reason, the step Not included", async () => {
    only([
      run("d1", 1, {
        status: "not_landed",
        error: publicCopyNotLandedReason("public-copy-dropped"),
      }),
    ]);
    getExecutionLogs.mockResolvedValue({
      execution: {
        id: "d1",
        status: "not_landed",
        error: publicCopyNotLandedReason("public-copy-dropped"),
        transactionHashes: [],
      },
      logs: [
        step("keeper", "Keeper call", "web3/write-contract", {
          success: true,
          route: "bundle-and-public",
          included: false,
          pending: true,
          transactionHash: HASH,
        }),
      ],
    });
    await render();
    await openRun("Run #1");
    expect(byTestId("run-outcome-reason")?.textContent).toContain(
      "Its public copy was not found on any RPC for three checks"
    );
    expect(byTestId("step-not-included")?.getAttribute("title")).toBe(
      `Not included: this step's bundle was not seen in any of its target blocks. Its public copy was not found on any RPC for three checks, so KeeperHub treats it as dropped. Most often its fee cap was below the base fee, or an RPC rejected it (for example for too little balance): raise Max Fee or leave it empty, and check the wallet's balance. Nothing was mined, and the nonce is free for the wallet's next transaction.`
    );
  });

  it("a step skipped behind a public copy names the copy, and so does the run note", async () => {
    only([
      run("k1", 1, {
        status: "skipped",
        error: RUN_OUTCOME_REASON.skippedPublicCopy,
      }),
    ]);
    getExecutionLogs.mockResolvedValue({
      execution: { id: "k1", status: "skipped", transactionHashes: [] },
      logs: [
        step("keeper", "Keeper call", "web3/write-contract", {
          success: true,
          route: "skipped-in-flight",
          included: false,
          inFlightHash: HASH,
        }),
      ],
    });
    await render();
    await openRun("Run #1");
    expect(byTestId("step-skipped-in-flight")?.getAttribute("title")).toBe(
      `Skipped: an earlier run's public copy (${HASH}) is not mined yet, so this step sent nothing; no gas was paid. KeeperHub checks it every few minutes and stops waiting after a day.`
    );
    expect(byTestId("run-outcome-reason")?.textContent).toBe(
      `An earlier run's public copy (${HASH}) is not mined yet, so the bundle step sent nothing; no gas was paid. KeeperHub checks it every few minutes and stops waiting after a day.`
    );
  });

  it("a step skipped behind a bundle keeps the stored run note", async () => {
    only([
      run("k2", 1, { status: "skipped", error: RUN_OUTCOME_REASON.skipped }),
    ]);
    getExecutionLogs.mockResolvedValue({
      execution: { id: "k2", status: "skipped", transactionHashes: [] },
      logs: [
        step("keeper", "Keeper call", "web3/write-contract", {
          success: true,
          route: "skipped-in-flight",
          included: false,
          inFlightUntilBlock: 21_400_105,
        }),
      ],
    });
    await render();
    await openRun("Run #1");
    expect(byTestId("run-outcome-reason")?.textContent).toBe(
      "This workflow's earlier bundle could still land, so the bundle step sent no transaction."
    );
  });

  it("says when no RPC confirmed taking a pending copy", async () => {
    only([run("u2", 1, { status: "unconfirmed" })]);
    getExecutionLogs.mockResolvedValue({
      execution: { id: "u2", status: "unconfirmed", transactionHashes: [] },
      logs: [
        step("keeper", "Keeper call", "web3/write-contract", {
          success: true,
          route: "bundle-and-public",
          included: false,
          pending: true,
          transactionHash: HASH,
          publicCopy: { hash: HASH, sentAtBlock: 9, accepted: null },
        }),
      ],
    });
    await render();
    await openRun("Run #1");
    expect(byTestId("run-outcome-reason")?.textContent).toContain(
      `A transaction (${HASH}) was sent (no RPC confirmed taking it) and is not mined yet`
    );
    expect(byTestId("step-public-pending")?.getAttribute("title")).toContain(
      "sent publicly (no RPC confirmed taking it) and is not mined yet"
    );
  });

  it.each([
    [
      "its nonce used by another transaction",
      {
        status: "not_landed",
        error: publicCopyNotLandedReason("public-copy-replaced"),
      },
      "Another transaction from the wallet used its nonce first, so its public copy can no longer be mined; no gas was paid for it.",
    ],
    [
      "not mined within a day",
      {
        status: "error",
        error: `${NEVER_MINED_RUN_ERROR}; treating them as dropped after 24h`,
      },
      "Its public copy was not mined within a day; it stays valid until the wallet's next transaction, and KeeperHub no longer watches it.",
    ],
  ])(
    "a pending step whose run ended with %s says so",
    async (_name, settled, line) => {
      only([run("s1", 1, settled)]);
      getExecutionLogs.mockResolvedValue({
        execution: { id: "s1", transactionHashes: [], ...settled },
        logs: [
          step("keeper", "Keeper call", "web3/write-contract", {
            success: true,
            route: "bundle-and-public",
            included: false,
            pending: true,
            transactionHash: HASH,
          }),
        ],
      });
      await render();
      await openRun("Run #1");
      expect(byTestId("step-not-included")?.getAttribute("title")).toBe(
        `Not included: this step's bundle was not seen in any of its target blocks. ${line}`
      );
    }
  );
});

describe("a step that missed on more than one loop-back pass, one of them mined later", () => {
  const MISSED = {
    success: true,
    route: "bundle",
    included: false,
    notIncludedReason: "not-picked",
  };
  const NOT_INCLUDED_TITLE =
    "Not included: this step's bundle was not seen in any of its target blocks.";
  const LATE_REVERT = `Transaction reverted: a transaction in this run was mined later and reverted (block 9, ${HASH})`;
  // The run's line names the step from its entry.
  const RUN_LINE = loopPassPaidRunText("Keeper call");
  const entry = (extra: Record<string, unknown>) => ({
    hash: HASH,
    nodeId: "keeper",
    nodeName: "Keeper call",
    chainId: 1,
    verified: true,
    ...extra,
  });

  function stepReasons(): (string | null)[] {
    return [
      ...container.querySelectorAll('[data-testid="run-outcome-step-reason"]'),
    ].map((node) => node.textContent);
  }

  async function showRun(
    settled: Record<string, unknown>,
    hashes: unknown[],
    logs: unknown[] = [
      step("keeper", "Keeper call", "web3/write-contract", MISSED),
    ]
  ): Promise<ReturnType<typeof createStore>> {
    only([run("p1", 1, settled)]);
    getExecutionLogs.mockResolvedValue({
      execution: { id: "p1", transactionHashes: hashes, ...settled },
      logs,
    });
    const store = await render();
    await openRun("Run #1");
    return store;
  }

  it("Not landed: the step and the run's reasons say a pass paid gas, never that no gas was paid", async () => {
    const store = await showRun(
      { status: "not_landed", error: NOT_LANDED_PARTLY_REASON },
      [entry({ loopPass: 2, receiptStatus: "success" })]
    );
    expect(byTestId("step-not-included")?.getAttribute("title")).toBe(
      `${NOT_INCLUDED_TITLE} ${LOOP_PASS_PAID_TEXT}`
    );
    // The step speaks of this step, the run's box of a step.
    expect(stepReasons()).toEqual([RUN_LINE]);
    // The selected run hands the canvas badge the same case.
    expect(store.get(executionLogsAtom).keeper?.loopPassPaid).toBe(true);
    expect(byTestId("run-outcome-reason")?.textContent).toContain(
      "mined later and paid gas"
    );
    expect(container.textContent).not.toContain("no gas was paid");
  });

  it("Error after a late revert: the step still shows Not included with the same line, also under the run's error", async () => {
    await showRun({ status: "error", error: LATE_REVERT, errorType: "user" }, [
      entry({ loopPass: 1, receiptStatus: "reverted" }),
    ]);
    expect(byTestId("step-not-included")?.getAttribute("title")).toBe(
      `${NOT_INCLUDED_TITLE} ${LOOP_PASS_PAID_TEXT}`
    );
    expect(stepReasons()).toEqual([RUN_LINE]);
    // The line sits in the run's error box, under its message.
    const box = byTestId("run-error");
    expect(box?.contains(byTestId("run-outcome-step-reason"))).toBe(true);
    expect(box?.textContent).toContain(LATE_REVERT);
    expect(container.textContent).not.toContain("no gas was paid");
  });

  const failedStep = () => ({
    ...step("other", "Other call", "web3/write-contract", {
      success: false,
      error: "execution reverted",
    }),
    status: "error",
    error: "execution reverted",
  });

  it("Error after a late revert with a failed step: the error box shows the run's message and its line (a separate event)", async () => {
    await showRun(
      { status: "error", error: LATE_REVERT, errorType: "user" },
      [entry({ loopPass: 1, receiptStatus: "reverted" })],
      [
        step("keeper", "Keeper call", "web3/write-contract", MISSED),
        failedStep(),
      ]
    );
    const box = byTestId("run-error");
    expect(box?.textContent).toBe(`${LATE_REVERT}${RUN_LINE}`);
    expect(box?.contains(byTestId("run-outcome-step-reason"))).toBe(true);
  });

  it("the refusal fix link stays hidden when a failed step leaves the box to the loop line; shown without one", async () => {
    const billed = {
      status: "error",
      error: LATE_REVERT,
      errorCategory: "billing",
    };
    const hashes = [entry({ loopPass: 1, receiptStatus: "reverted" })];
    const missed = step("keeper", "Keeper call", "web3/write-contract", MISSED);
    await showRun(billed, hashes, [missed, failedStep()]);
    expect(byTestId("run-error")?.textContent).toContain(RUN_LINE);
    expect(byTestId("run-error")?.querySelector("a")).toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await showRun(billed, hashes, [missed]);
    expect(byTestId("run-error")?.querySelector("a")?.textContent).toBe(
      "Open Plans"
    );
  });

  it("quotes the step's name in the run's line, never a possessive; says a step's with no name", () => {
    expect(RUN_LINE).toBe(
      'A late transaction from one of the loop-back passes of "Keeper call" paid gas. KeeperHub cannot tell which miss it belongs to, so that step still shows Not included.'
    );
    expect(LOOP_PASS_PAID_TEXT).toBe(
      "A late transaction from one of this step's loop-back passes paid gas. KeeperHub cannot tell which miss it belongs to, so the step still shows Not included."
    );
    expect(loopPassPaidRunText()).toBe(
      "A late transaction from one of a step's loop-back passes paid gas. KeeperHub cannot tell which miss it belongs to, so that step still shows Not included."
    );
    expect(loopPassPaidRunText(" ")).toBe(loopPassPaidRunText());
  });

  const named = (nodeName: string) => ({
    ...step("keeper", nodeName, "web3/write-contract", MISSED),
  });
  const passEntry = entry({ loopPass: 2, receiptStatus: "success" });
  const { nodeName: _name, ...unnamedEntry } = passEntry;

  it.each([
    [
      "the row's current name over the entry's",
      "Keeper call v2",
      passEntry,
      "Keeper call v2",
    ],
    ["the entry's name when the row has none", "", passEntry, "Keeper call"],
    ["a step's when neither has a name", "", unnamedEntry, undefined],
  ])("names %s", async (_case, rowName, hashEntry, shown) => {
    await showRun(
      { status: "not_landed", error: NOT_LANDED_PARTLY_REASON },
      [hashEntry],
      [named(rowName)]
    );
    expect(stepReasons()).toEqual([loopPassPaidRunText(shown)]);
  });

  it("two steps with loop-pass entries, each with two rows, give one line each", async () => {
    const rowOf = (nodeId: string, nodeName: string, index: number) => ({
      ...step(nodeId, nodeName, "web3/write-contract", MISSED),
      id: `${nodeId}-${index}`,
    });
    await showRun(
      { status: "not_landed", error: NOT_LANDED_PARTLY_REASON },
      [
        entry({ loopPass: 1, receiptStatus: "success" }),
        {
          ...entry({ loopPass: 2, receiptStatus: "success" }),
          hash: `0x${"b2".repeat(32)}`,
          nodeId: "other",
          nodeName: "Other call",
        },
      ],
      [
        rowOf("keeper", "Keeper call", 1),
        rowOf("keeper", "Keeper call", 2),
        rowOf("other", "Other call", 1),
        rowOf("other", "Other call", 2),
      ]
    );
    expect(stepReasons()).toEqual([
      loopPassPaidRunText("Keeper call"),
      loopPassPaidRunText("Other call"),
    ]);
  });

  it("a failed step alone still leaves the run's error box out", async () => {
    await showRun(
      { status: "error", error: LATE_REVERT, errorType: "user" },
      [],
      [failedStep()]
    );
    expect(byTestId("run-error")).toBeNull();
  });

  it("For Each: the canvas badge gets the line when any iteration of the node has it, not only the last", async () => {
    const iteration = (index: number) => ({
      ...step("keeper", "Keeper call", "web3/write-contract", MISSED),
      id: `keeper-${index}`,
      iterationIndex: index,
      forEachNodeId: "each",
    });
    const store = await showRun(
      { status: "not_landed", error: NOT_LANDED_PARTLY_REASON },
      [entry({ iterationIndex: 0, loopPass: 1, receiptStatus: "success" })],
      [iteration(0), iteration(1)]
    );
    // The atom keeps the last iteration's row; the flag comes from the first.
    expect(store.get(executionLogsAtom).keeper?.output).toEqual(MISSED);
    expect(store.get(executionLogsAtom).keeper?.loopPassPaid).toBe(true);
  });

  it("an entry for another iteration of the node leaves the step's own reason", async () => {
    await showRun({ status: "not_landed", error: NOT_LANDED_PARTLY_REASON }, [
      entry({ iterationIndex: 1, loopPass: 2, receiptStatus: "success" }),
    ]);
    expect(byTestId("step-not-included")?.getAttribute("title")).toBe(
      `${NOT_INCLUDED_TITLE} ${NOT_INCLUDED_REASON_TEXT["not-picked"]}`
    );
    expect(stepReasons()).toEqual([NOT_INCLUDED_REASON_TEXT["not-picked"]]);
  });

  // A class check (jsdom lays nothing out): no wrap-stopping class or width on the line's way up.
  it.each([390, 1280])(
    "class check at %ipx: the line sits in the reason box, with no class on its way up that stops it wrapping",
    async (width) => {
      const innerWidth = window.innerWidth;
      try {
        window.innerWidth = width;
        container.style.width = `${width}px`;
        for (const [settled, receiptStatus] of [
          [
            { status: "not_landed", error: NOT_LANDED_PARTLY_REASON },
            "success",
          ],
          [
            { status: "error", error: LATE_REVERT, errorType: "user" },
            "reverted",
          ],
        ] as const) {
          await showRun(settled, [entry({ loopPass: 1, receiptStatus })]);
          const line = byTestId("run-outcome-step-reason");
          expect(line?.textContent).toBe(RUN_LINE);
          // In both boxes the line itself may break anywhere, as a hash needs.
          expect(line?.className).toBe("min-w-0 max-w-full wrap-anywhere");
          for (
            let node: Element | null = line;
            node && node !== container;
            node = node.parentElement
          ) {
            const classes = node.getAttribute("class") ?? "";
            expect(classes).not.toMatch(/nowrap|truncate|\bw-\[|min-w-\[/);
            expect(node.getAttribute("style") ?? "").not.toContain("width");
          }
          act(() => root.unmount());
          root = createRoot(container);
        }
      } finally {
        window.innerWidth = innerWidth;
      }
    }
  );
});

describe("two log rows of one step in the panel (no iteration)", () => {
  const OWN = `0x${"a1".repeat(32)}`;
  const NOT_INCLUDED_TITLE =
    "Not included: this step's bundle was not seen in any of its target blocks.";
  const row = (id: string, secondsAgo: number, output: unknown) => ({
    ...step("keeper", "Keeper call", "web3/write-contract", output),
    id,
    startedAt: new Date(Date.now() - secondsAgo * 1000).toISOString(),
  });

  function outcomeChips(): (string | null)[] {
    return [
      ...container.querySelectorAll(
        '[data-testid="step-landed-late"], [data-testid="step-not-included"]'
      ),
    ].map((node) => node.getAttribute("data-testid"));
  }

  it.each([
    ["its own hash", OWN],
    ["its own hash in upper case", OWN.toUpperCase()],
  ])(
    "a pending public copy with %s, then a missed row: the copy Landed late, the miss Not included with its reason",
    async (_name, logged) => {
      only([
        run("t1", 1, {
          status: "not_landed",
          error: NOT_LANDED_PARTLY_REASON,
        }),
      ]);
      getExecutionLogs.mockResolvedValue({
        execution: {
          id: "t1",
          status: "not_landed",
          error: NOT_LANDED_PARTLY_REASON,
          transactionHashes: [
            {
              hash: OWN,
              nodeId: "keeper",
              nodeName: "Keeper call",
              chainId: 1,
              verified: true,
              receiptStatus: "success",
            },
          ],
        },
        logs: [
          row("keeper-1", 60, {
            success: true,
            route: "bundle-and-public",
            included: false,
            pending: true,
            transactionHash: logged,
          }),
          row("keeper-2", 30, {
            success: true,
            route: "bundle",
            included: false,
            notIncludedReason: "not-picked",
          }),
        ],
      });
      await render();
      await openRun("Run #1");
      expect(outcomeChips()).toEqual(["step-landed-late", "step-not-included"]);
      expect(byTestId("step-not-included")?.getAttribute("title")).toBe(
        `${NOT_INCLUDED_TITLE} ${NOT_INCLUDED_REASON_TEXT["not-picked"]}`
      );
    }
  );
});
