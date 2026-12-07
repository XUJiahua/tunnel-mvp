"use client";
import { LanguageSwitcher, useI18n, type Message } from "./i18n/provider";

import { FormEvent, useEffect, useRef, useState } from "react";
import { api, APIError } from "./api";
import { addressInputError } from "./onboarding-network";

type Rule = { cidr: string; host?: string; ports: number[] };
export type EnrolledAgent = {
  id: string; siteID: string; name: string; hostname?: string; automaticName?: boolean;
  online: boolean; pendingVerification?: boolean; disabled: boolean; requiresRotation: boolean;
  enrollment?: { requestID: string; allow: Rule[]; serviceID?: string; url?: string; completed?: boolean; existingSite?: boolean };
};
type Application = { id: string; siteID: string; name: string; url: string; accessible?: boolean };
type Site = { id: string; name: string };
type Draft = { agent: EnrolledAgent; service: Application | null; token: string };
type EnrollmentResponse = Draft & { site: Site };
type Binary = { os: string; arch: string; version: string; sha256: string; filename: string; url: string };
type Catalogue = Binary & { artifacts: Binary[] };
type AgentSetup = { site: Site; services: Application[] };
type AgentCheck = Probe & { serviceID: string; target: string; agentInstanceID: string };
type Probe = {
  reachable: boolean; healthy?: boolean; status?: number; code?: string; message?: string;
  hint?: string; target?: string; requestID?: string; agentRequestID?: string; agentInstanceID?: string;
  resolvedIPs?: string[]; attempts?: { ip: string; allowed: boolean; error?: string }[];
};

