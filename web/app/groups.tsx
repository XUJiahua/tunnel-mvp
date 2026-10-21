"use client";
import { useI18n, type Message } from "./i18n/provider";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { api } from "./api";
import { Grants } from "./operations";
type Group = {
  id: string;
  name: string;
  organizationID?: string;
  memberIDs: string[];
  siteIDs: string[];
  serviceIDs: string[];
};
type Member = { id: string; username: string };
type Site = { id: string; name: string };
type Service = { id: string; siteID: string; name: string; url: string };
type Invite = {
  id: string;
  organizationID?: string;
  username: string;
  expiresAt: string;
  expired: boolean;
  groupIDs: string[];
};
export function GroupsPanel({
  organizationID,
  members,
  sites,
  services,
}: {
  organizationID: string;
  members: Member[];
  sites: Site[];
  services: Service[];
}) {
  const { t, formatDate } = useI18n();
  const [groups, setGroups] = useState<Group[]>([]),
    [invites, setInvites] = useState<Invite[]>([]);
  const [editing, setEditing] = useState<Group | null | undefined>(undefined),
    [inviting, setInviting] = useState(false),
    [link, setLink] = useState("");
  const [error, setError] = useState<Message>(""),
    [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const [g, i] = await Promise.all([
        api<Group[]>("/groups"),
        api<Invite[]>("/invitations"),
      ]);
      setGroups(
        g.filter((v) => (v.organizationID || "default") === organizationID),
      );
      setInvites(
        i.filter((v) => (v.organizationID || "default") === organizationID),
      );
    } catch (e) {
      setError((e as Error).message);
    }
  }, [organizationID]);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 10000);
    return () => clearInterval(timer);
  }, [load]);
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    setBusy(true);
    setError("");
    try {
      if (inviting) {
        const result = await api<{ url: string }>("/invitations", "POST", {
          username: data.get("username"),
          organizationID,
          hours: Number(data.get("hours")),
          siteIDs: data.getAll("siteIDs"),
          serviceIDs: data.getAll("serviceIDs"),
          groupIDs: data.getAll("groupIDs"),
        });
        setLink(result.url);
        setInviting(false);
      } else {
        await api(
          editing ? `/groups/${editing.id}` : "/groups",
          editing ? "PATCH" : "POST",
          {
            name: data.get("name"),
            organizationID,
            memberIDs: data.getAll("memberIDs"),
            siteIDs: data.getAll("siteIDs"),
            serviceIDs: data.getAll("serviceIDs"),
          },
        );
        setEditing(undefined);
      }
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function remove(kind: string, id: string) {
    if (
      !window.confirm(
        kind === "groups"
          ? t("删除用户组会收回仅由该组授予的访问，成员账号保留。继续？")
          : t("撤销此邀请？尚未使用的链接将立即失效。"),
      )
    )
      return;
    try {
      await api(`/${kind}/${id}`, "DELETE");
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <div className="panel-stack">
      <section className="section-stack" aria-label={t("用户组管理")}>
      <div className="section-heading section-toolbar">
        <p className="muted">{t("用户的直接授权与所有用户组授权取并集。组变更会立即关闭失去权限的连接。")}</p>
        <div className="row-actions">
          <button
            className="secondary"
            onClick={() => {
              setEditing(null);
              setInviting(false);
              setError("");
            }}
          >{t("创建用户组")}</button>
          <button
            className="primary"
            onClick={() => {
              setInviting(true);
              setEditing(undefined);
              setError("");
            }}
          >{t("邀请成员")}</button>
        </div>
      </div>
      {error && (
        <p role="alert" className="form-error">
          {t(error)}
        </p>
      )}
      {link && (
        <div className="info-strip">
          <div className="section-header">
            <strong>{t("邀请链接（仅本次展示）")}</strong>
            <p className="invite-link">{link}</p>
            <p>{t("请通过可信渠道交给成员。链接可使用一次；成员自行设置密码。")}</p>
            <button className="subtle" onClick={() => setLink("")}>{t("隐藏链接")}</button>
          </div>
        </div>
      )}
      {(editing !== undefined || inviting) && (
        <form
          className="group-editor form-stack form-surface"
          onSubmit={save}
          key={inviting ? "invite" : editing?.id || "new"}
        >
          <h2>
            {inviting ? t("邀请成员") : editing ? t("编辑用户组") : t("创建用户组")}
          </h2>
          {inviting ? (
            <>
              <label className="field">
                <span>{t("受邀用户名")}</span>
                <input name="username" required maxLength={100} />
              </label>
              <label className="field">
                <span>{t("有效小时")}</span>
                <input
                  name="hours"
                  type="number"
                  min={1}
                  max={168}
                  defaultValue={72}
                  required
                />
              </label>
              <fieldset className="grants">
                <legend>{t("加入用户组")}</legend>
                {groups.map((g) => (
                  <label key={g.id}>
                    <input type="checkbox" name="groupIDs" value={g.id} />
                    {g.name}
                  </label>
                ))}
              </fieldset>
            </>
          ) : (
            <>
              <label className="field">
                <span>{t("用户组名称")}</span>
                <input
                  name="name"
                  required
                  maxLength={100}
                  defaultValue={editing?.name || ""}
                />
              </label>
              <fieldset className="grants">
                <legend>{t("组成员")}</legend>
                {members.map((m) => (
                  <label key={m.id}>
                    <input
                      type="checkbox"
                      name="memberIDs"
                      value={m.id}
                      defaultChecked={editing?.memberIDs?.includes(m.id)}
                    />
                    {m.username}
                  </label>
                ))}
              </fieldset>
            </>
          )}
          <Grants
            sites={sites}
            services={services}
            user={editing ? { ...editing, username: editing.name } : undefined}
          />
          <div className="form-actions">
            <button
              type="button"
              className="secondary"
              onClick={() => {
                setEditing(undefined);
                setInviting(false);
              }}
            >{t("取消")}</button>
            <button className="primary" disabled={busy}>
              {busy ? t("保存中…") : t("保存")}
            </button>
          </div>
        </form>
      )}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t("用户组")}</th>
              <th>{t("成员")}</th>
              <th>{t("整站 / 单独应用")}</th>
              <th>{t("操作")}</th>
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => (
              <tr key={g.id}>
                <td>
                  <strong>{g.name}</strong>
                </td>
                <td>
                  {g.memberIDs
                    ?.map(
                      (id) => members.find((m) => m.id === id)?.username || id,
                    )
                    .join("、") || t("无成员")}
                </td>
                <td>
                  {g.siteIDs?.length || 0} / {g.serviceIDs?.length || 0}
                </td>
                <td>
                  <div className="table-actions">
                  <button
                    className="subtle"
                    onClick={() => {
                      setInviting(false);
                      setEditing(g);
                      setError("");
                    }}
                  >{t("编辑用户组")}</button>
                  <button
                    className="subtle danger"
                    onClick={() => void remove("groups", g.id)}
                  >{t("删除用户组")}</button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      </section>
      <section className="section-stack" aria-label={t("成员邀请")}>
      <h2>{t("待使用邀请")}</h2>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t("用户名")}</th>
              <th>{t("到期")}</th>
              <th>{t("状态")}</th>
              <th>{t("操作")}</th>
            </tr>
          </thead>
          <tbody>
            {invites.map((v) => (
              <tr key={v.id}>
                <td>{v.username}</td>
                <td>{formatDate(v.expiresAt)}</td>
                <td>{v.expired ? t("已过期") : t("待接受")}</td>
                <td>
                  <button
                    className="subtle danger"
                    onClick={() => void remove("invitations", v.id)}
                  >{t("撤销邀请")}</button>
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
