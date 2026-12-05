import type { Locator, Page, Route } from "@playwright/test";
import { expect, test } from "./fixtures";
import { box, horizontalOverflow } from "./utils/layout";
import { openOrgSettings } from "./utils/settings";

// Small phone, phone, tablet, small laptop, desktop, wide.
const SCREENS = [
  { width: 375, height: 667 },
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
  { width: 1280, height: 800 },
  { width: 1920, height: 1080 },
];
// The longest a member row gets: a long name over a long email.
const ADMIN = {
  id: "e2e-transfer-admin-member",
  userId: "e2e-transfer-admin-user",
  name: "Alexandra Konstantinopoulou-Whitfield",
  email: "a.rather.long.mailbox.name.for.layout@subdomain.example.com",
};
const SHOTS = process.env.TRANSFER_SHOTS_DIR;

// Headless Chromium hides scrollbars; real ones take width from the page.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

type Member = { organizationId?: string };

// The signed-in owner's organization, with one admin added to its list.
async function withAdmin(page: Page): Promise<void> {
  await page.route(
    "**/api/auth/organization/list-members**",
    async (route: Route) => {
      const response = await route.fetch();
      const data = (await response.json()) as
        | Member[]
        | { members: Member[]; total?: number };
      const list = Array.isArray(data) ? data : data.members;
      const admin = {
        id: ADMIN.id,
        organizationId: list[0]?.organizationId,
        userId: ADMIN.userId,
        role: "admin",
        createdAt: new Date().toISOString(),
        user: {
          id: ADMIN.userId,
          name: ADMIN.name,
          email: ADMIN.email,
          image: null,
        },
      };
      const members = [...list, admin];
      await route.fulfill({
        response,
        json: Array.isArray(data)
          ? members
          : { ...data, members, total: members.length },
      });
    }
  );
}

// The dialog asks email accounts to set up 2FA first; the seeded user has none.
async function withTwoFactor(page: Page): Promise<void> {
  await page.route("**/api/auth/get-session**", async (route: Route) => {
    const response = await route.fetch();
    const data = (await response.json()) as {
      user?: Record<string, unknown>;
    } | null;
    await route.fulfill({
      response,
      json: data?.user
        ? { ...data, user: { ...data.user, twoFactorEnabled: true } }
        : data,
    });
  });
}

const EXPIRES = "2026-12-10T12:00:00.000Z";
const PENDING = { memberId: ADMIN.id, name: ADMIN.name, expiresAt: EXPIRES };

type Status = { pending: typeof PENDING | null };

// The owner's request endpoints: status, send, cancel and resend.
async function withRequest(
  page: Page,
  status: Status,
  onPost: (route: Route) => Promise<void>
): Promise<void> {
  await page.route(
    "**/api/organizations/*/transfer-ownership",
    async (route: Route) => {
      const method = route.request().method();
      if (method === "GET") {
        await route.fulfill({ json: status });
      } else if (method === "DELETE") {
        status.pending = null;
        await route.fulfill({ json: { cancelled: true } });
      } else {
        await onPost(route);
      }
    }
  );
  await page.route(
    "**/api/organizations/*/transfer-ownership/resend",
    async (route: Route) => {
      await route.fulfill({ json: { sent: true } });
    }
  );
}

const TOKEN = "e2e-transfer-token";
const LINK = {
  organizationId: "e2e-transfer-org",
  organizationName: "Konstantinopoulou Whitfield Treasury Operations",
  fromName: ADMIN.name,
  expiresAt: EXPIRES,
};

// The emailed link's endpoints, answered without a real request.
async function withLink(
  page: Page,
  view: { status: number; json: unknown },
  accept: (route: Route) => Promise<void>
): Promise<void> {
  await page.route(`**/api/ownership-transfers/${TOKEN}`, async (route) => {
    await route.fulfill(view);
  });
  await page.route(
    `**/api/ownership-transfers/${TOKEN}/accept`,
    async (route) => {
      await accept(route);
    }
  );
  await page.route(
    `**/api/ownership-transfers/${TOKEN}/decline`,
    async (route) => {
      await route.fulfill({ json: { declined: true } });
    }
  );
}

const codesRequired = async (route: Route): Promise<void> => {
  await route.fulfill({
    status: 401,
    json: { code: "factors_required", error: "Codes required" },
  });
};

