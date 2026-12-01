import type { Page } from "@playwright/test";
import { createWebhookTriggerNode } from "../../fixtures/workflows";
import { expect, test } from "./fixtures";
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
});
