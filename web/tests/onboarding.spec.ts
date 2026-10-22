import { navigate, accountAction } from "./navigation-helpers";
import { test, expect, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";

const root = resolve(process.cwd(), "..");
const password = "onboarding-browser-test-password-123";
let dir: string, origin: string, target: string, upstream: http.Server;
const processes: ChildProcess[] = [];
function start(binary: string, args: string[], env: Record<string, string> = {}) {
  const proc = spawn(binary, args, { env: { ...process.env, ...env }, stdio: "ignore" });
  processes.push(proc); return proc;
}
async function stop(proc: ChildProcess) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((done) => { proc.once("exit", () => done()); proc.kill("SIGTERM"); });
}
async function freePort() {
  const server = net.createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((done) => server.close(() => done())); return port;
}
test.beforeAll(async () => {
  dir = mkdtempSync(resolve(tmpdir(), "tunnel-onboarding-e2e-"));
  const port = await freePort(); origin = `http://localhost:${port}`;
  writeFileSync(resolve(dir, "server.json"), JSON.stringify({ listen: `127.0.0.1:${port}`, publicURL: origin, accessURL: `http://apps.localhost:${port}`, storage: process.env.TUNNEL_TEST_STORAGE || "sqlite", dataDir: resolve(dir, "data") }));
  start(resolve(root, "bin/tunnel"), ["server", "--config", resolve(dir, "server.json")], { TUNNEL_ADMIN_PASSWORD: password });
  await expect.poll(async () => { try { return (await fetch(origin + "/healthz")).ok; } catch { return false; } }).toBe(true);
  upstream = http.createServer((_req, res) => { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end("<h1>实际接入的内网应用</h1>"); });
  await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));
  target = `http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}`;
});
test.afterAll(async () => {
  for (const proc of processes.reverse()) await stop(proc);
  if (upstream) await new Promise<void>((done) => upstream.close(() => done()));
  if (dir) rmSync(dir, { recursive: true, force: true });
});
async function login(page: Page) {
  await page.goto(origin);
  await page.getByLabel("用户名", { exact: true }).fill("admin");
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "登录控制台", exact: true }).click();
  await expect(page.locator(".profile")).toContainText("admin");
}
async function api(page: Page, path: string, method = "GET", data?: unknown) {
  const response = await page.request.fetch(origin + "/api" + path, { method, headers: { Origin: origin }, data });
  expect(response.ok(), `${method} ${path} status ${response.status()}`).toBe(true);
  return response.json();
}
async function begin(page: Page) {
  await page.getByRole("button", { name: "接入应用", exact: true }).click();
  await expect(page.getByRole("heading", { name: "你想访问哪个内网应用？" })).toBeVisible();
  await expect(page.locator(".onboarding-modal input[name=site],.onboarding-modal input[name=agent],.onboarding-modal input[name=app]")).toHaveCount(0);
  await expect(page.locator(".onboarding-modal")).not.toContainText("站点名称");
  await page.getByRole("textbox", { name: "内网应用地址" }).fill(target);
  await page.getByRole("checkbox", { name: "我确认 Agent" }).check();
  const saved = page.waitForResponse((r) => r.url().endsWith("/api/sites/enroll") && r.request().method() === "POST");
  await page.getByRole("button", { name: "生成接入配置" }).click();
  const response = await saved; expect(response.status()).toBe(201);
  const result = await response.json();
  await expect(page.getByRole("heading", { name: "在内网机器上启动 Agent" })).toBeVisible();
  await expect(page.locator(".onboarding-modal")).not.toContainText(hostname());
  return result;
}
async function configDownload(page: Page, name: string) {
  const event = page.waitForEvent("download");
  await page.getByRole("button", { name, exact: true }).click();
  return JSON.parse(readFileSync((await (await event).path())!, "utf8"));
}

