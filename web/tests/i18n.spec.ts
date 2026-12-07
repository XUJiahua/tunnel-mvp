import { navigate as navigateTo, accountAction } from "./navigation-helpers";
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
  await navigateTo(page, key);
  if (key !== "批量应用") await expect(page.locator(".sidebar a[aria-current=page]")).toHaveAttribute("aria-label", translate(locale, key));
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
      for (const key of ["站点", "应用", "我的登录设备", "监控历史", "Agent 实例", "成员与权限", "用户组与邀请", "批量应用", "角色与权限", "组织管理", "全局管理员", "审计日志", "概览"] as const) {
        await navigate(page, key, locale); await noOverflow(page);
      }
      await navigate(page, "角色与权限", locale);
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
      await dialog.locator('input[name="cidrs"]').fill("10.20.1.15");
      await dialog.locator('input[name="confirmScope"]').check();
      await dialog.locator('button[form="onboarding-config"]').click();
      const platform = dialog.locator("label.field select");
      await expect(platform.locator("option:enabled")).toHaveCount(6);
      await platform.selectOption("windows_arm64");
      await expect(dialog).toContainText("Read-Host");
      await expect(dialog.getByRole("link", { name: translate(alternate, "下载 Agent"), exact: true })).toHaveAttribute("href", /platform=windows_arm64/);
      await changeLanguage(page, locale);
      await expect(platform).toHaveValue("windows_arm64");
      await expect(dialog).toContainText(translate(locale, "在 PowerShell 中运行。"));
      await platform.selectOption("darwin_arm64");
      await expect(dialog).toContainText(translate(locale, "在 Bash 中运行，粘贴令牌后回车。"));
      await expect(dialog.locator('pre').last()).toContainText("./tunnel agent");
      await noOverflow(page);
      await page.keyboard.press("Escape");
      await navigate(page, "Agent 实例", locale);
      await page.getByRole("button", { name: translate(locale, "添加 Agent"), exact: true }).click();
      await expect(dialog).toContainText(translate(locale, "为已有站点添加 Agent"));
      const appAddress = dialog.locator('input[id^="agent-app-"]');
      await appAddress.fill("10.20.1.16");
      await changeLanguage(page, alternate);
      await expect(appAddress).toHaveValue("10.20.1.16");
      await expect(dialog).toContainText(translate(alternate, "为已有站点添加 Agent"));
      await noOverflow(page);
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.keyboard.press("Escape");
      await navigate(page, "批量应用", alternate);
      await expect(page.getByLabel(translate(alternate, "批量应用名称 {value1}", { value1: 1 }), { exact: true })).toHaveValue("Keep draft 草稿");
      page.once("dialog", dialog => dialog.accept());
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("lang", alternate);
      await expect(page.locator(".page-heading h1")).toHaveText(translate(alternate, "批量应用"));
      expect(await page.title()).toBe(`Tunnel · ${translate(alternate, "多站点访问网关")}`);
      await accountAction(page, "修改密码");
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

