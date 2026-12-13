/**
 * v264 關鍵字目錄：文字雲＋局部關係圖（計畫書第十一節，2026-12-12 確認）。
 *
 * 資料結構（遞迴的圖，不是固定層數的樹）：
 * - 關鍵字：kg_entities（kw_kind＝五種型別之一；空白時依名稱與實體類型推定）
 * - 關鍵字關係：keyword_links（from_id → to_id；broader＝to 是 from 的上位詞，related＝旁系）
 * - 記事與關鍵字：entry_keywords（v262）
 *
 * 上位關係由資料夾上下層轉出（source=folder），旁系由共同出現次數算出（source=cooccur），
 * 兩者都由詞典管理員每天重算；使用者確認或手動加的（source=user）不會被重算蓋掉。
 * 上位關係不能形成循環（A 的上位是 B、B 的上位又是 A）。
 */
import { keywordRanking, sourceEntryId, upsertKeyword } from "./keywords.js";
import { normalizeEntityKey } from "./kg.js";

export const KW_KINDS = ["品項", "階段", "事務", "文件", "主題"];
export const CLOUD_DAYS = 30;
export const CLOUD_LIMIT = 160; // v266 由 80 加倍（Jeremy 2026-12-12）
export const HOT_DAYS = 7;       // v266 一週內大熱門：最近 7 天排名前 HOT_LIMIT、至少 HOT_MIN 筆
export const HOT_LIMIT = 10;
export const HOT_MIN = 2;
const CASES_KEY = "keywords.cases_at";
const CASE_ENTRY_PREFIX = "PM資料｜";
// 正式資料夾裡 category=project 的第一層，名稱像這些的是工具或收納區，不是案件 *
const NOT_CASE_FOLDER = /工具|支援|待分類|資料|知識庫|管理|範本/;
export const RELATED_LIMIT = 5;
export const REF_LIMIT = 300;      // v268 關係圖下方記事清單（Roam 式分組）最多列幾筆
export const REF_FILTER_LIMIT = 12; // v268 清單上方的篩選鈕最多幾個
const LINKS_KEY = "keywords.links_at";
const LINKS_MAX_AGE_MS = 20 * 3600 * 1000;

const KIND_RULES = [
  ["事務", /請購|採購|購買|預算|報價|行政|費用|請款|合約|招募|人事|出差|參展/],
  ["文件", /報告|文件|規格書|簡報|甘特|會議紀錄|紀錄|SOP|IFU|手冊|計畫書|計劃書|圖面|錄音|逐字稿|週報|月報/i],
  ["階段", /設計輸入|設計輸出|設計驗證|驗證|確效|試驗|試模|試量產|量產|送件|取證|比對品|專利分析|專利檢索|臨時會議|進度會議|時程|風險分析|可行性/],
];
const ITEM_TYPES = /產品|型號|材料|原料|廠商|設備|器材|零件|儀器|耗材/;

/** 型別：使用者或檢討代理人設定的優先；沒設定時依名稱推定，推不出來就是「主題」 */
export function keywordKind({ name = "", kw_kind = "", type_label = "" } = {}) {
  if (KW_KINDS.includes(kw_kind)) return kw_kind;
  for (const [kind, re] of KIND_RULES) if (re.test(String(name))) return kind;
  if (ITEM_TYPES.test(String(type_label))) return "品項";
  return "主題";
}

function rows(result) { return Array.isArray(result?.results) ? result.results : []; }

/** 新增上位關係前檢查：from 已經是 to 的上位（或上位的上位…）就不能加，否則形成循環 */
export async function wouldCycle(db, fromId, toId) {
  if (Number(fromId) === Number(toId)) return true;
  const hit = await db.prepare(
    `WITH RECURSIVE up(id, depth) AS (
       SELECT to_id, 1 FROM keyword_links WHERE from_id = ? AND link_type = 'broader'
       UNION
       SELECT l.to_id, up.depth + 1 FROM keyword_links l JOIN up ON l.from_id = up.id
       WHERE l.link_type = 'broader' AND up.depth < 20
     )
     SELECT 1 AS hit FROM up WHERE id = ? LIMIT 1`
  ).bind(Number(toId), Number(fromId)).first();
  return !!hit;
}