test("address-first enrollment survives reload, downloads the actual binary, reports hostname and renames without changing identity", async ({ page, context }) => {
  const errors: string[] = []; page.on("pageerror", (e) => errors.push(e.message));
  await login(page);
  const before = await api(page, "/sites");
  const enrolled = await begin(page);
  const config = await configDownload(page, "下载配置");
  expect(config.allow).toEqual([{ cidr: "127.0.0.1/32", ports: [Number(new URL(target).port)] }]);
  expect(config).not.toHaveProperty("token");
  expect(config.instanceID).toBe(enrolled.agent.id);
  expect(enrolled.site.legacyDisabled).toBe(true);
  const binInfo = await api(page, "/agent-download");
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: "下载 Agent", exact: true }).click();
  const binaryPath = resolve(dir, binInfo.filename);
  await (await download).saveAs(binaryPath); chmodSync(binaryPath, 0o755);
  expect(createHash("sha256").update(readFileSync(binaryPath)).digest("hex")).toBe(binInfo.sha256);
  expect(await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }))).not.toContain(enrolled.token);
  await page.keyboard.press("Escape"); await page.reload();
  const card = page.locator(".site-card").filter({ hasText: enrolled.site.id });
  await card.getByRole("button", { name: "继续接入" }).click();
  await expect(page.locator(".onboarding-modal")).toContainText("凭据不能重新读取");
  await expect(page.locator("[data-testid=agent-token]")).toHaveCount(0);
  expect((await api(page, "/sites")).length).toBe(before.length + 1);
  page.once("dialog", (d) => d.accept());
  const rotatedEvent = page.waitForResponse((r) => r.url().endsWith(`/agents/${enrolled.agent.id}/rotate`));
  await page.getByRole("button", { name: "重新生成本设备凭据" }).click();
  const rotated = await (await rotatedEvent).json();
  const configPath = resolve(dir, "downloaded-agent.json"); writeFileSync(configPath, JSON.stringify(config));
  const proc = start(binaryPath, ["agent", "--config", configPath, "--watch-config"], { TUNNEL_AGENT_TOKEN: rotated.token });
  await expect(page.getByRole("button", { name: "下一步：验证应用" })).toBeVisible({ timeout: 15000 });
  await expect(page.locator(".onboarding-modal")).toContainText(hostname());
  await page.getByRole("button", { name: "下一步：验证应用" }).click();
  await page.getByRole("button", { name: "检测应用连接", exact: true }).click();
  await expect(page.locator(".onboarding-modal")).toContainText("HTTP 可达 · HTTP 200");
  await page.getByRole("button", { name: "完成接入", exact: true }).click();
  await page.getByRole("button", { name: "修改名称（可选）", exact: true }).click();
  await page.getByRole("textbox", { name: "设备名称" }).fill("杭州研发设备");
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await expect(page.locator(".onboarding-result")).toContainText(hostname());
  const identity = (await api(page, `/sites/${enrolled.site.id}/agents`))[0];
  await page.getByRole("button", { name: "修改名称（可选）", exact: true }).click();
  await page.getByRole("textbox", { name: "设备名称" }).fill("杭州研发设备");
  await page.getByText("应用与站点名称（可选）", { exact: true }).click();
  await page.getByRole("textbox", { name: "站点名称", exact: true }).fill("研发分组");
  await page.getByRole("textbox", { name: "应用名称", exact: true }).fill("真实研发应用");
  await page.getByRole("button", { name: "保存名称", exact: true }).click();
  await expect(page.locator(".onboarding-result")).toContainText("杭州研发设备");
  const renamed = (await api(page, `/sites/${enrolled.site.id}/agents`))[0];
  expect(renamed.id).toBe(identity.id); expect(renamed.hostname).toBe(hostname()); expect(renamed.connectedAt).toBe(identity.connectedAt);
  const popup = context.waitForEvent("page");
  await page.getByRole("button", { name: "打开应用", exact: true }).click();
  const application = await popup; await expect(application.getByRole("heading", { name: "实际接入的内网应用" })).toBeVisible(); await application.close();
  await page.getByRole("button", { name: "修改名称（可选）", exact: true }).click();
  await page.getByRole("button", { name: "恢复使用主机名", exact: true }).click();
  await page.getByRole("button", { name: "保存名称", exact: true }).click();
  await expect(page.locator(".onboarding-result")).toContainText(hostname());
  await page.getByRole("button", { name: "返回站点", exact: true }).click();
  await expect(card.getByRole("heading", { name: "研发分组" })).toBeVisible();
  await stop(proc); expect(errors).toEqual([]);
});

