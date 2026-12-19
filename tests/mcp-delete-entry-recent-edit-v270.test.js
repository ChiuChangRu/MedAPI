/**
 * 2026-12-19 W51 週報事件：長儒在 App 改記事的同時，AI 以舊內容另建新記事再把
 * 原記事刪掉，他剛存的修改跟著進垃圾桶。delete_entry 遇到最近 30 分鐘內有 App
 * 存檔（history「更新紀錄」）的記事要拒絕，除非明確帶 confirm_recent_app_edit。
 */
import assert from "node:assert/strict";
import test from "node:test";

import worker from "../mcp/src/worker.js";

function makeDB({ entries = [], history = [] } = {}) {
  return {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              const q = sql.replace(/\s+/g, " ").trim();
              if (q.startsWith("SELECT id, title FROM entries WHERE id = ?")) return entries.find((e) => e.id === args[0]) || null;
              if (q.includes("FROM history WHERE entry_id = ? AND action = '更新紀錄'")) {
                const rows = history.filter((h) => h.entry_id === args[0] && h.action === "更新紀錄" && h.created_at >= args[1]);
                return { last_edit: rows.map((r) => r.created_at).sort().pop() || null, n: rows.length };
              }
              return null;
            },
          };
        },
      };
    },
  };
}

const stamp = (minutesAgo) => new Date(Date.now() - minutesAgo * 60000).toISOString().replace("T", " ").slice(0, 19) + "Z";

async function callTool(env, name, args = {}) {
  const req = new Request("https://x/mcp?pin=testpin", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const res = await worker.fetch(req, { MCP_PIN: "testpin", FIELD_PIN: "fp", ...env });
  return (await res.json()).result;
}

function binding(calls) {
  return { async fetch(url, init) { calls.push(`${init?.method} ${new URL(url).pathname}`); return new Response(JSON.stringify({ ok: true, entry_count: 1 })); } };
}

test("delete_entry：長儒 5 分鐘前在 App 存過檔 → 拒絕，不打 fieldlog", async () => {
  const calls = [];
  const env = {
    DB_FIELDLOG: makeDB({ entries: [{ id: 947, title: "2026-W51 工作週報" }], history: [{ entry_id: 947, action: "更新紀錄", created_at: stamp(5) }] }),
    FIELDLOG: binding(calls),
  };
  const result = await callTool(env, "delete_entry", { id: 947 });
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.match(result.content[0].text, /剛被長儒在 App 修改過/);
  assert.match(result.content[0].text, /confirm_recent_app_edit/);
  assert.deepEqual(calls, []);
});

test("delete_entry：讀過最新內容後帶 confirm_recent_app_edit=true 才放行", async () => {
  const calls = [];
  const env = {
    DB_FIELDLOG: makeDB({ entries: [{ id: 947, title: "2026-W51 工作週報" }], history: [{ entry_id: 947, action: "更新紀錄", created_at: stamp(5) }] }),
    FIELDLOG: binding(calls),
  };
  const result = await callTool(env, "delete_entry", { id: 947, confirm_recent_app_edit: true });
  assert.ok(!result.isError, JSON.stringify(result));
  assert.deepEqual(calls, ["DELETE /api/entries/947"]);
});

test("delete_entry：只有 MCP 自己的紀錄或 30 分鐘前的 App 存檔 → 照常刪除", async () => {
  const calls = [];
  const env = {
    DB_FIELDLOG: makeDB({
      entries: [{ id: 948, title: "舊記事" }],
      history: [
        { entry_id: 948, action: "新增紀錄", created_at: stamp(1) },
        { entry_id: 948, action: "更新週報", created_at: stamp(2) },
        { entry_id: 948, action: "更新紀錄", created_at: stamp(45) },
      ],
    }),
    FIELDLOG: binding(calls),
  };
  const result = await callTool(env, "delete_entry", { id: 948 });
  assert.ok(!result.isError, JSON.stringify(result));
  assert.deepEqual(calls, ["DELETE /api/entries/948"]);
});