// Sideways, the card and its buttons stay on screen.
async function fitsAcross(
  page: Page,
  locator: Locator,
  screen: { width: number }
): Promise<void> {
  const found = await box(locator);
  expect(found.x).toBeGreaterThanOrEqual(0);
  expect(found.x + found.width).toBeLessThanOrEqual(screen.width);
  expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
}

async function fitsOnScreen(
  page: Page,
  locator: Locator,
  screen: { width: number; height: number }
): Promise<void> {
  const found = await box(locator);
  expect(found.x).toBeGreaterThanOrEqual(0);
  expect(found.x + found.width).toBeLessThanOrEqual(screen.width);
  // A tall window scrolls inside instead of running off the screen.
  expect(found.y).toBeGreaterThanOrEqual(0);
  expect(found.y + found.height).toBeLessThanOrEqual(screen.height);
  expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
}

// The title's text, not its padded box, against the close button.
async function titleClearsClose(dialog: Locator): Promise<boolean> {
  return await dialog.evaluate((element) => {
    const title = element.querySelector('[data-slot="dialog-title"]');
    const close = element.querySelector('[data-slot="dialog-close"]');
    if (!(title && close)) {
      return false;
    }
    const range = document.createRange();
    range.selectNodeContents(title);
    const x = close.getBoundingClientRect();
    return [...range.getClientRects()].every(
      (line) =>
        line.right <= x.left ||
        line.left >= x.right ||
        line.bottom <= x.top ||
        line.top >= x.bottom
    );
  });
}

async function shoot(page: Page, name: string): Promise<void> {
  if (SHOTS) {
    await page.screenshot({
      path: `${SHOTS}/${name}.png`,
      animations: "disabled",
    });
  }
}