test("real ACL failure can be repaired using the downloaded configuration and watched reload", async ({ page }) => {
  await login(page); const enrolled = await begin(page);
  const desired = await configDownload(page, "下载配置");
  const configPath = resolve(dir, "acl-agent.json");
  writeFileSync(configPath, JSON.stringify({ ...desired, allow: [{ cidr: "127.0.0.1/32", ports: [1] }] }));
  const proc = start(resolve(root, "bin/tunnel"), ["agent", "--config", configPath, "--watch-config"], { TUNNEL_AGENT_TOKEN: enrolled.token });
  await expect(page.getByRole("button", { name: "下一步：验证应用" })).toBeVisible({ timeout: 15000 });
  await page.getByRole("button", { name: "下一步：验证应用" }).click();
  await page.getByRole("button", { name: "检测应用连接", exact: true }).click();
  await expect(page.getByRole("heading", { name: "目标未被设备的本地白名单允许" })).toBeVisible();
  const before = (await api(page, `/sites/${enrolled.site.id}/agents`))[0].connectedAt;
  const repair = await configDownload(page, "下载修正配置"); expect(repair.allow).toEqual(desired.allow);
  writeFileSync(configPath, JSON.stringify(repair));
  await expect.poll(async () => (await api(page, `/sites/${enrolled.site.id}/agents`))[0].connectedAt, { timeout: 15000 }).not.toBe(before);
  await page.getByRole("button", { name: "重新检测连接", exact: true }).click();
  await expect(page.locator(".onboarding-modal")).toContainText("HTTP 可达 · HTTP 200");
  await page.getByRole("button", { name: "完成接入", exact: true }).click(); await stop(proc);
});

for (const width of [390, 320]) test(`onboarding at ${width}px keeps scope, scrolling, actions and resumption usable`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 }); await login(page);
  await page.getByRole("button", { name: "接入应用", exact: true }).click();
  await page.getByRole("textbox", { name: "内网应用地址" }).fill("https://observability.research.internal.example.com:8443/grafana/");
  if (width === 320) await page.getByRole("button", { name: "Docker 容器" }).click();
  await page.getByRole("textbox", { name: "应用服务器 IP 地址", exact: true }).fill("10.20.1.0/24");
  await page.getByRole("checkbox", { name: "我确认 Agent" }).check();
  const created = page.waitForResponse((r) => r.url().endsWith("/api/sites/enroll") && r.request().method() === "POST");
  await page.getByRole("button", { name: "生成接入配置" }).click();
  const enrollment = await (await created).json();
  await expect(page.getByRole("heading", { name: "在内网机器上启动 Agent" })).toBeVisible();
  const scroll = page.locator(".onboarding-scroll"), box = await scroll.boundingBox();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + 150); await page.mouse.wheel(0, 700);
  await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  expect(await page.locator(".onboarding-modal").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  const footer = await page.locator(".onboarding-footer").boundingBox(); expect(footer!.y + footer!.height).toBeLessThanOrEqual(844);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "接入应用", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "内网应用地址" })).toHaveValue("");
  await page.keyboard.press("Escape");
  await page.reload();
  await page.getByRole("button", { name: "展开导航菜单", exact: true }).click();
  await navigate(page, "站点");
  await page.locator(".site-card").filter({ hasText: enrollment.site.id }).getByRole("button", { name: "继续接入" }).click();
  await expect(page.getByRole("heading", { name: "在内网机器上启动 Agent" })).toBeVisible();
  await expect(page.locator(".onboarding-summary")).toContainText("observability.research.internal.example.com");
  if (width === 320) await expect(page.getByRole("button", { name: "下载 Dockerfile" })).toBeVisible();
});

test("short desktop navigation scrolls, collapses and remembers its width", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 500 }); await login(page);
  const scroll = page.locator(".sidebar-scroll");
  const profile = await page.locator(".profile").boundingBox();
  expect(profile!.y + profile!.height).toBeLessThanOrEqual(500);
  await page.getByRole("button", { name: "监控与审计", exact: true }).click();
  await page.getByRole("button", { name: "全局管理", exact: true }).click();
  await scroll.hover(); await page.mouse.wheel(0, 1200);
  await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect(page.locator("nav").getByRole("link", { name: "成员会话", exact: true })).toBeInViewport();
  const toggle = page.getByRole("button", { name: "收起侧边栏", exact: true });
  await toggle.click();
  const expand = page.getByRole("button", { name: "展开侧边栏", exact: true });
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  expect((await page.locator(".sidebar").boundingBox())!.width).toBeLessThan(100);
  const global = page.getByRole("button", { name: "全局管理", exact: true });
  await global.click();
  await expect(page.locator(".workspace-flyout .nav-text").first()).toBeVisible();
  await expect(page.locator(".workspace-flyout .nav-text").first()).toHaveText("组织管理");
  await page.keyboard.press("Escape"); await expect(global).toBeFocused();
  await page.getByRole("button", { name: "接入与应用", exact: true }).click();
  await page.locator(".workspace-flyout").getByRole("link", { name: "站点", exact: true }).click();
  await page.reload(); await expect(page.locator(".profile")).toContainText("admin");
  await expect(expand).toBeVisible();
  await expand.click(); expect((await page.locator(".sidebar").boundingBox())!.width).toBeGreaterThan(200);
  await page.setViewportSize({ width: 900, height: 350 });
  const sidebar = await page.locator(".sidebar").boundingBox(), button = await page.getByRole("button", { name: "收起侧边栏", exact: true }).boundingBox();
  expect(button!.x + button!.width).toBeLessThanOrEqual(sidebar!.x + sidebar!.width);
  const shortProfile = await page.locator(".profile").boundingBox();
  expect(shortProfile!.y + shortProfile!.height).toBeLessThanOrEqual(350);
});

