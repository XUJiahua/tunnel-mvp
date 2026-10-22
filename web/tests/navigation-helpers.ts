import { expect, type Page } from "@playwright/test";
import { translate, type Locale } from "../app/i18n/core";

export async function openNavigation(page: Page) {
  await expect(page.locator(".profile")).toBeAttached();
  const opener = page.locator(".mobile-navigation-bar button");
  if (await opener.isVisible() && !await page.locator(".navigation-drawer").isVisible()) await opener.click();
  const expand = page.locator('.sidebar-toggle[aria-expanded="false"]');
  if (await expand.isVisible()) await expand.click();
}
export async function navigate(page: Page, key: string) {
  const locale = await page.locator("html").getAttribute("lang") as Locale;
  if (key === "批量应用") {
    await navigate(page, "应用");
    await page.getByRole("link", { name: translate(locale, "批量操作"), exact: true }).click();
    return;
  }
  await openNavigation(page);
  const link = page.locator(".sidebar").getByRole("link", { name: translate(locale, key), exact: true });
  const group = page.locator(".workspace-group").filter({ has: page.getByRole("link", { name: translate(locale, key), exact: true, includeHidden: true }) });
  if (await group.count()) {
    const toggle = group.locator(".workspace-group-toggle");
    if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
  }
  await link.click();
  await expect(page.locator(".page-heading h1")).toBeVisible();
}
export async function accountAction(page: Page, key: string) {
  const locale = await page.locator("html").getAttribute("lang") as Locale;
  await openNavigation(page);
  await page.locator(".profile-trigger").click();
  await page.locator(".account-actions").getByRole("button", { name: translate(locale, key), exact: true }).click();
}
