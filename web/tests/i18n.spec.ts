import { test, expect, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import net from "node:net";
import { catalogs, translate, type Locale } from "../app/i18n/core";

const password = "i18n-browser-test-password-123";
let dir: string, origin: string, server: ChildProcess;
test.beforeAll(async () => {
  const socket = net.createServer();
  await new Promise<void>(done => socket.listen(0, "127.0.0.1", done));
  const port = (socket.address() as net.AddressInfo).port;
  await new Promise<void>(done => socket.close(() => done()));
  origin = `http://localhost:${port}`;
  dir = mkdtempSync(resolve(tmpdir(), "tunnel-i18n-e2e-"));
  const config = resolve(dir, "server.json");
  writeFileSync(config, JSON.stringify({ listen: `127.0.0.1:${port}`, publicURL: origin, accessURL: `http://apps.localhost:${port}`, storage: "sqlite", dataDir: resolve(dir, "data") }));
  server = spawn(resolve(process.cwd(), "../bin/tunnel"), ["server", "--config", config], { env: { ...process.env, TUNNEL_ADMIN_PASSWORD: password }, stdio: "ignore" });
  await expect.poll(async () => { try { return (await fetch(origin + "/healthz")).ok; } catch { return false; } }).toBe(true);
});
test.afterAll(async () => {
  if (server && server.exitCode === null && server.signalCode === null) await new Promise<void>(done => { server.once("exit", () => done()); server.kill("SIGTERM"); });
  if (dir) rmSync(dir, { recursive: true, force: true });
});
async function changeLanguage(page: Page, locale: Locale) {
  const modal = page.locator("dialog[open]");
  await (await modal.count() ? modal : page).locator(".language-switcher select:visible").selectOption(locale);
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
}
async function login(page: Page) {
  await page.locator('.login-form input[name="username"]').fill("admin");
  await page.locator('.login-form input[name="password"]').fill(password);
  await page.locator('.login-form button[type="submit"],.login-form button.primary').click();
  await expect(page.locator(".profile")).toContainText("admin");
}
async function navigate(page: Page, key: keyof typeof catalogs.en, locale: Locale) {
  const button = page.locator("nav").getByRole("button", { name: translate(locale, key), exact: true });
  if (!await button.isVisible()) await page.locator(".sidebar-toggle").click();
  await button.click();
  await expect(page.locator("nav button[aria-current=page]")).toHaveAttribute("aria-label", translate(locale, key));
}
async function noOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
}
for (const locale of ["zh-CN", "zh-TW", "en", "ja"] as const) {
  test.describe(locale, () => {
    test.use({ locale });
    for (const width of [1440, 320]) test(`${width}px: translated console, errors, forms and live locale changes preserve state`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
      await page.goto(origin);
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(page.locator(".login-form h2")).toHaveText(translate(locale, "登录控制台"));
      await page.locator('input[name="username"]').fill("admin");
      await page.locator('input[name="password"]').fill("wrong-password");
      await page.locator(".login-form button.primary").click();
      await expect(page.locator(".login-form .form-error")).toHaveText(translate(locale, "用户名或密码不正确。"));
      const alternate = locale === "en" ? "ja" : "en";
      await changeLanguage(page, alternate);
      await expect(page.locator(".login-form .form-error")).toHaveText(translate(alternate, "用户名或密码不正确。"));
      await changeLanguage(page, locale); await login(page);
      for (const key of ["站点", "应用", "登录设备", "监控历史", "Agent 实例", "访问权限", "用户组与邀请", "批量应用", "组织与角色", "管理员", "审计日志", "概览"] as const) {
        await navigate(page, key, locale); await noOverflow(page);
      }
      await navigate(page, "组织与角色", locale);
      await expect(page.locator("fieldset.grants input")).toHaveCount(7);
      await expect(page.locator("fieldset.grants")).toContainText(translate(locale, "站点、令牌与 Agent 管理"));
      await page.getByLabel(translate(locale, "角色名称"), { exact: true }).fill("原样保留 role 日本語");
      await changeLanguage(page, alternate);
      await expect(page.getByLabel(translate(alternate, "角色名称"), { exact: true })).toHaveValue("原样保留 role 日本語");
      await navigate(page, "批量应用", alternate);
      await page.getByLabel(translate(alternate, "批量应用名称 {value1}", { value1: 1 }), { exact: true }).fill("Keep draft 草稿");
      await changeLanguage(page, locale);
      await navigate(page, "站点", locale);
      await page.getByRole("button", { name: translate(locale, "接入应用"), exact: true }).click();
      const dialog = page.locator("dialog[open]");
      await dialog.locator('input[name="target"]').fill("https://grafana.internal:8080");
      await dialog.locator('input[name="confirmScope"]').check();
      await dialog.locator('button[form="onboarding-config"]').click();
      await expect(dialog.locator("#onboarding-address-error")).toHaveText(translate(locale, "请填写应用服务器的 IP 地址。可以展开下方说明查询，或向应用管理员获取。"));
      await changeLanguage(page, alternate);
      await expect(dialog.locator("#onboarding-address-error")).toHaveText(translate(alternate, "请填写应用服务器的 IP 地址。可以展开下方说明查询，或向应用管理员获取。"));
      await expect(dialog.locator('input[name="target"]')).toHaveValue("https://grafana.internal:8080");
      await expect(dialog.locator(".onboarding-scope")).toContainText("8080");
      await expect(dialog.locator(".onboarding-scope")).not.toContainText("8,080");
      await noOverflow(page);
      const bounds = await dialog.locator('button[form="onboarding-config"]').boundingBox();
      expect(bounds!.x).toBeGreaterThanOrEqual(0); expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      await page.keyboard.press("Escape");
      await navigate(page, "批量应用", alternate);
      await expect(page.getByLabel(translate(alternate, "批量应用名称 {value1}", { value1: 1 }), { exact: true })).toHaveValue("Keep draft 草稿");
      page.once("dialog", dialog => dialog.accept());
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("lang", alternate);
      await expect(page.locator(".page-heading h1")).toHaveText(translate(alternate, "批量应用"));
      expect(await page.title()).toBe(`Tunnel · ${translate(alternate, "多站点访问网关")}`);
      await page.getByRole("button", { name: translate(alternate, "修改密码"), exact: true }).click();
      const passwordDialog = page.locator("dialog[open]");
      await passwordDialog.locator('input[name="currentPassword"]').fill(password);
      await passwordDialog.locator('input[name="password"]').fill("new-password-one");
      await passwordDialog.locator('input[name="confirmPassword"]').fill("new-password-two");
      await passwordDialog.locator(".modal-actions button.primary").click();
      await expect(passwordDialog.locator(".form-error")).toHaveText(translate(alternate, "两次输入的新密码不一致。"));
      await changeLanguage(page, locale);
      await expect(passwordDialog.locator(".form-error")).toHaveText(translate(locale, "两次输入的新密码不一致。"));
      await expect(passwordDialog.locator('input[name="password"]')).toHaveValue("new-password-one");
      await page.keyboard.press("Escape");
      expect(errors).toEqual([]);
    });
  });
}
test("unavailable browser storage still permits language selection and invitation completion", async ({ browser }) => {
  const context = await browser.newContext({ locale: "ja-JP" });
  await context.addInitScript(() => {
    Storage.prototype.getItem = () => { throw new DOMException("blocked", "SecurityError"); };
    Storage.prototype.setItem = () => { throw new DOMException("blocked", "SecurityError"); };
  });
  const page = await context.newPage();
  try {
    await page.goto(origin); await expect(page.locator("html")).toHaveAttribute("lang", "ja");
    await changeLanguage(page, "en"); await login(page);
    const response = await page.request.post(origin + "/api/invitations", { headers: { Origin: origin }, data: { username: "i18n-invited", hours: 1, siteIDs: [], serviceIDs: [], groupIDs: [] } });
    expect(response.ok()).toBe(true);
    const { url } = await response.json();
    await page.goto(url);
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.getByRole("heading", { name: translate("en", "接受成员邀请") })).toBeVisible();
    await page.locator('input[name="password"]').fill(password);
    await page.locator('input[name="confirm"]').fill(password);
    await changeLanguage(page, "zh-TW");
    await expect(page.locator('input[name="password"]')).toHaveValue(password);
    await page.getByRole("button", { name: translate("zh-TW", "接受邀请"), exact: true }).click();
    await expect(page.locator(".profile")).toContainText("i18n-invited");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-TW");
  } finally { await context.close(); }
});
