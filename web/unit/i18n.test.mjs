import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";

const root = new URL("../app/", import.meta.url);
const require = createRequire(import.meta.url);
const modules = new Map();
function load(file) {
  const url = new URL(file, root);
  if (modules.has(url.href)) return modules.get(url.href);
  if (file.endsWith(".json")) return JSON.parse(readFileSync(url, "utf8"));
  const result = {};
  modules.set(url.href, result);
  const source = ts.transpileModule(readFileSync(url, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
  new Function("require", "exports", source)((name) => name.startsWith(".") ? load(new URL(name.endsWith(".json") ? name : name + ".ts", url).pathname.slice(root.pathname.length)) : require(name), result);
  return result;
}
const { messages } = load("i18n/messages.ts");
const { catalogs, locales, detectLocale, translate, msg, formatDate } = load("i18n/core.ts");
const placeholders = (value) => [...new Set([...value.matchAll(/\{(\w+)(?:\}|, plural,)/g)].map(m => m[1]))].sort();

test("all four catalogs are complete and retain identical interpolation parameters", () => {
  assert.equal(new Set(messages).size, messages.length);
  for (const locale of locales) {
    assert.deepEqual(Object.keys(catalogs[locale]).sort(), [...messages].sort());
    for (const key of messages) {
      assert(catalogs[locale][key].trim(), `${locale}: ${key}`);
      assert.deepEqual(placeholders(catalogs[locale][key]), placeholders(key), `${locale}: ${key}`);
      if (locale === "en") assert(!/\p{Script=Han}/u.test(catalogs[locale][key]), key);
    }
  }
});
test("every static translation call refers to a catalog entry and JSX contains no hardcoded Chinese copy", () => {
  function inspect(file) {
    const source = readFileSync(new URL(file, root), "utf8");
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    function visit(node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ["t", "msg"].includes(node.expression.text) && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
        assert(Object.hasOwn(catalogs.en, node.arguments[0].text), `${file}: ${node.arguments[0].text}`);
      }
      if (file !== "layout.tsx" && ts.isStringLiteral(node) && /\p{Script=Han}/u.test(node.text)) {
        assert(Object.hasOwn(catalogs.en, node.text), `${file}: uncatalogued message ${node.text}`);
      }
      if (ts.isJsxText(node)) assert(!/\p{Script=Han}/u.test(node.text), `${file}: untranslated JSX`);
      if (ts.isJsxAttribute(node) && node.initializer && ts.isStringLiteral(node.initializer)) assert(!/\p{Script=Han}/u.test(node.initializer.text), `${file}: untranslated attribute`);
      ts.forEachChild(node, visit);
    }
    visit(ast);
  }
  for (const file of readdirSync(root).filter(name => /\.tsx?$/.test(name))) inspect(file);
  inspect("i18n/provider.tsx");
});
test("browser language detection respects preference order and Chinese script variants", () => {
  for (const tag of ["zh-TW", "zh-HK", "zh-MO", "zh-Hant", "zh-Hant-HK"]) assert.equal(detectLocale([tag]), "zh-TW");
  for (const tag of ["zh-CN", "zh-SG", "zh-Hans", "zh"]) assert.equal(detectLocale([tag]), "zh-CN");
  assert.equal(detectLocale(["fr-FR", "ja-JP", "en-US"]), "ja");
  assert.equal(detectLocale(["en-GB", "ja"]), "en");
  assert.equal(detectLocale(["de"]), "zh-CN");
});
test("state descriptors translate recursively without changing values or technical diagnostics", () => {
  const notice = msg("HTTP 可达 · HTTP {value1}{value2}", { value1: 200, value2: msg("，请检查业务状态") });
  assert.match(translate("en", notice), /check business health/);
  assert.match(translate("ja", notice), /稼働状態/);
  assert.equal(translate("en", "{value1} 个应用", { value1: 1 }), "1 application");
  assert.equal(translate("en", "{value1} 个应用", { value1: 1024 }), "1,024 applications");
  const value = '<script>{value2}</script>';
  assert.equal(translate("en", "目标：{value1}", { value1: value }), `Target: ${value}`);
  assert.equal(translate("ja", "Error: invalid username or password"), "ユーザー名またはパスワードが正しくありません。");
  assert.equal(translate("en", "请求失败 (503)"), "Request failed (503)");
  assert.equal(translate("ja", "dial tcp 10.0.0.1:8080: connection refused"), "dial tcp 10.0.0.1:8080: connection refused");
});
test("date formatting follows the chosen language and handles invalid timestamps", () => {
  const stamp = "2026-10-21T12:34:56Z";
  for (const locale of locales) assert.equal(formatDate(locale, stamp), new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" }).format(new Date(stamp)));
  assert.equal(formatDate("en", "invalid"), "—");
});
