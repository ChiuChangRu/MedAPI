/**
 * v266 關鍵字目錄（Jeremy 2026-12-12）：
 * (1) 首頁再按「MyWiki」切換資料夾／關鍵字模式；(2) 文字雲 160 個、面積加倍、7 天大熱門會動；
 * (3) 所有開發／改善案件都是關鍵字；(4) 預設＝關鍵字雲。node:sqlite 當 D1。
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readFile } from "node:fs/promises";

import { ensureFolderKeywords } from "../fieldlog/src/lib/keywords.js";
import { CLOUD_LIMIT, caseNameFromEntry, caseParentName, keywordCloud, syncCaseKeywords } from "../fieldlog/src/lib/keyword-graph.js";
import { normalizeEntityKey } from "../fieldlog/src/lib/kg.js";
import { ensureSchema, resetSchemaCacheForTests } from "../fieldlog/src/lib/schema.js";

const read = (p) => readFile(new URL(p, import.meta.url), "utf8");

function d1() {
  const sqlite = new DatabaseSync(":memory:");
  const stmt = (sql, args = []) => ({
    bind: (...next) => stmt(sql, next),
    async first() { return sqlite.prepare(sql).get(...args) ?? null; },
    async all() { return { results: sqlite.prepare(sql).all(...args) }; },
    async run() { const r = sqlite.prepare(sql).run(...args); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; },
  });
  return { sqlite, prepare: (sql) => stmt(sql), async batch(list) { return Promise.all(list.map((s) => s.run())); } };
}

const STAMP = "2026-12-14 02:00:00Z";
const daysAgo = (n) => new Date(Date.now() - n * 86400 * 1000).toISOString().replace("T", " ").slice(0, 19) + "Z";

async function seed() {
  resetSchemaCacheForTests();
  const db = d1();
  await ensureSchema(db, STAMP);
  const q = (sql, ...a) => db.sqlite.prepare(sql).run(...a);
  const t = "2026-10-01 00:00:00Z";
  const folder = (id, name, parent, category = "project") => q("INSERT INTO folders (id, name, type, category, parent_id, role, created_at) VALUES (?, ?, '其他', ?, ?, '', ?)", id, name, category, parent, t);
  folder(1, "檢體針", null);
  folder(2, "比對品", 1);
  folder(3, "親水塗層", null);
  folder(4, "PM工具", null);
  folder(5, "待分類專案", null);
  folder(6, "會議", null, "admin");
  const entry = (id, folderId, title, body = "", at = daysAgo(60)) => q("INSERT INTO entries (id, folder_id, title, fields_json, body, body_format, created_at) VALUES (?, ?, ?, '{}', ?, 'text', ?)", id, folderId, title, body, at);
  entry(10, 4, "PM資料｜組織切片器(半自動) v2 (261012)", JSON.stringify({ meta: { name: "組織切片器(半自動)", product: "檢體針" }, tasks: [] }));
  entry(11, 4, "PM資料｜全自動檢體針（草稿） v1", JSON.stringify({ meta: { name: "全自動檢體針（草稿）", product: "檢體針" } }));
  entry(12, 4, "PM資料｜抽痰管小兒滑動改善專案", JSON.stringify({ meta: { name: "抽痰管小兒滑動改善專案" } }));
  entry(13, 4, "PM資料｜PD(次世代) 分案1，防斷線", JSON.stringify({ meta: { name: "PD(次世代) 分案1，防斷線" } }));
  entry(14, 4, "PM組織｜邦特", "{}");
  entry(20, 2, "Argon 比對品", "", daysAgo(2));
  entry(21, 2, "Synergy 比對品", "", daysAgo(3));
  entry(22, 6, "週會", "", daysAgo(20));
  await ensureFolderKeywords(db, STAMP);
  return db;
}

// 名稱會被 cleanEntityName 正規化（全形逗號變半形），用 norm_key 找
const kw = (db, name) => db.sqlite.prepare("SELECT * FROM kg_entities WHERE norm_key = ?").get(normalizeEntityKey(name));

test("案件名稱：用 meta.name，去掉草稿與版本號；分案找母案", () => {
  assert.equal(caseNameFromEntry("PM資料｜組織切片器(半自動) v2 (261012)", '{"meta":{"name":"組織切片器(半自動)"}}'), "組織切片器(半自動)");
  assert.equal(caseNameFromEntry("PM資料｜全自動檢體針（草稿） v1", '{"meta":{"name":"全自動檢體針（草稿）"}}'), "全自動檢體針");
  assert.equal(caseNameFromEntry("PM資料｜HSG(7Fr) v3", "壞掉的 JSON"), "HSG(7Fr)");
  assert.equal(caseNameFromEntry("PM資料｜X", '{"meta":{"name":"抽痰管小兒滑動改善專案"},"tasks":[ 壞'), "抽痰管小兒滑動改善專案");
  assert.equal(caseParentName("PD(次世代) 分案1，防斷線"), "PD(次世代)");
  assert.equal(caseParentName("HSG(7Fr)"), "");
});

test("所有開發／改善案件都是啟用的關鍵字，案件記事掛上它，分案與產品接成上位關係", async () => {
  const db = await seed();
  const r = await syncCaseKeywords(db, STAMP);
  assert.equal(r.case_entries, 4, "只認「PM資料｜」開頭的記事");
  for (const name of ["組織切片器(半自動)", "全自動檢體針", "抽痰管小兒滑動改善專案", "PD(次世代) 分案1，防斷線", "PD(次世代)", "檢體針", "親水塗層"]) {
    const row = kw(db, name);
    assert.ok(row, `${name} 要是關鍵字`);
    assert.equal(row.kw_case, 1, `${name} 要標成案件`);
    assert.equal(row.kw_status, "active");
  }
  for (const name of ["PM工具", "待分類專案", "會議", "比對品"]) assert.equal(kw(db, name)?.kw_case ?? 0, 0, `${name} 不是案件`);
  assert.equal(kw(db, "組織切片器(半自動)").kw_kind, "品項");
  const tagged = db.sqlite.prepare("SELECT state, source FROM entry_keywords WHERE entry_id = 12 AND keyword_id = ?").get(kw(db, "抽痰管小兒滑動改善專案").id);
  assert.deepEqual({ ...tagged }, { state: "effective", source: "case" });
  const up = (from) => db.sqlite.prepare("SELECT k.name FROM keyword_links l JOIN kg_entities k ON k.id = l.to_id WHERE l.from_id = ? AND l.link_type = 'broader'").all(kw(db, from).id).map((x) => x.name);
  assert.deepEqual(up("PD(次世代) 分案1，防斷線"), ["PD(次世代)"]);
  assert.ok(up("組織切片器(半自動)").includes("檢體針"));
  // 重跑不重複、不出錯
  await syncCaseKeywords(db, STAMP);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM kg_entities WHERE name = 'PD(次世代)'").get().n, 1);
});

test("文字雲：上限 160、案件一定列入（0 筆也在）、最近 7 天前幾名且至少 2 筆標 hot", async () => {
  assert.equal(CLOUD_LIMIT, 160);
  const db = await seed();
  await syncCaseKeywords(db, STAMP);
  const words = await keywordCloud(db);
  const by = new Map(words.map((w) => [w.name, w]));
  assert.ok(by.has("抽痰管小兒滑動改善專案"), "案件就算 30 天沒記事也要在文字雲");
  assert.equal(by.get("抽痰管小兒滑動改善專案").count, 0);
  assert.equal(by.get("抽痰管小兒滑動改善專案").case, true);
  assert.equal(by.get("比對品").week, 2);
  assert.equal(by.get("比對品").hot, true, "7 天內 2 筆");
  assert.equal(by.get("會議")?.hot ?? false, false, "20 天前的不算一週熱門");
});

test("前台：預設關鍵字、MyWiki 再按一次切換、電腦版首頁關鍵字模式、熱門動畫、面積加倍", async () => {
  const js = await read("../fieldlog/public/keyword-directory.js");
  const app = await read("../fieldlog/public/app.js");
  const css = await read("../fieldlog/public/home.css");
  const html = await read("../fieldlog/public/index.html");
  assert.match(js, /saved = localStorage\.getItem\(MODE_KEY\) \|\| "keywords"/, "預設＝關鍵字雲");
  assert.match(js, /MODE_KEY = "fieldlog\.dirMode\.v266"/, "舊版存的「資料夾」不沿用");
  assert.match(js, /window\.toggleKeywordMode = /);
  assert.match(app, /atHome && typeof window\.toggleKeywordMode === "function"/);
  assert.match(js, /classList\.toggle\("kwd-home-mode", kw\)/);
  assert.match(css, /body\.kwd-home-mode #home-main-sections > \.home-toolbar-files \{ display: block; \}/);
  assert.match(css, /\.kwd-hot \{ animation: kwd-pulse/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(js, /Math\.min\(920, Math\.max\(520, width \* 1\.1\)\)/, "高度是 v264 的兩倍");
  assert.doesNotMatch(html, /id="kwd-overlay"/, "v265 的大視窗拿掉了");
  assert.match(html, /id="btn-dir-keywords" aria-pressed="true"/);
});

test("v269 文字雲：字距拉開、約佔空白 85%、同型別同色（五色色相分開）", async () => {
  const js = await read("../fieldlog/public/keyword-directory.js");
  assert.match(js, /w: Math\.round\(width \* 0\.92\), h: Math\.round\(height \* 0\.92\)/, "排字範圍 92%×92% ≈ 85%");
  assert.match(js, /\\u3000\$\{w\.name\}\\u3000/, "每個字左右補空白");
  assert.match(js, /minSize: 12/, "不畫看不清的小點");
  assert.match(js, /color: \(word, weight, fontSize, distance, theta, extra\) => color\(byId\.get\(Number\(extra\?\.\[0\]\)\)\?\.kind\)/, "顏色只看型別");
  const colors = js.match(/const KIND_COLORS = \{([^}]+)\}/)[1].match(/#[0-9a-f]{6}/gi);
  assert.equal(new Set(colors).size, 5);
});