test("mobile navigation opens as a scrollable menu and returns to the page", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 500 }); await login(page);
  const toggle = page.getByRole("button", { name: "展开导航菜单", exact: true });
  await expect(page.locator(".navigation-drawer")).toBeHidden();
  await toggle.click();
  await expect(page.getByRole("button", { name: "收起导航菜单", exact: true })).toHaveAttribute("aria-expanded", "true");
  const scroll = page.locator(".sidebar-scroll");
  await page.getByRole("button", { name: "监控与审计", exact: true }).click();
  await page.getByRole("button", { name: "全局管理", exact: true }).click();
  await scroll.hover(); await page.mouse.wheel(0, 1000);
  await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await page.getByRole("link", { name: "审计日志", exact: true }).click();
  await expect(page.locator(".navigation-drawer")).toBeHidden();
  await expect(page.locator(".page-heading h1")).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("domain setup explains the server IP, validates before posting and creates an exact rule", async ({ page }) => {
  await login(page); await page.getByRole("button", { name: "接入应用", exact: true }).click();
  await page.getByRole("textbox", { name: "内网应用地址" }).fill("http://grafana.internal:3000");
  const address = page.getByRole("textbox", { name: "应用服务器 IP 地址", exact: true });
  await expect(address).toBeVisible();
  await page.getByText("不知道 IP 地址？", { exact: true }).click();
  await expect(page.locator(".onboarding-modal")).toContainText("nslookup");
  let posts = 0; page.on("request", r => { if (r.url().endsWith("/api/sites/enroll") && r.method() === "POST") posts++; });
  await page.getByRole("checkbox", { name: "我确认 Agent" }).check();
  await page.getByRole("button", { name: "生成接入配置" }).click();
  await expect(address).toHaveAttribute("aria-invalid", "true"); await expect(address).toBeFocused();
  expect(posts).toBe(0);
  await expect(page.locator(".onboarding-modal")).not.toContainText("创建结果不明确");
  await address.fill("not-an-ip");
  await page.getByRole("checkbox", { name: "我确认 Agent" }).check();
  await page.getByRole("button", { name: "生成接入配置" }).click(); expect(posts).toBe(0);
  await address.fill("10.20.1.15");
  await page.getByRole("checkbox", { name: "我确认 Agent" }).check();
  const created = page.waitForResponse(r => r.url().endsWith("/api/sites/enroll") && r.request().method() === "POST");
  await page.getByRole("button", { name: "生成接入配置" }).click(); expect((await created).status()).toBe(201);
  const config = await configDownload(page, "下载配置");
  expect(config.allow).toEqual([{ cidr: "10.20.1.15/32", host: "grafana.internal", ports: [3000] }]);
});

test("definite rejection shows its message and an uncertain request can be retried without duplicates", async ({ page }) => {
  await login(page); await page.getByRole("button", { name: "接入应用", exact: true }).click();
  await page.getByRole("textbox", { name: "内网应用地址" }).fill(target);
  await page.getByRole("checkbox", { name: "我确认 Agent" }).check();
  await page.route("**/api/sites/enroll", route => route.fulfill({ status: 400, json: { error: "该应用地址不允许接入" } }));
  await page.getByRole("button", { name: "生成接入配置" }).click();
  await expect(page.locator(".onboarding-modal").getByRole("alert")).toHaveText("该应用地址不允许接入");
  await page.unroute("**/api/sites/enroll");
  let firstID: string | undefined;
  await page.route("**/api/sites/enroll", async route => { firstID = route.request().postDataJSON().requestID; await route.abort("failed"); });
  await page.getByRole("button", { name: "生成接入配置" }).click();
  await expect(page.locator(".onboarding-modal").getByRole("alert")).toContainText("创建结果暂未确认");
  await page.unroute("**/api/sites/enroll");
  const created = page.waitForResponse(r => r.url().endsWith("/api/sites/enroll") && r.request().method() === "POST");
  await page.getByRole("button", { name: "生成接入配置" }).click();
  const response = await created; expect(response.request().postDataJSON().requestID).toBe(firstID); expect(response.status()).toBe(201);
});