/** 重算資料夾轉出的上位關係與共同出現的旁系（詞典管理員每天跑一次；使用者設定的保留） */
export async function syncKeywordLinks(db, stamp) {
  await db.prepare("DELETE FROM keyword_links WHERE source IN ('folder', 'cooccur')").run();
  const pairs = rows(await db.prepare(
    `SELECT DISTINCT cm.keyword_id AS child, pm.keyword_id AS parent
     FROM folders c
     JOIN folders p ON p.id = c.parent_id
     JOIN folder_keyword_map cm ON cm.folder_id = c.id
     JOIN folder_keyword_map pm ON pm.folder_id = p.id
     WHERE COALESCE(c.deleted_at, '') = '' AND COALESCE(p.deleted_at, '') = ''
       AND COALESCE(c.role, '') = '' AND COALESCE(p.role, '') = ''
       AND cm.keyword_id <> pm.keyword_id
     ORDER BY p.id, c.id`
  ).all());
  let broader = 0;
  let skipped = 0;
  for (const { child, parent } of pairs) {
    if (await wouldCycle(db, child, parent)) { skipped++; continue; }
    const r = await db.prepare(
      `INSERT OR IGNORE INTO keyword_links (from_id, to_id, link_type, weight, source, confirmed, created_at, updated_at)
       VALUES (?, ?, 'broader', 1, 'folder', 1, ?, ?)`
    ).bind(child, parent, stamp, stamp).run();
    broader += Number(r?.meta?.changes || 0);
  }
  const rel = await db.prepare(
    `INSERT OR IGNORE INTO keyword_links (from_id, to_id, link_type, weight, source, confirmed, created_at, updated_at)
     SELECT a.keyword_id, b.keyword_id, 'related', COUNT(DISTINCT a.entry_id), 'cooccur', 0, ?, ?
     FROM entry_keywords a
     JOIN entry_keywords b ON b.entry_id = a.entry_id AND b.keyword_id > a.keyword_id
     JOIN entries e ON e.id = a.entry_id
     WHERE a.state = 'effective' AND b.state = 'effective' AND COALESCE(e.deleted_at, '') = ''
     GROUP BY a.keyword_id, b.keyword_id`
  ).bind(stamp, stamp).run();
  await db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)").bind(LINKS_KEY, stamp, stamp).run();
  return { broader, skipped_cycles: skipped, related: Number(rel?.meta?.changes || 0) };
}

/** 超過 20 小時沒算過才重算（排程沒跑到的日子，第一次打開關鍵字目錄時補） */
export async function ensureKeywordLinks(db, stamp, nowMs = Date.now()) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(LINKS_KEY).first().catch(() => null);
  const last = row?.value ? Date.parse(String(row.value).replace(" ", "T")) : NaN;
  if (Number.isFinite(last) && nowMs - last < LINKS_MAX_AGE_MS) return null;
  return syncKeywordLinks(db, stamp);
}

// ---------------------------------------------------------------- v266 開發／改善案件

/** 「PM資料｜…」記事的案件名稱：優先用 JSON 的 meta.name，去掉「（草稿）」與版本號 */
export function caseNameFromEntry(title = "", body = "") {
  let name = "";
  try { name = String(JSON.parse(String(body || ""))?.meta?.name || ""); }
  catch { name = String(String(body || "").match(/"name"\s*:\s*"([^"]+)"/)?.[1] || ""); }
  if (!name) name = String(title || "").replace(CASE_ENTRY_PREFIX, "");
  return name.replace(/[（(]\s*草稿\s*[）)]/g, "").replace(/\s+v\d+(\s*[（(][^）)]*[）)])?\s*$/i, "").trim();
}

