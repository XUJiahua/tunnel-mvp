"use client";
import { useI18n, type Message } from "./i18n/provider";
import { FormEvent, useState } from "react";
import { api } from "./api";
type Member = {
  id: string;
  username: string;
  role: string;
  organizationID?: string;
  disabled?: boolean;
  passwordLogin?: boolean;
};
export function AdministratorsPanel({
  members,
  onChanged,
  onExpired,
}: {
  members: Member[];
  onChanged: () => void;
  onExpired: () => void;
}) {
  const { t } = useI18n();
  const [secret, setSecret] = useState("");
  const [error, setError] = useState<Message>("");
  const [notice, setNotice] = useState<Message>("");
  const [busy, setBusy] = useState(false);
  async function mutate(
    path: string,
    method: string,
    body: Record<string, string>,
  ) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await api<{ reauthenticate: boolean }>(path, method, {
        ...body,
        currentPassword: secret,
      });
      setSecret("");
      if (result.reauthenticate) onExpired();
      else {
        onChanged();
        setNotice("管理员变更已保存，目标账号的旧会话已失效。");
      }
    } catch (e) {
      setError((e as Error).message);
      setSecret("");
    } finally {
      setBusy(false);
    }
  }
  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    await mutate("/administrators", "POST", {
      username: String(data.get("username")),
      password: String(data.get("password")),
    });
    form.reset();
  }
  function action(member: Member, action: string) {
    if (
      !window.confirm(
        t("确定对「{value1}」执行{value2}？该账号全部旧会话会立即退出。", { value1: member.username, value2: ({ promote: t("提升为全局管理员"), demote: t("降为成员"), disable: t("停用"), enable: t("启用"), delete: t("删除") } as Record<string, string>)[action] }),
      )
    )
      return;
    void mutate(
      `/administrators/${member.id}`,
      action === "delete" ? "DELETE" : "PATCH",
      action === "delete" ? {} : { action },
    );
  }
  return (
    <div className="panel-stack">
      <section className="section-stack" aria-label={t("管理员身份验证")}>
      <p className="permission-note">{t("全局管理员拥有全部站点和成员的管理与访问权限。系统始终保留至少一个启用的本地密码管理员；请为每位管理员创建独立账号。")}</p>
      <label className="field">
        <span>{t("当前管理员密码")}</span>
        <input
          type="password"
          autoComplete="current-password"
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
        />
      </label>
      {error && (
        <p className="form-error" role="alert">
          {t(error)}
        </p>
      )}
      {notice && <p role="status">{t(notice)}</p>}
      </section>
      <section className="section-stack" aria-label={t("管理员管理")}>
      <form onSubmit={create} className="form-stack">
        <h3>{t("新增管理员")}</h3>
        <label className="field">
          <span>{t("新管理员用户名")}</span>
          <input name="username" required maxLength={100} autoComplete="off" />
        </label>
        <label className="field">
          <span>{t("新管理员初始密码")}</span>
          <input
            type="password"
            name="password"
            required
            minLength={12}
            maxLength={72}
            autoComplete="new-password"
          />
        </label>
        <div className="form-actions"><button className="primary" disabled={busy || !secret}>{t("创建管理员")}</button></div>
      </form>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t("账号")}</th>
              <th>{t("身份与状态")}</th>
              <th>{t("操作")}</th>
            </tr>
          </thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.id}>
                <td>{m.username}</td>
                <td>
                  {m.role === "admin" ? t("全局管理员") : t("成员")}
                  {m.disabled ? t(" · 已停用") : ""}
                </td>
                <td>
                  <div className="table-actions">{m.role === "admin" ? (
                    <>
                      <button
                        className="subtle"
                        disabled={busy || !secret}
                        onClick={() =>
                          action(m, m.disabled ? "enable" : "disable")
                        }
                      >
                        {m.disabled ? t("启用管理员") : t("停用管理员")}
                      </button>
                      <button
                        className="subtle danger"
                        disabled={busy || !secret}
                        onClick={() => action(m, "demote")}
                      >{t("降为成员")}</button>
                      <button
                        className="subtle danger"
                        disabled={busy || !secret}
                        onClick={() => action(m, "delete")}
                      >{t("删除管理员")}</button>
                    </>
                  ) : (
                    !m.organizationID &&
                    m.passwordLogin &&
                    !m.disabled && (
                      <button
                        className="subtle"
                        disabled={busy || !secret}
                        onClick={() => action(m, "promote")}
                      >{t("提升为管理员")}</button>
                    )
                  )}</div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      </section>
    </div>
  );
}
