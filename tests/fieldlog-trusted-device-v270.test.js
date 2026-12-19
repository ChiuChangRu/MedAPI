/**
 * v270 信任裝置：記住的電腦／手機在 12 小時 Session 過期後自動補發，不跳登入畫面。
 * node:sqlite 當 D1，完整跑 Worker。
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readFile } from "node:fs/promises";

import fieldlogWorker from "../fieldlog/src/worker.js";
import { resetSchemaCacheForTests } from "../fieldlog/src/lib/schema.js";
import { DEVICE_COOKIE, DEVICE_TTL_SECONDS } from "../fieldlog/src/lib/trusted-device.js";

const HOST = "mywiki.example.dev";
const PIN = "1234";
const UA_WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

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

async function call(env, path, { method = "POST", body, host = HOST, headers = {}, pin = PIN } = {}) {
  const res = await fieldlogWorker.fetch(new Request(`https://${host}${path}`, {
    method, headers: { "content-type": "application/json", "user-agent": UA_WIN, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), { FIELD_PIN: pin, DB: env.DB });
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") || ""];
  return { status: res.status, body: await res.json().catch(() => ({})), cookies };
}

function cookieValue(cookies, name) {
  const hit = cookies.find((c) => c.startsWith(`${name}=`));
  return hit ? hit.split(";")[0].slice(name.length + 1) : null;
}

function fresh() { resetSchemaCacheForTests(); return { DB: d1() }; }

test("沒勾記住：只拿到 12 小時 Session，沒有裝置 cookie", async () => {
  const env = fresh();
  const r = await call(env, "/api/session", { body: { pin: PIN } });
  assert.equal(r.status, 200);
  assert.equal(r.body.remembered, false);
  assert.ok(cookieValue(r.cookies, "__Host-myw_session"));
  assert.equal(cookieValue(r.cookies, DEVICE_COOKIE), null);
});

test("勾記住：發 90 天裝置 cookie，只存雜湊；Session 過期後自動補發，不需 PIN", async () => {
  const env = fresh();
  const login = await call(env, "/api/session", { body: { pin: PIN, remember: true } });
  assert.equal(login.status, 200);
  assert.equal(login.body.remembered, true);
  const token = cookieValue(login.cookies, DEVICE_COOKIE);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const deviceSetCookie = login.cookies.find((c) => c.startsWith(DEVICE_COOKIE));
  assert.match(deviceSetCookie, new RegExp(`Max-Age=${DEVICE_TTL_SECONDS}`));
  assert.match(deviceSetCookie, /HttpOnly/);
  assert.match(deviceSetCookie, /Secure/);

  const row = env.DB.sqlite.prepare("SELECT * FROM trusted_devices").get();
  assert.notEqual(row.token_hash, token, "資料庫不能存明文 token");
  assert.equal(row.label, "Windows 電腦・Chrome");

  // 只帶裝置 cookie（模擬 Session 已過期）
  const api = await call(env, "/api/folders", { method: "GET", headers: { cookie: `${DEVICE_COOKIE}=${token}` }, pin: PIN });
  assert.equal(api.status, 200, JSON.stringify(api.body));
  assert.ok(cookieValue(api.cookies, "__Host-myw_session"), "要補發新的 Session");
  assert.equal(cookieValue(api.cookies, DEVICE_COOKIE), token, "裝置 cookie 期限往後延");
});

test("滑動期限：使用時把 expires_at 往後延；過期就要重新輸入 PIN", async () => {
  const env = fresh();
  const login = await call(env, "/api/session", { body: { pin: PIN, remember: true } });
  const token = cookieValue(login.cookies, DEVICE_COOKIE);
  env.DB.sqlite.prepare("UPDATE trusted_devices SET expires_at = ?").run(Date.now() + 1000);
  const ok = await call(env, "/api/folders", { method: "GET", headers: { cookie: `${DEVICE_COOKIE}=${token}` } });
  assert.equal(ok.status, 200);
  const extended = env.DB.sqlite.prepare("SELECT expires_at FROM trusted_devices").get().expires_at;
  assert.ok(extended > Date.now() + (DEVICE_TTL_SECONDS - 60) * 1000);

  env.DB.sqlite.prepare("UPDATE trusted_devices SET expires_at = ?").run(Date.now() - 1);
  const expired = await call(env, "/api/folders", { method: "GET", headers: { cookie: `${DEVICE_COOKIE}=${token}` } });
  assert.equal(expired.status, 401);
});

test("改 PIN：所有信任裝置一起失效；亂送的 token 不通過", async () => {
  const env = fresh();
  const login = await call(env, "/api/session", { body: { pin: PIN, remember: true } });
  const token = cookieValue(login.cookies, DEVICE_COOKIE);
  const changed = await call(env, "/api/folders", { method: "GET", headers: { cookie: `${DEVICE_COOKIE}=${token}` }, pin: "9999" });
  assert.equal(changed.status, 401);
  const fake = await call(env, "/api/folders", { method: "GET", headers: { cookie: `${DEVICE_COOKIE}=${"A".repeat(43)}` } });
  assert.equal(fake.status, 401);
});

test("設定頁：列出裝置、標示這台、個別移除後失效；登出同時忘記這台", async () => {
  const env = fresh();
  const a = cookieValue((await call(env, "/api/session", { body: { pin: PIN, remember: true, device_label: "工作電腦" } })).cookies, DEVICE_COOKIE);
  const b = cookieValue((await call(env, "/api/session", { body: { pin: PIN, remember: true, device_label: "家裡電腦" } })).cookies, DEVICE_COOKIE);
  const list = await call(env, "/api/trusted-devices", { method: "GET", headers: { cookie: `${DEVICE_COOKIE}=${a}` } });
  assert.equal(list.status, 200);
  assert.equal(list.body.devices.length, 2);
  const current = list.body.devices.find((d) => d.current);
  assert.equal(current.label, "工作電腦");

  const home = list.body.devices.find((d) => d.label === "家裡電腦");
  const removed = await call(env, `/api/trusted-devices/${home.id}`, { method: "DELETE", headers: { cookie: `${DEVICE_COOKIE}=${a}` } });
  assert.equal(removed.status, 200);
  assert.equal((await call(env, "/api/folders", { method: "GET", headers: { cookie: `${DEVICE_COOKIE}=${b}` } })).status, 401);

  const logout = await call(env, "/api/session", { method: "DELETE", headers: { cookie: `${DEVICE_COOKIE}=${a}` } });
  assert.equal(logout.status, 200);
  assert.ok(logout.cookies.some((c) => c.startsWith(`${DEVICE_COOKIE}=;`) && /Max-Age=0/.test(c)));
  assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS n FROM trusted_devices").get().n, 0);
  assert.equal((await call(env, "/api/folders", { method: "GET", headers: { cookie: `${DEVICE_COOKIE}=${a}` } })).status, 401);
});

test("已登入後補記住這台；AI（MCP）不能管理信任裝置，也不能用裝置 cookie 登入", async () => {
  const env = fresh();
  const added = await call(env, "/api/trusted-devices/current", { headers: { "x-pin": PIN }, body: { device_label: "手機" } });
  assert.equal(added.status, 200);
  const token = cookieValue(added.cookies, DEVICE_COOKIE);
  assert.ok(token);
  assert.equal((await call(env, "/api/trusted-devices", { method: "GET", host: "fieldlog.internal", headers: { "x-pin": PIN } })).status, 403);
  assert.equal((await call(env, "/api/folders", { method: "GET", host: "fieldlog.internal", headers: { cookie: `${DEVICE_COOKIE}=${token}` } })).status, 401);
});

test("前台：登入框有記住勾選、設定區有裝置清單，版本號 v270", async () => {
  const html = await readFile(new URL("../fieldlog/public/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../fieldlog/public/app.js", import.meta.url), "utf8");
  assert.match(html, /id="login-remember"/);
  assert.match(html, /id="trusted-devices"/);
  assert.match(app, /remember: rememberChoice\(\)/);
  assert.match(app, /const APP_VERSION = "270"/);
});