/** 「PD(次世代) 分案1，防斷線」的上位案件是「PD(次世代)」 */
export function caseParentName(name = "") {
  const m = String(name).match(/^(.+?)\s*分案\s*\d+/);
  return m ? m[1].trim() : "";
}

function caseProduct(body = "") {
  try { return String(JSON.parse(String(body || ""))?.meta?.product || "").trim(); } catch { return ""; }
}

async function keywordIdByName(db, name) {
  const key = normalizeEntityKey(name);
  if (key.length < 2) return null;
  const row = await db.prepare("SELECT id FROM kg_entities WHERE norm_key = ? AND COALESCE(kw_status, '') <> 'disabled'").bind(key).first();
  return row ? Number(row.id) : null;
}

/**
 * 所有開發與改善案件都要是關鍵字（Jeremy 2026-12-12）。案件來源：
 * 1. PM 工具的「PM資料｜案件名」記事（專案管理 App 的案件清單）：建成啟用的關鍵字、型別「品項」，
 *    記事本身掛上這個關鍵字；分案掛到母案、有寫 product 的掛到產品關鍵字底下（source=case）。
 * 2. 正式資料夾 category=project 的第一層（排除工具、收納區）：資料夾本來就有關鍵字，這裡只標成案件。
 * 標成案件（kw_case=1）的關鍵字，文字雲一定會出現。
 */
export async function syncCaseKeywords(db, stamp) {
  const caseIds = new Set();
  const entries = rows(await db.prepare(
    `SELECT id, title, body FROM entries
     WHERE COALESCE(deleted_at, '') = '' AND parent_entry_id IS NULL AND title LIKE ?`
  ).bind(`${CASE_ENTRY_PREFIX}%`).all());
  let links = 0;
  for (const e of entries) {
    const name = caseNameFromEntry(e.title, e.body);
    const id = await upsertKeyword(db, { name, type: "案件", status: "active", source: "case", stamp });
    if (!id) continue;
    caseIds.add(id);
    await db.prepare(
      `INSERT INTO entry_keywords (entry_id, keyword_id, state, source, agent1, agent2, salience, confidence, evidence, is_primary, created_at, updated_at)
       VALUES (?, ?, 'effective', 'case', 0, 0, 1, 1, 'PM 工具案件資料', 0, ?, ?)
       ON CONFLICT(entry_id, keyword_id) DO UPDATE SET state = 'effective', updated_at = excluded.updated_at`
    ).bind(e.id, id, stamp, stamp).run();
    const parents = [];
    const parentName = caseParentName(name);
    if (parentName) {
      const pid = await upsertKeyword(db, { name: parentName, type: "案件", status: "active", source: "case", stamp });
      if (pid) { caseIds.add(pid); parents.push(pid); }
    } else {
      const product = caseProduct(e.body);
      const pid = product ? await keywordIdByName(db, product) : null;
      if (pid) parents.push(pid);
    }
    for (const pid of parents) {
      if (pid === id || await wouldCycle(db, id, pid)) continue;
      const r = await db.prepare(
        `INSERT OR IGNORE INTO keyword_links (from_id, to_id, link_type, weight, source, confirmed, created_at, updated_at)
         VALUES (?, ?, 'broader', 1, 'case', 1, ?, ?)`
      ).bind(id, pid, stamp, stamp).run();
      links += Number(r?.meta?.changes || 0);
    }
  }
  const folders = rows(await db.prepare(
    `SELECT f.name, m.keyword_id FROM folders f JOIN folder_keyword_map m ON m.folder_id = f.id
     WHERE f.parent_id IS NULL AND f.category = 'project' AND COALESCE(f.deleted_at, '') = '' AND COALESCE(f.role, '') = ''`
  ).all());
  for (const f of folders) if (!NOT_CASE_FOLDER.test(String(f.name))) caseIds.add(Number(f.keyword_id));
  const ids = [...caseIds];
  // 案件預設型別「品項」；已有人設定型別的不動
  if (ids.length) {
    const marks = ids.map(() => "?").join(",");
    await db.prepare(`UPDATE kg_entities SET kw_case = 1, kw_kind = CASE WHEN COALESCE(kw_kind, '') = '' THEN '品項' ELSE kw_kind END WHERE id IN (${marks})`).bind(...ids).run();
    await db.prepare(`UPDATE kg_entities SET kw_case = 0 WHERE kw_case = 1 AND id NOT IN (${marks})`).bind(...ids).run();
  } else {
    await db.prepare("UPDATE kg_entities SET kw_case = 0 WHERE kw_case = 1").run();
  }
  await db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)").bind(CASES_KEY, stamp, stamp).run();
  return { cases: ids.length, case_entries: entries.length, links };
}

