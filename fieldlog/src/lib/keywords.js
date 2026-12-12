/**
 * v262 關鍵字特徵分類（計畫書：MyWiki 隨身記關鍵字特徵分類計畫書 v0.1）。
 *
 * 分類的單位從「資料夾」改成「關鍵字」，資料夾變成關鍵字的投影：
 * - 代理人一（詞典派）：用詞典裡已知的關鍵字與別名比對記事，再參考內容相似的舊記事已確認的關鍵字。
 * - 語意 AI（降級）：只提出詞典沒有的新詞，進「候選」，不參與分類決定（2026-12-12 改為單一代理人）。
 * - 判定：詞典命中且可單獨決定分類的詞生效；太短或泛用的詞、相似記事的詞只當輔助；【AI彙整】沿用原記事的資料夾。
 * - 傳統目錄（代理人一兼任）：依「資料夾對應」把記事放進資料夾，資料夾位置由關鍵字推導。
 * - 詞典管理員：固定統計程式，算 7／30／90／365 天的關鍵字排名，供關鍵字目錄排序與 MCP 查詢。
 * - 三個代理人只在工作日（台灣週一至週五、非國定假日）自動執行。
 *
 * 詞典沿用 v254 的 kg_entities（kw_status 欄位區分候選／啟用／停用），
 * 記事與關鍵字的對應放在 entry_keywords，不動 kg_mentions（那是實體關聯圖的擷取結果）。
 * 這支只放純函式與資料庫流程；HTTP 路由與排程在 worker.js。
 */

import { htmlToPlainText } from "./richtext.js";
import { aiText, NO_THINKING } from "../imageSkill.js";
import { cleanEntityName, cleanTypeLabel, isUsefulEntityName, normalizeEntityKey } from "./kg.js";
import { AUTOFILING_EMBED_MODEL, ensureStagingFolder, saveSuggestion } from "./autofile.js";

export const KEYWORD_MODEL = "@cf/google/gemma-4-26b-a4b-it";
export const KEYWORD_SEED_KEY = "keywords.seed_v1";
export const KEYWORD_DAILY_LIMIT = 25;
export const RANK_WINDOWS = [7, 30, 90, 365];
const AGENT1_HEAD_CHARS = 1000;
const AGENT2_TEXT_CHARS = 6000;
const AGENT2_DICT_LIMIT = 200;
const AGENT2_MAX_PICKS = 8;
const AGENT2_MAX_NEW = 5;
const NEIGHBOR_TOP_K = 8;
const NEIGHBOR_MIN_SCORE = 0.7;
const NEIGHBOR_MIN_VOTES = 2;

/** 這些名稱當資料夾可以，當關鍵字太泛：不能單獨決定分類（必須另一個代理人也選到才生效） */
const WEAK_WORDS = new Set(["錄音", "其他", "其他人", "想法", "個人", "支援", "設備", "請購", "管理", "法規", "行政處理", "白版資料"]);

// ---------------------------------------------------------------- 工作日

/** 台灣時間的日期字串與星期（0＝週日）。Workers 的時鐘是 UTC，台灣固定 UTC+8、沒有夏令時間。 */
export function taipeiDay(date = new Date()) {
  const t = new Date(new Date(date).getTime() + 8 * 3600 * 1000);
  return { date: t.toISOString().slice(0, 10), weekday: t.getUTCDay() };
}

/**
 * 工作日＝台灣週一至週五，而且不在辦公日曆的放假日。週六補班日一律不跑（2026-12-12 Jeremy 決定）。
 * 辦公日曆（workday_calendar）由政府資料開放平臺的「行政機關辦公日曆表」匯入；沒匯入時只看星期。
 */
export async function isWorkday(db, date = new Date()) {
  const { date: day, weekday } = taipeiDay(date);
  if (weekday === 0 || weekday === 6) return { workday: false, date: day, reason: "週末" };
  const off = await db.prepare("SELECT name FROM workday_calendar WHERE date = ? AND is_off = 1").bind(day).first().catch(() => null);
  if (off) return { workday: false, date: day, reason: `國定假日${off.name ? `：${off.name}` : ""}` };
  return { workday: true, date: day, reason: "" };
}

// ---------------------------------------------------------------- 文字與比對

