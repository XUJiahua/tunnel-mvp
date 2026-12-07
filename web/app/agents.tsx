"use client";
import { useI18n, type Message } from "./i18n/provider";
import { useCallback, useEffect, useRef, useState } from "react";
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
  pendingVerification?: boolean;
  enrollment?: { completed?: boolean };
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
  reload, initialSiteID, onSiteChange, onAdd, onResume, onCreateSite,
}: {
  sites: Site[];
  initialSiteID?: string;
  onSiteChange: (siteID: string) => void;
  onCreateSite: () => void;
  onAdd: (siteID: string) => void;
  onResume: (siteID: string, agentID: string) => void;
  reload: () => Promise<void>;
}) {
  const { t, formatDate } = useI18n();
  const [site, setSite] = useState(sites.find((s) => s.id === initialSiteID)?.id || sites[0]?.id || ""),
    [agents, setAgents] = useState<Agent[]>([]),
    [error, setError] = useState<Message>(""),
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
  const current = sites.find((s) => s.id === site);
  return (
    <section className="agent-panel section-stack">
      <header className="section-header">
      <h2>{t("Agent 实例")}</h2>
      <p>{t("新连接分配到在线实例。已有连接固定使用原实例，故障后需要客户端重新连接。所有实例应能访问同一组应用。")}</p>
      </header>
      {error && <p role="alert">{t(error)}</p>}
      <label className="field">
        <span>{t("Agent 所属站点")}</span>
        <select
          aria-label={t("Agent 所属站点")}
          value={site}
          onChange={(e) => { setSite(e.target.value); onSiteChange(e.target.value); }}
          disabled={busy}
        >
          {sites.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      {!sites.length && <div className="section-stack"><p>{t("请先接入第一个应用，创建站点后即可增加 Agent。")}</p><div className="button-group"><button className="primary" onClick={onCreateSite}>{t("接入应用")}</button></div></div>}
      {current && (
        <>
          <div className="section-toolbar"><div className="section-header"><p>{t("同站点的 Agent 应能访问同一组应用。新增设备验证通过后才参与转发。")}</p><small>{t("已登记 {count} / 16 个 Agent", { count: agents.filter((a) => !a.legacy).length })}</small></div><button className="primary" disabled={busy || agents.filter((a) => !a.legacy).length >= 16} onClick={() => onAdd(site)}>{t("添加 Agent")}</button></div>
          <details className="onboarding-details"><summary>{t("高级设置")}</summary><div className="section-stack"><p>{t("站点令牌兼容连接用于旧 Agent，独立实例使用各自的凭据。")}</p><div className="button-group"><button className="secondary" disabled={busy} onClick={() => void mutate(() => api(`/sites/${site}`, "PATCH", { legacyDisabled: !current.legacyDisabled }))}>{current.legacyDisabled ? t("启用站点令牌兼容连接") : t("禁用站点令牌兼容连接")}</button></div></div></details>
        </>
      )}
      {credential && (
        <div role="status" className="notice section-stack form-surface">
          <strong>{t("凭据只显示本次，请保存到 Agent 配置与受保护的环境文件。")}</strong>
          <pre>{JSON.stringify(credential, null, 2)}</pre>
          <p>{t("配置 instanceID、siteID；使用 TUNNEL_AGENT_TOKEN 传入 token。")}</p>
          <button className="secondary" onClick={() => setCredential(null)}>{t("已保存，隐藏凭据")}</button>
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
          <h3>{t("{value1} 的远程收紧策略", { value1: editing.name })}</h3>
          <p>{t("Agent 必须在本地显式启用 remotePolicy。规则与本地 ACL 取交集，不能扩大本地授权；空数组拒绝所有目标。更新后下次轮询会关闭旧连接。")}</p>
          <label className="field">
            <span>{t("远程允许规则 JSON")}</span>
            <textarea
              aria-label={t("远程允许规则 JSON")}
              rows={8}
              required
              value={rules}
              onChange={(e) => setRules(e.target.value)}
            />
          </label>
          <div className="form-actions"><button disabled={busy} className="primary">{t("保存收紧策略")}</button>
          <button type="button" className="secondary" onClick={() => setEditing(null)}>{t("取消策略编辑")}</button></div>
        </form>
      )}
      {renaming && <form className="form-stack form-surface" onSubmit={(e) => {
        e.preventDefault();
        void mutate(async () => {
          await api(`/sites/${site}/agents/${renaming.id}`, "PATCH", { name: displayName });
          setRenaming(null);
        });
      }}>
        <h3>{t("修改设备显示名称")}</h3>
        <p>{t("主机名：{value1}。名称留空时恢复自动使用主机名，不影响连接。", { value1: renaming.hostname || t("尚未上报") })}</p>
        <label className="field"><span>{t("设备名称")}</span><input value={displayName} maxLength={100} placeholder={renaming.hostname || t("连接后自动识别")} onChange={(e) => setDisplayName(e.target.value)} /></label>
        <div className="form-actions"><button className="primary" disabled={busy}>{t("保存名称")}</button>
        <button type="button" className="secondary" onClick={() => setRenaming(null)}>{t("取消")}</button></div>
      </form>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t("实例")}</th>
              <th>{t("状态")}</th>
              <th>{t("连接")}</th>
              <th>{t("版本 / 来源")}</th>
              <th>{t("远程策略")}</th>
              <th>{t("操作")}</th>
            </tr>
          </thead>
          <tbody>
            {agents.map((a) => (
              <tr key={a.id} data-agent-id={a.id}>
                <td>
                  {a.name}
                  <small>{a.id}</small>
                  {a.hostname && <small>{t("主机名：{value1}", { value1: a.hostname })}</small>}
                </td>
                <td>
                  {a.requiresRotation
                    ? t("必须轮换凭据")
                    : a.disabled
                      ? t("已禁用")
                      : a.pendingVerification
                        ? a.online ? t("已连接，待验证") : t("待部署")
                        : a.online
                        ? t("在线")
                        : t("离线")}
                </td>
                <td>
                  {a.activeChannels}
                  <small>
                    {a.connectedAt
                      ? formatDate(a.connectedAt)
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
                      ? t("已同步")
                      : t("待应用")
                    : t("本地模式 / 未应用")}
                </td>
                <td>
                  <div className="table-actions">
                  {!a.legacy && (
                    <>
                      {a.enrollment && <button className="secondary" disabled={busy} onClick={() => onResume(site, a.id)}>{!a.enrollment.completed ? t("继续部署") : t("查看部署说明")}</button>}
                      <button className="secondary" disabled={busy} onClick={() => { setRenaming(a); setDisplayName(a.name); }}>{t("修改名称")}</button>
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
                      >{t("编辑收紧策略")}</button>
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
                        {a.disabled ? t("启用") : t("禁用")}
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
                      >{t("轮换凭据")}</button>
                      <button
                        className="secondary"
                        disabled={busy}
                        onClick={() => {
                          if (
                            window.confirm(t("删除实例 {value1} 并关闭其连接？", { value1: a.name }))
                          )
                            void mutate(() =>
                              api(`/sites/${site}/agents/${a.id}`, "DELETE"),
                            );
                        }}
                      >{t("删除")}</button>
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
