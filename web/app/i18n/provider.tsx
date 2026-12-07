"use client";

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { defaultLocale, detectLocale, formatDate, isLocale, localeNames, locales, localeStorageKey, translate, type Locale, type Translator } from "./core";
export type { Message, Translator } from "./core";

type I18n = {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: Translator;
  formatDate: (value: string | number | Date) => string;
  formatNumber: (value: number) => string;
};
const I18nContext = createContext<I18n | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  // Static export and the first hydration render share one deterministic locale.
  const [locale, updateLocale] = useState<Locale>(defaultLocale);
  useEffect(() => {
    let saved: string | null = null;
    try { saved = localStorage.getItem(localeStorageKey); } catch { /* Storage is optional. */ }
    updateLocale(isLocale(saved) ? saved : detectLocale(navigator.languages));
    const sync = (event: StorageEvent) => {
      if (event.key === localeStorageKey) updateLocale(isLocale(event.newValue) ? event.newValue : detectLocale(navigator.languages));
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  const value = useMemo<I18n>(() => ({
    locale,
    setLocale(next) {
      if (!isLocale(next)) return;
      updateLocale(next);
      try { localStorage.setItem(localeStorageKey, next); } catch { /* Keep switching usable without storage. */ }
    },
    t: (message, values) => translate(locale, message, values),
    formatDate: (date) => formatDate(locale, date),
    formatNumber: new Intl.NumberFormat(locale).format,
  }), [locale]);
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);
  return <>
    <title>{`Tunnel · ${value.t("多站点访问网关")}`}</title>
    <meta name="description" content={value.t("一个入口，连接分散的站点与应用。")} />
    <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
  </>;
}
export function useI18n(): I18n {
  const context = useContext(I18nContext);
  if (!context) throw new Error("I18nProvider is required");
  return context;
}
export function LanguageSwitcher() {
  const { locale, setLocale, t } = useI18n();
  return <label className="language-switcher">
    <span aria-hidden="true">◎</span>
    <select aria-label={t("语言")} value={locale} onChange={(event) => setLocale(event.target.value as Locale)}>
      {locales.map((item) => <option key={item} value={item} lang={item}>{localeNames[item]}</option>)}
    </select>
  </label>;
}