/** 超過 20 小時沒整理過案件才重跑（打開文字雲時補） */
export async function ensureCaseKeywords(db, stamp, nowMs = Date.now()) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(CASES_KEY).first().catch(() => null);
  const last = row?.value ? Date.parse(String(row.value).replace(" ", "T")) : NaN;
  if (Number.isFinite(last) && nowMs - last < LINKS_MAX_AGE_MS) return null;
  return syncCaseKeywords(db, stamp);
}

/**
 * 文字雲：最近 30 天排名前 160 個，字的大小由前台依 count 換算。
 * v266：最近 7 天排名前 10（至少 2 筆）標 hot，前台做動態效果；案件關鍵字一定列入（30 天沒記事就是 0 筆、最小字）。
 */
export async function keywordCloud(db, { asOf = new Date(), limit = CLOUD_LIMIT } = {}) {
  const ranking = await keywordRanking(db, { days: CLOUD_DAYS, limit, asOf });
  const week = await keywordRanking(db, { days: HOT_DAYS, limit: HOT_LIMIT, asOf });
  const weekCount = new Map(week.map((w) => [Number(w.id), w.count]));
  const hot = new Set(week.filter((w) => w.count >= HOT_MIN).map((w) => Number(w.id)));
  const cases = rows(await db.prepare(
    `SELECT id, name, kw_kind, type_label FROM kg_entities
     WHERE kw_case = 1 AND COALESCE(kw_status, '') <> 'disabled' AND COALESCE(status, 'active') <> 'merged'`
  ).all().catch(() => ({ results: [] })));
  const caseIds = new Set(cases.map((c) => Number(c.id)));
  const listed = new Set(ranking.map((r) => Number(r.id)));
  const words = [...ranking];
  for (const c of cases) if (!listed.has(Number(c.id))) words.push({ id: Number(c.id), name: c.name, count: 0, rank: null });
  if (!words.length) return [];
  const ids = words.map((r) => Number(r.id));
  const meta = new Map(rows(await db.prepare(
    `SELECT id, name, kw_kind, type_label FROM kg_entities WHERE id IN (${ids.map(() => "?").join(",")})`
  ).bind(...ids).all()).map((r) => [Number(r.id), r]));
  return words.map((r) => ({
    id: Number(r.id), name: r.name, count: r.count, rank: r.rank,
    kind: keywordKind(meta.get(Number(r.id)) || r),
    week: weekCount.get(Number(r.id)) || 0,
    hot: hot.has(Number(r.id)),
    case: caseIds.has(Number(r.id)),
  }));
}

async function keywordStats(db, ids) {
  if (!ids.length) return new Map();
  const list = rows(await db.prepare(
    `SELECT ek.keyword_id AS id, COUNT(DISTINCT ek.entry_id) AS count, MIN(e.created_at) AS first_seen
     FROM entry_keywords ek JOIN entries e ON e.id = ek.entry_id
     WHERE ek.state = 'effective' AND COALESCE(e.deleted_at, '') = '' AND ek.keyword_id IN (${ids.map(() => "?").join(",")})
     GROUP BY ek.keyword_id`
  ).bind(...ids).all());
  return new Map(list.map((r) => [Number(r.id), { count: Number(r.count) || 0, first_seen: r.first_seen || "" }]));
}

