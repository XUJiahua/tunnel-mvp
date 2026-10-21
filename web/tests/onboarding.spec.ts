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
  await page.getByRole("textbox", { name: "本地允许网段" }).fill("10.20.1.0/24");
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
  await page.locator("nav").getByRole("button", { name: /^站点/ }).click();
  await page.locator(".site-card").filter({ hasText: enrollment.site.id }).getByRole("button", { name: "继续接入" }).click();
  await expect(page.getByRole("heading", { name: "在内网机器上启动 Agent" })).toBeVisible();
  await expect(page.locator(".onboarding-summary")).toContainText("observability.research.internal.example.com");
  if (width === 320) await expect(page.getByRole("button", { name: "下载 Dockerfile" })).toBeVisible();
});
