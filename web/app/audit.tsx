"use client";
import { useI18n, type Message } from "./i18n/provider";
import { FormEvent, useEffect, useState } from "react";
import { api, APIError } from "./api";
type Entry = {
  eventID?: string;
  nodeID?: string;
  time: string;
  event: string;
  user: string;
  siteID: string;
  resourceID: string;
  diagnostic?: { code?: string; requestID?: string };
};
type Filters = {
  nodeID: string;
  event: string;
  siteID: string;
  user: string;
  resourceID: string;
  since: string;
};
type Page = {
  scope?: string;
  entries: Entry[];
  nextCursor?: string;
  indexedFiles?: number;
  skipped?: number;
};
const empty: Filters = {
  nodeID: "",
  event: "",
  siteID: "",
  user: "",
  resourceID: "",
  since: "",
};
export function AuditPanel() {
  const { t, formatDate } = useI18n();
  const [inputs, setInputs] = useState<Filters>(empty),
    [applied, setApplied] = useState<Filters>(empty),
    [entries, setEntries] = useState<Entry[]>([]),
    [cursor, setCursor] = useState("");
  const [cluster, setCluster] = useState(false);
  const [files, setFiles] = useState(0),
    [skipped, setSkipped] = useState(0),
    [error, setError] = useState<Message>(""),
    [busy, setBusy] = useState(false);
  async function load(more = false) {
    setBusy(true);
    setError("");
    const filters = more
      ? applied
      : {
          ...inputs,
          since: inputs.since ? new Date(inputs.since).toISOString() : "",
        };
    try {
      const query = new URLSearchParams({
        ...filters,
        limit: "100",
        ...(more ? { cursor } : {}),
      });
      const result = await api<Page>(`/audit?${query}`);
      setEntries((previous) =>
        more ? [...previous, ...result.entries] : result.entries,
      );
      setCursor(result.nextCursor || "");
      setCluster(result.scope === "cluster");
      setFiles(result.indexedFiles || 0);
      setSkipped(result.skipped || 0);
      if (!more) setApplied(filters);
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof APIError && e.status === 409) setCursor("");
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void load();
  }, []);
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void load();
  }
  function input(key: keyof Filters, label: string, type = "text") {
    return (
      <label className="field">
        <span>{label}</span>
        <input
          type={type}
          value={inputs[key]}
          onChange={(e) => setInputs({ ...inputs, [key]: e.target.value })}
        />
      </label>
    );
  }
  return (
    <div className="section-stack">
      <form className="audit-filters control-toolbar" onSubmit={submit}>
        {cluster && input("nodeID", t("来源节点"))}
        {input("event", t("事件类型"))}
        {input("siteID", t("站点 ID"))}
        {input("user", t("操作者"))}
        {input("resourceID", t("资源 ID"))}
        {input("since", t("起始时间"), "datetime-local")}
        <button className="secondary" disabled={busy}>
          {busy ? t("查询中…") : t("查询审计")}
        </button>
      </form>
      <p className="muted small">{t("{value1}每页 100 条，可加载更早记录。{value2}", { value1: cluster ? t("查询已汇聚的集群审计，按接收顺序倒序。待汇聚记录稍后可见。") : t("查询当前和全部保留轮转文件，按记录追加顺序倒序。"), value2: files ? t("已索引 {value1} 个文件。", { value1: files }) : "" })}</p>
      {skipped > 0 && (
        <p className="form-error" role="alert">{t("跳过 {value1} 条无效或过大记录，原始文件保留。", { value1: skipped })}</p>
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
              <th>{t("时间")}</th>
              <th>{t("事件")}</th>
              {cluster && <th>{t("来源节点")}</th>}
              <th>{t("操作者")}</th>
              <th>{t("站点 / 资源")}</th>
              <th>{t("诊断")}</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry, i) => (
              <tr key={entry.eventID || i}>
                <td>
                  {entry.time
                    ? formatDate(entry.time)
                    : t("未知时间")}
                </td>
                <td>
                  <code>{entry.event}</code>
                </td>
                {cluster && <td><code>{entry.nodeID || t("未知来源")}</code></td>}
                <td>{entry.user || "Agent"}</td>
                <td>
                  <code>{entry.siteID || "—"}</code>
                  <br />
                  <code>{entry.resourceID || "—"}</code>
                </td>
                <td>
                  <code>{entry.diagnostic?.code || "—"}</code>
                  {entry.diagnostic?.requestID && (
                    <div className="small muted">
                      {entry.diagnostic.requestID}
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!entries.length && <p className="muted">{t("没有匹配的审计记录。")}</p>}
      {cursor && (
        <div className="button-group"><button
          className="secondary"
          disabled={busy}
          onClick={() => void load(true)}
        >{t("加载更早记录")}</button></div>
      )}
    </div>
  );
}
