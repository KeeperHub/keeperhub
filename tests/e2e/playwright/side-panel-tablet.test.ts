import type { Page } from "@playwright/test";
import { createWebhookTriggerNode } from "../../fixtures/workflows";
import { expect, test } from "./fixtures";
import { scanResponseFixture } from "./fixtures/scan-response.fixture";
import {
  createTestWorkflow,
  deleteTestWorkflow,
  PERSISTENT_TEST_USER_EMAIL,
} from "./utils/db";

// The editor side panel from 768 to 1023px (an overlay) and its 320px floor from 1024px.
const HEIGHT = 844;
const COOKIES = /^sidebar-(width|collapsed|collapsed-tablet)$/;

async function openEditor(
  page: Page,
  id: string,
  width: number,
  cookies: Record<string, string>
): Promise<void> {
  await page.context().clearCookies({ name: COOKIES });
  const url = process.env.BASE_URL || "http://localhost:3000";
  await page
    .context()
    .addCookies(
      Object.entries(cookies).map(([name, value]) => ({ name, value, url }))
    );
  await page.setViewportSize({ width, height: HEIGHT });
  await page.goto(`/workflows/${id}`, { waitUntil: "domcontentloaded" });
}

test.describe("Editor side panel", () => {
  let workflowId = "";

  test.beforeAll(async () => {
    workflowId = (
      await createTestWorkflow(PERSISTENT_TEST_USER_EMAIL, {
        name: "Side panel tablet",
        nodes: [createWebhookTriggerNode()],
        edges: [],
      })
    ).id;
  });

  test.afterAll(async () => {
    await deleteTestWorkflow(workflowId);
  });

  test("at 900px Escape in a Monaco field stays in the field; Ctrl+B still closes", async ({
    page,
  }) => {
    await openEditor(page, workflowId, 900, {
      "sidebar-collapsed-tablet": "false",
    });
    const panel = page.locator("#editor-side-panel");
    await expect(panel).toHaveAttribute("data-editor-side-panel", "open", {
      timeout: 15_000,
    });
    await expect(page.getByTestId("workflow-canvas")).toHaveAttribute(
      "data-ready",
      "true",
      { timeout: 15_000 }
    );
    // The Webhook trigger's Mock Request is a Monaco field.
    await page.locator(".react-flow__node").first().click();
    const editor = panel.locator(".monaco-editor").first();
    await expect(editor).toBeVisible({ timeout: 15_000 });
    await editor.locator(".view-lines").click();
    // Monaco's EditContext focuses a div role=textbox, not a textarea.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const focused = document.activeElement;
          return {
            tag: focused?.tagName,
            role: focused?.getAttribute("role"),
            inEditor: focused?.closest(".monaco-editor") !== null,
          };
        })
      )
      .toEqual({ tag: "DIV", role: "textbox", inEditor: true });

    await page.keyboard.press("Escape");
    // Longer than the panel's 300ms slide.
    await page.waitForTimeout(500);
    await expect(panel).toHaveAttribute("data-editor-side-panel", "open");
    expect(
      await page.evaluate(
        () => document.activeElement?.closest(".monaco-editor") !== null
      )
    ).toBe(true);

    await page.keyboard.press("Control+b");
    await expect(panel).toHaveAttribute("data-editor-side-panel", "closed");
    await expect(
      page.getByRole("button", { name: "Open side panel" })
    ).toBeFocused();
  });

  test("narrowing from 1200 to 1000px closes the panel and moves focus to its open button", async ({
    page,
  }) => {
    // Open on the desktop; the tablet layout keeps its own default, closed.
    await openEditor(page, workflowId, 1200, { "sidebar-collapsed": "false" });
    const panel = page.locator("#editor-side-panel");
    await expect(panel).toHaveAttribute("data-editor-side-panel", "open", {
      timeout: 15_000,
    });
    const field = panel.getByRole("textbox").first();
    await field.focus();
    await expect(field).toBeFocused();

    await page.setViewportSize({ width: 1000, height: HEIGHT });
    await expect(panel).toHaveAttribute("data-editor-side-panel", "closed");
    await expect(
      page.getByRole("button", { name: "Open side panel" })
    ).toBeFocused();
  });

  test("the resize handle reports the width that renders, floor included", async ({
    page,
  }) => {
    await openEditor(page, workflowId, 1024, {
      "sidebar-collapsed": "false",
      "sidebar-width": "25",
    });
    const handle = page.locator("#editor-side-panel").getByRole("separator");
    // 25% of 1024px is 256px: the panel renders its 320px floor, 31.25%,
    // read as a whole number.
    await expect(handle).toHaveAttribute("aria-valuenow", "31", {
      timeout: 15_000,
    });
    const panelBox = await page.locator("#editor-side-panel").boundingBox();
    expect(Math.round(panelBox?.width ?? 0)).toBe(320);

    // Wide enough for 25% to clear the floor, it reports 25.
    await page.setViewportSize({ width: 1920, height: HEIGHT });
    await expect(handle).toHaveAttribute("aria-valuenow", "25");
  });
});

test.describe("Scan preview, no side panel", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("at 900px a click on a step leaves the preview where it is", async ({
    page,
  }) => {
    await page.route("**/api/scan/**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(scanResponseFixture),
      })
    );
    await page.setViewportSize({ width: 900, height: HEIGHT });
    await page.goto("/scan", { waitUntil: "load" });
    await page
      .locator("#scan-address")
      .fill("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045");
    await page.getByRole("button", { name: "Scan" }).click();
    await page.locator("article[role='link']").first().click();

    const canvas = page.getByTestId("workflow-canvas");
    await expect(canvas).toHaveAttribute("data-ready", "true", {
      timeout: 15_000,
    });
    expect(await page.locator("[data-editor-side-panel]").count()).toBe(0);

    // The rightmost step, which a 360px panel would cover.
    const steps = canvas.locator(".react-flow__node");
    const boxes = await steps.evaluateAll((nodes) =>
      nodes.map((node) => {
        const rect = node.getBoundingClientRect();
        return { right: rect.right };
      })
    );
    const rightmost = boxes.reduce(
      (best, b, index) => (b.right > boxes[best].right ? index : best),
      0
    );
    const canvasBox = await canvas.boundingBox();
    expect(boxes[rightmost].right).toBeGreaterThan(
      (canvasBox?.x ?? 0) + (canvasBox?.width ?? 0) - 360
    );

    const viewport = canvas.locator(".react-flow__viewport");
    const before = await viewport.getAttribute("style");
    await steps.nth(rightmost).click();
    // Longer than the 300ms pan.
    await page.waitForTimeout(600);
    expect(await viewport.getAttribute("style")).toBe(before);
  });
});