test("grouped navigation separates organization, global and personal scopes without losing context", async ({ page }) => {
  await page.goto(origin); await login(page);
  const create = async (path: string, data: unknown) => {
    const response = await page.request.post(origin + "/api" + path, { headers: { Origin: origin }, data });
    expect(response.ok()).toBe(true); return response.json();
  };
  const first = await create("/organizations", { name: "Navigation A" });
  const second = await create("/organizations", { name: "Navigation B" });
  await create("/roles", { name: "Only organization A", organizationID: first.id, permissions: [] });
  await create("/roles", { name: "Only organization B", organizationID: second.id, permissions: [] });
  await page.getByRole("button", { name: "刷新数据", exact: true }).click();
  const scope = page.getByLabel("组织范围", { exact: true });
  await expect(scope.locator(`option[value="${first.id}"]`)).toHaveCount(1);
  await scope.selectOption(first.id);
  await navigateTo(page, "角色与权限");
  await expect(page.locator("td strong").filter({ hasText: "Only organization A" })).toBeVisible();
  await expect(page.locator("td strong").filter({ hasText: "Only organization B" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "创建组织", exact: true })).toHaveCount(0);
  await scope.selectOption(second.id);
  await expect(page.locator("td strong").filter({ hasText: "Only organization A" })).toHaveCount(0);
  await expect(page.locator("td strong").filter({ hasText: "Only organization B" })).toBeVisible();
  await navigateTo(page, "组织管理");
  await expect(scope).toHaveCount(0);
  await expect(page.locator(".navigation-scope strong")).toHaveText("全部组织");
  await expect(page.getByRole("button", { name: "创建角色", exact: true })).toHaveCount(0);
  await navigateTo(page, "我的登录设备");
  await expect(page.locator(".navigation-scope strong")).toHaveText("个人账户");
  const mine = page.waitForResponse(response => response.url().endsWith("/api/me/sessions"));
  await page.getByRole("button", { name: "刷新会话", exact: true }).click(); await mine;
  await navigateTo(page, "成员会话");
  const all = page.waitForResponse(response => response.url().endsWith("/api/sessions"));
  await page.getByRole("button", { name: "刷新会话", exact: true }).click(); await all;
  await expect(page.locator(".navigation-scope strong")).toHaveText("全部组织");
  await navigateTo(page, "应用"); await expect(scope).toHaveValue(second.id);
  await page.goBack(); await expect(page.locator(".page-heading h1")).toHaveText("成员会话");
  await expect(page.locator('[data-group="global"]')).toHaveAttribute("aria-expanded", "true");
  await page.goForward(); await expect(scope).toHaveValue(second.id);
  await page.getByRole("button", { name: "收起侧边栏", exact: true }).click();
  const trigger = page.getByRole("button", { name: "成员与授权", exact: true });
  await trigger.focus(); await page.keyboard.press("Enter");
  await expect(page.locator(".workspace-flyout a").first()).toBeFocused();
  await expect(page.locator(".workspace-flyout .nav-text").first()).toBeVisible();
  await page.keyboard.press("Escape"); await expect(trigger).toBeFocused();
  await page.getByRole("button", { name: "账户操作", exact: true }).click();
  await expect(page.getByRole("button", { name: "退出登录", exact: true })).toBeVisible();
  await page.keyboard.press("Escape"); await expect(page.getByRole("button", { name: "账户操作", exact: true })).toBeFocused();
  await create("/users", { username: "navigation-member", password, siteIDs: [] });
  const memberContext = await page.context().browser()!.newContext({ locale: "zh-CN" });
  const member = await memberContext.newPage();
  try {
    await member.goto(origin);
    await member.getByLabel("用户名", { exact: true }).fill("navigation-member");
    await member.getByLabel("密码", { exact: true }).fill(password);
    await member.getByRole("button", { name: "登录控制台", exact: true }).click();
    await expect(member.locator(".profile")).toContainText("navigation-member");
    for (const id of ["connections", "observe"]) await expect(member.locator(`[data-group="${id}"]`)).toHaveAttribute("aria-expanded", "true");
    await expect(member.locator('[data-group="access"], [data-group="global"]')).toHaveCount(0);
    await member.goto(origin + "/?view=member-sessions");
    await expect(member.locator(".page-heading h1")).toHaveText("让每个内网，触手可及。");
    expect((await member.request.get(origin + "/api/sessions")).status()).toBe(403);
  } finally { await memberContext.close(); }
});

test("touch navigation traps focus, closes on Escape and focuses the chosen page", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "zh-CN" });
  const page = await context.newPage();
  try {
    await page.goto(origin); await login(page);
    const toggle = page.getByRole("button", { name: "展开导航菜单", exact: true });
    await toggle.tap(); await expect(page.locator(".navigation-drawer")).toBeVisible();
    await page.keyboard.press("Shift+Tab");
    expect(await page.evaluate(() => !!document.activeElement?.closest(".navigation-drawer"))).toBe(true);
    await page.keyboard.press("Escape"); await expect(toggle).toBeFocused();
    await toggle.tap(); await page.getByRole("link", { name: "应用", exact: true }).tap();
    await expect(page.locator(".navigation-drawer")).toBeHidden(); await expect(page.locator(".page-heading h1")).toBeFocused();
    await noOverflow(page);
  } finally { await context.close(); }
});
