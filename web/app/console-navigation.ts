"use client";

import { useCallback, useEffect, useState } from "react";

const views = new Set([
  "overview", "sites", "services", "sessions", "history", "agents",
  "users", "groups", "bulk", "organizations", "roles", "administrators", "audit", "member-sessions", "cluster",
]);
type ConsoleLocation = { tab: string; search: string; siteFilter: string; organization: string };
const initial: ConsoleLocation = { tab: "overview", search: "", siteFilter: "", organization: "default" };

function readLocation(): ConsoleLocation {
  const params = new URL(window.location.href).searchParams;
  const view = params.get("view") || "overview";
  return {
    tab: views.has(view) ? view : "overview",
    search: params.get("q") || "",
    siteFilter: params.get("site") || "",
    organization: params.get("org") || "default",
  };
}

// The URL is the source for consecutive changes within the same browser event,
// including a panel change followed by clearing its filters.
export function useConsoleNavigation() {
  const [location, setLocation] = useState(initial);
  useEffect(() => {
    const restore = () => setLocation(readLocation());
    restore();
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);

  const change = useCallback((patch: Partial<ConsoleLocation>, push = false) => {
    const previous = readLocation();
    const next = { ...previous, ...patch };
    const url = new URL(window.location.href);
    for (const [key, value] of [
      ["view", next.tab === "overview" ? "" : next.tab],
      ["q", next.search], ["site", next.siteFilter],
      ["org", next.organization === "default" ? "" : next.organization],
    ]) {
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    if (url.href !== window.location.href) {
      window.history[push && (previous.tab !== next.tab || previous.organization !== next.organization) ? "pushState" : "replaceState"](null, "", url);
    }
    setLocation(next);
  }, []);

  const setTab = useCallback((tab: string, replace = false) => change({ tab }, !replace), [change]);
  const setOrganization = useCallback((organization: string, replace = false) => change({ organization }, !replace), [change]);
  const setSearch = useCallback((search: string) => change({ search }), [change]);
  const setSiteFilter = useCallback((siteFilter: string) => change({ siteFilter }), [change]);
  return { ...location, setTab, setSearch, setSiteFilter, setOrganization };
}
