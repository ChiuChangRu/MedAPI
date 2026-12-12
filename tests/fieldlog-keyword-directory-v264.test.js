/**
 * v264 關鍵字目錄：五種型別、關鍵字關係（資料夾轉上位、共同出現轉旁系、不能循環）、
 * 30 天文字雲、局部關係圖 API、首頁切換與 MCP 工具。node:sqlite 當 D1。
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readFile } from "node:fs/promises";

import fieldlogWorker from "../fieldlog/src/worker.js";
import { ensureFolderKeywords } from "../fieldlog/src/lib/keywords.js";
import { keywordCloud, keywordGraph, keywordKind, setKeywordKind, syncKeywordLinks, wouldCycle } from "../fieldlog/src/lib/keyword-graph.js";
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
const recent = new Date(Date.now() - 3 * 86400 * 1000).toISOString().replace("T", " ").slice(0, 19) + "Z";

async function seed() {
  resetSchemaCacheForTests();
  const db = d1();
  await ensureSchema(db, STAMP);
  const q = (sql, ...a) => db.sqlite.prepare(sql).run(...a);
  const t = "2026-12-01 00:00:00Z";
  const folder = (id, name, parent) => q("INSERT INTO folders (id, name, type, category, parent_id, role, created_at) VALUES (?, ?, '其他', 'project', ?, '', ?)", id, name, parent, t);
  folder(1, "檢體針", null);
  folder(2, "比對品", 1);
  folder(3, "設計輸入", 1);
  folder(4, "3P針具購買", 1);
  folder(5, "全自動檢體針", null);
  folder(6, "比對品", 5); // 同名：同一個關鍵字會有兩個上位詞
  folder(7, "拉拔試驗", null);
  // 會形成循環的資料夾：甲／乙 與 乙／甲
  folder(8, "甲專案", null);
  folder(9, "乙專案", 8);
  folder(10, "乙專案", null);
  folder(11, "甲專案", 10);
  q("INSERT INTO folders (id, name, type, category, parent_id, role, created_at) VALUES (99, '⏳ 待分類', '其他', 'misc', NULL, 'staging', ?)", t);
  const entry = (id, folderId, title, at = recent) => q("INSERT INTO entries (id, folder_id, title, fields_json, body, body_format, created_at) VALUES (?, ?, ?, '{}', '', 'html', ?)", id, folderId, title, at);
  entry(100, 2, "Argon 比對品");
  entry(101, 2, "Synergy 比對品");
  entry(102, 3, "設計輸入草案", "2026-08-01 00:00:00Z");
  entry(103, 4, "針具請購");
  entry(104, 7, "拉拔試驗條件");
  await ensureFolderKeywords(db, STAMP);
  return db;
}

const kwId = (db, name) => Number(db.sqlite.prepare("SELECT id FROM kg_entities WHERE name = ?").get(name).id);
const tag = (db, entryId, name) => db.sqlite.prepare(
  "INSERT OR IGNORE INTO entry_keywords (entry_id, keyword_id, state, source, created_at, updated_at) VALUES (?, ?, 'effective', 'agent1', ?, ?)"
).run(entryId, kwId(db, name), STAMP, STAMP);

test("五種型別：設定過的優先，否則依名稱推定，推不出來是主題", () => {
  assert.equal(keywordKind({ name: "3P針具購買" }), "事務");
  assert.equal(keywordKind({ name: "設計輸入" }), "階段");
  assert.equal(keywordKind({ name: "比對品" }), "階段");
  assert.equal(keywordKind({ name: "高壓注射筒_送件前報告" }), "文件");
  assert.equal(keywordKind({ name: "LOCTITE", type_label: "材料" }), "品項");
  assert.equal(keywordKind({ name: "檢體針" }), "主題");
  assert.equal(keywordKind({ name: "檢體針", kw_kind: "品項" }), "品項");
  assert.equal(keywordKind({ name: "檢體針", kw_kind: "亂寫" }), "主題");
});

test("關係：資料夾上下層轉上位詞（同名可有多個上位）、共同出現轉旁系、不會形成循環", async () => {
  const db = await seed();
  tag(db, 100, "拉拔試驗"); // 比對品記事也掛拉拔試驗 → 旁系
  tag(db, 101, "拉拔試驗");
  const out = await syncKeywordLinks(db, STAMP);
  assert.ok(out.broader >= 5);
  assert.equal(out.skipped_cycles, 1, "甲乙互為上位的第二條被擋下");
  const parentsOf = (name) => db.sqlite.prepare(
    "SELECT k.name FROM keyword_links l JOIN kg_entities k ON k.id = l.to_id WHERE l.from_id = ? AND l.link_type = 'broader' ORDER BY k.name"
  ).all(kwId(db, name)).map((r) => r.name);
  assert.deepEqual(parentsOf("比對品"), ["全自動檢體針", "檢體針"]);
  assert.equal(await wouldCycle(db, kwId(db, "檢體針"), kwId(db, "比對品")), true);
  const rel = db.sqlite.prepare("SELECT weight FROM keyword_links WHERE link_type = 'related' AND ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?))")
    .get(kwId(db, "比對品"), kwId(db, "拉拔試驗"), kwId(db, "拉拔試驗"), kwId(db, "比對品"));
  assert.equal(rel.weight, 2);
  // 使用者手動加的不會被重算蓋掉
  db.sqlite.prepare("INSERT INTO keyword_links (from_id, to_id, link_type, source, confirmed, created_at) VALUES (?, ?, 'broader', 'user', 1, ?)").run(kwId(db, "拉拔試驗"), kwId(db, "檢體針"), STAMP);
  await syncKeywordLinks(db, STAMP);
  assert.deepEqual(parentsOf("拉拔試驗"), ["檢體針"]);
});

test("局部關係圖：源頭、子代依型別分泳道（階段依時間）、旁系不含上下層且最多 5 個、記事", async () => {
  const db = await seed();
  tag(db, 100, "拉拔試驗");
  await syncKeywordLinks(db, STAMP);
  const g = await keywordGraph(db, kwId(db, "檢體針"));
  assert.equal(g.center.name, "檢體針");
  assert.deepEqual(g.parents, []);
  const lane = (kind) => g.children.find((l) => l.kind === kind)?.items.map((n) => n.name) || [];
  assert.deepEqual(lane("階段"), ["設計輸入", "比對品"], "階段依第一次出現的時間排");
  assert.deepEqual(lane("事務"), ["3P針具購買"]);
  const cmp = await keywordGraph(db, kwId(db, "比對品"));
  assert.deepEqual(cmp.parents.map((n) => n.name).sort(), ["全自動檢體針", "檢體針"]);
  assert.deepEqual(cmp.related.map((n) => n.name), ["拉拔試驗"], "旁系不含源頭");
  assert.equal(cmp.entries.length, 2);
  assert.ok(cmp.related.length <= 5);
  // 改型別
  assert.equal(await setKeywordKind(db, kwId(db, "比對品"), "品項", STAMP), true);
  const again = await keywordGraph(db, kwId(db, "檢體針"));
  assert.ok(again.children.find((l) => l.kind === "品項").items.some((n) => n.name === "比對品"));
});

test("文字雲：只算最近 30 天，字的排名與型別", async () => {
  const db = await seed();
  const words = await keywordCloud(db);
  const names = words.map((w) => w.name);
  assert.ok(names.includes("比對品"));
  assert.ok(!names.includes("設計輸入"), "8 月的記事不在 30 天內");
  assert.equal(words[0].rank, 1);
  assert.ok(words.every((w) => ["品項", "階段", "事務", "文件", "主題"].includes(w.kind)));
});

test("API：/keywords/cloud、/keywords/:id/graph、依名稱查、改型別", async () => {
  const db = await seed();
  const call = async (path, init = {}) => {
    const res = await fieldlogWorker.fetch(new Request(`https://mywiki.example.dev/api${path}`, {
      method: init.method || "GET", headers: { "x-pin": "1234", "content-type": "application/json" }, body: init.body,
    }), { FIELD_PIN: "1234", DB: db });
    return { status: res.status, body: await res.json() };
  };
  const cloud = await call("/keywords/cloud");
  assert.equal(cloud.status, 200);
  assert.ok(cloud.body.words.length > 0);
  const id = kwId(db, "檢體針");
  const graph = await call(`/keywords/${id}/graph`);
  assert.equal(graph.status, 200, JSON.stringify(graph.body));
  assert.equal(graph.body.center.id, id);
  assert.ok(graph.body.children.length > 0, "第一次打開時自動算關係");
  const byName = await call(`/keywords/graph?name=${encodeURIComponent("檢體針")}`);
  assert.equal(byName.body.center.id, id);
  assert.equal((await call("/keywords/graph?name=不存在的詞")).status, 404);
  const kind = await call(`/keywords/${id}/kind`, { method: "POST", body: JSON.stringify({ kind: "品項" }) });
  assert.equal(kind.status, 200);
  assert.equal((await call(`/keywords/${id}/kind`, { method: "POST", body: JSON.stringify({ kind: "亂寫" }) })).status, 400);
});

test("前台：首頁有資料夾／關鍵字切換、文字雲用 wordcloud2.js、版本號與預快取一致", async () => {
  const html = await read("../fieldlog/public/index.html");
  const sw = await read("../fieldlog/public/sw.js");
  const js = await read("../fieldlog/public/keyword-directory.js");
  assert.match(html, /id="btn-dir-folders"/);
  assert.match(html, /id="btn-dir-keywords"/);
  assert.match(html, /id="keyword-directory"/);
  assert.match(html, /wordcloud@1\.2\.3\/src\/wordcloud2\.js/);
  const version = html.match(/keyword-directory\.js\?v=(\d+)/)[1];
  assert.match(sw, new RegExp(`"keyword-directory\\.js\\?v=${version}"`));
  assert.match(js, /\/keywords\/cloud/);
  assert.match(js, /\/keywords\/\$\{Number\(id\)\}\/graph/);
  assert.match(js, /window\.WordCloud\?\.isSupported/, "載不到函式庫時退回簡易版");
});

test("電腦版：首頁的「Wiki 檔案」被隱藏，所以左側欄要有關鍵字目錄按鈕與大視窗（v265）", async () => {
  const html = await read("../fieldlog/public/index.html");
  const css = await read("../fieldlog/public/style.css");
  const js = await read("../fieldlog/public/keyword-directory.js");
  assert.match(css, /\.home-toolbar-files \{ display: none; \}/, "前提：電腦版隱藏 Wiki 檔案區");
  const aside = html.slice(html.indexOf('id="desktop-folder-tree"') - 600, html.indexOf('id="desktop-folder-tree"'));
  assert.match(aside, /id="desktop-keywords"/, "按鈕要在左側欄資料夾樹上方");
  assert.match(html, /id="kwd-overlay"[^>]*hidden/);
  assert.match(html, /id="kwd-overlay-body"/);
  assert.match(js, /\$\("desktop-keywords"\)\?\.addEventListener\("click"/);
  assert.match(js, /ev\.key === "Escape"/);
});

test("MCP：keyword_graph 工具存在且是唯讀", async () => {
  const mcp = await read("../mcp/src/worker.js");
  assert.match(mcp, /name: "keyword_graph"/);
  const writes = mcp.match(/const WRITE_TOOL_NAMES = new Set\(\[([\s\S]*?)\]\)/)?.[1] || "";
  assert.doesNotMatch(writes, /keyword_graph/);
});
