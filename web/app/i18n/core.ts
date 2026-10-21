import zhCN from "./zh-CN.json";
import { backendMessages } from "./backend-messages";
import en from "./en.json";
import ja from "./ja.json";
import zhTW from "./zh-TW.json";
import { type MessageKey } from "./messages";

export const locales = ["zh-CN", "zh-TW", "en", "ja"] as const;
export type Locale = typeof locales[number];
export const localeNames: Record<Locale, string> = {
  "zh-CN": "简体中文", "zh-TW": "繁體中文", en: "English", ja: "日本語",
};
export const defaultLocale: Locale = "zh-CN";
export const localeStorageKey = "tunnel.locale.v1";
export type Values = Record<string, string | number | boolean | null | undefined | MessageDescriptor>;
export type MessageDescriptor = { key: MessageKey; values?: Values };
export type Message = string | MessageDescriptor;
export type Translator = (message: Message | null | undefined, values?: Values) => string;
type Dictionary = Record<MessageKey, string>;
export const catalogs: Record<Locale, Dictionary> = {
  "zh-CN": zhCN,
  "zh-TW": zhTW, en, ja,
};
export function msg(key: MessageKey, values?: Values): MessageDescriptor { return { key, values }; }
export function isLocale(value: unknown): value is Locale { return locales.includes(value as Locale); }
export function detectLocale(languages: readonly string[]): Locale {
  for (const language of languages) {
    const tag = language.toLowerCase();
    if (/^zh($|-)/.test(tag)) return /(?:hant|tw|hk|mo)/.test(tag) ? "zh-TW" : "zh-CN";
    if (/^en($|-)/.test(tag)) return "en";
    if (/^ja($|-)/.test(tag)) return "ja";
  }
  return defaultLocale;
}
export function translate(locale: Locale, message: Message | null | undefined, values?: Values): string {
  if (message == null) return "";
  const original = typeof message === "string" ? message : message.key;
  const key = Object.hasOwn(backendMessages, original) ? backendMessages[original] : original;
  const params = typeof message === "string" ? values : message.values;
  const dictionary = catalogs[locale];
  let template = Object.hasOwn(dictionary, key) ? dictionary[key as MessageKey] : key;
  // Unknown server/diagnostic text is preserved; only known product messages are translated.
  if (template === key && key.startsWith("Error: ")) return translate(locale, key.slice(7), params);
  if (/^请求失败 \(\d+\)$/.test(key)) return translate(locale, "请求失败（{status}）", { status: key.match(/\d+/)![0] });
  template = template.replace(/\{(\w+), plural, one \{([^{}]*)\} other \{([^{}]*)\}\}/g, (_, name, one, other) => {
    const value = Number(params?.[name] ?? 0);
    return (new Intl.PluralRules(locale).select(value) === "one" ? one : other).replace(/#/g, new Intl.NumberFormat(locale).format(value));
  });
  return template.replace(/\{(\w+)\}/g, (placeholder, name) => {
    if (!params || !Object.hasOwn(params, name)) return placeholder;
    const value = params[name];
    if (typeof value === "object" && value !== null) return translate(locale, value);
    return typeof value === "number" ? new Intl.NumberFormat(locale).format(value) : String(value ?? "");
  });
}
export function formatDate(locale: Locale, value: string | number | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" }).format(date);
}
