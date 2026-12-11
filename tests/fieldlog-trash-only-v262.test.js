/**
 * v262（2026-12-11）長儒定案：刪除＝移到垃圾桶，任何人都不可永久刪除。
 * 用 node:sqlite 當 D1 實跑：永久刪除端點一律 403、資料夾合併後來源進垃圾桶、
 * 排程不再呼叫 purgeExpiredTrash。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import fieldlogWorker from "../fieldlog/src/worker.js";
import { resetSchemaCacheForTests } from "../fieldlog/src/lib/schema.js";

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

async function call(env, path, method = "GET", body) {
  const res = await fieldlogWorker.fetch(new Request(`https://fieldlog.example.dev/api${path}`, {
    method, headers: { "x-pin": "1234", "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
  }), { ...env, FIELD_PIN: "1234" });
  return { status: res.status, body: await res.json() };
}

test("永久刪除與清空垃圾桶一律 403，垃圾桶項目仍在且可還原", async () => {
  resetSchemaCacheForTests();
  const db = d1();
  const env = { DB: db };
  const folder = await call(env, "/folders", "POST", { name: "暫時", category: "misc" });
  assert.equal((await call(env, `/folders/${folder.body.id}`, "DELETE")).status, 200);
  const trash = await call(env, "/trash");
  assert.equal(trash.body.items.length, 1);
  assert.equal(trash.body.retention_days, null, "垃圾桶不再有保留期限");
  const trashId = trash.body.items[0].id;
  assert.equal((await call(env, `/trash/${trashId}`, "DELETE")).status, 403);
  assert.equal((await call(env, "/trash", "DELETE")).status, 403);
  assert.equal((await call(env, "/trash")).body.items.length, 1, "拒絕後垃圾桶內容不變");
  assert.equal((await call(env, `/trash/${trashId}/restore`, "POST", {})).status, 200);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM folders WHERE id = ? AND COALESCE(deleted_at, '') = ''").get(folder.body.id).n, 1);
});

test("資料夾合併後來源資料夾移到垃圾桶，不再硬刪", async () => {
  resetSchemaCacheForTests();
  const db = d1();
  const env = { DB: db };
  const source = await call(env, "/folders", "POST", { name: "來源", category: "misc" });
  const target = await call(env, "/folders", "POST", { name: "目標", category: "misc" });
  const merged = await call(env, `/folders/${source.body.id}/merge`, "POST", { target_id: target.body.id });
  assert.equal(merged.status, 200);
  const row = db.sqlite.prepare("SELECT deleted_at FROM folders WHERE id = ?").get(source.body.id);
  assert.ok(row, "來源資料夾列要留著");
  assert.ok(row.deleted_at, "來源資料夾要標為已刪除（在垃圾桶）");
  const items = (await call(env, "/trash")).body.items;
  assert.ok(items.some((it) => it.item_type === "folder" && Number(it.item_id) === source.body.id));
});

test("排程不再自動永久刪除；網頁不再有永久刪除與清空按鈕", async () => {
  const worker = await readFile(new URL("../fieldlog/src/worker.js", import.meta.url), "utf8");
  assert.doesNotMatch(worker, /purgeExpiredTrash\(/);
  assert.doesNotMatch(worker, /permanentlyDeleteTrashItem\(/);
  const app = await readFile(new URL("../fieldlog/public/app.js", import.meta.url), "utf8");
  const html = await readFile(new URL("../fieldlog/public/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(app, /trash-delete|trash-empty/);
  assert.doesNotMatch(html, /trash-empty/);
});