test("returning from deployment edits the address without saving or keeping the old scroll", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await login(page); await begin(page);
  await expect(page.getByRole("button", { name: "检查 Agent 连接", exact: true })).toBeEnabled();
  await page.locator(".onboarding-scroll").evaluate(el => { el.scrollTop = el.scrollHeight; });
  let writes = 0;
  page.on("request", request => { if (request.method() === "PUT" && request.url().endsWith("/enrollment")) writes++; });
  await page.getByRole("button", { name: "上一步", exact: true }).click();
  await expect(page.getByRole("button", { name: "生成接入配置" })).toBeEnabled({ timeout: 1500 });
  expect(writes).toBe(0);
  await expect(page.getByRole("heading", { name: "你想访问哪个内网应用？" })).toBeInViewport();
  await page.getByRole("textbox", { name: "内网应用地址" }).fill(target + "/edited");
  await page.getByRole("checkbox", { name: "我确认 Agent" }).check();
  await page.getByRole("button", { name: "生成接入配置" }).click();
  await expect(page.getByRole("button", { name: "检查 Agent 连接", exact: true })).toBeEnabled();
  expect(writes).toBe(1);
  await expect(page.locator(".onboarding-summary")).toContainText("/edited");
});

test("batch drafts survive panel switches and warn before leaving the page", async ({ page }) => {
  await login(page);
  await navigate(page, "批量应用");
  await page.getByLabel("批量应用名称 1", { exact: true }).fill("未提交的应用");
  await page.getByLabel("批量内网地址 1", { exact: true }).fill(target);
  await page.getByRole("button", { name: "增加一行", exact: true }).click();
  await page.getByLabel("批量应用名称 2", { exact: true }).fill("第二个草稿");
  await navigate(page, "站点");
  await navigate(page, "批量应用");
  await expect(page.getByLabel("批量应用名称 1", { exact: true })).toHaveValue("未提交的应用");
  await expect(page.getByLabel("批量内网地址 1", { exact: true })).toHaveValue(target);
  await expect(page.getByLabel("批量应用名称 2", { exact: true })).toHaveValue("第二个草稿");
  const leave = page.waitForEvent("dialog");
  void page.evaluate(() => window.location.reload()).catch(() => null);
  const warning = await leave;
  expect(warning.type()).toBe("beforeunload");
  await warning.dismiss();
  await expect(page.getByLabel("批量应用名称 2", { exact: true })).toHaveValue("第二个草稿");
});

test("console location restores the panel and filter and supports browser history", async ({ page }) => {
  await login(page);
  await navigate(page, "应用");
  await page.getByPlaceholder("搜索应用、站点或地址…").fill("navigation-search");
  await expect(page).toHaveURL(/view=services/);
  await page.reload(); await expect(page.locator("h1")).toHaveText("应用");
  await expect(page.getByPlaceholder("搜索应用、站点或地址…")).toHaveValue("navigation-search");
  await navigate(page, "站点");
  await page.goBack(); await expect(page.locator("h1")).toHaveText("应用");
  await expect(page.getByPlaceholder("搜索应用、站点或地址…")).toHaveValue("navigation-search");
  await page.goForward(); await expect(page.locator("h1")).toHaveText("站点");
});

