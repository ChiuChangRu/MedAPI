/**
 * v262 關鍵字特徵分類：兩個分類代理人交叉核對、傳統目錄（資料夾由關鍵字推導）、詞典管理員排名、工作日。
 * node:sqlite 當 D1、假 AI 依模型回指定內容。
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  KEYWORD_MODEL, agent1Match, decideKeywords, explicitTags, isWorkday, keywordRanking, parseAgent2,
  placeFolder, runKeywordFiling, soloAllowed, sourceEntryId, taipeiDay,
} from "../fieldlog/src/lib/keywords.js";
import { ensureSchema, resetSchemaCacheForTests } from "../fieldlog/src/lib/schema.js";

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

async function seed() {
  resetSchemaCacheForTests();
  const db = d1();
  await ensureSchema(db, "2026-12-14 00:00:00Z");
  const q = (sql, ...a) => db.sqlite.prepare(sql).run(...a);
  const t = "2026-12-01 00:00:00Z";
  q("INSERT INTO folders (id, name, type, category, parent_id, role, created_at) VALUES (1, '檢體針', '其他專案', 'project', NULL, '', ?)", t);
  q("INSERT INTO folders (id, name, type, category, parent_id, role, created_at) VALUES (2, '比對品', '其他', 'project', 1, '', ?)", t);
  q("INSERT INTO folders (id, name, type, category, parent_id, role, created_at) VALUES (3, '週會', 'CVC', 'routine_report', NULL, '', ?)", t);
  q("INSERT INTO folders (id, name, type, category, parent_id, role, created_at) VALUES (4, '錄音', '其他', 'routine_report', 3, '', ?)", t);
  q("INSERT INTO folders (id, name, type, category, parent_id, role, created_at) VALUES (5, '臨時會議', 'CVC', 'routine_report', NULL, '', ?)", t);
  q("INSERT INTO folders (id, name, type, category, parent_id, role, created_at) VALUES (6, '錄音', '其他', 'routine_report', 5, '', ?)", t);
  q("INSERT INTO folders (id, name, type, category, parent_id, role, created_at) VALUES (9, '⏳ 待分類', '其他', 'misc', NULL, 'staging', ?)", t);
  // 既有記事：放在 檢體針／比對品
  q("INSERT INTO entries (id, folder_id, title, fields_json, body, body_format, created_at) VALUES (1, 2, 'Synergy 比對品規格', '{}', '', 'html', ?)", t);
  // 待分類：講檢體針比對品
  q("INSERT INTO entries (id, folder_id, title, fields_json, body, body_format, created_at) VALUES (10, 9, '比對品購買', '{}', '<p>檢體針比對品要再買 3 支</p>', 'html', ?)", t);
  // 沒資料夾：錄音，兩個「錄音」資料夾分不出來
  q("INSERT INTO entries (id, folder_id, title, fields_json, body, body_format, created_at) VALUES (11, NULL, '錄音 11/16 09:09', '{}', '<p>今天錄音討論</p>', 'html', ?)", t);
  // 明確指定
  q("INSERT INTO entries (id, folder_id, title, fields_json, body, body_format, created_at) VALUES (12, 9, '#週會 本週進度', '{}', '', 'html', ?)", t);
  return db;
}

function fakeAi(byEntryTitle) {
  const calls = [];
  return {
    calls,
    run: async (model, input) => {
      calls.push(model);
      if (model !== KEYWORD_MODEL) return {};
      const user = input.messages[1].content;
      for (const [title, answer] of Object.entries(byEntryTitle)) if (user.includes(title)) return { response: JSON.stringify(answer) };
      return { response: "{}" };
    },
  };
}

test("工作日：台灣週一至週五，週末與辦公日曆的放假日不跑", async () => {
  const db = await seed();
  assert.equal(taipeiDay("2026-12-13T18:00:00Z").date, "2026-12-14"); // UTC 週日 18:00＝台灣週一 02:00
  assert.equal((await isWorkday(db, "2026-12-13T18:00:00Z")).workday, true);
  assert.equal((await isWorkday(db, "2026-12-12T03:00:00Z")).workday, false); // 台灣週六
  db.sqlite.prepare("INSERT INTO workday_calendar (date, is_off, name) VALUES ('2026-12-25', 1, '行憲紀念日')").run();
  const xmas = await isWorkday(db, "2026-12-25T03:00:00Z");
  assert.equal(xmas.workday, false);
  assert.match(xmas.reason, /行憲紀念日/);
});

test("明確指定與短詞規則", () => {
  assert.deepEqual(explicitTags("#檢體針 規格", ""), ["檢體針"]);
  assert.deepEqual(explicitTags("會議", "歸檔：高壓注射筒\n其他"), ["高壓注射筒"]);
  assert.equal(soloAllowed("錄音"), false);
  assert.equal(soloAllowed("管理"), false);
  assert.equal(soloAllowed("檢體針"), true);
});

test("代理人一比對標題、檔名與內文前段；明確指定得最高分", () => {
  const dict = [{ id: 1, name: "檢體針", aliases_json: "[]" }, { id: 2, name: "NOF", aliases_json: "[\"日油\"]" }, { id: 3, name: "週會", aliases_json: "[]" }];
  const hits = agent1Match({ title: "檢體針規格", filenames: ["日油報價.pdf"], bodyHead: "", explicit: ["週會"] }, dict);
  assert.deepEqual(hits.map((h) => h.id), [3, 1, 2]);
  assert.equal(hits[0].explicit, true);
});

test("代理人二：詞典詞對應 id，新詞只當候選，一般詞丟掉", () => {
  const dict = [{ id: 1, name: "檢體針", aliases_json: "[]" }];
  const out = parseAgent2(JSON.stringify({ keywords: [{ name: "檢體針", salience: 3 }, { name: "測試" }], new: [{ name: "Synergy Surgical", type: "廠商" }] }), dict);
  assert.deepEqual(out.picks.map((p) => p.id), [1]);
  assert.deepEqual(out.fresh.map((f) => f.name), ["Synergy Surgical"]);
});

test("單一代理人判定：可單獨決定的詞生效，泛用詞與相似記事只當輔助，原記事關鍵字生效", () => {
  const dict = new Map([[1, { solo_ok: true }], [2, { solo_ok: false }], [3, { solo_ok: true }], [4, { solo_ok: true }]]);
  const { keywords, primary } = decideKeywords({
    hits: [{ id: 1, score: 3.5, matched: "檢體針" }, { id: 2, score: 1.5, matched: "錄音" }],
    refs: [{ id: 3, score: 1 }], inherited: [4], dict,
  });
  const state = Object.fromEntries(keywords.map((k) => [k.id, `${k.state}:${k.source}`]));
  assert.deepEqual(state, { 1: "effective:agent1", 2: "pending:agent1", 3: "pending:neighbor", 4: "effective:source" });
  assert.equal(primary, 1);
  const explicit = decideKeywords({ hits: [{ id: 2, score: 10, explicit: true }], dict });
  assert.equal(explicit.keywords[0].state, "effective", "明確指定的泛用詞也生效");
});

test("【AI彙整】找得到原記事 id；一般記事不算", () => {
  assert.equal(sourceEntryId("【AI彙整】錄音 11/24", "⚠ AI 自動彙整，非原始紀錄，引用前請回原記事（entry 875）確認。"), 875);
  assert.equal(sourceEntryId("【AI彙整】檢體臻臨時會議", "引用前請回原記事（entry 794「檢體臻臨時會議」）確認"), 794);
  assert.equal(sourceEntryId("會議紀錄", "原記事（entry 875）"), null);
});

test("傳統目錄：上層關鍵字也命中的較深資料夾勝出；同名資料夾分不出來就回 null", () => {
  const folders = [{ id: 1, parent_id: null }, { id: 2, parent_id: 1 }, { id: 3, parent_id: null }, { id: 4, parent_id: 3 }, { id: 5, parent_id: null }, { id: 6, parent_id: 5 }];
  const maps = [{ folder_id: 1, keyword_id: 10 }, { folder_id: 2, keyword_id: 20 }, { folder_id: 3, keyword_id: 30 }, { folder_id: 4, keyword_id: 40 }, { folder_id: 5, keyword_id: 50 }, { folder_id: 6, keyword_id: 40 }];
  assert.equal(placeFolder({ folders, maps, effective: new Set([10, 20]), primary: 20 }).folderId, 2);
  assert.equal(placeFolder({ folders, maps, effective: new Set([40]) }).folderId, null);
  assert.equal(placeFolder({ folders, maps, effective: new Set([40, 30]) }).folderId, 4);
});

test("同名資料夾同分：先看待確認關鍵字，再選記事較多的那一個", () => {
  // 兩個「檢體針」(1, 9)；兩個「比對品」分別在檢體針(2)與全自動(7)底下
  const folders = [
    { id: 1, parent_id: null }, { id: 2, parent_id: 1 }, { id: 9, parent_id: null },
    { id: 6, parent_id: null }, { id: 7, parent_id: 6 },
  ];
  const maps = [
    { folder_id: 1, keyword_id: 10 }, { folder_id: 9, keyword_id: 10 },
    { folder_id: 2, keyword_id: 20 }, { folder_id: 7, keyword_id: 20 }, { folder_id: 6, keyword_id: 60 },
  ];
  const sizes = new Map([[1, 30], [2, 3], [9, 6], [6, 6], [7, 3]]);
  const a = placeFolder({ folders, maps, effective: new Set([10]), primary: 10, sizes });
  assert.equal(a.folderId, 1);
  assert.match(a.reason, /記事較多/);
  const b = placeFolder({ folders, maps, effective: new Set([20]), primary: 20, pending: new Set([60]), sizes });
  assert.equal(b.folderId, 7, "待確認的「全自動」把比對品分到全自動底下");
  const c = placeFolder({ folders, maps, effective: new Set([20]), primary: 20, sizes });
  assert.equal(c.folderId, null, "完全分不出來時仍留待檢討");
});

test("整套流程：資料夾轉成關鍵字、詞典派判定後搬進資料夾、分不出來的留在待分類", async () => {
  const db = await seed();
  const ai = fakeAi({
    "比對品購買": { keywords: [{ name: "檢體針", salience: 3 }, { name: "比對品", salience: 3 }], new: [{ name: "Synergy Surgical", type: "廠商" }] },
    "錄音 11/16": { keywords: [{ name: "錄音", salience: 2 }] },
    "#週會": { keywords: [] },
  });
  const history = [];
  const out = await runKeywordFiling({ DB: db }, {
    stamp: "2026-12-14 02:00:00Z", runAi: ai.run, logHistory: async (_db, id, folder, action) => history.push([id, folder, action]),
  });
  assert.equal(out.checked, 3);
  const byId = Object.fromEntries(out.results.map((r) => [r.entry_id, r]));
  // 比對品購買：詞典命中檢體針、比對品 → 搬到 檢體針／比對品
  assert.equal(byId[10].moved, true);
  assert.equal(byId[10].folder.id, 2);
  assert.deepEqual(byId[10].candidates, ["Synergy Surgical"]);
  assert.equal(db.sqlite.prepare("SELECT folder_id FROM entries WHERE id = 10").get().folder_id, 2);
  // 錄音：「錄音」是泛用詞，只當輔助 → 判斷不出資料夾，放進待分類
  assert.equal(byId[11].moved, false);
  assert.equal(db.sqlite.prepare("SELECT folder_id FROM entries WHERE id = 11").get().folder_id, 9);
  // 明確指定 #週會 → 直接生效並搬到週會
  assert.equal(byId[12].folder.id, 3);
  assert.equal(byId[12].effective[0].source, "explicit");
  // 候選詞進詞典但不生效
  const cand = db.sqlite.prepare("SELECT kw_status FROM kg_entities WHERE name = 'Synergy Surgical'").get();
  assert.equal(cand.kw_status, "candidate");
  // 既有記事依資料夾補上關鍵字，排名有資料
  const rank = await keywordRanking(db, { days: 365, asOf: "2026-12-14T00:00:00Z" });
  assert.ok(rank.some((r) => r.name === "比對品"));
  assert.ok(history.some(([id, , action]) => id === 10 && action === "關鍵字自動分類"));
  // 流水帳
  assert.ok(db.sqlite.prepare("SELECT COUNT(*) AS n FROM keyword_events WHERE action = 'move'").get().n >= 2);
});

test("原記事規則：【AI彙整】跟著原記事的資料夾，即使詞典沒有命中", async () => {
  const db = await seed();
  const q = (sql, ...a) => db.sqlite.prepare(sql).run(...a);
  q("INSERT INTO entries (id, folder_id, title, fields_json, body, body_format, created_at) VALUES (20, 5, '主管課程錄音', '{}', '', 'html', '2026-12-01 00:00:00Z')");
  q("INSERT INTO entries (id, folder_id, title, fields_json, body, body_format, created_at) VALUES (21, NULL, '【AI彙整】錄音 11/24', '{}', '⚠ AI 自動彙整，引用前請回原記事（entry 20）確認。領導力課程', 'markdown', '2026-12-02 00:00:00Z')");
  const out = await runKeywordFiling({ DB: db }, { stamp: "2026-12-14 02:00:00Z", runAi: fakeAi({}).run, entryIds: [21] });
  assert.equal(out.results[0].folder.id, 5);
  assert.match(out.results[0].folder_reason, /原記事 entry 20/);
  assert.equal(db.sqlite.prepare("SELECT folder_id FROM entries WHERE id = 21").get().folder_id, 5);
});

test("試跑模式不寫入任何資料", async () => {
  const db = await seed();
  const ai = fakeAi({ "比對品購買": { keywords: [{ name: "檢體針" }, { name: "比對品" }] } });
  const out = await runKeywordFiling({ DB: db }, { stamp: "2026-12-14 02:00:00Z", runAi: ai.run, entryIds: [10], dryRun: true });
  assert.equal(out.results[0].folder.id, 2);
  assert.equal(db.sqlite.prepare("SELECT folder_id FROM entries WHERE id = 10").get().folder_id, 9);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM entry_keywords WHERE source <> 'folder'").get().n, 0);
});
