/**
 * v268 關係圖下方記事清單改 Roam 式（Jeremy 2026-12-13）：全部記事、依所在資料夾分組、
 * 共同關鍵字篩選鈕（每筆都有的上位詞不列）、【AI彙整】帶原記事 id 讓前台收在原記事底下。
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readFile } from "node:fs/promises";

import { ensureFolderKeywords } from "../fieldlog/src/lib/keywords.js";
import { keywordGraph } from "../fieldlog/src/lib/keyword-graph.js";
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

async function seed() {
  resetSchemaCacheForTests();
  const db = d1();
  await ensureSchema(db, STAMP);
  const q = (sql, ...a) => db.sqlite.prepare(sql).run(...a);
  const t = "2026-10-01 00:00:00Z";
  const folder = (id, name, parent) => q("INSERT INTO folders (id, name, type, category, parent_id, role, created_at) VALUES (?, ?, '其他', 'project', ?, '', ?)", id, name, parent, t);
  folder(1, "專案", null);
  folder(2, "檢體針", 1);
  folder(3, "比對品", 2);
  const entry = (id, folderId, title, body = "", at = t) => q("INSERT INTO entries (id, folder_id, title, fields_json, body, body_format, created_at) VALUES (?, ?, ?, '{}', ?, 'text', ?)", id, folderId, title, body, at);
  entry(10, 2, "檢體針Medica", "", "2026-11-25 00:00:00Z");
  entry(11, 2, "【AI彙整】檢體針Medica（2026-11-25）", "原記事（entry 10，2026-11-25）\n整理…", "2026-11-27 00:00:00Z");
  entry(12, 3, "Argon 比對品", "", "2026-11-23 00:00:00Z");
  for (let i = 0; i < 40; i++) entry(100 + i, 2, `舊記事 ${i}`, "", "2026-08-01 00:00:00Z");
  await ensureFolderKeywords(db, STAMP);
  return db;
}

test("清單：全部記事（不只 30 筆）、AI彙整帶原記事 id、篩選鈕不列每筆都有的上位詞", async () => {
  const db = await seed();
  const kid = Number(db.sqlite.prepare("SELECT id FROM kg_entities WHERE name = '檢體針'").get().id);
  const g = await keywordGraph(db, kid, { entryLimit: 300 });
  assert.equal(g.entries.length, 43, "40 筆舊記事＋3 筆都要列");
  assert.equal(g.entry_total, 43);
  const aiItem = g.entries.find((e) => e.id === 11);
  assert.equal(aiItem.source_id, 10);
  assert.equal(g.entries.find((e) => e.id === 10).source_id, null);
  const names = g.ref_filters.map((f) => f.name);
  assert.ok(names.includes("比對品"), "子資料夾的關鍵字可以拿來篩選");
  assert.ok(!names.includes("專案"), "每筆都有的上位詞沒有篩選作用");
  const argon = g.entries.find((e) => e.id === 12);
  assert.ok(argon.kw.length >= 1);
  assert.equal(argon.primary, false);
  assert.equal(g.entries.find((e) => e.id === 10).primary, true);
});

test("前台：依資料夾分組可收合、篩選鈕、AI彙整收在原記事下；API 要全部記事", async () => {
  const js = await read("../fieldlog/public/keyword-directory.js");
  const worker = await read("../fieldlog/src/worker.js");
  assert.match(js, /function renderRefs\(g\)/);
  assert.match(js, /<details class="kwd-ref-group/);
  assert.match(js, /data-ref-kw=/);
  assert.match(js, /e\.source_id && byId\.has\(e\.source_id\)/);
  assert.match(worker, /keywordGraph\(db, keywordId, \{ entryLimit: 300 \}\)/);
});
