import postgres from "postgres";
import { expect, test } from "./fixtures";
import {
  createTestWorkflow,
  deleteTestWorkflow,
  PERSISTENT_TEST_USER_EMAIL,
} from "./utils/db";
import { triggerWorkflowManually, waitForCanvas } from "./utils/workflow";

const NON_IDLE = new Set(["running", "success", "error"]);

type StoredNode = { id: string; data: { status?: string } };

async function readStoredNodes(workflowId: string): Promise<StoredNode[]> {
  const sql = postgres(process.env.DATABASE_URL as string, { max: 1 });
  try {
    const rows =
      await sql`SELECT nodes FROM workflows WHERE id = ${workflowId}`;
    return rows[0].nodes as StoredNode[];
  } finally {
    await sql.end();
  }
}

test.describe("Run status stays out of the saved definition", () => {
  let workflowId: string;

  test.beforeAll(async () => {
    const workflow = await createTestWorkflow(PERSISTENT_TEST_USER_EMAIL, {
      name: "Run status check",
      triggerType: "manual",
      nodes: [
        {
          id: "trigger-1",
          type: "trigger",
          position: { x: 0, y: 0 },
          data: {
            label: "Manual",
            type: "trigger",
            config: { triggerType: "Manual" },
            status: "idle",
          },
        },
        {
          id: "cond-1",
          type: "action",
          position: { x: 0, y: 160 },
          data: {
            label: "Condition",
            type: "action",
            config: { actionType: "Condition", condition: "1 === 1" },
            status: "idle",
          },
        },
      ],
      edges: [{ id: "e1", source: "trigger-1", target: "cond-1" }],
    });
    workflowId = workflow.id;
  });

  test.afterAll(async () => {
    await deleteTestWorkflow(workflowId);
  });

  test("a save made while run status is shown carries no status", async ({
    page,
  }) => {
    await page.goto(`/workflows/${workflowId}`, {
      waitUntil: "domcontentloaded",
    });
    await waitForCanvas(page);

    await triggerWorkflowManually(page);

    const successMarks = page.locator(".react-flow__node .bg-green-500\\/50");
    await expect(successMarks.first()).toBeVisible({ timeout: 60_000 });

    // A drag forces a save while the run status is still shown on the nodes.
    const saved = page.waitForRequest((req) => {
      if (
        req.method() !== "PATCH" ||
        !req.url().endsWith(`/api/workflows/${workflowId}`)
      ) {
        return false;
      }
      return Array.isArray(req.postDataJSON()?.nodes);
    });
    const box = await page
      .locator(".react-flow__node-trigger")
      .first()
      .boundingBox();
    if (!box) {
      throw new Error("trigger node has no box");
    }
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      box.x + box.width / 2 + 120,
      box.y + box.height / 2 + 60,
      {
        steps: 10,
      }
    );
    await page.mouse.up();
    const request = await saved;
    const response = await request.response();
    expect(response?.ok()).toBe(true);
    const sentNodes = request.postDataJSON().nodes as StoredNode[];
    expect(sentNodes.length).toBeGreaterThan(0);
    for (const node of sentNodes) {
      expect("status" in node.data).toBe(false);
    }

    for (const node of await readStoredNodes(workflowId)) {
      expect(NON_IDLE.has(node.data.status ?? "idle")).toBe(false);
    }
  });
});