test.describe("transferring ownership", () => {
  for (const screen of SCREENS) {
    test(`fits the picker, the dialog and the codes at ${screen.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(screen);
      await withAdmin(page);
      await withTwoFactor(page);
      let posted: unknown;
      await withRequest(page, { pending: null }, async (route) => {
        posted = route.request().postDataJSON();
        await codesRequired(route);
      });
      await openOrgSettings(page, "users");

      // By CSS: an open dialog hides the table from role queries.
      const picker = page
        .locator("tr", { hasText: ADMIN.name })
        .locator('[aria-label="Role"]');
      await picker.click();
      const owner = page.getByRole("option", { name: /^Owner/ });
      await expect(owner).toBeVisible();
      await fitsOnScreen(page, page.getByRole("listbox"), screen);
      await shoot(page, `${screen.width}-1-picker`);

      await owner.click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toContainText(
        `Ask ${ADMIN.name} to become the Owner?`
      );
      await expect(dialog).toContainText(
        `We email them at ${ADMIN.email} to accept.`
      );
      // Picking Owner changes nothing until the transfer is confirmed.
      await expect(picker).toHaveText("Admin");
      await fitsOnScreen(page, dialog, screen);
      expect(await titleClearsClose(dialog)).toBe(true);
      const next = dialog.getByRole("button", { name: "Continue" });
      await expect(next).toBeDisabled();
      await shoot(page, `${screen.width}-2-dialog`);

      const name = await dialog.locator("label .font-mono").innerText();
      await dialog.getByLabel(/to confirm$/).fill(name);
      // Reachable on the smallest phone, scrolled inside the window.
      await next.scrollIntoViewIfNeeded();
      await expect(next).toBeInViewport();
      await expect(next).toBeEnabled();
      await next.click();

      await expect(dialog.getByText("Email code").first()).toBeVisible();
      // The email code first, then the authenticator step with the submit.
      await dialog.getByRole("textbox", { name: "Email code" }).fill("123456");
      await dialog.getByRole("button", { name: "Continue" }).click();
      await expect(
        dialog.getByRole("button", { name: "Send request" })
      ).toBeVisible();
      expect(posted).toEqual({ newOwnerMemberId: ADMIN.id });
      await fitsOnScreen(page, dialog, screen);
      await shoot(page, `${screen.width}-3-codes`);
    });

    test(`fits the pending request at ${screen.width}px`, async ({ page }) => {
      await page.setViewportSize(screen);
      await withAdmin(page);
      await withRequest(page, { pending: { ...PENDING } }, codesRequired);
      await openOrgSettings(page, "users");

      const notice = page.getByRole("status").filter({
        hasText: `Waiting for ${ADMIN.name} to accept ownership.`,
      });
      await expect(notice).toBeVisible();
      await expect(notice).toContainText("expires on 10 Dec 2026, 12:00 UTC");
      await fitsAcross(page, notice, screen);
      for (const label of ["Resend email", "Cancel request"]) {
        await fitsAcross(
          page,
          notice.getByRole("button", { name: label }),
          screen
        );
      }
      const row = page.locator("tr", { hasText: ADMIN.name });
      await expect(row).toContainText("Ownership request pending");
      // Still an admin until they accept.
      await expect(row.locator('[aria-label="Role"]')).toHaveText("Admin");
      await shoot(page, `${screen.width}-4-pending`);
    });

    test(`points the owner from Leave to Users at ${screen.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(screen);
      await openOrgSettings(page, "organization");

      await expect(
        page.getByText("You are the Owner, so you cannot leave.")
      ).toBeVisible();
      const transfer = page.getByRole("link", { name: "Transfer ownership" });
      await transfer.scrollIntoViewIfNeeded();
      await fitsAcross(page, transfer, screen);
      await expect(transfer).toHaveAttribute(
        "href",
        /\/settings\/[^/]+\/users/
      );
      await expect(page.getByRole("button", { name: /^Leave/ })).toHaveCount(0);
      await shoot(page, `${screen.width}-10-leave`);
    });

    test(`refuses the owner's deactivation at ${screen.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(screen);
      await withTwoFactor(page);
      const org = {
        id: "e2e-org-1",
        name: "A Rather Long Organization Name Ltd",
        hasAdmin: true,
      };
      await page.route("**/api/user/delete", async (route: Route) => {
        await route.fulfill({
          status: 409,
          json: {
            code: "owner_must_transfer",
            error: `You are the Owner of ${org.name}. Transfer ownership to an Admin (they accept by email), or delete the organization (withdraw its funds first), then deactivate your account.`,
            organizations: [org],
          },
        });
      });
      await page.goto("/settings/account", { waitUntil: "domcontentloaded" });
      const dialog = page.getByRole("alertdialog", {
        name: "Deactivate your account?",
      });
      // A click before hydration does nothing, so it is retried.
      await expect(async () => {
        await page.getByRole("button", { name: "Deactivate Account" }).click();
        await expect(dialog).toBeVisible({ timeout: 2000 });
      }).toPass();
      await dialog.locator("#deactivateConfirmation").fill("DEACTIVATE");
      await dialog.getByRole("button", { name: "Continue" }).click();

      const link = dialog.getByRole("link", {
        name: `Transfer ownership of ${org.name}`,
      });
      await expect(link).toHaveAttribute(
        "href",
        `/settings/${org.id}/users?highlight=members`
      );
      await expect(dialog.getByRole("alert")).toContainText(
        `You are the Owner of ${org.name}.`
      );
      await expect(
        dialog.getByRole("button", { name: "Continue" })
      ).toHaveCount(0);
      await expect(dialog.locator("#deactivateConfirmation")).toHaveCount(0);
      // The footer button, not the corner X (also named Close).
      await expect(
        dialog.locator('[data-slot="alert-dialog-cancel"]')
      ).toHaveText("Close");
      await expect(dialog.locator("#dfs-email-verify")).toHaveCount(0);
      await fitsOnScreen(page, dialog, screen);
      await shoot(page, `${screen.width}-11-deactivate`);
    });

    test(`fits the accept page at ${screen.width}px`, async ({ page }) => {
      await page.setViewportSize(screen);
      await withTwoFactor(page);
      await withLink(page, { status: 200, json: LINK }, codesRequired);
      await page.goto(`/ownership-transfer/${TOKEN}`);

      const card = page.locator("main section");
      await expect(
        page.getByRole("heading", {
          name: `Become the Owner of ${LINK.organizationName}?`,
        })
      ).toBeVisible();
      await expect(card).toContainText(
        "This request expires on 10 Dec 2026, 12:00 UTC."
      );
      await fitsAcross(page, card, screen);
      const accept = card.getByRole("button", { name: "Accept", exact: true });
      await fitsAcross(page, accept, screen);
      await fitsAcross(
        page,
        card.getByRole("button", { name: "Decline" }),
        screen
      );
      await shoot(page, `${screen.width}-5-accept`);

      await accept.click();
      await expect(card.getByText("Email code").first()).toBeVisible();
      await card.getByRole("textbox", { name: "Email code" }).fill("123456");
      await card.getByRole("button", { name: "Continue" }).click();
      await expect(
        card.getByRole("button", { name: "Accept and become Owner" })
      ).toBeVisible();
      await fitsAcross(page, card, screen);
      await shoot(page, `${screen.width}-6-accept-codes`);
    });
  }

  test("sends a request and leaves the roles as they were", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await withAdmin(page);
    await withTwoFactor(page);
    const status: Status = { pending: null };
    await withRequest(page, status, async (route) => {
      status.pending = { ...PENDING };
      await route.fulfill({
        json: {
          status: "pending",
          newOwnerMemberId: ADMIN.id,
          expiresAt: EXPIRES,
        },
      });
    });
    await openOrgSettings(page, "users");

    const row = page.locator("tr", { hasText: ADMIN.name });
    await row.locator('[aria-label="Role"]').click();
    await page.getByRole("option", { name: /^Owner/ }).click();
    const dialog = page.getByRole("alertdialog");
    const name = await dialog.locator("label .font-mono").innerText();
    await dialog.getByLabel(/to confirm$/).fill(name);
    await dialog.getByRole("button", { name: "Continue" }).click();

    await expect(dialog).toBeHidden();
    await expect(
      page.locator("[data-sonner-toast]", {
        hasText: `We asked ${ADMIN.name} to accept. Nothing changes until they do.`,
      })
    ).toBeVisible();
    await expect(row).toContainText("Ownership request pending");
    await expect(row.locator('[aria-label="Role"]')).toHaveText("Admin");
    await expect(
      page
        .getByRole("row")
        .filter({ has: page.getByText("You", { exact: true }) })
    ).toContainText("Owner");

    // Cancelling clears the notice and the pill.
    const notice = page.getByRole("status").filter({ hasText: "Waiting for" });
    await notice.getByRole("button", { name: "Resend email" }).click();
    await expect(
      page.locator("[data-sonner-toast]", {
        hasText: "We emailed the request again.",
      })
    ).toBeVisible();
    // Cancelling also reloads the members; let it land before the test ends.
    const reloaded = page.waitForResponse("**/list-members**");
    await notice.getByRole("button", { name: "Cancel request" }).click();
    // It asks first; the notice text changes to the question.
    const confirm = page.getByRole("status").filter({
      hasText: "Cancel the request?",
    });
    await expect(
      confirm.getByRole("button", { name: "Keep request" })
    ).toBeFocused();
    await confirm.getByRole("button", { name: "Cancel request" }).click();
    await reloaded;
    await expect(notice).toBeHidden();
    await expect(row).not.toContainText("Ownership request pending");
  });

  test("accepts from the link and links to the settings", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await withTwoFactor(page);
    await withLink(page, { status: 200, json: LINK }, async (route) => {
      await route.fulfill({
        json: { success: true, organizationId: LINK.organizationId },
      });
    });
    await page.goto(`/ownership-transfer/${TOKEN}`);
    await page.getByRole("button", { name: "Accept", exact: true }).click();

    await expect(
      page.getByRole("heading", {
        name: `You are now the Owner of ${LINK.organizationName}`,
      })
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Open organization settings" })
    ).toHaveAttribute("href", `/settings/${LINK.organizationId}/organization`);
    await shoot(page, "390-7-accepted");
  });

  test("shows closed, other-account and declined links", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await withLink(
      page,
      { status: 404, json: { code: "request_closed", error: "Closed" } },
      codesRequired
    );
    await page.goto(`/ownership-transfer/${TOKEN}`);
    await expect(
      page.getByRole("heading", { name: "This link no longer works" })
    ).toBeVisible();
    await shoot(page, "375-8-closed");

    await page.unrouteAll({ behavior: "wait" });
    await withLink(
      page,
      {
        status: 403,
        json: { code: "not_recipient", signedInAs: ADMIN.email },
      },
      codesRequired
    );
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "This request is for another account" })
    ).toBeVisible();
    await expect(
      page.getByText(`You are signed in as ${ADMIN.email}`)
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Switch account" })
    ).toBeVisible();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    await shoot(page, "375-9-wrong");

    await page.unrouteAll({ behavior: "wait" });
    await withLink(page, { status: 200, json: LINK }, codesRequired);
    await page.reload();
    await page.getByRole("button", { name: "Decline" }).click();
    await page.getByRole("button", { name: "Decline request" }).click();
    await expect(
      page.getByRole("heading", { name: "You declined" })
    ).toBeVisible();
    await expect(page.getByText(`We let ${ADMIN.name} know.`)).toBeVisible();
  });
});
