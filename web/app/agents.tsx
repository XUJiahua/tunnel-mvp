"use client";
import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
type Site = { id: string; name: string; legacyDisabled?: boolean };
type Agent = {
  id: string;
  siteID: string;
  name: string;
  hostname?: string;
  disabled: boolean;
  requiresRotation: boolean;
  legacy: boolean;
  online: boolean;
  connectedAt?: string;
  activeChannels: number;
  remoteIP?: string;
  reportedVersion?: string;
  appliedPolicyVersion?: string;
  desiredPolicyVersion: string;
};
export function AgentsPanel({
  sites,
  reload,
}: {
  sites: Site[];
  reload: () => Promise<void>;
}) {
  const [site, setSite] = useState(sites[0]?.id || ""),
    [agents, setAgents] = useState<Agent[]>([]),
    [name, setName] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [credential, setCredential] = useState<{
      instanceID: string;
      siteID: string;
      token: string;
    } | null>(null);
  const [editing, setEditing] = useState<Agent | null>(null),
    [rules, setRules] = useState("[]");
  const [renaming, setRenaming] = useState<Agent | null>(null);
  const [displayName, setDisplayName] = useState("");
  const generation = useRef(0);
  const load = useCallback(async () => {
    const g = ++generation.current;
    if (!site) {
      setAgents([]);
      return;
    }
    try {
      const rows = await api<Agent[]>(`/sites/${site}/agents`);
      if (generation.current === g) setAgents(rows);
    } catch (e) {
      if (generation.current === g) setError(String(e));
    }
  }, [site]);
  useEffect(() => {
    setCredential(null);
    setEditing(null);
    setRenaming(null);
    setError("");
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => {
      clearInterval(timer);
      generation.current++;
    };
  }, [load]);
  async function mutate(fn: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await fn();
      await load();
      await reload();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function create(e: FormEvent) {
    e.preventDefault();
    await mutate(async () => {
      const r = await api<{ agent: Agent; token: string }>(
        `/sites/${site}/agents`,
        "POST",
        { name },
      );
      setCredential({ instanceID: r.agent.id, siteID: site, token: r.token });
      setName("");
    });
  }
  const current = sites.find((s) => s.id === site);
  return (
    <section className="agent-panel section-stack">
      <header className="section-header">
      <h2>Agent 实例</h2>
      <p>
        新连接分配到在线实例。已有连接固定使用原实例，故障后需要客户端重新连接。所有实例应能访问同一组应用。
      </p>
      </header>
      {error && <p role="alert">{error}</p>}
      <label className="field">
        <span>Agent 所属站点</span>
        <select
          value={site}
          onChange={(e) => setSite(e.target.value)}
          disabled={busy}
        >
          {sites.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      {current && (
        <>
          <div className="button-group"><button
            className="secondary"
            disabled={busy}
            onClick={() =>
              void mutate(() =>
                api(`/sites/${site}`, "PATCH", {
                  legacyDisabled: !current.legacyDisabled,
                }),
              )
            }
          >
            {current.legacyDisabled
              ? "启用站点令牌兼容连接"
              : "禁用站点令牌兼容连接"}
          </button></div>
          <form onSubmit={create} className="form-stack form-surface">
            <label className="field">
              <span>实例名称（可选）</span>
              <input
                maxLength={100}
                aria-label="实例名称"
                placeholder="连接后自动使用主机名"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <div className="form-actions"><button className="primary" disabled={busy}>
              登记 Agent
            </button></div>
          </form>
        </>
      )}
      {credential && (
        <div role="status" className="notice section-stack form-surface">
          <strong>
            凭据只显示本次，请保存到 Agent 配置与受保护的环境文件。
          </strong>
          <pre>{JSON.stringify(credential, null, 2)}</pre>
          <p>配置 instanceID、siteID；使用 TUNNEL_AGENT_TOKEN 传入 token。</p>
          <button className="secondary" onClick={() => setCredential(null)}>
            已保存，隐藏凭据
          </button>
        </div>
      )}
      {editing && (
        <form
          className="form-stack form-surface"
          onSubmit={(e) => {
            e.preventDefault();
            void mutate(async () => {
              const allow = JSON.parse(rules);
              await api(`/sites/${site}/agents/${editing.id}/policy`, "PUT", {
                allow,
              });
              setEditing(null);
            });
          }}
        >
          <h3>{editing.name} 的远程收紧策略</h3>
          <p>
            Agent 必须在本地显式启用 remotePolicy。规则与本地 ACL
            取交集，不能扩大本地授权；空数组拒绝所有目标。更新后下次轮询会关闭旧连接。
          </p>
          <label className="field">
            <span>远程允许规则 JSON</span>
            <textarea
              aria-label="远程允许规则 JSON"
              rows={8}
              required
              value={rules}
              onChange={(e) => setRules(e.target.value)}
            />
          </label>
          <div className="form-actions"><button disabled={busy} className="primary">
            保存收紧策略
          </button>
          <button type="button" className="secondary" onClick={() => setEditing(null)}>
            取消策略编辑
          </button></div>
        </form>
      )}
      {renaming && <form className="form-stack form-surface" onSubmit={(e) => {
        e.preventDefault();
        void mutate(async () => {
          await api(`/sites/${site}/agents/${renaming.id}`, "PATCH", { name: displayName });
          setRenaming(null);
        });
      }}>
        <h3>修改设备显示名称</h3>
        <p>主机名：{renaming.hostname || "尚未上报"}。名称留空时恢复自动使用主机名，不影响连接。</p>
        <label className="field"><span>设备名称</span><input value={displayName} maxLength={100} placeholder={renaming.hostname || "连接后自动识别"} onChange={(e) => setDisplayName(e.target.value)} /></label>
        <div className="form-actions"><button className="primary" disabled={busy}>保存名称</button>
        <button type="button" className="secondary" onClick={() => setRenaming(null)}>取消</button></div>
      </form>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>实例</th>
              <th>状态</th>
              <th>连接</th>
              <th>版本 / 来源</th>
              <th>远程策略</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {agents.map((a) => (
              <tr key={a.id}>
                <td>
                  {a.name}
                  <small>{a.id}</small>
                  {a.hostname && <small>主机名：{a.hostname}</small>}
                </td>
                <td>
                  {a.requiresRotation
                    ? "必须轮换凭据"
                    : a.disabled
                      ? "已禁用"
                      : a.online
                        ? "在线"
                        : "离线"}
                </td>
                <td>
                  {a.activeChannels}
                  <small>
                    {a.connectedAt
                      ? new Date(a.connectedAt).toLocaleString()
                      : ""}
                  </small>
                </td>
                <td>
                  {a.reportedVersion || "—"}
                  <small>{a.remoteIP || "—"}</small>
                </td>
                <td>
                  {a.appliedPolicyVersion
                    ? a.appliedPolicyVersion === a.desiredPolicyVersion
                      ? "已同步"
                      : "待应用"
                    : "本地模式 / 未应用"}
                </td>
                <td>
                  <div className="table-actions">
                  {!a.legacy && (
                    <>
                      <button className="secondary" disabled={busy} onClick={() => { setRenaming(a); setDisplayName(a.name); }}>修改名称</button>
                      <button
                        className="secondary"
                        disabled={busy}
                        onClick={() =>
                          void mutate(async () => {
                            const p = await api<{ allow: unknown[] }>(
                              `/sites/${site}/agents/${a.id}/policy`,
                            );
                            setRules(JSON.stringify(p.allow, null, 2));
                            setEditing(a);
                          })
                        }
                      >
                        编辑收紧策略
                      </button>
                      <button
                        className="secondary"
                        disabled={busy || a.requiresRotation}
                        onClick={() =>
                          void mutate(() =>
                            api(`/sites/${site}/agents/${a.id}`, "PATCH", {
                              disabled: !a.disabled,
                            }),
                          )
                        }
                      >
                        {a.disabled ? "启用" : "禁用"}
                      </button>
                      <button
                        className="secondary"
                        disabled={busy}
                        onClick={() =>
                          void mutate(async () => {
                            const r = await api<{
                              agent: Agent;
                              token: string;
                            }>(`/sites/${site}/agents/${a.id}/rotate`, "POST");
                            setCredential({
                              instanceID: a.id,
                              siteID: site,
                              token: r.token,
                            });
                          })
                        }
                      >
                        轮换凭据
                      </button>
                      <button
                        className="secondary"
                        disabled={busy}
                        onClick={() => {
                          if (
                            window.confirm(`删除实例 ${a.name} 并关闭其连接？`)
                          )
                            void mutate(() =>
                              api(`/sites/${site}/agents/${a.id}`, "DELETE"),
                            );
                        }}
                      >
                        删除
                      </button>
                    </>
                  )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
