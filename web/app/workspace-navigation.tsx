"use client";

import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Icon } from "./icons";
import { useI18n } from "./i18n/provider";

type Identity = { id: string; username: string; role: string; permissions?: string[] };
type Item = { id: string; label: string; icon: string };
type Group = { id: string; label: string; icon: string; items: Item[] };
export function navigationGroups(user: Identity, clusterEnabled = false): Group[] {
  const root = user.role === "admin";
  const allowed = (permission: string) => root || user.permissions?.includes(permission);
  return [
    { id: "connections", label: "接入与应用", icon: "link", items: [
      { id: "services", label: "应用", icon: "apps" },
      { id: "sites", label: "站点", icon: "server" },
      ...(allowed("sites:manage") ? [{ id: "agents", label: "Agent 实例", icon: "server" }] : []),
    ] },
    { id: "access", label: "成员与授权", icon: "users", items: [
      ...(allowed("members:manage") ? [{ id: "users", label: "成员与权限", icon: "users" }] : []),
      ...(allowed("groups:manage") ? [{ id: "groups", label: "用户组与邀请", icon: "users" }] : []),
      ...(allowed("roles:manage") ? [{ id: "roles", label: "角色与权限", icon: "shield" }] : []),
    ] },
    { id: "observe", label: "监控与审计", icon: "chart", items: [
      { id: "history", label: "监控历史", icon: "chart" },
      ...(allowed("audit:read") ? [{ id: "audit", label: "审计日志", icon: "shield" }] : []),
    ] },
    { id: "global", label: "全局管理", icon: "shield", items: root ? [
      { id: "organizations", label: "组织管理", icon: "grid" },
      { id: "administrators", label: "全局管理员", icon: "shield" },
      { id: "member-sessions", label: "成员会话", icon: "users" },
      ...(clusterEnabled ? [{ id: "cluster", label: "集群节点", icon: "server" }] : []),
    ] : [] },
  ].filter(group => group.items.length);
}
export function navigationScope(tab: string, root: boolean) {
  if (tab === "sessions") return "personal";
  if (["organizations", "administrators", "member-sessions", "cluster"].includes(tab) || root && tab === "audit") return "global";
  return "organization";
}

