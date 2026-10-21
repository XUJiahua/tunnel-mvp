"use client";
import { useI18n, type Message } from "./i18n/provider";
import { useCallback, useEffect, useState } from "react";
import { api, APIError } from "./api";
type Session = {
  id: string;
  userID: string;
  username: string;
  method: string;
  createdAt: string;
  lastSeen: string;
  expires: string;
  userAgent: string;
  remoteIP: string;
  current: boolean;
};
export function SessionsPanel({
  admin,
  onExpired,
}: {
  admin: boolean;
  onExpired: () => void;
}) {
  const { t, formatDate } = useI18n();
  const [all, setAll] = useState(false);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [error, setError] = useState<Message>("");
  const [busy, setBusy] = useState(false);
  const endpoint = all ? "/sessions" : "/me/sessions";
  const load = useCallback(async () => {
    try {
      setSessions(await api<Session[]>(endpoint));
      setError("");
    } catch (e) {
      if (e instanceof APIError && e.status === 401) onExpired();
      else setError((e as Error).message);
    }
  }, [endpoint, onExpired]);
  useEffect(() => {
    void load();
  }, [load]);
  async function revoke(session: Session) {
    if (
      !window.confirm(
        t("撤销「{value1}」的{value2}会话？该会话的应用连接将立即关闭。", { value1: session.username, value2: session.current ? t("当前") : t("此设备") }),
      )
    )
      return;
    setBusy(true);
    try {
      await api(`${endpoint}/${session.id}`, "DELETE");
      if (session.current) onExpired();
      else await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="section-stack">
      <div className="section-heading section-toolbar">
        <p className="muted">{t("会话仅保留在当前 Server；IP 为直连地址，不信任转发头。撤销会同时关闭该会话的应用连接。")}</p>
        <button className="secondary" onClick={() => void load()}>{t("刷新会话")}</button>
      </div>
      {admin && (
        <label className="field">
          <span>{t("会话范围")}</span>
          <select
            value={all ? "all" : "mine"}
            onChange={(e) => setAll(e.target.value === "all")}
          >
            <option value="mine">{t("我的会话")}</option>
            <option value="all">{t("全部成员会话")}</option>
          </select>
        </label>
      )}
      {error && (
        <p className="form-error" role="alert">
          {t(error)}
        </p>
      )}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t("账号 / 登录方式")}</th>
              <th>{t("设备与地址")}</th>
              <th>{t("创建 / 最近活动")}</th>
              <th>{t("到期时间")}</th>
              <th className="right">{t("操作")}</th>
            </tr>
          </thead>
          <tbody>
            {sessions.map((session) => (
              <tr key={session.id}>
                <td>
                  <strong>{session.username}</strong>
                  <div className="muted small">
                    {session.method === "oidc" ? "OIDC" : t("本地密码")}
                    {session.current ? t(" · 当前会话") : ""}
                  </div>
                </td>
                <td>
                  <div className="session-agent" title={session.userAgent}>
                    {session.userAgent || t("未知设备")}
                  </div>
                  <code>{session.remoteIP}</code>
                </td>
                <td>
                  {formatDate(session.createdAt)}
                  <div className="muted small">
                    {formatDate(session.lastSeen)}
                  </div>
                </td>
                <td>{formatDate(session.expires)}</td>
                <td className="right">
                  <button
                    className="subtle danger"
                    disabled={busy}
                    onClick={() => void revoke(session)}
                  >{t("撤销会话")}</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!sessions.length && <p className="muted">{t("暂无活跃会话。")}</p>}
    </div>
  );
}
