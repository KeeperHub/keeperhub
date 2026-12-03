import type { Locator, Page, Route } from "@playwright/test";
import { expect, test } from "./fixtures";
import { box, horizontalOverflow } from "./utils/layout";
import { openOrgSettings } from "./utils/settings";

// Phone, tablet, small laptop, desktop, wide.
const SCREENS = [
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

async function fitsOnScreen(
  page: Page,
  locator: Locator,
  width: number
): Promise<void> {
  const found = await box(locator);
  expect(found.x).toBeGreaterThanOrEqual(0);
  expect(found.x + found.width).toBeLessThanOrEqual(width);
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
      await fitsOnScreen(page, page.getByRole("listbox"), screen.width);
      await shoot(page, `${screen.width}-1-picker`);

      await owner.click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toContainText(`Make ${ADMIN.name} the owner?`);
      // Picking Owner changes nothing until the transfer is confirmed.
      await expect(picker).toHaveText("Admin");
      await fitsOnScreen(page, dialog, screen.width);
      expect(await titleClearsClose(dialog)).toBe(true);
      const next = dialog.getByRole("button", { name: "Continue" });
      await expect(next).toBeDisabled();
      await shoot(page, `${screen.width}-2-dialog`);

      const name = await dialog.locator("label .font-mono").innerText();
      await dialog.getByLabel(/to confirm$/).fill(name);
      await expect(next).toBeEnabled();
      await next.click();

      await expect(dialog.getByText("Email code").first()).toBeVisible();
      expect(posted).toEqual({ newOwnerMemberId: ADMIN.id });
      await fitsOnScreen(page, dialog, screen.width);
      await shoot(page, `${screen.width}-3-codes`);
    });
  }
});