export function WorkspaceNavigation({ user, tab, groups, scopeName, scope, organization, organizations, collapsed, onCollapsed, onNavigate, onOrganization, counts, logo, accountActions }: {
  user: Identity; tab: string; groups: Group[]; scopeName: string; scope: string;
  organization: string; organizations: { id: string; name: string }[]; collapsed: boolean;
  onCollapsed: (value: boolean) => void; onNavigate: (view: string) => void; onOrganization: (value: string) => void;
  counts: Record<string, number>; logo: ReactNode; accountActions: ReactNode;
}) {
  const { t, formatNumber } = useI18n();
  const [smallScreen, setSmallScreen] = useState(false);
  const [openGroups, setOpenGroups] = useState<string[]>(() => user.role !== "admin" && !user.permissions?.some(p => p.endsWith(":manage") || p === "audit:read") ? ["connections", "observe"] : ["connections"]);
  const [flyout, setFlyout] = useState<{ id: string; top: number } | null>(null);
  const [accountOpen, setAccountOpen] = useState(false);
  const drawer = useRef<HTMLDialogElement>(null);
  const flyoutElement = useRef<HTMLDivElement>(null);
  const flyoutTrigger = useRef<HTMLButtonElement | null>(null);
  const account = useRef<HTMLDivElement>(null);
  const accountTrigger = useRef<HTMLButtonElement>(null);
  const activeTab = tab === "bulk" ? "services" : tab;
  const activeGroup = groups.find(group => group.items.some(item => item.id === activeTab))?.id;

  useEffect(() => {
    try { onCollapsed(localStorage.getItem("tunnel.navigation.v1.collapsed") === "true"); } catch { /* Optional preference. */ }
    const media = matchMedia("(max-width: 800px)");
    const resize = () => { setSmallScreen(media.matches); setFlyout(null); setAccountOpen(false); drawer.current?.close(); };
    resize(); media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  }, [onCollapsed]);
  useEffect(() => {
    if (activeGroup) setOpenGroups(previous => previous.includes(activeGroup) ? previous : [...previous, activeGroup]);
    setFlyout(null); setAccountOpen(false);
  }, [tab, activeGroup]);
  useEffect(() => {
    if (flyout) flyoutElement.current?.querySelector<HTMLAnchorElement>("a")?.focus();
  }, [flyout]);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!flyoutElement.current?.contains(target) && !flyoutTrigger.current?.contains(target)) setFlyout(null);
      if (!account.current?.contains(target)) setAccountOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (flyout) { event.preventDefault(); setFlyout(null); flyoutTrigger.current?.focus(); }
      if (accountOpen) { event.preventDefault(); setAccountOpen(false); accountTrigger.current?.focus(); }
    };
    document.addEventListener("pointerdown", outside); document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [flyout, accountOpen]);

  function href(id: string) {
    const params = new URLSearchParams({ view: id, org: organization });
    return `?${params}`;
  }
  function navigate(event: MouseEvent<HTMLAnchorElement>, view: string) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onNavigate(view); setFlyout(null); setAccountOpen(false);
    if (smallScreen) { drawer.current?.close(); requestAnimationFrame(() => document.querySelector<HTMLHeadingElement>(".page-heading h1")?.focus()); }
  }
  function link(item: Item, inFlyout = false) {
    return <a key={item.id} href={href(item.id)} className={`workspace-link${activeTab === item.id ? " active" : ""}`}
      aria-label={t(item.label)} title={t(item.label)} aria-current={tab === item.id ? "page" : activeTab === item.id ? "location" : undefined}
      onClick={event => navigate(event, item.id)}>
      <Icon name={item.icon} /><span className="nav-text">{t(item.label)}</span>
      {!inFlyout && counts[item.id] !== undefined && <span className="nav-count">{formatNumber(counts[item.id])}</span>}
    </a>;
  }
  const rail = collapsed && !smallScreen;
  const prefix = smallScreen ? "mobile" : "desktop";
  const content = <>
    <div className="sidebar-header">{logo}<button type="button" className="icon-button sidebar-toggle"
      aria-label={t(smallScreen ? "收起导航菜单" : collapsed ? "展开侧边栏" : "收起侧边栏")}
      title={t(smallScreen ? "收起导航菜单" : collapsed ? "展开侧边栏" : "收起侧边栏")}
      aria-expanded={smallScreen || !collapsed} aria-controls={`${prefix}-workspace-navigation`}
      onClick={() => {
        if (smallScreen) { drawer.current?.close(); return; }
        setFlyout(null); setAccountOpen(false); onCollapsed(!collapsed);
        try { localStorage.setItem("tunnel.navigation.v1.collapsed", String(!collapsed)); } catch { /* Optional preference. */ }
      }}><Icon name={smallScreen ? "close" : "panel"} size={19} /></button></div>
    <div className="navigation-scope">
      {user.role === "admin" && scope === "organization" ? <label className="field"><span>{t("组织范围")}</span>
        <select aria-label={t("组织范围")} value={organization} onChange={event => onOrganization(event.target.value)}>
          {organizations.map(org => <option key={org.id} value={org.id}>{org.name}</option>)}
        </select></label> : <><span>{t("当前范围")}</span><strong>{scopeName}</strong><small>{t(scope === "personal" ? "仅本人" : scope === "global" ? "跨组织管理" : "组织范围")}</small></>}
    </div>
    <div className="sidebar-scroll" id={`${prefix}-workspace-navigation`}>
      <nav aria-label={t("工作空间")}>
        {link({ id: "overview", label: "概览", icon: "grid" })}
        {groups.map(group => <div className={`workspace-group${group.id === "global" ? " workspace-global" : ""}`} key={group.id}>
          <button type="button" className={`workspace-group-toggle${activeGroup === group.id ? " current" : ""}`}
            aria-label={t(group.label)} title={t(group.label)} data-group={group.id}
            aria-expanded={rail ? flyout?.id === group.id : openGroups.includes(group.id)} aria-controls={rail ? "workspace-flyout" : `${prefix}-group-${group.id}`}
            onClick={event => {
              if (rail) { flyoutTrigger.current = event.currentTarget; setFlyout(flyout?.id === group.id ? null : { id: group.id, top: event.currentTarget.getBoundingClientRect().top }); }
              else setOpenGroups(previous => previous.includes(group.id) ? previous.filter(id => id !== group.id) : [...previous, group.id]);
            }}><Icon name={group.icon} /><span className="nav-text">{t(group.label)}</span><Icon name="chevron" size={14} /></button>
          {!rail && <div className="workspace-group-items" id={`${prefix}-group-${group.id}`} hidden={!openGroups.includes(group.id)}>{group.items.map(item => link(item))}</div>}
        </div>)}
      </nav>
    </div>
    <div className="sidebar-footer">
      <nav aria-label={t("个人账户")}>{link({ id: "sessions", label: "我的登录设备", icon: "shield" })}</nav>
      <div className="profile" ref={account}>
        <button className="profile-trigger" ref={accountTrigger} type="button" aria-label={t("账户操作")} aria-expanded={accountOpen} aria-controls={`${prefix}-account-actions`} onClick={() => setAccountOpen(open => !open)}>
          <span className="avatar">{user.username.slice(0, 1).toUpperCase()}</span><span className="profile-details"><strong>{user.username}</strong><small>{user.role === "admin" ? t("全局管理员") : user.permissions?.some(p => p.endsWith(":manage") || p === "audit:read") ? t("组织操作员") : t("站点成员")}</small></span><Icon name="more" />
        </button>
        <div id={`${prefix}-account-actions`} className="account-actions" hidden={!accountOpen} onClick={event => { if ((event.target as Element).closest("button")) setAccountOpen(false); if (smallScreen && (event.target as Element).closest("button")) drawer.current?.close(); }}>{accountActions}</div>
      </div>
    </div>
    {rail && flyout && <div className="workspace-flyout" id="workspace-flyout" ref={flyoutElement} style={{ top: Math.max(16, Math.min(flyout.top, window.innerHeight - 260)) }}>
      <strong>{t(groups.find(group => group.id === flyout.id)?.label || "工作空间")}</strong>
      <nav aria-label={t(groups.find(group => group.id === flyout.id)?.label || "工作空间")}>{groups.find(group => group.id === flyout.id)?.items.map(item => link(item, true))}</nav>
    </div>}
  </>;
  return smallScreen ? <>
    <header className="mobile-navigation-bar">{logo}<button className="icon-button sidebar-toggle" aria-label={t("展开导航菜单")} aria-haspopup="dialog" aria-controls="navigation-drawer" onClick={() => drawer.current?.showModal()}><Icon name="panel" /></button></header>
    <dialog ref={drawer} className="navigation-drawer" id="navigation-drawer" aria-label={t("主导航")} onKeyDown={event => {
      if (event.key !== "Tab") return;
      const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], select:not(:disabled)')).filter(element => element.getClientRects().length);
      const first = controls[0], last = controls[controls.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === event.currentTarget)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }} onClick={event => {
      if (event.target !== event.currentTarget) return;
      const box = event.currentTarget.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) event.currentTarget.close();
    }}><aside className="sidebar" aria-label={t("主导航")}>{content}</aside></dialog>
  </> : <aside className="sidebar" aria-label={t("主导航")}>{content}</aside>;
}
