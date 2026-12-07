"use client";
import { useI18n, type Message } from "./i18n/provider";
import { msg } from "./i18n/core";
import { FormEvent, useState } from "react";
import { api } from "./api";
type Site = { id: string; name: string };
type Service = { id: string; name: string; siteID: string; url: string };
export type BulkRow = { name: string; url: string; siteID: string };
export function BulkApplications({
  sites,
  services,
  onChanged,
  rows,
  setRows,
}: {
  sites: Site[];
  services: Service[];
  onChanged: () => void;
  rows: BulkRow[];
  setRows: (rows: BulkRow[]) => void;
}) {
  const { t } = useI18n();
  const [selected, setSelected] = useState<string[]>([]),
    [destination, setDestination] = useState(sites[0]?.id || "");
  const [error, setError] = useState<Message>(""),
    [notice, setNotice] = useState<Message>(""),
    [busy, setBusy] = useState(false);
  const ids = selected.filter((id) => services.some((s) => s.id === id));
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api("/services/bulk", "POST", { services: rows });
      setRows([{ name: "", url: "", siteID: sites[0]?.id || "" }]);
      onChanged();
      setNotice(msg("已创建 {value1} 个应用。", { value1: rows.length }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function operate(move: boolean) {
    if (
      !window.confirm(
        t("{value1}所选 {value2} 个应用？将立即关闭这些应用的现有连接，用户需要重新打开。{value3}", { value1: move ? t("迁移") : t("删除"), value2: ids.length, value3: move ? t("目标站点的 Agent 必须允许原目标地址。") : t("关联应用授权也会移除。") }),
      )
    )
      return;
    setBusy(true);
    setError("");
    try {
      await api(
        move ? "/services/bulk-move" : "/services/bulk-delete",
        "POST",
        { ids, ...(move ? { siteID: destination } : {}) },
      );
      setSelected([]);
      onChanged();
      setNotice(move ? "应用已迁移，请重新验证目标连接。" : "应用已删除。");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="panel-stack">
      <p className="permission-note">{t("每次最多 100 个应用，全部成功后一起保存。迁移只在同一组织内进行，保留应用 ID 与单应用授权，整站授权以迁移后的站点为准。")}</p>
      {error && (
        <p className="form-error" role="alert">
          {t(error)}
        </p>
      )}
      {notice && <p role="status">{t(notice)}</p>}
      <form className="bulk-form form-stack" onSubmit={submit}>
        <h3>{t("批量添加应用")}</h3>
        {rows.map((row, i) => (
          <fieldset className="bulk-row" key={i}>
            <legend>{t("应用 {value1}", { value1: i + 1 })}</legend>
            <label className="field">
              <span>{t("批量应用名称 {value1}", { value1: i + 1 })}</span>
              <input
                required
                maxLength={100}
                value={row.name}
                onChange={(e) =>
                  setRows(
                    rows.map((r, j) =>
                      j === i ? { ...r, name: e.target.value } : r,
                    ),
                  )
                }
              />
            </label>
            <label className="field">
              <span>{t("批量内网地址 {value1}", { value1: i + 1 })}</span>
              <input
                type="url"
                required
                placeholder="http://internal:3000/grafana/"
                value={row.url}
                onChange={(e) =>
                  setRows(
                    rows.map((r, j) =>
                      j === i ? { ...r, url: e.target.value } : r,
                    ),
                  )
                }
              />
            </label>
            <label className="field">
              <span>{t("批量所属站点 {value1}", { value1: i + 1 })}</span>
              <select
                aria-label={t("批量所属站点 {value1}", { value1: i + 1 })}
                required
                value={row.siteID}
                onChange={(e) =>
                  setRows(
                    rows.map((r, j) =>
                      j === i ? { ...r, siteID: e.target.value } : r,
                    ),
                  )
                }
              >
                <option value="">{t("选择站点")}</option>
                {sites.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            {rows.length > 1 && (
              <button
                type="button"
                className="subtle danger"
                onClick={() => setRows(rows.filter((_, j) => j !== i))}
              >{t("移除此行")}</button>
            )}
          </fieldset>
        ))}
        <div className="form-actions"><button
          className="secondary"
          type="button"
          disabled={busy || rows.length >= 100}
          onClick={() =>
            setRows([
              ...rows,
              { name: "", url: "", siteID: sites[0]?.id || "" },
            ])
          }
        >{t("增加一行")}</button>
        <button className="primary" disabled={busy || !sites.length}>{t("批量创建")}</button>
        {rows.some(row => row.name.trim() || row.url.trim()) && <button type="button" className="secondary" disabled={busy} onClick={() => {
          if (window.confirm(t("清空所有未提交的批量应用输入？"))) setRows([{ name: "", url: "", siteID: sites[0]?.id || "" }]);
        }}>{t("清空草稿")}</button>}
        </div>
        {rows.some(row => row.name.trim() || row.url.trim()) && <p className="muted small bulk-draft-note">{t("未提交的输入会在本次登录中保留，切换页面后可以继续填写。刷新、关闭页面或退出登录前请先提交。")}</p>}
      </form>
      <section className="section-stack" aria-label={t("批量迁移与删除")}>
      <h3>{t("批量迁移与删除")}</h3>
      <label className="field">
        <span>{t("迁移到站点")}</span>
        <select
          aria-label={t("迁移到站点")}
          value={destination}
          onChange={(e) => setDestination(e.target.value)}
        >
          <option value="">{t("选择站点")}</option>
          {sites.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      <div className="row-actions bulk-selection-actions">
        <span>{t("已选择 {value1} 个应用", { value1: ids.length })}</span>
        <button
          className="secondary"
          disabled={busy || !ids.length || ids.length > 100 || !destination}
          onClick={() => void operate(true)}
        >{t("迁移所选")}</button>
        <button
          className="secondary danger"
          disabled={busy || !ids.length || ids.length > 100}
          onClick={() => void operate(false)}
        >{t("删除所选")}</button>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t("选择")}</th>
              <th>{t("应用")}</th>
              <th>{t("站点 / 内网地址")}</th>
            </tr>
          </thead>
          <tbody>
            {services.map((s) => (
              <tr key={s.id}>
                <td>
                  <input
                    type="checkbox"
                    aria-label={t("选择应用 {value1}", { value1: s.name })}
                    checked={ids.includes(s.id)}
                    onChange={(e) =>
                      setSelected(
                        e.target.checked
                          ? [...ids, s.id]
                          : ids.filter((id) => id !== s.id),
                      )
                    }
                  />
                </td>
                <td>{s.name}</td>
                <td>
                  {sites.find((site) => site.id === s.siteID)?.name}
                  <div>
                    <code>{s.url}</code>
                  </div>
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