/** 比對用的正規化：全半形統一、小寫、去空白與標點。跟 normalizeEntityKey 一致，但不去公司字尾（內文不需要）。 */
export function matchKey(value) {
  return String(value || "").normalize("NFKC").toLowerCase()
    .replace(/[®™©]/g, "")
    .replace(/[\s\-_.,，、。:：;；'"’“”()（）［］\[\]{}【】《》〈〉/\\|!?！？·・&＋+*#@]+/g, "");
}

/** 關鍵字能不能單獨決定分類：太短或太泛的不行 */
export function soloAllowed(name) {
  const n = cleanEntityName(name);
  return matchKey(n).length >= 3 && !WEAK_WORDS.has(n);
}

/** 使用者明確指定：「#檢體針」（任何位置）或開頭「歸檔 檢體針」「歸檔：檢體針」 */
export function explicitTags(title = "", bodyText = "") {
  const tags = new Set();
  const text = `${title}\n${bodyText}`;
  for (const m of text.matchAll(/(?:^|[\s(（])#([^\s#,，。;；)）]{2,30})/g)) tags.add(m[1]);
  const head = `${title}\n${String(bodyText).split("\n")[0] || ""}`;
  for (const m of head.matchAll(/(?:^|\n)\s*歸檔\s*[:：]?\s*([^\s,，。;；]{2,30})/g)) tags.add(m[1]);
  return [...tags];
}

function aliasesOf(row) {
  try { return (JSON.parse(row.aliases_json || "[]") || []).filter(Boolean); } catch { return []; }
}

/**
 * 代理人一（詞典派）：純函式。dict＝啟用中的關鍵字 [{id,name,aliases_json,solo_ok}]。
 * 比對範圍：標題、附件檔名、內文前 1,000 字。回傳 [{id, score, explicit, matched}]。
 */
export function agent1Match({ title = "", filenames = [], bodyHead = "", explicit = [] }, dict) {
  const hay = matchKey([title, ...filenames, String(bodyHead).slice(0, AGENT1_HEAD_CHARS)].join("\n"));
  const explicitKeys = new Set(explicit.map(matchKey).filter(Boolean));
  const titleKey = matchKey(title);
  const hits = [];
  for (const row of dict) {
    const names = [row.name, ...aliasesOf(row)];
    let best = null;
    for (const name of names) {
      const key = matchKey(name);
      if (key.length < 2) continue;
      if (explicitKeys.has(key)) { best = { explicit: true, matched: name, score: 10 }; break; }
      if (!hay.includes(key)) continue;
      const score = (titleKey.includes(key) ? 3 : 1) + Math.min(2, key.length / 4);
      if (!best || score > best.score) best = { explicit: false, matched: name, score };
    }
    if (best) hits.push({ id: Number(row.id), ...best });
  }
  return hits.sort((a, b) => b.score - a.score);
}

// ---------------------------------------------------------------- 語意 AI（只提新詞）

export function agent2Messages({ title = "", text = "", dictNames = [] }) {
  return [
    {
      role: "system",
      content: [
        "你是醫療器材研發人員的知識庫分類員。讀一份記事，替它挑關鍵字。",
        `1. 先從「詞典」挑出真的符合這份內容主題的詞，最多 ${AGENT2_MAX_PICKS} 個；只是順帶提到的不要挑。`,
        `2. 詞典沒有、但對這份內容很重要的具體名稱（專案、產品、廠商、材料、標準、設備、技術）放進 new，最多 ${AGENT2_MAX_NEW} 個。`,
        "3. 不要一般詞（測試、報告、會議、資料…）、不要日期、不要純數字。name 用原文寫法。",
        "4. salience：3＝主題，2＝重要，1＝次要。evidence 從原文逐字摘 40 字內，沒有就留空。",
        "5. type 用 2～6 個字的繁體中文名詞（例如 專案、廠商、材料、標準、設備、課程、會議）。",
        dictNames.length ? `詞典：${dictNames.join("、")}` : "詞典：（目前是空的）",
        "只回傳 JSON：{\"keywords\":[{\"name\":\"\",\"salience\":2,\"evidence\":\"\"}],\"new\":[{\"name\":\"\",\"type\":\"\",\"salience\":2,\"evidence\":\"\"}]}",
      ].join("\n"),
    },
    { role: "user", content: `標題：${title}\n\n${String(text || "").slice(0, AGENT2_TEXT_CHARS)}` },
  ];
}

function parseJsonLoose(raw) {
  if (raw && typeof raw === "object") return raw;
  const match = String(raw || "").match(/\{[\s\S]*\}/);
  if (!match) return null;
  try { return JSON.parse(match[0]); } catch { return null; }
}

/** 清理語意 AI 的輸出：詞典詞要對得上詞典（名稱或別名），新詞要是有用的具體名稱 */
export function parseAgent2(raw, dict) {
  const data = parseJsonLoose(raw) || {};
  const byKey = new Map();
  for (const row of dict) for (const name of [row.name, ...aliasesOf(row)]) {
    const key = matchKey(name);
    if (key.length >= 2 && !byKey.has(key)) byKey.set(key, Number(row.id));
  }
  const picks = new Map();
  const fresh = new Map();
  const salienceOf = (v) => Math.min(3, Math.max(1, Math.round(Number(v) || 1)));
  const evidenceOf = (v) => String(v || "").replace(/\s+/g, " ").trim().slice(0, 60);
  for (const item of [...(Array.isArray(data.keywords) ? data.keywords : []), ...(Array.isArray(data.new) ? data.new : [])]) {
    const name = cleanEntityName(item?.name);
    const key = matchKey(name);
    if (!key) continue;
    const id = byKey.get(key);
    if (id) {
      const prev = picks.get(id);
      const salience = salienceOf(item?.salience);
      if (!prev || salience > prev.salience) picks.set(id, { id, salience, evidence: evidenceOf(item?.evidence) });
    } else if (isUsefulEntityName(name) && fresh.size < AGENT2_MAX_NEW && !fresh.has(key)) {
      fresh.set(key, { name, type: cleanTypeLabel(item?.type), salience: salienceOf(item?.salience), evidence: evidenceOf(item?.evidence) });
    }
    if (picks.size >= AGENT2_MAX_PICKS && fresh.size >= AGENT2_MAX_NEW) break;
  }
  return { picks: [...picks.values()].slice(0, AGENT2_MAX_PICKS), fresh: [...fresh.values()] };
}

// ---------------------------------------------------------------- 判定與傳統目錄

/**
 * 單一分類代理人（詞典派）的判定（純函式，2026-12-12 改版：不再交叉核對）。
 * hits：詞典比對結果 [{id, score, explicit, matched}]；refs：相似記事的關鍵字（只當參考）；
 * inherited：原記事已生效的關鍵字 id；dict：Map(id → {solo_ok, rank})。
 * - 明確指定 → 生效（explicit）
 * - 原記事的關鍵字 → 生效（source）
 * - 詞典命中、且可單獨決定分類 → 生效（agent1）
 * - 命中但太短或泛用（管理、錄音…）、或只來自相似記事 → 輔助（pending），不單獨決定資料夾
 * 主關鍵字：生效詞裡明確指定優先，其次命中分數（標題命中較高）、詞典排名。
 */
export function decideKeywords({ hits = [], refs = [], inherited = [], dict = new Map() }) {
  const out = new Map();
  const put = (k) => {
    const prev = out.get(k.id);
    if (!prev || (prev.state !== "effective" && k.state === "effective") || (prev.state === k.state && k.score > prev.score)) out.set(k.id, k);
  };
  for (const h of hits) {
    const id = Number(h.id);
    const solo = !!dict.get(id)?.solo_ok;
    const state = h.explicit || solo ? "effective" : "pending";
    put({ id, state, source: h.explicit ? "explicit" : "agent1", agent1: 1, agent2: 0, salience: h.explicit ? 3 : (h.score >= 3 ? 3 : 2),
      score: Number(h.score) || 0, evidence: h.matched ? `比對到「${h.matched}」` : "", confidence: h.explicit ? 1 : (state === "effective" ? 0.9 : 0.5) });
  }
  for (const id0 of inherited) {
    const id = Number(id0);
    if (!dict.has(id)) continue;
    put({ id, state: "effective", source: "source", agent1: 1, agent2: 0, salience: 2, score: 1.5, evidence: "沿用原記事", confidence: 0.9 });
  }
  for (const r of refs) {
    const id = Number(r.id);
    if (out.has(id) || !dict.has(id)) continue;
    out.set(id, { id, state: "pending", source: "neighbor", agent1: 1, agent2: 0, salience: 1, score: Number(r.score) || 0,
      evidence: r.matched || "相似記事", confidence: 0.5 });
  }
  const list = [...out.values()];
  const rankOf = (id) => Number(dict.get(id)?.rank || 1e9);
  const effective = list.filter((k) => k.state === "effective")
    .sort((a, b) => (b.source === "explicit") - (a.source === "explicit") || b.score - a.score || rankOf(a.id) - rankOf(b.id));
  const primary = effective[0]?.id || null;
  for (const k of list) k.primary = k.id === primary ? 1 : 0;
  return { keywords: list, primary };
}

/** 【AI彙整】記事內文開頭會寫「引用前請回原記事（entry 794」；找出原記事 id */
export function sourceEntryId(title = "", body = "") {
  if (!/^\s*【AI彙整】/.test(String(title))) return null;
  const m = String(body).slice(0, 400).match(/原記事[（(]\s*entry\s*(\d+)/i);
  return m ? Number(m[1]) : null;
}

/**
 * 傳統目錄（純函式）：資料夾＝關鍵字的投影。
 * folders：[{id, parent_id}]；maps：[{folder_id, keyword_id}]；effective：生效關鍵字 id 集合。
 * 每個資料夾的分數＝自己的關鍵字命中（必要條件）＋上層資料夾關鍵字的命中數＋主關鍵字加分；
 * 同分取較深的；還同分＝判斷不出來（例如三個叫「錄音」的資料夾，上層都沒命中），回 null。
 */
export function placeFolder({ folders = [], maps = [], effective = new Set(), primary = null, pending = new Set(), sizes = new Map() }) {
  const parentOf = new Map(folders.map((f) => [Number(f.id), f.parent_id ? Number(f.parent_id) : null]));
  const kwOf = new Map();
  for (const m of maps) {
    const list = kwOf.get(Number(m.folder_id)) || [];
    list.push(Number(m.keyword_id));
    kwOf.set(Number(m.folder_id), list);
  }
  const ranked = [];
  for (const f of folders) {
    const id = Number(f.id);
    const own = (kwOf.get(id) || []).filter((k) => effective.has(k));
    if (!own.length) continue;
    let score = 2 * own.length + (own.includes(Number(primary)) ? 3 : 0);
    // 同分時的第一層判斷：輔助關鍵字也對得上這個資料夾或它的上層
    let hint = (kwOf.get(id) || []).filter((k) => pending.has(k)).length;
    let depth = 0;
    const seen = new Set([id]);
    for (let p = parentOf.get(id); p && !seen.has(p); p = parentOf.get(p)) {
      seen.add(p);
      depth++;
      score += (kwOf.get(p) || []).filter((k) => effective.has(k)).length;
      hint += (kwOf.get(p) || []).filter((k) => pending.has(k)).length;
    }
    ranked.push({ folderId: id, score, depth, hint, size: Number(sizes.get(id) || 0) });
  }
  // 同名資料夾（例如兩個「檢體針」）會同分：先看輔助關鍵字，再看資料夾（含子資料夾）已有幾筆記事，
  // 記事多的是常用的那一個
  ranked.sort((a, b) => b.score - a.score || b.depth - a.depth || b.hint - a.hint || b.size - a.size);
  if (!ranked.length) return { folderId: null, reason: "沒有符合的資料夾對應" };
  const [first, second] = ranked;
  if (second && second.score === first.score && second.depth === first.depth && second.hint === first.hint && second.size === first.size) {
    return { folderId: null, reason: "有兩個以上資料夾同分，留待檢討" };
  }
  const tie = second && second.score === first.score && second.depth === first.depth;
  const why = !tie ? "" : second.hint !== first.hint ? "；同分時依輔助關鍵字" : `；同分時選記事較多的資料夾（${first.size} 對 ${second.size} 筆）`;
  return { folderId: first.folderId, reason: `關鍵字對應分數 ${first.score}${why}` };
}

// ---------------------------------------------------------------- 資料庫：詞典與對應

function rows(result) { return Array.isArray(result?.results) ? result.results : []; }

/** 找或建一個關鍵字（kg_entities 一列）。已存在的只補上 kw_status，不覆蓋使用者或既有設定。 */
export async function upsertKeyword(db, { name, type = "", status = "candidate", source = "ai", stamp }) {
  const key = normalizeEntityKey(name);
  if (key.length < 2) return null;
  let row = await db.prepare("SELECT id, status, merged_into, kw_status FROM kg_entities WHERE norm_key = ?").bind(key).first();
  if (!row) {
    const ins = await db.prepare(
      `INSERT INTO kg_entities (name, norm_key, type_label, aliases_json, status, created_at, updated_at, kw_status, kw_source, solo_ok)
       VALUES (?, ?, ?, '[]', 'active', ?, ?, ?, ?, ?)`
    ).bind(cleanEntityName(name), key, type, stamp, stamp, status, source, soloAllowed(name) ? 1 : 0).run();
    return Number(ins.meta.last_row_id);
  }
  for (let hop = 0; hop < 5 && row?.status === "merged" && row.merged_into; hop++) {
    row = await db.prepare("SELECT id, status, merged_into, kw_status FROM kg_entities WHERE id = ?").bind(row.merged_into).first();
  }
  if (!row) return null;
  const rankOrder = { "": 0, candidate: 1, active: 2 };
  if (row.kw_status !== "disabled" && (rankOrder[status] || 0) > (rankOrder[row.kw_status || ""] || 0)) {
    await db.prepare("UPDATE kg_entities SET kw_status = ?, kw_source = CASE WHEN COALESCE(kw_source, '') = '' THEN ? ELSE kw_source END, updated_at = ? WHERE id = ?")
      .bind(status, source, stamp, row.id).run();
  }
  return Number(row.id);
}

/**
 * 每個正式資料夾都要有對應的關鍵字（資料夾是你親手建的，直接當「啟用」）。
 * 第一次跑時順便把既有記事依所在資料夾（含上層）補上 source=folder 的生效關鍵字，
 * 讓排名與代理人一的相似記事參考一開始就有資料。新建的資料夾下次執行時自動補對應。
 */
export async function ensureFolderKeywords(db, stamp) {
  const missing = rows(await db.prepare(
    `SELECT f.id, f.name, f.type FROM folders f
     WHERE COALESCE(f.deleted_at, '') = '' AND COALESCE(f.role, '') = ''
       AND NOT EXISTS (SELECT 1 FROM folder_keyword_map m WHERE m.folder_id = f.id)`
  ).all());
  for (const f of missing) {
    const id = await upsertKeyword(db, { name: f.name, type: "資料夾", status: "active", source: "folder", stamp });
    if (id) await db.prepare("INSERT OR IGNORE INTO folder_keyword_map (folder_id, keyword_id, created_at) VALUES (?, ?, ?)").bind(f.id, id, stamp).run();
  }
  const seeded = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(KEYWORD_SEED_KEY).first().catch(() => null);
  if (!seeded) {
    await db.prepare(
      `INSERT OR IGNORE INTO entry_keywords (entry_id, keyword_id, state, source, agent1, agent2, salience, confidence, evidence, is_primary, created_at, updated_at)
       WITH RECURSIVE anc(folder_id, anc_id) AS (
         SELECT id, id FROM folders WHERE COALESCE(deleted_at, '') = '' AND COALESCE(role, '') = ''
         UNION ALL
         SELECT anc.folder_id, f.parent_id FROM anc JOIN folders f ON f.id = anc.anc_id WHERE f.parent_id IS NOT NULL
       )
       SELECT e.id, m.keyword_id, 'effective', 'folder', 0, 0, 1, 1, '原本所在資料夾', CASE WHEN anc.anc_id = e.folder_id THEN 1 ELSE 0 END, ?, ?
       FROM entries e JOIN anc ON anc.folder_id = e.folder_id JOIN folder_keyword_map m ON m.folder_id = anc.anc_id
       WHERE e.parent_entry_id IS NULL AND COALESCE(e.deleted_at, '') = ''`
    ).bind(stamp, stamp).run();
    await db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)").bind(KEYWORD_SEED_KEY, stamp, stamp).run();
  }
  return { mapped: missing.length, seeded: !seeded };
}

/** 詞典管理員：某期間內各關鍵字掛在幾筆記事（只算生效的對應），依筆數排序。 */
export async function keywordRanking(db, { days = 30, limit = 50, asOf = new Date() } = {}) {
  const since = new Date(new Date(asOf).getTime() - Number(days) * 86400 * 1000).toISOString().replace("T", " ").slice(0, 19);
  const list = rows(await db.prepare(
    `SELECT k.id, k.name, k.type_label AS type, COUNT(DISTINCT ek.entry_id) AS count
     FROM entry_keywords ek
     JOIN entries e ON e.id = ek.entry_id
     JOIN kg_entities k ON k.id = ek.keyword_id
     WHERE ek.state = 'effective' AND COALESCE(e.deleted_at, '') = '' AND e.created_at >= ?
       AND COALESCE(k.kw_status, '') <> 'disabled'
     GROUP BY k.id ORDER BY count DESC, k.name ASC LIMIT ?`
  ).bind(since, Math.min(500, Math.max(1, Number(limit) || 50))).all());
  return list.map((r, i) => ({ rank: i + 1, ...r, count: Number(r.count) }));
}

/** 每個工作日存一份四個期間的排名快照，之後看得出哪些詞在上升、哪些在下降。 */
export async function snapshotRanking(db, { date, asOf = new Date() } = {}) {
  let written = 0;
  for (const days of RANK_WINDOWS) {
    for (const r of await keywordRanking(db, { days, limit: 200, asOf })) {
      await db.prepare("INSERT OR REPLACE INTO keyword_rank_snapshots (date, days, keyword_id, count, rank) VALUES (?, ?, ?, ?, ?)")
        .bind(date, days, r.id, r.count, r.rank).run();
      written++;
    }
  }
  return written;
}

// ---------------------------------------------------------------- 單筆分類流程

async function entryMaterial(db, entry) {
  const atts = rows(await db.prepare(
    "SELECT filename, original_filename, transcript, ocr_text FROM attachments WHERE entry_id = ? AND source_pdf_id IS NULL ORDER BY id LIMIT 12"
  ).bind(entry.id).all().catch(() => ({ results: [] })));
  const body = entry.body_format === "html" ? htmlToPlainText(entry.body || "") : String(entry.body || "");
  const filenames = atts.map((a) => a.filename).filter(Boolean);
  const attText = atts.map((a) => {
    const t = String(a.transcript || a.ocr_text || "").trim();
    return t ? `【${a.filename}】\n${t}` : "";
  }).filter(Boolean).join("\n\n");
  const full = [body, attText].filter(Boolean).join("\n\n");
  return { body, filenames, head: full.slice(0, AGENT1_HEAD_CHARS), full: full.slice(0, AGENT2_TEXT_CHARS) };
}

/** 代理人一的第二步：內容相似的舊記事已確認的關鍵字，至少 2 筆相似記事都有才算 */
async function neighborKeywords(env, runAi, text, entryId) {
  if (!env.VECTOR_INDEX || !runAi || !text) return [];
  const embedded = await runAi(AUTOFILING_EMBED_MODEL, { text: text.slice(0, 3000) });
  const vector = embedded?.data?.[0] || embedded?.result?.data?.[0];
  if (!Array.isArray(vector)) return [];
  const query = await env.VECTOR_INDEX.query(vector, { topK: NEIGHBOR_TOP_K * 3, returnMetadata: true });
  const ids = [];
  for (const m of query?.matches || []) {
    const id = Number(m?.metadata?.entryId || 0);
    if (id && id !== Number(entryId) && Number(m.score) >= NEIGHBOR_MIN_SCORE && !ids.includes(id)) ids.push(id);
    if (ids.length >= NEIGHBOR_TOP_K) break;
  }
  if (!ids.length) return [];
  const votes = rows(await env.DB.prepare(
    `SELECT keyword_id, COUNT(DISTINCT entry_id) AS votes FROM entry_keywords
     WHERE entry_id IN (${ids.map(() => "?").join(",")}) AND state = 'effective'
     GROUP BY keyword_id HAVING votes >= ?`
  ).bind(...ids, NEIGHBOR_MIN_VOTES).all());
  return votes.map((v) => ({ id: Number(v.keyword_id), score: Math.min(2, Number(v.votes) / 2), explicit: false, matched: `相似記事 ${v.votes} 筆` }));
}

/**
 * 替一筆記事跑完整流程：詞典比對（＋相似記事、原記事）→ 判定 → 寫入 entry_keywords → 傳統目錄；語意 AI 只提新詞。
 * 只搬「待分類」或沒有資料夾的記事；使用者自己放的位置不動（moveAny 例外，給之後的整體搬遷用）。
 */
export async function fileEntryByKeywords(env, { entryId, runAi, logHistory, stamp, dryRun = false, moveAny = false, ctx = null }) {
  const db = env.DB;
  const entry = await db.prepare("SELECT * FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(entryId).first();
  if (!entry) return { entry_id: entryId, ok: false, error: "找不到記事" };
  let fields = {};
  try { fields = JSON.parse(entry.fields_json || "{}"); } catch { fields = {}; }
  if (fields._kind === "weekly_report") return { entry_id: entryId, ok: true, skipped: "週報不分類" };
  const c = ctx || await loadContext(db, stamp);
  const material = await entryMaterial(db, entry);
  const explicit = explicitTags(entry.title || "", material.body.slice(0, 300));

  // 明確指定但詞典沒有的詞：直接建成啟用的關鍵字（使用者親口說的）
  if (!dryRun) {
    for (const tag of explicit) {
      if (c.dict.some((d) => [d.name, ...aliasesOf(d)].some((n) => matchKey(n) === matchKey(tag)))) continue;
      const id = await upsertKeyword(db, { name: tag, type: "使用者指定", status: "active", source: "user", stamp });
      if (id) c.dict.push({ id, name: cleanEntityName(tag), aliases_json: "[]", solo_ok: 1 });
    }
  }

  const hits = agent1Match({ title: entry.title || "", filenames: material.filenames, bodyHead: material.head, explicit }, c.dict);
  let refs = [];
  try { refs = await neighborKeywords(env, runAi, `${entry.title || ""}\n${material.full}`, entryId); } catch { /* 向量失敗不擋分類 */ }

  // 原記事規則：【AI彙整】跟著原記事的資料夾與關鍵字（原記事的位置多半是使用者自己放的）
  let source = null;
  let inherited = [];
  const srcId = sourceEntryId(entry.title || "", material.body);
  if (srcId && srcId !== Number(entryId)) {
    source = await db.prepare("SELECT id, folder_id FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(srcId).first();
    if (source) {
      inherited = rows(await db.prepare("SELECT keyword_id FROM entry_keywords WHERE entry_id = ? AND state = 'effective'").bind(srcId).all())
        .map((r) => Number(r.keyword_id));
    }
  }

  // 語意 AI 只提詞典沒有的新詞（進候選），不參與分類決定
  let fresh = [];
  let aiError = "";
  if (runAi) {
    try {
      const result = await runAi(KEYWORD_MODEL, {
        messages: agent2Messages({ title: entry.title || "", text: material.full, dictNames: c.dictNamesForAi }),
        temperature: 0, max_tokens: 700, ...NO_THINKING,
      });
      fresh = parseAgent2(aiText(result) || result?.response, c.dict).fresh;
    } catch (err) {
      aiError = `新詞建議失敗：${err?.message || err}`;
    }
  }

  const { keywords: kept, primary } = decideKeywords({ hits, refs, inherited, dict: c.meta });
  const effective = new Set(kept.filter((k) => k.state === "effective").map((k) => k.id));
  const pendingIds = new Set(kept.filter((k) => k.state === "pending").map((k) => k.id));
  let placement = placeFolder({ folders: c.folders, maps: c.maps, effective, primary, pending: pendingIds, sizes: c.sizes });
  const srcFolder = source?.folder_id ? Number(source.folder_id) : null;
  if (srcFolder && srcFolder !== c.stagingId && c.folders.some((f) => Number(f.id) === srcFolder)) {
    placement = { folderId: srcFolder, reason: `沿用原記事 entry ${source.id} 的資料夾` };
  }

  const nameOf = (id) => c.meta.get(id)?.name || String(id);
  const report = {
    entry_id: entryId,
    title: entry.title || "",
    ok: true,
    effective: kept.filter((k) => k.state === "effective").map((k) => ({ name: nameOf(k.id), source: k.source, primary: !!k.primary })),
    pending: kept.filter((k) => k.state === "pending").map((k) => ({ name: nameOf(k.id), source: k.source })),
    candidates: fresh.map((f) => f.name),
    folder: placement.folderId ? { id: placement.folderId, path: c.pathOf(placement.folderId) } : null,
    folder_reason: placement.reason,
    moved: false,
    notes: aiError ? [aiError] : [],
  };
  if (dryRun) return report;

  // 寫入：AI 先前的判斷整批換掉；使用者自己設定的（user）與資料夾轉入的（folder）保留
  await db.prepare("DELETE FROM entry_keywords WHERE entry_id = ? AND source NOT IN ('user', 'folder')").bind(entryId).run();
  for (const k of kept) {
    await db.prepare(
      `INSERT INTO entry_keywords (entry_id, keyword_id, state, source, agent1, agent2, salience, confidence, evidence, is_primary, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(entry_id, keyword_id) DO NOTHING`
    ).bind(entryId, k.id, k.state, k.source, k.agent1, k.agent2, k.salience, k.confidence, k.evidence.slice(0, 120), k.primary, stamp, stamp).run();
    await db.prepare("INSERT INTO keyword_events (entry_id, keyword_id, action, source, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(entryId, k.id, k.state === "effective" ? "tag" : "tag_pending", k.source, k.evidence.slice(0, 120), stamp).run();
  }
  for (const f of fresh) {
    const id = await upsertKeyword(db, { name: f.name, type: f.type, status: "candidate", source: "ai", stamp });
    if (!id) continue;
    await db.prepare(
      `INSERT INTO entry_keywords (entry_id, keyword_id, state, source, agent1, agent2, salience, confidence, evidence, is_primary, created_at, updated_at)
       VALUES (?, ?, 'candidate', 'agent2', 0, 1, ?, 0.3, ?, 0, ?, ?) ON CONFLICT(entry_id, keyword_id) DO NOTHING`
    ).bind(entryId, id, f.salience, f.evidence, stamp, stamp).run();
  }

  const staging = c.stagingId;
  const canMove = moveAny || !entry.folder_id || Number(entry.folder_id) === Number(staging);
  if (canMove && placement.folderId && Number(placement.folderId) !== Number(entry.folder_id)) {
    const reason = `關鍵字分類：${report.effective.map((k) => k.name).join("、")}（${placement.reason}）`.slice(0, 500);
    const moved = await db.prepare(
      `UPDATE entries SET folder_id = ?, auto_filed_at = ?, auto_filed_reason = ?, updated_at = ?
       WHERE id = ? AND COALESCE(deleted_at, '') = ''`
    ).bind(placement.folderId, stamp, reason, stamp, entryId).run();
    if (moved?.meta?.changes) {
      report.moved = true;
      await saveSuggestion(db, {
        entryId, folderId: placement.folderId, previousFolderId: entry.folder_id || null, aiFolderId: null, vectorFolderId: null,
        confidence: 0.9, vectorScore: 0, status: "auto_applied", basis: "keywords", reason, sourceUpdatedAt: "", timestamp: stamp,
      });
      await db.prepare("INSERT INTO keyword_events (entry_id, keyword_id, action, source, detail, created_at) VALUES (?, NULL, 'move', 'agent1', ?, ?)")
        .bind(entryId, `${entry.folder_id || "無"} → ${placement.folderId}`, stamp).run();
      if (logHistory) await logHistory(db, entryId, placement.folderId, "關鍵字自動分類", reason);
    }
  } else if (canMove && !placement.folderId && !entry.folder_id) {
    // 沒有資料夾、也判斷不出來：先放進待分類，留給檢討代理人
    await db.prepare("UPDATE entries SET folder_id = ? WHERE id = ? AND folder_id IS NULL").bind(staging, entryId).run();
    report.notes.push("判斷不出資料夾，先放進待分類");
  }
  return report;
}

/** 一次執行共用的詞典、資料夾與對應（多筆記事時只讀一次） */
export async function loadContext(db, stamp) {
  const staging = await ensureStagingFolder(db, stamp);
  await ensureFolderKeywords(db, stamp);
  const dict = rows(await db.prepare(
    `SELECT id, name, aliases_json, solo_ok FROM kg_entities
     WHERE status = 'active' AND kw_status = 'active'`
  ).all());
  const ranking = await keywordRanking(db, { days: 365, limit: 500 });
  const rankOf = new Map(ranking.map((r) => [Number(r.id), r.rank]));
  const meta = new Map(dict.map((d) => [Number(d.id), { name: d.name, solo_ok: Number(d.solo_ok ?? 1) === 1, rank: rankOf.get(Number(d.id)) }]));
  const dictNamesForAi = [...dict].sort((a, b) => (rankOf.get(Number(a.id)) || 1e9) - (rankOf.get(Number(b.id)) || 1e9))
    .slice(0, AGENT2_DICT_LIMIT).map((d) => d.name);
  const folders = rows(await db.prepare(
    "SELECT id, name, parent_id FROM folders WHERE COALESCE(deleted_at, '') = '' AND COALESCE(role, '') = ''"
  ).all());
  const maps = rows(await db.prepare("SELECT folder_id, keyword_id FROM folder_keyword_map").all());
  const byId = new Map(folders.map((f) => [Number(f.id), f]));
  const pathOf = (id) => {
    const names = [];
    const seen = new Set();
    for (let f = byId.get(Number(id)); f && !seen.has(Number(f.id)); f = f.parent_id ? byId.get(Number(f.parent_id)) : null) {
      seen.add(Number(f.id));
      names.unshift(f.name);
    }
    return names.join(" ／ ");
  };
  // 每個資料夾（含子資料夾）現有幾筆記事，給同名資料夾同分時判斷
  const own = new Map(rows(await db.prepare(
    "SELECT folder_id, COUNT(*) AS n FROM entries WHERE folder_id IS NOT NULL AND parent_entry_id IS NULL AND COALESCE(deleted_at, '') = '' GROUP BY folder_id"
  ).all()).map((r) => [Number(r.folder_id), Number(r.n) || 0]));
  const sizes = new Map();
  for (const f of folders) {
    const seen = new Set();
    for (let id = Number(f.id); id && !seen.has(id); id = byId.get(id)?.parent_id ? Number(byId.get(id).parent_id) : null) {
      seen.add(id);
      sizes.set(id, (sizes.get(id) || 0) + (own.get(Number(f.id)) || 0));
    }
  }
  return { dict, meta, dictNamesForAi, folders, maps, pathOf, sizes, stagingId: Number(staging.id) };
}

/**
 * 批次：每日排程（工作日）處理待分類與沒有資料夾的記事；也給手動試跑用（entryIds）。
 * 每筆獨立失敗、獨立記錄。
 */
export async function runKeywordFiling(env, { stamp, runAi, logHistory, entryIds = null, limit = KEYWORD_DAILY_LIMIT, dryRun = false } = {}) {
  const db = env.DB;
  const ctx = await loadContext(db, stamp);
  let ids = entryIds;
  if (!ids) {
    ids = rows(await db.prepare(
      `SELECT e.id FROM entries e
       WHERE e.parent_entry_id IS NULL AND COALESCE(e.deleted_at, '') = ''
         AND (e.folder_id IS NULL OR e.folder_id = ?)
         AND NOT EXISTS (SELECT 1 FROM entry_keywords k WHERE k.entry_id = e.id AND k.source <> 'folder')
       ORDER BY e.id LIMIT ?`
    ).bind(ctx.stagingId, Math.min(100, Math.max(1, Number(limit) || KEYWORD_DAILY_LIMIT))).all()).map((r) => Number(r.id));
  }
  const results = [];
  for (const id of ids.slice(0, 100)) {
    try {
      results.push(await fileEntryByKeywords(env, { entryId: Number(id), runAi, logHistory, stamp, dryRun, ctx }));
    } catch (err) {
      results.push({ entry_id: Number(id), ok: false, error: err?.message || String(err) });
    }
  }
  return {
    checked: results.length,
    moved: results.filter((r) => r.moved).length,
    errors: results.filter((r) => !r.ok).length,
    results,
  };
}
