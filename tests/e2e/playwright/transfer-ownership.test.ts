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

// After a mocked transfer: the admin is the owner and the caller an admin.
type Roles = { swapped: boolean };

// The signed-in owner's organization, with one admin added to its list.
async function withAdmin(
  page: Page,
  roles: Roles = { swapped: false }
): Promise<void> {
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
      const members = [...list, admin].map((row) => {
        const entry = row as Member & { role?: string };
        if (!roles.swapped) {
          return entry;
        }
        if (entry.role === "owner") {
          return { ...entry, role: "admin" };
        }
        return entry === admin ? { ...entry, role: "owner" } : entry;
      });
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

// The caller's role in the organization list, which settings trusts first.
async function withListedRole(page: Page, roles: Roles): Promise<void> {
  await page.route("**/api/organizations", async (route: Route) => {
    if (route.request().method() !== "GET" || !roles.swapped) {
      await route.fallback();
      return;
    }
    const response = await route.fetch();
    const list = (await response.json()) as { role?: string }[];
    await route.fulfill({
      response,
      json: list.map((org) =>
        org.role === "owner" ? { ...org, role: "admin" } : org
      ),
    });
  });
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
      await page.route(
        "**/api/organizations/*/transfer-ownership",
        async (route: Route) => {
          posted = route.request().postDataJSON();
          await route.fulfill({
            status: 401,
            json: { code: "factors_required", error: "Codes required" },
          });
        }
      );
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
      await expect(dialog).toContainText(`Make ${ADMIN.name} the Owner?`);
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
      expect(posted).toEqual({ newOwnerMemberId: ADMIN.id });
      await fitsOnScreen(page, dialog, screen);
      await shoot(page, `${screen.width}-3-codes`);
    });
  }

  test("shows the new roles once the transfer goes through", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const roles: Roles = { swapped: false };
    await withAdmin(page, roles);
    await withListedRole(page, roles);
    await withTwoFactor(page);
    await page.route(
      "**/api/organizations/*/transfer-ownership",
      async (route: Route) => {
        roles.swapped = true;
        await route.fulfill({
          json: { success: true, newOwnerMemberId: ADMIN.id },
        });
      }
    );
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
        hasText: `${ADMIN.name} is now the Owner. You are an Admin.`,
      })
    ).toBeVisible();
    // The new owner's row is no longer an admin's, so it offers no Owner.
    await expect(row).toContainText("Owner");
    await expect(row.locator('[aria-label="Role"]')).toHaveCount(0);
    await expect(row.getByRole("button", { name: /^Remove/ })).toHaveCount(0);
    await expect(
      page
        .getByRole("row")
        .filter({ has: page.getByText("You", { exact: true }) })
    ).toContainText("Admin");
    await shoot(page, "1280-4-after");
  });
});
