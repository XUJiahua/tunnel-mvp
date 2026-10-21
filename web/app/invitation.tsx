"use client";
import { LanguageSwitcher, useI18n, type Message } from "./i18n/provider";
import { FormEvent, useEffect, useState } from "react";
import { api } from "./api";
type User = {
  id: string;
  username: string;
  role: "admin" | "viewer";
  siteIDs: string[];
  serviceIDs?: string[];
};
export function InvitationLanding({
  token,
  onAccepted,
  onCancel,
}: {
  token: string;
  onAccepted: (user: User) => Promise<void>;
  onCancel: () => void;
}) {
  const { t, formatDate } = useI18n();
  const [info, setInfo] = useState<{
      username: string;
      expiresAt: string;
    } | null>(null),
    [error, setError] = useState<Message>(""),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    api<{ username: string; expiresAt: string }>(
      "/invitations/inspect",
      "POST",
      { token },
    )
      .then(setInfo)
      .catch((e) => setError(e.message));
  }, [token]);
  async function accept(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    if (data.get("password") !== data.get("confirm")) {
      setError("两次输入的密码不一致。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const user = await api<User>("/invitations/accept", "POST", {
        token,
        password: data.get("password"),
      });
      await onAccepted(user);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="invitation-page">
      <form className="group-editor form-stack form-surface" onSubmit={accept}>
        <div className="invitation-tools"><LanguageSwitcher /></div>
        <h1>{t("接受成员邀请")}</h1>
        {info && (
          <>
            <p>{t("为 {username} 设置密码。链接只能使用一次，接受后切换至该成员账号。", { username: info.username })}</p>
            <p className="muted">{t("有效期至 {value1}", { value1: formatDate(info.expiresAt) })}</p>
            <label className="field">
              <span>{t("设置密码")}</span>
              <input
                name="password"
                type="password"
                autoComplete="new-password"
                required
                minLength={12}
                maxLength={72}
              />
            </label>
            <label className="field">
              <span>{t("确认密码")}</span>
              <input
                name="confirm"
                type="password"
                autoComplete="new-password"
                required
                minLength={12}
                maxLength={72}
              />
            </label>
          </>
        )}
        {error && (
          <p className="form-error" role="alert">
            {t(error)}
          </p>
        )}
        <div className="form-actions">
          <button type="button" className="secondary" onClick={onCancel}>{t("返回登录")}</button>
          {info && (
            <button className="primary" disabled={busy}>
              {busy ? t("正在加入…") : t("接受邀请")}
            </button>
          )}
        </div>
      </form>
    </main>
  );
}