test("batch drafts stay in their organization and are cleared on logout", async ({ page }) => {
  await login(page);
  const organization = await api(page, "/organizations", "POST", { name: "草稿隔离回归" });
  await page.getByRole("button", { name: "刷新数据", exact: true }).click();
  const scope = page.getByRole("combobox", { name: "组织范围", exact: true });
  await expect(scope.locator(`option[value="${organization.id}"]`)).toHaveCount(1);
  await navigate(page, "批量应用");
  const name = page.getByLabel("批量应用名称 1", { exact: true });
  await name.fill("默认组织草稿");
  await scope.selectOption(organization.id);
  await expect(name).toHaveValue("");
  await name.fill("另一个组织草稿");
  await scope.selectOption("default");
  await expect(name).toHaveValue("默认组织草稿");
  page.once("dialog", dialog => dialog.dismiss());
  await accountAction(page, "退出登录");
  await expect(name).toHaveValue("默认组织草稿");
  page.once("dialog", dialog => dialog.accept());
  await accountAction(page, "退出登录");
  await expect(page.getByRole("button", { name: "登录控制台", exact: true })).toBeVisible();
  await login(page);
  await navigate(page, "批量应用");
  await expect(name).toHaveValue("");
  await scope.selectOption(organization.id);
  await expect(name).toHaveValue("");
  await expect(page).toHaveURL(new RegExp(`org=${organization.id}`));
  await page.reload();
  await expect(scope).toHaveValue(organization.id);
  await expect(page.locator("h1")).toHaveText("批量应用");
});

test("all six packaged platforms download verified bytes and generate the matching shell", async ({ page }) => {
  await login(page); await begin(page);
  const binary = await api(page, "/agent-download");
  expect(binary.artifacts).toHaveLength(6);
  const platform = page.getByRole("combobox", { name: "运行平台", exact: true });
  await expect(platform).toHaveValue(`${binary.os}_${binary.arch}`);
  for (const artifact of binary.artifacts) {
    const value = `${artifact.os}_${artifact.arch}`;
    await expect(platform.locator(`option[value="${value}"]`)).toHaveJSProperty("disabled", false);
    await platform.selectOption(value);
    const link = page.getByRole("link", { name: "下载 Agent", exact: true });
    await expect(link).toHaveAttribute("href", artifact.url);
    await expect(link).toHaveAttribute("download", artifact.filename);
    const downloadEvent = page.waitForEvent("download");
    await link.click();
    const download = await downloadEvent;
    expect(download.suggestedFilename()).toBe(artifact.filename);
    const bytes = readFileSync((await download.path())!);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(artifact.sha256);
    const command = page.locator(".onboarding-install").filter({ has: page.getByRole("heading", { name: "执行启动命令", exact: true }) }).locator("pre");
    if (artifact.os === "windows") {
      await expect(command).toContainText("Read-Host");
      await expect(command).toContainText(".\\tunnel.exe agent");
      expect(bytes.subarray(0, 2).toString()).toBe("MZ");
    } else {
      await expect(command).toContainText("read -rs");
      await expect(command).toContainText("./tunnel agent");
      expect(bytes.readUInt32LE(0)).toBe(artifact.os === "linux" ? 0x464c457f : 0xfeedfacf);
    }
    await page.getByText("查看二进制校验值", { exact: true }).click();
    await expect(page.locator(".onboarding-modal")).toContainText(artifact.sha256);
    await page.getByText("查看二进制校验值", { exact: true }).click();
  }
  await page.getByRole("button", { name: "上一步", exact: true }).click();
  await page.getByRole("button", { name: "Docker 容器" }).click();
  await page.getByRole("button", { name: "生成接入配置" }).click();
  for (const artifact of binary.artifacts) {
    await expect(platform.locator(`option[value="${artifact.os}_${artifact.arch}"]`)).toHaveJSProperty("disabled", artifact.os !== "linux");
  }
  await platform.selectOption("linux_arm64");
  await expect(page.getByRole("link", { name: "下载 Agent", exact: true })).toHaveAttribute("href", /platform=linux_arm64/);
  const event = page.waitForEvent("download");
  await page.getByRole("button", { name: "下载 compose.yaml", exact: true }).click();
  expect(readFileSync((await (await event).path())!, "utf8")).toContain("platform: linux/arm64");
});

test("missing platform artifacts stay unavailable", async ({ page }) => {
  await login(page);
  const binary = await api(page, "/agent-download");
  await page.route("**/api/agent-download", route => route.fulfill({ json: { ...binary, artifacts: [binary.artifacts.find((artifact: { os: string; arch: string }) => artifact.os === binary.os && artifact.arch === binary.arch)] } }));
  await begin(page);
  const platform = page.getByRole("combobox", { name: "运行平台", exact: true });
  for (const artifact of binary.artifacts) {
    const native = artifact.os === binary.os && artifact.arch === binary.arch;
    await expect(platform.locator(`option[value="${artifact.os}_${artifact.arch}"]`)).toHaveJSProperty("disabled", !native);
  }
});
