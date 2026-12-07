import { navigate } from "./navigation-helpers";
import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import http from "node:http";
import { createHash } from "node:crypto";
const root = resolve(process.cwd(), ".."),
  url = "http://localhost:27880",
  password = "agent-instance-e2e-password-123";
let dir: string, server: ChildProcess, upstream: http.Server;
const processes: ChildProcess[] = [];
function start(args: string[], env: Record<string, string> = {}) {
  const c = spawn(resolve(root, "bin/tunnel"), args, {
    env: { ...process.env, ...env },
    stdio: "ignore",
  });
  processes.push(c);
  return c;
}
async function stop(c?: ChildProcess) {
  if (c?.exitCode === null && c.signalCode === null)
    await new Promise<void>((done) => {
      c.once("exit", () => done());
      c.kill("SIGTERM");
    });
}
test.beforeAll(async () => {
  dir = mkdtempSync(resolve(tmpdir(), "tunnel-agents-e2e-"));
  writeFileSync(
    resolve(dir, "server.json"),
    JSON.stringify({
      listen: "127.0.0.1:27880",
      publicURL: url,
      accessURL: "http://apps.localhost:27880",
      dataDir: resolve(dir, "data"),
      storage: process.env.TUNNEL_TEST_STORAGE || "sqlite",
    }),
  );
  server = start(["server", "-c", resolve(dir, "server.json")], {
    TUNNEL_ADMIN_PASSWORD: password,
  });
  await expect
    .poll(async () => {
      try {
        return (await fetch(url + "/healthz")).ok;
      } catch {
        return false;
      }
    })
    .toBe(true);
  upstream = http.createServer((req, res) => {
    if (req.url === "/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: ready\n\n");
      const timer = setInterval(() => res.write(": heartbeat\n\n"), 300);
      req.on("close", () => clearInterval(timer));
      return;
    }
    if (req.url === "/upload") {
      let n = 0;
      req.on("data", (b) => (n += b.length));
      req.on("end", () => res.end(String(n)));
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end("<h1>Redundant Agent application</h1>");
  });
  upstream.on("upgrade", (req, socket) => {
    const accept = createHash("sha1")
      .update(
        String(req.headers["sec-websocket-key"]) +
          "258EAFA5-E914-47DA-95CA-C5AB0DC85B11",
      )
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
        accept +
        "\r\n\r\n",
    );
    socket.write(Buffer.from([0x81, 5, ...Buffer.from("ready")]));
    socket.on("data", () => {});
    socket.on("end", () => socket.end());
    socket.on("error", () => {});
  });
  await new Promise<void>((done) => upstream.listen(27882, "127.0.0.1", done));
});
test.afterAll(async () => {
  for (const c of processes.reverse()) await stop(c);
  if (upstream) await new Promise<void>((done) => upstream.close(() => done()));
  if (dir) rmSync(dir, { recursive: true, force: true });
});
test("two real Agents, UI enrollment, stream ownership, process loss and individual credential revocation", async ({
  page,
  context,
}) => {
  await page.goto(url);
  await page.getByLabel("用户名", { exact: true }).fill("admin");
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "登录控制台", exact: true }).click();
  await expect(page.locator(".profile")).toContainText("admin");
  async function api(path: string, method = "GET", data?: unknown) {
    const r = await page.request.fetch(url + "/api" + path, {
      method,
      headers: { Origin: url },
      data,
    });
    expect(r.ok(), `API ${method} ${path}: ${r.status()}`).toBe(true);
    return r.json();
  }
  const { site } = await api("/sites", "POST", { name: "Redundant site" });
  const app = await api("/services", "POST", {
    name: "Redundant application",
    siteID: site.id,
    url: "http://127.0.0.1:27882",
  });
  await page.reload();
  await navigate(page, "Agent 实例");
  await page.getByRole("button", { name: "添加 Agent", exact: true }).click();
  const dialog = page.locator(".onboarding-modal");
  await expect(dialog).toContainText("Redundant application");
  await expect(dialog.getByRole("textbox", { name: "内网应用地址" })).toHaveCount(0);
  await page.getByRole("checkbox", { name: "我确认 Agent" }).check();
  const created = page.waitForResponse(r => r.url().endsWith(`/sites/${site.id}/agents/enroll`) && r.request().method() === "POST");
  await page.getByRole("button", { name: "生成接入配置" }).click();
  const first = await (await created).json();
  expect(first.agent.pendingVerification).toBe(true);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "下载配置", exact: true }).click();
  const configuration = JSON.parse(readFileSync((await (await download).path())!, "utf8"));
  expect(configuration.instanceID).toBe(first.agent.id);
  expect(configuration.allow).toEqual([{ cidr: "127.0.0.1/32", ports: [27882] }]);
  expect(configuration).not.toHaveProperty("token");
  const second = await api(`/sites/${site.id}/agents`, "POST", { name: "Instance B" });
  const creds = [{ id: first.agent.id, token: first.token }, { id: second.agent.id, token: second.token }];
  const agents = new Map<string, ChildProcess>();
  function run(c: { id: string; token: string }, port = 27882) {
    const path = resolve(dir, c.id + ".json");
    writeFileSync(
      path,
      JSON.stringify({
        serverURL: url,
        siteID: site.id,
        instanceID: c.id,
        allow: [{ cidr: "127.0.0.0/8", ports: [port] }],
      }),
    );
    const proc = start(["agent", "-c", path], { TUNNEL_AGENT_TOKEN: c.token });
    agents.set(c.id, proc);
    return proc;
  }
  run(creds[1]);
  run(creds[0], 1); // New Agent cannot reach the target; the healthy old one must not hide it.
  await expect
    .poll(
      async () =>
        (await api("/agents")).filter((a: { online: boolean }) => a.online)
          .length,
    )
    .toBe(2);
  await page.getByRole("button", { name: "下一步：验证应用" }).click();
  await page.getByRole("button", { name: "验证并启用 Agent", exact: true }).click();
  await expect(dialog).toContainText("设备尚未参与转发");
  await expect(dialog).toContainText(first.agent.id);
  expect((await api(`/sites/${site.id}/agents`)).find((a: { id: string }) => a.id === first.agent.id).pendingVerification).toBe(true);
  await stop(agents.get(first.agent.id));
  await expect.poll(async () => (await api(`/sites/${site.id}/agents`)).find((a: { id: string }) => a.id === first.agent.id).online).toBe(false);
  run(creds[0]);
  await expect.poll(async () => (await api(`/sites/${site.id}/agents`)).find((a: { id: string }) => a.id === first.agent.id).online).toBe(true);
  await page.getByRole("button", { name: "验证并启用 Agent", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Agent 已加入站点", exact: true })).toBeVisible();
  expect((await api("/sites")).length).toBe(1);
  expect((await api("/services")).length).toBe(1);
  await page.getByRole("button", { name: "返回 Agent 实例", exact: true }).click();
  await page.getByText("高级设置", { exact: true }).click();
  await page
    .getByRole("button", { name: "禁用站点令牌兼容连接", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "启用站点令牌兼容连接", exact: true }),
  ).toBeVisible();
  const launch = await api(`/services/${app.id}/launch`, "POST"),
    application = await context.newPage();
  await application.goto(launch.url);
  await expect(
    application.getByRole("heading", { name: "Redundant Agent application" }),
  ).toBeVisible();
  expect(
    await application.evaluate(async () =>
      (
        await fetch("/upload", {
          method: "POST",
          body: new Uint8Array(1024 * 1024),
        })
      ).text(),
    ),
  ).toBe(String(1024 * 1024));
  await application.evaluate(() => {
    const w = window as typeof window & {
      streamReady?: boolean;
      streamClosed?: boolean;
    };
    void (async () => {
      try {
        const r = await fetch("/events");
        const reader = r.body!.getReader();
        await reader.read();
        w.streamReady = true;
        while (!(await reader.read()).done) {}
      } catch {
      } finally {
        w.streamClosed = true;
      }
    })();
  });
  await expect
    .poll(() => application.evaluate(() => (window as any).streamReady))
    .toBe(true);
  // New TCP connections alternate; pin a WebSocket to the other process as well.
  await application.evaluate(() => {
    const w = window as any;
    w.socket = new WebSocket(location.origin.replace("http", "ws") + "/ws");
    w.socket.onmessage = () => (w.wsReady = true);
    w.socket.onclose = () => (w.wsClosed = true);
  });
  await expect
    .poll(() => application.evaluate(() => (window as any).wsReady))
    .toBe(true);
  await expect
    .poll(
      async () =>
        (await api("/agents")).filter(
          (a: { activeChannels: number }) => a.activeChannels > 0,
        ).length,
    )
    .toBe(2);
  const inventory = await api("/agents");
  const victim = inventory[0].id;
  await stop(agents.get(victim));
  await expect
    .poll(
      async () =>
        (await api("/agents")).filter((a: { online: boolean }) => a.online)
          .length,
    )
    .toBe(1);
  await expect
    .poll(() =>
      application.evaluate(() =>
        Boolean((window as any).streamClosed || (window as any).wsClosed),
      ),
    )
    .toBe(true);
  expect(
    await application.evaluate(async () => (await fetch("/")).status),
  ).toBe(200);
  const survivor = creds.find((c) => c.id !== victim)!;
  await page
    .getByRole("row")
    .filter({ hasText: survivor.id })
    .getByRole("button", { name: "禁用", exact: true })
    .click();
  await expect
    .poll(
      async () =>
        (await api("/agents")).filter((a: { online: boolean }) => a.online)
          .length,
    )
    .toBe(0);
  await expect
    .poll(() =>
      application.evaluate(() =>
        Boolean((window as any).streamClosed && (window as any).wsClosed),
      ),
    )
    .toBe(true);
  await stop(agents.get(survivor.id));
  const rotated = await api(
    `/sites/${site.id}/agents/${survivor.id}/rotate`,
    "POST",
  );
  run({ id: survivor.id, token: rotated.token });
  await expect
    .poll(
      async () =>
        (await api("/agents")).filter((a: { online: boolean }) => a.online)
          .length,
    )
    .toBe(1);
  expect(
    await application.evaluate(async () =>
      (
        await fetch("/upload", { method: "POST", body: "after failover" })
      ).text(),
    ),
  ).toBe("14");
  await application.close();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test("two pending registrations resume by exact ID, recover an uncertain save and keep scope unchanged", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto(url);
  await page.getByLabel("用户名", { exact: true }).fill("admin");
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "登录控制台", exact: true }).click();
  await expect(page.locator(".profile")).toContainText("admin");
  async function api(path: string, method = "GET", data?: unknown) {
    const r = await page.request.fetch(url + "/api" + path, { method, headers: { Origin: url }, data });
    expect(r.ok()).toBe(true); return r.json();
  }
  const { site } = await api("/sites", "POST", { name: "Pending deployment site" });
  const app = await api("/services", "POST", { siteID: site.id, name: "Domain target", url: "https://app.internal:8443" });
  const beforeSites = await api("/sites"), beforeApps = await api("/services");
  await page.reload(); await navigate(page, "Agent 实例");
  await page.getByLabel("Agent 所属站点", { exact: true }).selectOption(site.id);
  const dialog = page.locator(".onboarding-modal");
  async function begin() {
    await page.getByRole("button", { name: "添加 Agent", exact: true }).click();
    const address = dialog.locator(`#agent-app-${app.id}`);
    await expect(address).toBeVisible();
    await address.fill("10.20.1.15");
    await dialog.locator('input[name="confirmScope"]').check();
  }
  await begin();
  const endpoint = `**/api/sites/${site.id}/agents/enroll`;
  let requestID = "";
  await page.route(endpoint, async route => {
    requestID = route.request().postDataJSON().requestID;
    await route.fetch(); // Persisted successfully; client never receives the result.
    await route.abort("failed");
  });
  await dialog.locator('button[form="onboarding-config"]').click();
  await expect(dialog.getByRole("alert")).toContainText("创建结果暂未确认");
  await page.unroute(endpoint);
  const recovered = page.waitForResponse(r => r.url().endsWith(`/sites/${site.id}/agents/enroll`) && r.request().method() === "POST");
  await dialog.locator('button[form="onboarding-config"]').click();
  const response = await recovered;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON().requestID).toBe(requestID);
  const first = await response.json();
  await expect(dialog).toContainText("凭据不能重新读取");
  await page.keyboard.press("Escape");
  await begin();
  const created = page.waitForResponse(r => r.url().endsWith(`/sites/${site.id}/agents/enroll`) && r.request().method() === "POST");
  await dialog.locator('button[form="onboarding-config"]').click();
  const second = await (await created).json();
  expect(second.agent.id).not.toBe(first.agent.id);
  await page.keyboard.press("Escape"); await page.reload();
  for (const item of [first, second, first]) {
    const row = page.locator(`tr[data-agent-id="${item.agent.id}"]`);
    await row.getByRole("button", { name: "继续部署", exact: true }).click();
    await expect(dialog).toContainText("凭据不能重新读取");
    const event = page.waitForEvent("download");
    await dialog.getByRole("button", { name: "下载配置", exact: true }).click();
    const config = JSON.parse(readFileSync((await (await event).path())!, "utf8"));
    expect(config.instanceID).toBe(item.agent.id);
    expect(config.siteID).toBe(site.id);
    expect(config.allow).toEqual([{ cidr: "10.20.1.15/32", host: "app.internal", ports: [8443] }]);
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.keyboard.press("Escape");
  }
  expect((await api(`/sites/${site.id}/agents`)).length).toBe(2);
  expect(await api("/sites")).toEqual(beforeSites);
  expect(await api("/services")).toEqual(beforeApps);
});
