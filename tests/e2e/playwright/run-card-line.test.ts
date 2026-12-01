import type { Locator, Page } from "@playwright/test";
import { createWebhookTriggerNode } from "../../fixtures/workflows";
import { expect, test } from "./fixtures";
import {
  createTestWorkflow,
  deleteTestWorkflow,
  PERSISTENT_TEST_USER_EMAIL,
} from "./utils/db";

// Classic scrollbars take width from the runs list; headless hides them.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

const SCROLLBARS =
  "*{scrollbar-width:auto!important;scrollbar-color:auto!important}*::-webkit-scrollbar{width:12px!important}";
const DAY_MS = 24 * 60 * 60 * 1000;

type Line = { durationMs: number; stepCount: number };
// "11mo ago · 59m 59s · 12 steps" and longer; enough runs to scroll.
const LONG: Line = { durationMs: 3_599_000, stepCount: 12 };
const LONGER: Line = { durationMs: 100 * 60 * 60 * 1000, stepCount: 120 };

function longestRuns(workflowId: string, line: Line): unknown {
  const startedAt = new Date(Date.now() - 330 * DAY_MS);
  const executions = Array.from({ length: 30 }, (_, index) => ({
    id: `run-line-${index}`,
    workflowId,
    userId: "user",
    status: "success",
    error: null,
    errorType: null,
    errorCategory: null,
    errorCode: null,
    startedAt: startedAt.toISOString(),
    completedAt: new Date(startedAt.getTime() + line.durationMs).toISOString(),
    duration: String(line.durationMs),
    totalSteps: line.stepCount,
    completedSteps: line.stepCount,
    currentNodeId: null,
    currentNodeName: null,
    lastSuccessfulNodeId: null,
    lastSuccessfulNodeName: null,
    ranVersion: null,
    refusals: null,
    stepCount: line.stepCount,
  }));
  return { executions, nextCursor: null, total: executions.length };
}

async function right(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return (box?.x ?? 0) + (box?.width ?? 0);
}

async function openRuns(
  page: Page,
  workflowId: string,
  line: Line
): Promise<void> {
  await page.route(`**/api/workflows/${workflowId}/executions?*`, (route) =>
    route.fulfill({ json: longestRuns(workflowId, line) })
  );
  await page.setViewportSize({ width: 1024, height: 768 });
  const url = process.env.BASE_URL || "http://localhost:3000";
  // 31.25% of 1024 is the panel's 320px floor.
  await page.context().addCookies([
    { name: "sidebar-width", value: "31.25", url },
    { name: "sidebar-collapsed", value: "false", url },
  ]);
  await page.goto(`/workflows/${workflowId}`, {
    waitUntil: "domcontentloaded",
  });
  await page.addStyleTag({ content: SCROLLBARS });
  await page.getByRole("tab", { name: "Runs" }).click();
  await expect(page.getByTestId("workflow-runs")).toHaveAttribute(
    "data-ready",
    "true",
    { timeout: 30_000 }
  );
}

test.describe("Run card info line", () => {
  let workflowId = "";

  test.beforeAll(async () => {
    workflowId = (
      await createTestWorkflow(PERSISTENT_TEST_USER_EMAIL, {
        name: "Run card info line",
        nodes: [createWebhookTriggerNode()],
        edges: [],
      })
    ).id;
  });

  test.afterAll(async () => {
    await deleteTestWorkflow(workflowId);
  });

  test("in a 320px panel at 1024px, with scrollbars, never cuts a unit", async ({
    page,
  }) => {
    await openRuns(page, workflowId, LONG);
    const line = page.getByTestId("run-line").first();
    await expect(line).toBeVisible();

    // The list really has a classic scrollbar taking width.
    const scrollbar = await line.evaluate((element) => {
      let node: HTMLElement | null = element.parentElement;
      while (node && node.scrollHeight <= node.clientHeight) {
        node = node.parentElement;
      }
      return node ? node.offsetWidth - node.clientWidth : 0;
    });
    expect(scrollbar).toBeGreaterThan(0);

    const runs = await page.getByTestId("workflow-runs").boundingBox();
    expect(runs?.width ?? 0).toBeLessThan(320);

    // "11mo", the duration and the step count are whole and inside the line.
    const ago = line.getByTestId("run-time-ago");
    const amount = ago.locator("span").first();
    await expect(amount).toHaveText("11mo");
    const [agoBox, amountBox] = await Promise.all([
      ago.boundingBox(),
      amount.boundingBox(),
    ]);
    expect(amountBox?.y).toBe(agoBox?.y);
    expect(await right(amount)).toBeLessThanOrEqual((await right(ago)) + 0.5);
    const lineRight = await right(line);
    for (const text of ["59m 59s", "12 steps"]) {
      const part = line.getByText(text, { exact: true });
      await expect(part).toBeVisible();
      expect(await right(part)).toBeLessThanOrEqual(lineRight + 0.5);
      expect(
        await part.evaluate((el) => el.scrollWidth <= el.clientWidth)
      ).toBe(true);
    }
  });

  // "100h 00m" and "120 steps": the step count gives way, "11mo" never does.
  test("with a 100h run of 120 steps, only the step count shortens", async ({
    page,
  }) => {
    await openRuns(page, workflowId, LONGER);
    const line = page.getByTestId("run-line").first();
    await expect(line).toBeVisible();
    const amount = line.getByTestId("run-time-ago").locator("span").first();
    await expect(amount).toHaveText("11mo");
    expect(
      await amount.evaluate((el) => el.scrollWidth <= el.clientWidth)
    ).toBe(true);
    const lineRight = await right(line);
    const duration = line.getByText("100h 00m", { exact: true });
    await expect(duration).toBeVisible();
    expect(await right(duration)).toBeLessThanOrEqual(lineRight + 0.5);
    const steps = line.getByTestId("run-step-count");
    expect(await right(steps)).toBeLessThanOrEqual(lineRight + 0.5);
    // Truncated with an ellipsis when it does not fit.
    expect(
      await steps.evaluate((el) => getComputedStyle(el).textOverflow)
    ).toBe("ellipsis");
  });
});