function targetInfo(raw: string) {
  try {
    const u = new URL(raw);
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || u.search || u.hash) return null;
    const host = u.hostname.replace(/^\[|\]$/g, "");
    return { host, port: Number(u.port || (u.protocol === "https:" ? 443 : 80)), ip: host.includes(":") || /^(\d{1,3}\.){3}\d{1,3}$/.test(host) };
  } catch { return null; }
}
function lookupCommand(host: string) {
  return /^[a-z0-9][a-z0-9._-]*$/i.test(host) ? `nslookup ${host}` : "nslookup";
}
function download(name: string, content: string, type = "text/plain") {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a");
  link.href = url; link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function AgentOnboarding({ open, siteID, agentID, addAgent, onRegistered, organizationID, sites, services, canManageApps, canAccessNewApps, onClose, onChanged, onLaunch }: {
  open: boolean; siteID?: string; agentID?: string; addAgent?: boolean; onRegistered: (siteID: string, agentID: string) => void; organizationID: string; sites: Site[]; services: Application[];
  canManageApps: boolean; canAccessNewApps: boolean; onClose: () => void;
  onChanged: () => Promise<void>; onLaunch: (service: Application) => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const focusBeforeOpen = useRef<HTMLElement | null>(null);
  const tokens = useRef(new Map<string, string>());
  const requestID = useRef<string | null>(null);
  const targetInput = useRef<HTMLInputElement>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  const confirmationInput = useRef<HTMLInputElement>(null);
  const operation = useRef(0);
  const mutation = useRef(0);
  const draftID = useRef<string | undefined>(undefined);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [step, setStep] = useState(1);
  const [setup, setSetup] = useState<AgentSetup | null>(null);
  const [appAddresses, setAppAddresses] = useState<Record<string, string>>({});
  const [appErrors, setAppErrors] = useState<Record<string, Message>>({});
  const [checks, setChecks] = useState<AgentCheck[]>([]);
  const [target, setTarget] = useState("");
  const [cidrs, setCIDRs] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [method, setMethod] = useState("linux");
  const [platform, setPlatform] = useState("auto");
  const [serviceMode, setServiceMode] = useState(false);
  const [binary, setBinary] = useState<Catalogue | null>(null);
  const [showToken, setShowToken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadingResume, setLoadingResume] = useState(false);
  const [error, setError] = useState<Message>("");
  const [fieldErrors, setFieldErrors] = useState<{ target?: Message; scope?: Message; confirmation?: Message }>({});
  const [notice, setNotice] = useState<Message>("");
  const [probe, setProbe] = useState<Probe | null>(null);
  const [naming, setNaming] = useState(false);
  const [names, setNames] = useState({ device: "", site: "", application: "" });
  const [moreNames, setMoreNames] = useState(false);
  const info = targetInfo(target);
  const needsAddresses = !target.trim() || !!info && !info.ip && info.host !== "localhost";
  const addresses = cidrs.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
  const lookup = info ? lookupCommand(info.host) : "nslookup";
  const agent = draft?.agent;
  draftID.current = agent?.id;
  const enrollment = agent?.enrollment;
  const existingSite = !!addAgent || !!enrollment?.existingSite;
  const setupApps = setup?.services || [];
  const currentService = services.find((s) => s.id === draft?.service?.id) || draft?.service;
  const platforms = ["linux_amd64", "linux_arm64", "darwin_arm64", "darwin_amd64", "windows_amd64", "windows_arm64"];
  const artifacts = binary?.artifacts || [];
  const hasLinux = artifacts.some((artifact) => artifact.os === "linux");
  const available = artifacts.filter((artifact) => method !== "docker" || artifact.os === "linux");
  const nativePlatform = binary ? `${binary.os}_${binary.arch}` : "";
  const defaults = method === "linux" ? available.filter((artifact) => artifact.os === "linux") : available;
  const preferred = defaults.find((artifact) => `${artifact.os}_${artifact.arch}` === nativePlatform) || defaults[0] || available[0];
  const selected = available.find((artifact) => `${artifact.os}_${artifact.arch}` === platform) || preferred;
  const activePlatform = selected ? `${selected.os}_${selected.arch}` : "";
  const compatible = !!selected;
  const configuration = agent && enrollment ? { serverURL: typeof window === "undefined" ? "" : window.location.origin, siteID: agent.siteID, instanceID: agent.id, allow: enrollment.allow } : null;

  function rememberPreferences(id: string, selectedMethod = method, selectedPlatform = platform) {
    try { localStorage.setItem(`tunnel.onboarding.${organizationID}.${id}`, JSON.stringify({ method: selectedMethod, platform: selectedPlatform })); } catch { /* Preferences are optional; credentials never enter browser storage. */ }
  }
  function restorePreferences(id: string) {
    let saved: { method?: string; platform?: string } = {};
    try { saved = JSON.parse(localStorage.getItem(`tunnel.onboarding.${organizationID}.${id}`) || "{}"); } catch { /* Use defaults when browser storage is unavailable. */ }
    setMethod(["linux", "docker", "manual"].includes(saved?.method || "") ? saved.method! : "linux");
    setPlatform(platforms.includes(saved?.platform || "") ? saved.platform! : "auto");
  }

  useEffect(() => {
    if (open) {
      focusBeforeOpen.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (!dialog.current?.open) dialog.current?.showModal();
    } else if (dialog.current?.open) {
      dialog.current.close();
      const fallback = document.querySelector<HTMLElement>("[data-onboarding-launch]");
      (focusBeforeOpen.current?.isConnected ? focusBeforeOpen.current : fallback)?.focus();
    }
  }, [open]);

  useEffect(() => {
    if (binary && !hasLinux) setMethod("manual");
  }, [binary, hasLinux]);

  useEffect(() => {
    if (!open || loadingResume) return;
    if (scroll.current) scroll.current.scrollTop = 0;
    const heading = dialog.current?.querySelector<HTMLElement>(".onboarding-title, .onboarding-name-form h3")
      || dialog.current?.querySelector<HTMLElement>("#onboarding-title");
    heading?.setAttribute("tabindex", "-1");
    heading?.focus({ preventScroll: true });
  }, [open, step, naming, loadingResume]);

  function goToStep(next: number) {
    setError(""); setNotice(""); setStep(next);
  }

  useEffect(() => {
    if (!open) return;
    let active = true;
    setError(""); setFieldErrors({}); setNotice(""); setNaming(false); setShowToken(false);
    if (!binary) void api<Catalogue>("/agent-download").then((b) => { if (active) setBinary(b); }).catch((e) => { if (active) setError(e instanceof Error ? e.message : "操作未完成，请重试。"); });
    if (siteID) {
      operation.current++;
      setBusy(false); setLoadingResume(true);
      const setupRequest = api<AgentSetup>(`/sites/${siteID}/agent-setup`);
      const agentsRequest = addAgent ? Promise.resolve([] as EnrolledAgent[]) : api<EnrolledAgent[]>(`/sites/${siteID}/agents`);
      void Promise.all([setupRequest, agentsRequest]).then(([nextSetup, rows]) => {
        if (!active) return;
        setSetup(nextSetup); setChecks([]); setAppErrors({});
        if (addAgent) {
          setDraft(null); setTarget(""); setCIDRs(""); setAppAddresses({}); setConfirmed(false); setProbe(null); setStep(1); requestID.current = null;
          return;
        }
        const found = rows.find((a) => a.id === agentID);
        if (!found?.enrollment) { setError("该站点没有可恢复的接入记录。可以在 Agent 实例页管理已有设备。"); return; }
        if (draftID.current !== found.id) {
          restorePreferences(found.id);
          setTarget(found.enrollment.url || "");
          setCIDRs(found.enrollment.allow.map((r) => r.cidr).join(", "));
          setAppAddresses(Object.fromEntries(nextSetup.services.map((app) => {
            const host = targetInfo(app.url)?.host;
            return [app.id, found.enrollment!.allow.filter((rule) => rule.host === host).map((rule) => rule.cidr).join(", ")];
          })));
          setConfirmed(true); setProbe(null);
          setStep(found.enrollment.completed ? 4 : found.online ? 3 : 2);
        }
        setDraft({ agent: found, service: nextSetup.services.find((s) => s.id === found.enrollment?.serviceID) || null, token: tokens.current.get(found.id) || "" });
      }).catch((e) => { if (active) setError(e instanceof Error ? e.message : "操作未完成，请重试。"); }).finally(() => { if (active) setLoadingResume(false); });
    } else if (draft) {
      operation.current++;
      setDraft(null); setSetup(null); setTarget(""); setCIDRs(""); setConfirmed(false); setProbe(null); setStep(1); setBusy(false); requestID.current = null;
    }
    return () => { active = false; };
    // Reopening keeps the active draft. Catalog refreshes must not reset inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, siteID, agentID, addAgent]);

  useEffect(() => {
    if (!open || !agent) return;
    let active = true, pending = false;
    const id = agent.id, site = agent.siteID;
    const load = async () => {
      if (pending) return;
      pending = true;
      const revision = mutation.current;
      try {
        const rows = await api<EnrolledAgent[]>(`/sites/${site}/agents`);
        const fresh = rows.find((a) => a.id === id);
        if (!active || revision !== mutation.current) return;
        if (!fresh) { setError("设备记录已被删除，请重新接入。"); return; }
        setDraft((d) => d?.agent.id === id ? { ...d, agent: { ...fresh, enrollment: d.agent.enrollment } } : d);
      } catch (e) { if (active) setError(e instanceof Error ? e.message : "操作未完成，请重试。"); }
      finally { pending = false; }
    };
    void load();
    const timer = setInterval(() => void load(), 3000);
    return () => { active = false; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, agent?.id, agent?.siteID]);

  async function changed() {
    try { await onChanged(); } catch { setNotice("接入记录已保存，列表暂未刷新。可以稍后重试刷新。"); }
  }
  async function copy(content: string) {
    try { await navigator.clipboard.writeText(content); setNotice("已复制"); }
    catch { setError("浏览器限制了剪贴板，请选择下方文本后复制。"); }
  }
  async function saveConfiguration(event: FormEvent) {
    event.preventDefault();
    setError("");
    const applicationErrors: Record<string, Message> = {};
    if (existingSite) for (const app of setupApps) {
      const target = targetInfo(app.url);
      if (target && !target.ip && target.host !== "localhost") applicationErrors[app.id] = addressInputError((appAddresses[app.id] || "").split(/[,，\n]/).map((s) => s.trim()).filter(Boolean));
    }
    setAppErrors(applicationErrors);
    const errors = {
      target: !existingSite && target && !info ? "请输入有效的 HTTP / HTTPS 地址，不包含账号密码、查询参数或片段。" : "",
      scope: (existingSite ? setupApps.length === 0 : needsAddresses) ? addressInputError(addresses) : "",
      confirmation: confirmed ? "" : "请确认下方列出的应用地址和访问范围，再继续。",
    };
    setFieldErrors(errors);
    if (Object.values(applicationErrors).some(Boolean)) {
      document.getElementById(`agent-app-${Object.keys(applicationErrors).find((id) => applicationErrors[id])}`)?.focus();
      return;
    }
    if (errors.target || errors.scope || errors.confirmation) {
      const input = errors.target ? targetInput : errors.scope ? addressInput : confirmationInput;
      input.current?.focus({ preventScroll: true });
      input.current?.closest("label")?.scrollIntoView({ block: "start" });
      return;
    }
    const seq = ++operation.current;
    mutation.current++;
    setBusy(true); setError("");
    try {
      const body = { organizationID, requestID: requestID.current ||= crypto.randomUUID(), url: existingSite ? "" : target.trim(), cidrs: addresses, ...(existingSite ? { applications: setupApps.map((app) => ({ serviceID: app.id, cidrs: (appAddresses[app.id] || "").split(/[,，\n]/).map((s) => s.trim()).filter(Boolean) })) } : {}) };
      if (draft) {
        const result = await api<{ agent: EnrolledAgent; service: Application | null }>(`/sites/${draft.agent.siteID}/agents/${draft.agent.id}/enrollment`, "PUT", body);
        mutation.current++;
        rememberPreferences(result.agent.id);
        if (seq !== operation.current) return;
        setDraft((d) => d?.agent.id === result.agent.id ? { ...d, ...result } : d);
        setNotice("配置已更新。请在 Agent 机器上替换配置，再验证应用连接。");
      } else {
        const result = await api<EnrollmentResponse>(existingSite ? `/sites/${siteID}/agents/enroll` : "/sites/enroll", "POST", body);
        mutation.current++;
        if (result.token) tokens.current.set(result.agent.id, result.token);
        rememberPreferences(result.agent.id);
        if (seq !== operation.current) return;
        setDraft({ agent: result.agent, service: result.service, token: result.token || tokens.current.get(result.agent.id) || "" });
        onRegistered(result.agent.siteID, result.agent.id);
      }
      setStep(2); setProbe(null); setChecks([]); setShowToken(false); await changed();
    } catch (e) {
      if (seq === operation.current) {
        if (e instanceof APIError && e.status < 500) setError(e.message);
        else setError(draft ? "配置保存结果暂未确认。请检查网络后重试，或重新打开接入记录确认。" : "创建结果暂未确认。请检查网络后再次点击生成接入配置，将确认同一次请求，不会重复创建记录。");
      }
    }
    finally { if (seq === operation.current) setBusy(false); }
  }
  async function checkConnection() {
    if (!agent) return;
    setBusy(true); setError("");
    try {
      const rows = await api<EnrolledAgent[]>(`/sites/${agent.siteID}/agents`);
      const fresh = rows.find((a) => a.id === agent.id);
      if (draftID.current !== agent.id) return;
      if (!fresh) throw new Error("设备记录已被删除");
      setDraft((d) => d?.agent.id === fresh.id ? { ...d, agent: fresh } : d);
      setNotice(fresh.online ? "设备已连接，可以继续验证应用。" : "尚未检测到设备。请查看 Agent 终端，检查控制面地址、凭据、TLS 和 WebSocket 出站连接。");
      await changed();
    } catch (e) { if (draftID.current === agent.id) setError(e instanceof Error ? e.message : "操作未完成，请重试。"); }
    finally { if (draftID.current === agent.id) setBusy(false); }
  }
  async function rotateCredential() {
    if (!agent || !window.confirm(t("重新生成凭据会中断这台设备的现有连接，其他设备不受影响。继续？"))) return;
    setBusy(true); setError("");
    mutation.current++;
    try {
      const result = await api<{ agent: EnrolledAgent; token: string }>(`/sites/${agent.siteID}/agents/${agent.id}/rotate`, "POST");
      mutation.current++;
      tokens.current.set(result.agent.id, result.token);
      if (draftID.current !== agent.id) return;
      setDraft((d) => d?.agent.id === result.agent.id ? { ...d, ...result } : d);
      setShowToken(true); setNotice("新凭据仅在本页面可见。请更新设备上的凭据并重启 Agent。"); await changed();
    } catch (e) { if (draftID.current === agent.id) setError(e instanceof Error ? e.message : "操作未完成，请重试。"); }
    finally { if (draftID.current === agent.id) setBusy(false); }
  }
  async function probeApplication() {
    if (!currentService || !agent) return;
    setBusy(true); setError("");
    try {
      const result = await api<Probe>(`/services/${currentService.id}/probe`, "POST");
      if (draftID.current !== agent?.id) return;
      setProbe(result); await changed();
    }
    catch (e) { if (draftID.current === agent.id) setError(e instanceof Error ? e.message : "操作未完成，请重试。"); }
    finally { if (draftID.current === agent.id) setBusy(false); }
  }
  async function verifyExistingAgent() {
    if (!agent) return;
    const id = agent.id;
    setBusy(true); setError(""); setChecks([]);
    try {
      const result = await api<{ agent: EnrolledAgent; checks: AgentCheck[]; activated: boolean }>(`/sites/${agent.siteID}/agents/${id}/verify`, "POST");
      if (draftID.current !== id) return;
      setChecks(result.checks);
      setDraft((d) => d?.agent.id === id ? { ...d, agent: result.agent } : d);
      if (result.activated) setStep(4);
      await changed();
    } catch (e) {
      if (draftID.current === id) {
        setError(e instanceof Error ? e.message : "操作未完成，请重试。");
        void api<AgentSetup>(`/sites/${agent.siteID}/agent-setup`).then(setSetup).catch(() => {});
      }
    } finally { if (draftID.current === id) setBusy(false); }
  }
  async function complete() {
    if (!agent) return;
    setBusy(true); setError("");
    mutation.current++;
    try {
      const fresh = await api<EnrolledAgent>(`/sites/${agent.siteID}/agents/${agent.id}`, "PATCH", { enrollmentComplete: true });
      mutation.current++;
      if (draftID.current !== agent.id) return;
      setDraft((d) => d?.agent.id === fresh.id ? { ...d, agent: fresh } : d); setStep(4); await changed();
    } catch (e) { if (draftID.current === agent.id) setError(e instanceof Error ? e.message : "操作未完成，请重试。"); }
    finally { if (draftID.current === agent.id) setBusy(false); }
  }
  function editNames() {
    if (!agent) return;
    setNames({ device: agent.automaticName ? "" : agent.name, site: sites.find((s) => s.id === agent.siteID)?.name || "", application: currentService?.name || "" });
    setMoreNames(false); setNaming(true); setError("");
  }
  async function saveNames(event: FormEvent) {
    event.preventDefault(); if (!agent) return;
    setBusy(true); setError("");
    mutation.current++;
    try {
      const fresh = await api<EnrolledAgent>(`/sites/${agent.siteID}/agents/${agent.id}`, "PATCH", { name: names.device, ...(moreNames && !existingSite ? { siteName: names.site, ...(currentService && canManageApps ? { serviceName: names.application } : {}) } : {}) });
      mutation.current++;
      if (draftID.current !== agent.id) return;
      setDraft((d) => d?.agent.id === fresh.id ? { ...d, agent: fresh, service: d.service && moreNames && names.application.trim() ? { ...d.service, name: names.application.trim() } : d.service } : d);
      setNaming(false); setNotice("名称已更新，现有连接保持不变。"); await changed();
    } catch (e) { if (draftID.current === agent.id) setError(e instanceof Error ? e.message : "操作未完成，请重试。"); }
    finally { if (draftID.current === agent.id) setBusy(false); }
  }

  const windows = activePlatform.startsWith("windows");
  const readToken = windows ? '$secret = Read-Host "Enter Agent token" -AsSecureString\n$env:TUNNEL_AGENT_TOKEN = [System.Net.NetworkCredential]::new("", $secret).Password' : 'read -rs TUNNEL_AGENT_TOKEN\nexport TUNNEL_AGENT_TOKEN';
  const command = method === "docker" ? `${readToken}\ndocker compose up -d --build` : windows ? `${readToken}\n.\\tunnel.exe agent --config agent.local.json --watch-config` : `${readToken}\nchmod +x ./tunnel\n./tunnel agent --config agent.local.json --watch-config`;
  function downloadConfig() { if (configuration) { download("agent.local.json", JSON.stringify(configuration, null, 2), "application/json"); setNotice("已下载配置，不包含令牌。请放到 Agent 所在机器上使用。"); } }
  function dockerFiles() {
    download("Dockerfile", 'FROM debian:bookworm-slim\nRUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*\nCOPY tunnel /usr/local/bin/tunnel\nRUN chmod 0755 /usr/local/bin/tunnel\nUSER 65532:65532\nENTRYPOINT ["tunnel","agent","--config","/etc/tunnel/agent.local.json","--watch-config"]\n');
    setNotice("已下载 Dockerfile，请同时下载 compose.yaml 与 Agent 配置。");
  }
  function composeFile() { download("compose.yaml", `services:\n  agent:\n    build: .\n    platform: linux/${activePlatform.split("_")[1]}\n    environment:\n      TUNNEL_AGENT_TOKEN: \${TUNNEL_AGENT_TOKEN:?Set TUNNEL_AGENT_TOKEN first}\n    volumes:\n      - ./agent.local.json:/etc/tunnel/agent.local.json:ro\n    restart: unless-stopped\n`); }
  function serviceFiles() { download("tunnel-agent.service", '[Unit]\nDescription=Tunnel Agent\nAfter=network-online.target\nWants=network-online.target\n[Service]\nUser=tunnel-agent\nExecStart=/opt/tunnel/tunnel agent --config /etc/tunnel/agent.local.json --watch-config\nEnvironmentFile=/etc/tunnel/agent.env\nRestart=on-failure\nKillMode=control-group\nNoNewPrivileges=true\n[Install]\nWantedBy=multi-user.target\n'); }

  return <dialog ref={dialog} className="modal onboarding-modal" aria-labelledby="onboarding-title" onCancel={(e) => { e.preventDefault(); onClose(); }}>
    <header className="onboarding-header"><div><h2 id="onboarding-title">{naming ? t("修改显示名称") : existingSite ? t("添加 Agent") : t("连接内网应用")}</h2><p>{naming ? t("仅改变控制台显示，不改变机器主机名和现有连接。") : t("填写地址，部署 Agent，然后验证访问。")}</p></div><div className="modal-header-actions"><LanguageSwitcher /><button type="button" className="icon-button" aria-label={t("关闭并保留接入进度")} onClick={onClose}>×</button></div></header>
    <div ref={scroll} className="onboarding-scroll">
      {!naming && <ol className="onboarding-steps" aria-label={t("接入进度")}>{[existingSite ? t("确认访问范围") : t("填写地址"), t("部署 Agent"), existingSite ? t("验证并启用") : t("验证应用"), t("完成接入")].map((text, i) => <li key={text} className={step === i + 1 ? "active" : step > i + 1 ? "done" : ""} aria-current={step === i + 1 ? "step" : undefined}><span>{step > i + 1 ? "✓" : i + 1}</span>{text}</li>)}</ol>}
      {loadingResume ? <p className="onboarding-note">{t("正在读取接入记录…")}</p> : naming ? <form id="onboarding-names" onSubmit={saveNames} className="onboarding-name-form form-stack">
        <p className="onboarding-note">{t("已识别主机名：{hostname}。设备名称留空时自动使用主机名。", { hostname: agent?.hostname || t("未上报") })}</p>
        <label className="field"><span>{t("设备名称 ")}<small>{t("可选")}</small></span><input name="deviceName" value={names.device} maxLength={100} placeholder={agent?.hostname || t("连接后自动识别")} onChange={(e) => setNames((n) => ({ ...n, device: e.target.value }))} /><small>{t("修改显示名称不会修改机器本身的主机名。")}</small></label>
        <button type="button" className="text-button" onClick={() => setNames((n) => ({ ...n, device: "" }))}>{t("恢复使用主机名")}</button>
        {!existingSite && <details className="onboarding-details" open={moreNames} onToggle={(e) => setMoreNames(e.currentTarget.open)}><summary>{t("应用与站点名称（可选）")}</summary><div className="form-stack"><label className="field"><span>{t("站点名称")}</span><input name="siteName" value={names.site} maxLength={100} onChange={(e) => setNames((n) => ({ ...n, site: e.target.value }))} /></label>{currentService && canManageApps && <label className="field"><span>{t("应用名称")}</span><input name="applicationName" value={names.application} maxLength={100} onChange={(e) => setNames((n) => ({ ...n, application: e.target.value }))} /></label>}</div></details>}
      </form> : <>
        {step < 4 ? <div className="onboarding-grid"><section>
          {step === 1 && <form id="onboarding-config" className="form-stack" onSubmit={saveConfiguration} noValidate>
            {existingSite ? <>
            <header className="section-header"><h3 className="onboarding-title">{t("为已有站点添加 Agent")}</h3>
            <p className="onboarding-description">{t("确认这台设备能访问站点内的全部应用。不会创建新站点或修改已有应用。")}</p></header>
            <div className="onboarding-scope"><span>{t("所属站点")}</span><strong>{setup?.site.name}</strong></div>
            <div className="form-stack">{setupApps.map((app) => {
              const target = targetInfo(app.url);
              const needsIP = target && !target.ip && target.host !== "localhost";
              return <fieldset className="form-fieldset" key={app.id}><legend>{app.name}</legend><div className="form-stack"><code>{app.url}</code>{needsIP ? <><label className="field"><span>{t("{application} 的服务器 IP", { application: app.name })}</span><input id={`agent-app-${app.id}`} aria-invalid={!!appErrors[app.id]} value={appAddresses[app.id] || ""} placeholder="10.20.1.15" onChange={(e) => { setAppAddresses((values) => ({ ...values, [app.id]: e.target.value })); setConfirmed(false); setAppErrors((values) => ({ ...values, [app.id]: "" })); }} /><small>{t("请在新 Agent 所在机器查询域名，填写应用服务器的 IP，多个地址用逗号分隔。")}</small>{appErrors[app.id] && <span className="form-error" role="alert">{t(appErrors[app.id])}</span>}</label><details className="onboarding-details"><summary>{t("不知道 IP 地址？")}</summary><div className="section-stack"><p>{t("在准备运行 Agent 的内网机器上打开终端，执行下面的查询。控制台无法代替这台机器解析内网域名。")}</p><pre>{lookupCommand(target.host)}</pre></div></details></> : <p className="onboarding-note">{t("按目标 IP 和端口生成访问规则。")}</p>}{target?.host === "localhost" && <p className="onboarding-note">{t("localhost 指向每台 Agent 自己。请确认各设备访问的是同一个应用。")}</p>}</div></fieldset>;
            })}</div>
            {setupApps.length === 0 && <label className="field"><span>{t("允许访问的 IP 地址或网段")}</span><input ref={addressInput} name="cidrs" value={cidrs} placeholder="10.20.1.15" onChange={(e) => { setCIDRs(e.target.value); setConfirmed(false); }} /><small>{t("站点尚无应用。先确认设备允许访问的范围，之后添加应用仍需符合本地 ACL。")}</small><span className="form-error" role={fieldErrors.scope ? "alert" : undefined}>{t(fieldErrors.scope)}</span></label>}
            </> : <>
            <header className="section-header"><h3 className="onboarding-title">{t("你想访问哪个内网应用？")}</h3><p className="onboarding-description">{t("填写从内网机器可以访问的地址，我们会准备对应的连接配置。")}</p></header>
            {canManageApps ? <label className="field"><span>{t("内网应用地址 ")}<small>{t("也可稍后添加")}</small></span>
              <input ref={targetInput} name="target" type="url" value={target} placeholder="http://10.20.1.15:8080"
                aria-invalid={!!fieldErrors.target} aria-describedby="onboarding-target-help onboarding-target-error"
                onChange={(e) => { setTarget(e.target.value); setConfirmed(false); setFieldErrors({}); }} />
              <small id="onboarding-target-help">{t("填写平时在内网打开应用的完整地址，例如 http://10.20.1.15:8080 或 https://grafana.internal。")}</small>
              <span id="onboarding-target-error" className="onboarding-field-error" role={fieldErrors.target ? "alert" : undefined}>{t(fieldErrors.target)}</span>
            </label> : <p className="onboarding-note">{t("当前账号可以接入设备。应用由具有应用管理权限的成员添加。")}</p>}
            </>}
            <div className="section-header"><span className="onboarding-label">{t("Agent 部署方式")}</span><div className="onboarding-methods">{[["linux", t("Linux 主机"), t("适合长期运行")], ["docker", t("Docker 容器"), t("已有容器环境")], ["manual", t("手动运行"), t("自行启动程序")]].map(([value, text, hint]) => <button type="button" aria-pressed={method === value} key={value} disabled={!binary || value !== "manual" && !hasLinux} onClick={() => { setMethod(value); setPlatform("auto"); }}><strong>{text}</strong><small>{hint}</small></button>)}</div></div>
            <p className="onboarding-platform-note" role="status">{binary ? t("可下载平台：{platforms}。请按运行 Agent 的机器选择系统和架构。", { platforms: artifacts.map((artifact) => `${artifact.os.replace("darwin", "macOS")} · ${artifact.arch}`).join("、") }) : t("正在确认可下载的 Agent 平台…")}</p>
            {!existingSite && needsAddresses && <div className="onboarding-addresses">
              <label className="field"><span>{info ? t("应用服务器 IP 地址") : t("允许访问的 IP 地址或网段")}</span>
                <input ref={addressInput} name="cidrs" value={cidrs} placeholder={t("例如 10.20.1.15")}
                  aria-label={info ? t("应用服务器 IP 地址") : t("允许访问的 IP 地址或网段")}
                  aria-invalid={!!fieldErrors.scope} aria-describedby="onboarding-address-help onboarding-address-error"
                  onChange={(e) => { setCIDRs(e.target.value); setConfirmed(false); setFieldErrors((errors) => ({ ...errors, scope: "" })); }} />
                <small id="onboarding-address-help">{info ? t("填写 {value1} 在内网对应的 IP，不是公网控制台的 IP。只允许该域名的 {value2} 端口。", { value1: info.host, value2: String(info.port) }) : t("填写这台 Agent 需要连接的应用服务器 IP。也可以先填写上方应用地址。")}</small>
                <span id="onboarding-address-error" className="onboarding-field-error" role={fieldErrors.scope ? "alert" : undefined}>{t(fieldErrors.scope)}</span>
              </label>
              {info && <details className="onboarding-details onboarding-lookup"><summary>{t("不知道 IP 地址？")}</summary><div className="form-stack">
                <p>{t("在准备运行 Agent 的内网机器上打开终端，执行下面的查询。控制台无法代替这台机器解析内网域名。")}</p>
                <pre className="onboarding-command"><code>{lookup}</code></pre>
                <button type="button" className="text-button" onClick={() => void copy(lookup)}>{t("复制查询命令")}</button>
                <p>{t("找到结果中名称为 {hostname} 的记录，把它下面的 Address 填到上方；不要复制 DNS 服务器的地址。也可以向应用管理员获取服务器 IP。", { hostname: info.host })}</p>
              </div></details>}
              <details className="onboarding-details onboarding-lookup"><summary>{t("多台服务器或高级网段设置")}</summary><div className="form-stack"><p>{t("多个 IP 用逗号分隔，最多 16 个。应用部署在整个网段时，也可填写 10.20.1.0/24；单台服务器只填 IP 即可。IP 变化后需要更新 Agent 配置。")}</p></div></details>
            </div>}
            {!existingSite && <div className="onboarding-scope"><span>{t("本次允许访问")}<small>{t("按确认的地址和端口生成规则")}</small></span><code>{info?.ip ? t("{value1}/{value2} · 端口 {value3}", { value1: info.host, value2: String(info.host.includes(":") ? 128 : 32), value3: String(info.port) }) : info?.host === "localhost" ? t("127.0.0.1/32、::1/128 · 端口 {value1}", { value1: String(info.port) }) : t("{value1} · 端口 {value2}", { value1: cidrs || t("待填写服务器 IP"), value2: String(info?.port || "80, 443") })}</code></div>}
            <label className="onboarding-confirm"><input ref={confirmationInput} type="checkbox" name="confirmScope" checked={confirmed} aria-invalid={!!fieldErrors.confirmation} aria-describedby="onboarding-confirm-error" onChange={(e) => { setConfirmed(e.target.checked); setFieldErrors((errors) => ({ ...errors, confirmation: "" })); }} />{t("我确认 Agent 可以访问上述目标，并允许这个范围。")}</label>
            <span id="onboarding-confirm-error" className="onboarding-field-error" role={fieldErrors.confirmation ? "alert" : undefined}>{t(fieldErrors.confirmation)}</span>
          </form>}
          {step === 2 && <>
            <h3 className="onboarding-title">{t("在内网机器上启动 Agent")}</h3><p className="onboarding-description">{t("配置已按目标地址生成，不需要手写 JSON。设备名称会在连接后自动识别。")}</p>
            <label className="field"><span>{t("运行平台")}</span><select aria-label={t("运行平台")} value={activePlatform} onChange={(e) => { const value = e.target.value; const nextMethod = !value.startsWith("linux_") ? "manual" : method; setMethod(nextMethod); setPlatform(value); if (agent) rememberPreferences(agent.id, nextMethod, value); }}>{platforms.map((p) => <option key={p} value={p} disabled={!available.some((artifact) => `${artifact.os}_${artifact.arch}` === p)}>{p.replace("darwin", "macOS").replace("_", " · ")}{!artifacts.some((artifact) => `${artifact.os}_${artifact.arch}` === p) ? t("（暂未提供下载）") : method === "docker" && !p.startsWith("linux_") ? t("（Docker 使用 Linux）") : ""}</option>)}</select><small>{t("Apple 芯片选 macOS arm64，Intel Mac 选 macOS amd64；其他机器按系统架构选择 amd64 或 arm64。")}</small></label>
            <div className="onboarding-install"><span>1</span><div className="section-stack"><header className="section-header"><h4>{t("准备程序与配置")}</h4><p>{t("当前控制面提供 {value1} 的同构建程序。", { value1: selected ? `${selected.os.replace("darwin", "macOS")} · ${selected.arch}` : t("加载中") })}</p></header><div className="onboarding-buttons">{compatible ? <a className="primary" href={selected!.url} download={selected!.filename}>{t("下载 Agent")}</a> : <span className="onboarding-note">{t("该平台请使用与当前控制面同提交的构建；当前构建版本：{value1}。", { value1: binary?.version || t("加载中") })}</span>}<button className="secondary" type="button" onClick={downloadConfig}>{t("下载配置")}</button></div>{binary && compatible && <details className="onboarding-details"><summary>{t("查看二进制校验值")}</summary><div className="form-stack"><code>{selected?.sha256}</code><p>SHA-256 · {selected?.version}</p></div></details>}{method === "docker" && <><p className="onboarding-note">{t("需要 Linux 二进制。容器中的 localhost 指向容器自身，请使用目标实际可达的地址。")}</p><div className="onboarding-buttons"><button type="button" className="secondary" onClick={dockerFiles}>{t("下载 Dockerfile")}</button><button type="button" className="secondary" onClick={composeFile}>{t("下载 compose.yaml")}</button></div></>}</div></div>
            <div className="onboarding-install"><span>2</span><div className="section-stack"><header className="section-header"><h4>{t("设置设备连接凭据")}</h4><p>{t("通过终端安全输入，凭据不会写入命令参数或 JSON 配置。")}</p></header>{draft?.token ? <><button type="button" className="text-button" onClick={() => setShowToken(!showToken)}>{showToken ? t("隐藏连接凭据") : t("显示本次连接凭据")}</button>{showToken && <div className="onboarding-secret"><code data-testid="agent-token">{draft.token}</code><button type="button" className="secondary" onClick={() => void copy(draft.token)}>{t("复制设备令牌")}</button></div>}</> : <p className="onboarding-note">{t("凭据不能重新读取。已保存时可继续使用；未保存时需要重新生成本设备凭据。")}</p>}<p className="tiny muted">{t("凭据只在创建或重置时返回，请保存到受保护的服务环境中。")}</p><button type="button" className="text-button" disabled={busy} onClick={() => void rotateCredential()}>{t("重新生成本设备凭据")}</button></div></div>
            <div className="onboarding-install"><span>3</span><div className="section-stack"><header className="section-header"><h4>{method === "docker" ? t("启动容器") : t("执行启动命令")}</h4><p>{windows ? t("在 PowerShell 中运行。") : t("在 Bash 中运行，粘贴令牌后回车。")}</p></header><pre>{command}</pre><button type="button" className="secondary" onClick={() => void copy(command)}>{t("复制启动命令")}</button></div></div>
            {method === "linux" && activePlatform.startsWith("linux") && <details className="onboarding-details" open={serviceMode} onToggle={(e) => setServiceMode(e.currentTarget.open)}><summary>{t("安装为系统服务（可选）")}</summary><div className="form-stack"><p>{t("验证连接后，将程序放到 /opt/tunnel/tunnel，配置放到 /etc/tunnel/agent.local.json。")}</p><button type="button" className="secondary" onClick={serviceFiles}>{t("下载 systemd 服务")}</button><pre>{'sudo useradd --system --no-create-home tunnel-agent\nsudo install -d -m 0755 /opt/tunnel /etc/tunnel\nsudo install -m 0755 tunnel /opt/tunnel/tunnel\nsudo install -m 0644 agent.local.json /etc/tunnel/agent.local.json\nsudo install -m 0644 tunnel-agent.service /etc/systemd/system/tunnel-agent.service'}</pre><p>{t("在服务机器的 Bash 中安全创建仅 root 可读的凭据文件；安装前确认没有正在运行的同实例进程。")}</p><pre>{'sudo bash -c \'set -e; umask 077; read -rs -p "Agent token: " token; install -m 0600 /dev/null /etc/tunnel/agent.env; printf "TUNNEL_AGENT_TOKEN=%s\\n" "$token" > /etc/tunnel/agent.env\'\nsudo systemctl daemon-reload\nsudo systemctl enable --now tunnel-agent'}</pre></div></details>}
            <div className={`onboarding-connection ${agent?.online ? "online" : ""}`} role="status"><strong>{agent?.online ? t("{value1} 已连接", { value1: agent.name }) : agent?.disabled ? t("设备已禁用，请先在 Agent 实例页启用") : t("等待内网设备连接")}</strong><p>{agent?.online ? agent.hostname ? t("已识别主机名：{value1}", { value1: agent.hostname }) : t("设备尚未上报主机名，可升级 Agent 或稍后修改显示名称。") : t("启动后会自动检测连接。若一直未上线，请查看终端的认证、TLS 或 WebSocket 错误。")}</p></div>
          </>}
          {step === 3 && existingSite ? <div className="section-stack"><h3 className="onboarding-title">{t("验证这台 Agent 并启用转发")}</h3><p>{t("检查固定经过当前设备。全部应用可达后才会参与业务转发，已有 Agent 不受影响。")}</p><div className="onboarding-connection" role="status"><strong>{agent?.online ? t("已连接，待验证") : t("等待内网设备连接")}</strong><p>{agent?.hostname || agent?.name}</p></div>{setupApps.length === 0 && <p>{t("站点尚无应用，将确认当前设备在线后启用。")}</p>}{checks.map((check) => <section key={check.serviceID} className={check.reachable ? "onboarding-connection online" : "onboarding-failure"}><h4>{setupApps.find((app) => app.id === check.serviceID)?.name || check.target}</h4><code>{check.target}</code><p>{check.reachable ? t("HTTP 可达 · HTTP {value1}{value2}", { value1: check.status, value2: check.healthy === false ? t("，业务健康仍需检查") : "" }) : check.hint || check.message || t("应用连接尚未成功")}</p><small>{t("验证实例：{id}", { id: check.agentInstanceID })}</small></section>)}{checks.some((check) => !check.reachable) && <p className="form-error" role="alert">{t("设备尚未参与转发。请修复本地配置或网络后重新验证。")}</p>}<div className="button-group"><button type="button" className="secondary" disabled={busy} onClick={() => { goToStep(1); setConfirmed(false); }}>{t("修改接入配置")}</button><button type="button" className="secondary" onClick={downloadConfig}>{t("下载配置")}</button></div></div> : null}
          {step === 3 && !existingSite && <>
            <div className={`onboarding-connection ${agent?.online ? "online" : ""}`}><strong>{agent?.online ? t("Agent 已连接") : t("Agent 当前离线")}</strong><p>{agent?.name} {agent?.hostname && t("· 主机名 {value1}", { value1: agent.hostname })}</p></div>
            <h3 className="onboarding-title">{t("再确认应用可以打开")}</h3><p className="onboarding-description">{t("通过实际 Agent 检查目标，不将隧道在线当作应用可达。")}</p>
            {currentService ? <><div className="onboarding-target"><strong>{currentService.name}</strong><code>{currentService.url}</code><button type="button" className="text-button" disabled={busy} onClick={() => { goToStep(1); setConfirmed(false); }}>{t("修改目标")}</button></div><button className="primary" type="button" disabled={busy || !agent?.online} onClick={() => void probeApplication()}>{busy ? t("检测中…") : probe?.reachable ? t("重新检测") : t("检测应用连接")}</button>
            {probe?.reachable && <p className="onboarding-note" role="status">{t("HTTP 可达 · HTTP {value1}{value2}", { value1: probe.status, value2: probe.healthy === false ? t("，业务健康仍需检查") : "" })}</p>}
            {probe && !probe.reachable && <section className="onboarding-failure"><h4>{probe.code === "acl_denied" ? t("目标未被设备的本地白名单允许") : t("应用连接尚未成功")}</h4><p>{t("目标：{value1}", { value1: currentService.url })}</p><p>{probe.hint || t("请在 Agent 所在机器上检查目标地址、DNS、网络和服务状态。")}</p>{probe.code === "acl_denied" && <><ol><li>{t("下载下方配置，确认目标 IP / 网段、主机名和端口。")}</li><li>{t("在 Agent 机器上替换 agent.local.json。使用本页命令启动时约 2 秒后重载，否则重启 Agent；旧连接会关闭。")}</li><li>{t("回到这里重新检测，不需要重建站点或应用。")}</li></ol><button type="button" className="secondary" onClick={downloadConfig}>{t("下载修正配置")}</button></>}<details className="onboarding-details"><summary>{t("诊断详情")}</summary><div className="form-stack"><pre>{JSON.stringify(probe, null, 2)}</pre><button className="secondary" type="button" onClick={() => void copy(JSON.stringify(probe, null, 2))}>{t("复制诊断信息")}</button></div></details><button type="button" className="primary" disabled={busy || !agent?.online} onClick={() => void probeApplication()}>{t("重新检测连接")}</button></section>}</> : <p className="onboarding-note">{t("设备已接入。可以稍后由应用管理员添加应用并验证。")}</p>}
          </>}
        </section><aside className="onboarding-summary"><h4>{t("这次接入")}</h4><dl><dt>{existingSite ? t("所属站点") : t("应用地址")}</dt><dd>{existingSite ? setup?.site.name : target || t("稍后添加应用")}</dd><dt>{t("部署方式")}</dt><dd>{{ linux: t("Linux 主机"), docker: t("Docker 容器"), manual: t("手动运行") }[method]}</dd><dt>{t("接入设备")}</dt><dd>{agent?.hostname ? agent.name : t("连接后自动识别")}</dd></dl><p>{t("设备默认使用主机名，之后可以修改名称。")}</p><small>{t("本地 ACL 始终决定允许访问的范围。修改控制台目标不会自动扩大设备授权。")}</small></aside></div> : <section className="onboarding-success"><span className="onboarding-success-mark">✓</span><h3>{existingSite ? t("Agent 已加入站点") : probe?.reachable ? t("你的内网应用，已经连接") : t("设备接入已完成")}</h3><p>{existingSite ? t("设备已通过验证，开始参与此站点的连接转发。") : probe?.reachable ? t("设备已连接，应用已验证。现在就可以访问。") : t("可以稍后继续验证应用。")}</p><div className="onboarding-result"><div><span>{t("接入设备")}<small>{agent?.name}</small></span><strong>{agent?.online ? t("已连接") : t("当前离线")}</strong></div><div><span>{existingSite ? t("所属站点") : t("应用地址")}<small>{existingSite ? setup?.site.name : currentService?.url || t("稍后添加")}</small></span><strong>{existingSite ? t("已验证") : probe?.reachable ? `HTTP ${probe.status}` : t("尚未验证")}</strong></div></div><div className="onboarding-buttons"><button className="text-button" type="button" onClick={editNames}>{t("修改名称（可选）")}</button>{currentService && (currentService.accessible === true || canAccessNewApps) && <button className="primary" type="button" disabled={!agent?.online} onClick={() => onLaunch(currentService)}>{t("打开应用")}</button>}<button className="secondary" type="button" onClick={onClose}>{existingSite ? t("返回 Agent 实例") : t("返回站点")}</button>{currentService && !probe?.reachable && <button className="text-button" type="button" onClick={() => goToStep(3)}>{t("继续验证应用")}</button>}</div>{currentService && currentService.accessible !== true && !canAccessNewApps && <p className="onboarding-note">{t("应用访问权限仍需由管理员分配。")}</p>}<p className="onboarding-note">{method === "linux" ? t("前台运行时，关闭终端会停止 Agent。可在部署说明中配置开机启动。") : t("请保持 Agent 进程或容器持续运行。")}</p></section>}
      </>}
      {error && <p className="form-error" role="alert">{t(error)}</p>}
      {notice && <p className="onboarding-notice" role="status">{t(notice)}</p>}
    </div>
    <footer className="onboarding-footer"><small>{naming ? t("修改名称不会断开连接") : t("关闭后可以继续接入")}</small><div key={naming ? "names" : loadingResume ? "loading" : `step-${step}`}>{naming ? <><button className="secondary" type="button" disabled={busy} onClick={() => setNaming(false)}>{t("取消")}</button><button className="primary" type="submit" form="onboarding-names" disabled={busy}>{t("保存名称")}</button></> : loadingResume ? null : step === 1 ? <button className="primary" type="submit" form="onboarding-config" disabled={busy || !binary}>{busy ? t("准备中…") : t("生成接入配置 →")}</button> : step === 2 ? <><button className="secondary" type="button" disabled={busy} onClick={() => goToStep(1)}>{t("上一步")}</button><button className="primary" type="button" disabled={busy} onClick={() => agent?.online ? goToStep(3) : void checkConnection()}>{agent?.online ? t("下一步：验证应用") : busy ? t("检查中…") : t("检查 Agent 连接")}</button></> : step === 3 && existingSite ? <><button className="secondary" type="button" disabled={busy} onClick={() => goToStep(2)}>{t("上一步")}</button><button className="primary" type="button" disabled={busy || !agent?.online} onClick={() => void verifyExistingAgent()}>{busy ? t("检测中…") : t("验证并启用 Agent")}</button></> : step === 3 ? <><button className="secondary" type="button" disabled={busy} onClick={() => goToStep(2)}>{t("上一步")}</button>{currentService && !probe?.reachable && <button className="text-button" type="button" disabled={busy || !agent?.online} onClick={() => void complete()}>{t("稍后验证")}</button>}<button className="primary" type="button" disabled={busy || !agent?.online || !!currentService && !probe?.reachable} onClick={() => void complete()}>{t("完成接入")}</button></> : <button className="text-button" type="button" onClick={() => goToStep(2)}>{t("查看部署说明")}</button>}</div></footer>
  </dialog>;
}
