import { expect, test } from "./fixtures";
import {
  createTestWorkflow,
  deleteTestWorkflow,
  PERSISTENT_TEST_USER_EMAIL,
} from "./utils/db";
import { waitForCanvas } from "./utils/workflow";

const SUFFIX = Date.now().toString(36);
const KEY = `acme/rebalance-${SUFFIX}`;
const FIRST_VISIT = { timeout: 30_000 };

test.describe("workflow key field", () => {
  test.describe.configure({ mode: "serial" });

  let firstId: string;
  let secondId: string;

  test.beforeAll(async () => {
    firstId = (
      await createTestWorkflow(PERSISTENT_TEST_USER_EMAIL, {
        name: `Key E2E First ${SUFFIX}`,
      })
    ).id;
    secondId = (
      await createTestWorkflow(PERSISTENT_TEST_USER_EMAIL, {
        name: `Key E2E Second ${SUFFIX}`,
      })
    ).id;
  });

  test.afterAll(async () => {
    await deleteTestWorkflow(firstId);
    await deleteTestWorkflow(secondId);
  });

  test("sets a key and still shows it after a reload", async ({ page }) => {
    await page.goto(`/workflows/${firstId}`);
    await waitForCanvas(page);
    const input = page.getByTestId("workflow-key-input").first();
    await expect(input).toBeVisible(FIRST_VISIT);
    await expect(input).toHaveValue("");

    const saved = page.waitForResponse(
      (res) =>
        res.url().includes(`/api/workflows/${firstId}`) &&
        res.request().method() === "PATCH"
    );
    await input.fill(KEY);
    await input.blur();
    expect((await saved).status()).toBe(200);

    await page.reload();
    await waitForCanvas(page);
    await expect(page.getByTestId("workflow-key-input").first()).toHaveValue(
      KEY,
      FIRST_VISIT
    );
  });

  test("shows an error for a key another workflow uses", async ({ page }) => {
    await page.goto(`/workflows/${secondId}`);
    await waitForCanvas(page);
    const input = page.getByTestId("workflow-key-input").first();
    await expect(input).toBeVisible(FIRST_VISIT);

    await input.fill(KEY);
    await input.blur();
    await expect(page.getByTestId("workflow-key-error").first()).toHaveText(
      "Another workflow in this organization already uses this key."
    );
  });

  test("shows an error for a malformed key", async ({ page }) => {
    await page.goto(`/workflows/${secondId}`);
    await waitForCanvas(page);
    const input = page.getByTestId("workflow-key-input").first();
    await expect(input).toBeVisible(FIRST_VISIT);

    await input.fill("Not A Key");
    await input.blur();
    await expect(page.getByTestId("workflow-key-error").first()).toBeVisible();
  });
});