async function keywordRows(db, ids) {
  if (!ids.length) return new Map();
  return new Map(rows(await db.prepare(
    `SELECT id, name, kw_kind, type_label, kw_status FROM kg_entities WHERE id IN (${ids.map(() => "?").join(",")})`
  ).bind(...ids).all()).map((r) => [Number(r.id), r]));
}

/**
 * 以一個關鍵字為中心的局部關係圖：源頭（上位詞）、子代（下位詞，依型別分泳道，「階段」依時間排）、
 * 旁系（共同出現最多的前 5 個，不含源頭與子代）、最近的記事。點子代或旁系就換它當中心，可一直往下。
 */
export async function keywordGraph(db, keywordId, { entryLimit = 30 } = {}) {
  let id = Number(keywordId);
  let center = await db.prepare("SELECT id, name, kw_kind, type_label, kw_status, merged_into, aliases_json FROM kg_entities WHERE id = ?").bind(id).first();
  for (let hop = 0; center?.merged_into && hop < 5; hop++) {
    id = Number(center.merged_into);
    center = await db.prepare("SELECT id, name, kw_kind, type_label, kw_status, merged_into, aliases_json FROM kg_entities WHERE id = ?").bind(id).first();
  }
  if (!center) return null;

  const parentIds = rows(await db.prepare("SELECT to_id AS id FROM keyword_links WHERE from_id = ? AND link_type = 'broader'").bind(id).all()).map((r) => Number(r.id));
  const childIds = rows(await db.prepare("SELECT from_id AS id FROM keyword_links WHERE to_id = ? AND link_type = 'broader'").bind(id).all()).map((r) => Number(r.id));
  const exclude = new Set([id, ...parentIds, ...childIds]);
  const relatedRows = rows(await db.prepare(
    `SELECT CASE WHEN from_id = ? THEN to_id ELSE from_id END AS id, weight
     FROM keyword_links WHERE link_type = 'related' AND (from_id = ? OR to_id = ?)
     ORDER BY weight DESC LIMIT 60`
  ).bind(id, id, id).all()).filter((r) => !exclude.has(Number(r.id)));
  const relWeight = new Map();
  for (const r of relatedRows) if (!relWeight.has(Number(r.id))) relWeight.set(Number(r.id), Number(r.weight) || 0);

  const allIds = [...new Set([id, ...parentIds, ...childIds, ...relWeight.keys()])];
  const info = await keywordRows(db, allIds);
  const stats = await keywordStats(db, allIds);
  const grandkids = new Set(childIds.length ? rows(await db.prepare(
    `SELECT DISTINCT to_id AS id FROM keyword_links WHERE link_type = 'broader' AND to_id IN (${childIds.map(() => "?").join(",")})`
  ).bind(...childIds).all()).map((r) => Number(r.id)) : []);
  const node = (k) => {
    const row = info.get(k) || {};
    if (row.kw_status === "disabled") return null;
    const s = stats.get(k) || { count: 0, first_seen: "" };
    return { id: k, name: row.name || String(k), kind: keywordKind(row), count: s.count, first_seen: s.first_seen };
  };

  const parents = parentIds.map(node).filter(Boolean).sort((a, b) => b.count - a.count);
  const lanes = KW_KINDS.map((kind) => ({ kind, items: [] }));
  for (const k of childIds) {
    const n = node(k);
    if (!n) continue;
    n.has_children = grandkids.has(k);
    lanes.find((l) => l.kind === n.kind).items.push(n);
  }
  for (const lane of lanes) {
    lane.items.sort(lane.kind === "階段"
      ? (a, b) => String(a.first_seen || "9").localeCompare(String(b.first_seen || "9")) || a.name.localeCompare(b.name)
      : (a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }
  const related = [...relWeight.entries()].map(([k, w]) => {
    const n = node(k);
    return n ? { ...n, weight: w } : null;
  }).filter(Boolean).sort((a, b) => b.weight - a.weight || b.count - a.count).slice(0, RELATED_LIMIT);

  const entries = rows(await db.prepare(
    `SELECT e.id, e.title, e.folder_id, e.created_at, f.name AS folder_name, ek.is_primary, substr(COALESCE(e.body, ''), 1, 400) AS head
     FROM entry_keywords ek JOIN entries e ON e.id = ek.entry_id
     LEFT JOIN folders f ON f.id = e.folder_id
     WHERE ek.keyword_id = ? AND ek.state = 'effective' AND COALESCE(e.deleted_at, '') = '' AND e.parent_entry_id IS NULL
     ORDER BY e.created_at DESC LIMIT ?`
  ).bind(id, Math.min(REF_LIMIT, Math.max(1, Number(entryLimit) || 30))).all());

  // v268 Roam 式清單：每筆記事的其他生效關鍵字（篩選用）；每筆都有的（上位詞）沒有篩選作用，不列
  const entryIds = entries.map((e) => Number(e.id));
  const kwOf = new Map(entryIds.map((eid) => [eid, []]));
  const refCount = new Map();
  for (let i = 0; i < entryIds.length; i += 90) {
    const part = entryIds.slice(i, i + 90);
    for (const r of rows(await db.prepare(
      `SELECT entry_id, keyword_id FROM entry_keywords
       WHERE state = 'effective' AND keyword_id <> ? AND entry_id IN (${part.map(() => "?").join(",")})`
    ).bind(id, ...part).all())) {
      const kid = Number(r.keyword_id);
      kwOf.get(Number(r.entry_id))?.push(kid);
      refCount.set(kid, (refCount.get(kid) || 0) + 1);
    }
  }
  const filterIds = [...refCount.entries()]
    .filter(([, n]) => n < entries.length || entries.length === 1)
    .sort((a, b) => b[1] - a[1]).slice(0, REF_FILTER_LIMIT).map(([k]) => k);
  const filterMeta = await keywordRows(db, filterIds);
  const refFilters = filterIds.map((k) => {
    const row = filterMeta.get(k);
    return row ? { id: k, name: row.name, kind: keywordKind(row), count: refCount.get(k) } : null;
  }).filter(Boolean);

  const c = node(id) || { id, name: center.name, kind: keywordKind(center), count: 0, first_seen: "" };
  return {
    center: { ...c, type_label: center.type_label || "" },
    parents,
    children: lanes.filter((l) => l.items.length),
    related,
    entry_total: c.count,
    entries: entries.map((e) => ({
      id: Number(e.id), title: e.title || "", folder_id: e.folder_id, folder_name: e.folder_name || "", created_at: e.created_at,
      primary: !!e.is_primary,
      source_id: sourceEntryId(e.title || "", e.head || ""), // 【AI彙整】的原記事，前台收在原記事底下
      kw: kwOf.get(Number(e.id)) || [],
    })),
    ref_filters: refFilters,
  };
}

/** 使用者把關鍵字改成某個型別（空字串＝回到自動推定） */
export async function setKeywordKind(db, keywordId, kind, stamp) {
  const value = KW_KINDS.includes(kind) ? kind : "";
  const r = await db.prepare("UPDATE kg_entities SET kw_kind = ?, updated_at = ? WHERE id = ?").bind(value, stamp, Number(keywordId)).run();
  return Number(r?.meta?.changes || 0) > 0;
}

/** 依名稱找關鍵字（正規化後比對名稱；找不到再找別名） */
export async function findKeywordByName(db, name) {
  const key = normalizeEntityKey(name);
  if (!key) return null;
  const hit = await db.prepare("SELECT id FROM kg_entities WHERE norm_key = ?").bind(key).first();
  if (hit) return Number(hit.id);
  const like = await db.prepare(
    "SELECT id FROM kg_entities WHERE kw_status = 'active' AND aliases_json LIKE ? LIMIT 1"
  ).bind(`%${String(name).trim()}%`).first();
  return like ? Number(like.id) : null;
}
