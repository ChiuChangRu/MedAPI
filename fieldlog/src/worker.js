/**
 * 隨身助理記事本（fieldlog）— Cloudflare Worker API
 *
 * 定位：現場採集參展/拜訪/實驗/上課/會議/查廠的原始資料（錄音、照片、速記），
 * AI 事後彙整成報告送 Notion。本 Worker 只管 raw data 的存取：
 *   - folders：一個活動/工作項目＝一個資料夾（四層知識架構，type 來自 categories 表）
 *   - entries：一筆紀錄（folder_id 為空＝收件匣，之後再歸檔）
 *   - attachments：照片/錄音段/檔案（存 R2），offset_secs 記錄「錄音第幾秒拍的」
 *   - categories：分類字典（資料夾層級分類＋醫材分類），使用者自己就能增刪改
 *   - history：append-only 歷程
 *   - /api/export/folder/:id：整個資料夾匯出成一份 Markdown 原料包，貼給 AI 彙整
 *
 * 驗證：所有 /api/* 需帶 x-pin header（或 ?pin=），與 FIELD_PIN（Secret）比對。
 * FIELD_PIN 未設定時一律拒絕（fail-closed）。raw data 只增不刪。
 *
 * 這支檔案是唯一入口。在此之前有一條 worker-entry → v49 → v46 → v45 → v43 → v40
 * → v37 → worker.js 的包裝鏈：每加一個功能就包一層新 Worker，用 fetch 轉呼叫下一層，
 * 前端行為靠「把 JS 字串接在 app.js 後面、在執行期覆寫函式」實現。這種疊法讓
 * 同一個功能散在多層、兩份標準檔名對照表互相打架、字串比對式的 patch 會在
 * app.js 一改就靜默失效。整併後全部落回這裡與 public/ 的正常程式碼。
 */

// "cloudflare:workers" 是 Workers runtime 才有的虛擬模組，node:test 直接
// import 這支 worker.js 當一般 ES module 執行時（tests/fieldlog-*.test.js
// 一大票都這樣用）Node 的 ESM loader 解析不到會直接丟
// ERR_UNSUPPORTED_ESM_URL_SCHEME，整支測試檔案連帶掛掉。用動態 import +
// try/catch 才攔得住這個錯誤（靜態 import 是在模組連結階段就失敗，try/catch
// 完全包不住）；測試環境退回一個空殼基底類別，只是讓下面
// `class EmbeddingWorkflow extends WorkflowEntrypoint` 語法上站得住腳，
// 反正測試不會真的建立 Workflow 執行個體（那是 Workers runtime 收到
// binding.create() 呼叫才會做的事）。
let WorkflowEntrypoint;
try {
  ({ WorkflowEntrypoint } = await import("cloudflare:workers"));
} catch {
  WorkflowEntrypoint = class {};
}

import { detectNativeTextKind, extractImageText, extractNativeText, judgeRelation, stripPdfMetadata, aiText, NO_THINKING } from "./imageSkill.js";
import { FOLDER_CATEGORIES, FOLDER_CATEGORY_RANK_SQL, MAX_FOLDER_DEPTH, applyFolderReorg20260808, ensureSchema } from "./lib/schema.js";
import { syncSources } from "./lib/sync.js";
import { cleanupStandardAttachments } from "./lib/cleanup.js";
import { htmlToPlainText, sanitizeEntryHtml, textToHtml } from "./lib/richtext.js";
import {
  attachmentRuleKey, cleanName, composeOrganizedName, folderSubtree, MAX_FOLDER_DEPTH as ORGANIZE_MAX_DEPTH,
  suggestGenericName, suggestMove, withPaths,
} from "./lib/ai-organize.js";
import { extractIdentifiers, identifierLikeForms, mergeEdges } from "./lib/graph.js";
import {
  cleanLabInput, DEFAULT_WARN_DAYS, diffReagent, LAB_FIELD_KEYS, labSummary, nextReagentCode, reagentStatus, taipeiToday,
} from "./lib/lab.js";
import {
  estimateUsage, fitDocuments, markdownToHtml, normalizeCitations, SYNTHESIS_MAX_DOCS, SYNTHESIS_MODEL, synthesisMessages,
} from "./lib/synthesis.js";
import { issueChallenge, loginOptions, registrationOptions, verifyAssertion, verifyRegistration } from "./lib/passkey.js";
import { extractPageResources, extractPageText, imageWidth, mediaExtension, mediaFilename, mediaKind } from "./lib/page-extract.js";
import { buildRecordingDocumentHtml, shouldRegenerateRecordingDocument } from "./lib/recording-document.js";
import { createAudioZipStream, recordingZipFilename } from "./lib/audio-zip.js";
import {
  deleteAttachmentDeep,
  folderDepth,
  isDescendantOf,
  moveAttachment,
  normalizeAttachmentName,
  subtreeHeight,
} from "./lib/attachments.js";
import {
  createCategory,
  deleteCategory,
  deviceCategoryNames,
  listCategories,
  updateCategory,
} from "./lib/categories.js";
import { ensureStagingFolder, runBaselineFilingReview, runHybridAutofile, saveSuggestion, vectorFolderSuggestion } from "./lib/autofile.js";
import { RANK_WINDOWS, fileEntryByKeywords, isWorkday, keywordRanking, runKeywordFiling, snapshotRanking } from "./lib/keywords.js";
import { KW_KINDS, ensureCaseKeywords, ensureKeywordLinks, findKeywordByName, keywordCloud, keywordGraph, setKeywordKind, syncCaseKeywords, syncKeywordLinks } from "./lib/keyword-graph.js";
import { suggestFilename } from "./lib/ai-naming.js";
import {
  cleanInstrumentInput, DEFAULT_CAL_WARN_DAYS, diffInstrument, instrumentStatus, instrumentSummary, nextInstrumentCode,
} from "./lib/lab-instruments.js";
import { buildEntityGraph, buildKgTree, cleanDomain, guessDomain, KG_DOMAIN_KEYS, KG_DOMAINS, KG_MODEL, KG_TEXT_CHARS, kgMessages, mergeCandidates, normalizeEntityKey, parseKgResult, parseTypeDomains, parseTypeGroups, typeGroupMessages } from "./lib/kg.js";
import { GLOSSARY_SETTING_KEY, cleanGlossary, loadGlossary, looksLikePromptEcho, toTraditional, whisperInput } from "./lib/transcribe.js";
import { cleanFeedList, cleanLinks, cleanTodos, eventsInRange, fetchText, parseFeed, taipeiWindow, validCalendarUrl } from "./lib/widgets.js";
import {
  canonicalFolderLocalName,
  findSiblingFolderNameConflict,
  normalizeExistingChildFolderNames,
} from "./lib/folder-names.js";
import { normalizeExistingWorkSections } from "./lib/work-sections.js";
import { createLegacySession, securityHeaders, verifyAccessRequest, verifyLegacySession } from "./lib/access-auth.js";
import {
  clearDeviceCookie, createTrustedDevice, currentDeviceId, deviceCookie, deviceLabel, listTrustedDevices,
  removeTrustedDevice, sessionCookie, SESSION_TTL_SECONDS, useTrustedDevice,
} from "./lib/trusted-device.js";
import { ensurePatrolFolder, formatPatrolReport } from "./lib/patrol.js";
import {
  entrySubtreeIds,
  listTrash,
  moveEntryTreeToTrash,
  moveFolderTreeToTrash,
  restoreTrashItem,
  trashStandaloneFile,
} from "./lib/trash.js";
// 全文搜尋的比對邏輯（斷詞／同義詞展開／簡繁摺疊）跟 medapi-mcp 的
// search_fieldlog 共用同一份，不重寫第二套——mcp 是讀 D1 的「智慧查詢層」，
// fieldlog 是「raw data 存取層」，兩者一直是這個分工；但比對演算法本身是
// 沒有 Cloudflare/MCP 相依的純函式，兩邊 import 同一份完全安全（mcp 早就
// 反向 import fieldlog 的 render.js／richtext.js／schema.js，這裡只是同樣
// 手法用在另一個方向）。
import { buildPlan, isDegraded, pickHitField, planSnippet, runSearch, setSynonymGroups, SYNONYM_SEED } from "../../mcp/src/search.js";

const SEARCH_SCAN_CAP = 5000;
let SEARCH_SYN_CACHE_AT = 0;

function synonymRowsToGroups(rows) {
  const byCanonical = new Map();
  for (const row of rows) {
    let aliases = [];
    let codes = [];
    try { aliases = JSON.parse(row.aliases_json || "[]"); } catch { /* 壞 JSON 當空 */ }
    try { codes = JSON.parse(row.codes_json || "[]"); } catch { /* 壞 JSON 當空 */ }
    const group = byCanonical.get(row.canonical) || { canonical: row.canonical, aliases: [], codes: [] };
    for (const a of aliases) if (a && !group.aliases.includes(a)) group.aliases.push(a);
    for (const c of codes) if (c && !group.codes.includes(c)) group.codes.push(c);
    byCanonical.set(row.canonical, group);
  }
  return [...byCanonical.values()];
}

// 5 分鐘記憶體快取，跟 mcp/src/worker.js 的 ensureSynonyms 同一套做法；
// 兩支 Worker 各自快取一份是刻意的，比同步兩個 isolate 的快取簡單得多，
// 代價只是最壞情況下同義詞更新要等 5 分鐘才在兩邊都生效。
//
// 不假設 mcp 一定先跑過（雖然它自己第一次搜尋時也會做同一件事）：這裡的
// 資料表是 fieldlog 的 ensureSchema 建的，但「有表沒資料」時要自己 seed
// 出廠預設值，不能只靠 mcp 那邊剛好先被呼叫過。
async function ensureSearchSynonyms(db, timestamp) {
  if (Date.now() - SEARCH_SYN_CACHE_AT < 5 * 60 * 1000) return;
  try {
    let { results } = await db.prepare("SELECT canonical, aliases_json, codes_json FROM synonyms ORDER BY id").all();
    if (!results?.length) {
      for (const g of SYNONYM_SEED) {
        await db.prepare(
          "INSERT INTO synonyms (canonical, aliases_json, codes_json, created_at) VALUES (?, ?, ?, ?)"
        ).bind(g.canonical, JSON.stringify(g.aliases || []), JSON.stringify(g.codes || []), timestamp()).run();
      }
      ({ results } = await db.prepare("SELECT canonical, aliases_json, codes_json FROM synonyms ORDER BY id").all());
    }
    setSynonymGroups(results?.length ? synonymRowsToGroups(results) : null);
  } catch {
    setSynonymGroups(null); // 讀不到就退回出廠預設值，搜尋不能因為同義詞表壞掉而跟著壞
  }
  SEARCH_SYN_CACHE_AT = Date.now();
}

// 前端資源的版本號。index.html 的 ?v=、sw.js 的 CACHE 名稱、app.js 的 APP_VERSION
// 都要跟這個一致（有測試在把關）。/api/config 會把它回給前端，讓前端能自己判斷
// 「我這份 app.js 是不是舊的」——2026-07-25 花了很久才查出「部署是新的、
// 瀏覽器跑的是舊的」，就是因為當時沒有任何辦法從畫面上看出版本。
const UI_VERSION = "270";

const AI_DAILY_FREE_NEURONS = 10000;
// 2026-07-27 長儒確認：這一層跟錢完全無關（在免費額度內，USD 0），拉到跟
// 免費上限一樣沒有額外風險，改成不再留 30% 緩衝。真的會花錢的月付費上限
// （AI_MONTHLY_SOFT_USD／HARD_USD）維持原值，那層才需要另外評估要不要調。
const AI_AUTO_SAFE_NEURONS = 10000;
const AI_MONTHLY_SOFT_USD = 4.5;
const AI_MONTHLY_HARD_USD = 5;
const AI_RATE_PER_1000_NEURONS = 0.011;

// /attachments/:id/raw?mode=inline 直接回 base64 的大小上限。base64 會膨脹約 4/3，
// 再大就讓呼叫端改走簽名網址。手機照片多半落在 1～4MB，抓 4MB 才涵蓋得住常見情況。
const INLINE_RAW_MAX_BYTES = 4 * 1024 * 1024;

function now() {
  return new Date().toISOString().replace("T", " ").slice(0, 19) + "Z";
}

const TRANSCRIPTION_QUOTA_PAUSE_KEY = "transcription.quota_pause_utc_date";
const TRANSCRIPTION_RETRY_CRON = "15,45 0-1 * * *";

function utcUsageDate(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

export function isRetryableTranscriptionError(error) {
  const message = String(error?.message || error || "");
  return error?.code === "AI_BUDGET_REACHED" || /429|rate|quota|limit|額度|頻率|預算|neuron/i.test(message);
}

async function transcriptionPausedToday(db, date = new Date()) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?")
    .bind(TRANSCRIPTION_QUOTA_PAUSE_KEY).first();
  return row?.value === utcUsageDate(date);
}

async function pauseTranscriptionForToday(db, date = new Date()) {
  await db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).bind(TRANSCRIPTION_QUOTA_PAUSE_KEY, utcUsageDate(date), now()).run();
}

/**
 * Worker 若在送出 AI 後、寫回結果前中斷，附件會留在 processing，原本所有候選
 * 查詢都會永遠略過它。當天不能立刻清鎖（AI 可能仍在完成，重送會重複扣額度）；
 * 只在 UTC 日期已跨日後，把上一日仍為 reserved 的孤兒鎖改回 queued，交給既有
 * reservation 日期更新機制重新取得處理權。
 */
export async function recoverPreviousDayTranscriptionClaims(db, date = new Date()) {
  const today = utcUsageDate(date);
  const unlocked = await db.prepare(
    `UPDATE attachments
        SET transcribed_at = ''
      WHERE kind = 'audio'
        AND COALESCE(transcript, '') = ''
        AND transcribed_at = 'processing'
        AND EXISTS (
          SELECT 1 FROM ai_usage_reservations r
           WHERE r.attachment_id = attachments.id
             AND r.usage_date < ?
             AND r.status = 'reserved'
        )`
  ).bind(today).run();
  await db.prepare(
    `UPDATE ai_usage_reservations
        SET status = 'queued'
      WHERE usage_date < ?
        AND status = 'reserved'
        AND EXISTS (
          SELECT 1 FROM attachments a
           WHERE a.id = ai_usage_reservations.attachment_id
             AND a.kind = 'audio'
             AND COALESCE(a.transcript, '') = ''
             AND COALESCE(a.transcribed_at, '') = ''
        )`
  ).bind(today).run();
  return Number(unlocked?.meta?.changes || 0);
}

const WEEKLY_REPORT_FOLDER_ROLE = "weekly_reports";
const WEEKLY_REPORT_FIXED_PLAN = [
  "- 宜科廠高壓攝影導管用注射筒套組－功能性驗證",
  "- 醫用塗層與親水性導管開發",
  "- 檢體針開發",
  "- Laborie 29種壓管代工，與 Laborie 關注物質（毒物）資料更新",
].join("\n");

function taipeiIsoWeek(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date).filter((part) => part.type !== "literal").map((part) => [part.type, Number(part.value)]));
  const local = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  const weekday = local.getUTCDay() || 7;
  const thursday = new Date(local);
  thursday.setUTCDate(local.getUTCDate() + 4 - weekday);
  const year = thursday.getUTCFullYear();
  const first = new Date(Date.UTC(year, 0, 1));
  const week = Math.ceil((((thursday - first) / 86400000) + 1) / 7);
  const monday = new Date(local);
  monday.setUTCDate(local.getUTCDate() - weekday + 1);
  const friday = new Date(monday);
  friday.setUTCDate(monday.getUTCDate() + 4);
  const isoDate = (value) => value.toISOString().slice(0, 10);
  return { year, week, key: `${year}-W${String(week).padStart(2, "0")}`, start: isoDate(monday), end: isoDate(friday) };
}

function weeklyReportText(fields) {
  return [
    `週次：${fields["週次"] || ""}`,
    `期間：${fields["期間"] || ""}`,
    "",
    "一、本部門中長期（六個月以上）規劃（課長級及以上主管－含副總）",
    fields["中長期規劃"] || WEEKLY_REPORT_FIXED_PLAN,
    "",
    "二、本週工作報告",
    fields["本週工作報告"] || "",
    "",
    "三、下週重要工作計畫",
    fields["下週重要工作計畫"] || "",
  ].join("\n").trim();
}

// 週報的權威資料只有 fields_json。body 是為搜尋、分享與匯出保留的衍生文字，
// 舊版本或中途失敗的寫入可能讓兩者暫時不同步；讀取時一律由欄位即時重建，
// 才不會出現「點進編輯器是一版，外部預覽又是另一版」。一般記事仍使用原 body。
function canonicalEntryBody(entry) {
  let fields = {};
  try { fields = JSON.parse(entry?.fields_json || "{}"); } catch { return entry?.body || ""; }
  return fields._kind === "weekly_report" ? weeklyReportText(fields) : (entry?.body || "");
}

// ========== 語意搜尋（Vectorize）==========
// 2026-08 曾在別的分支做過一版，命中率太差沒上線：根因是完全沒把記事本文
// （entries.body）向量化——只有附件轉錄/OCR 內容會排入，速記類記事從頭到尾
// 不在索引裡；而且長文件整篇只取前 2000 字元就丟去 embedding，模型
// （bge-m3）明明吃得下 8192 token，長文件的核心內容反而沒被向量化到。這次
// 重做時把這兩點都堵起來：記事一律整篇 embed（通常不長，不用分段），附件
// 內容真的很長時才切成多段各自 embed（EMBED_CHUNK_SIZE／EMBED_CHUNK_OVERLAP）。

const EMBED_TEXT_CAP = 6000; // 單段最多丟給模型的字元數，留在 bge-m3 8192 token 上限內
const EMBED_CHUNK_SIZE = 1200; // 附件內容超過這個長度才分段
const EMBED_CHUNK_OVERLAP = 100; // 段落間重疊，避免語意剛好被切斷點打斷
const EMBED_MAX_CHUNKS = 20; // 極端長文件的分段數上限，防止失控

// 把長文字切成多段，短文字直接回傳單一元素陣列（不分段）。純函式，方便單元測試。
export function chunkText(text, {
  chunkSize = EMBED_CHUNK_SIZE,
  overlap = EMBED_CHUNK_OVERLAP,
  maxChunks = EMBED_MAX_CHUNKS,
  cap = EMBED_TEXT_CAP,
} = {}) {
  const t = String(text || "").trim();
  if (!t) return [];
  if (t.length <= chunkSize) return [t.slice(0, cap)];
  const chunks = [];
  let start = 0;
  while (start < t.length && chunks.length < maxChunks) {
    chunks.push(t.slice(start, start + chunkSize).slice(0, cap));
    if (start + chunkSize >= t.length) break;
    start += chunkSize - overlap;
  }
  return chunks;
}

// 一份附件／記事在 Vectorize 裡固定佔用 att-{id}-0 ~ att-{id}-(EMBED_MAX_CHUNKS-1)
// 這個 id 範圍（記事不分段，只用 entry-{id}）。重新 embed 前先整批刪掉這個
// 範圍再 upsert 新的，不用另外存「上次切了幾段」——刪不存在的 id 是 no-op。
function vectorIdsForAttachment(attachmentId) {
  return Array.from({ length: EMBED_MAX_CHUNKS }, (_, i) => `att-${attachmentId}-${i}`);
}

export class EmbeddingWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const payload = event.payload || {};
    const { kind, id, entryId, textContent, title } = payload; // kind: "entry" | "attachment" | maintenance kinds

    // v143：既有第二層以下資料夾只保留本層名稱。這個維護工作不使用 AI、
    // 不搬動、不合併；同層同名會跳過並列入衝突清單。settings 讓部署重試安全。
    if (kind === "normalize_folder_names_v143") {
      const maintenanceKey = "maintenance.folder_name_normalization";
      const maintenanceVersion = "2026-08-24-v1";
      const summary = (state, skipped = false) => ({
        success: true,
        skipped,
        version: state.version,
        status: state.status,
        checked: Number(state.checked || 0),
        renamed_count: Number(state.renamed_count || 0),
        conflict_count: Number(state.conflict_count || 0),
        invalid_count: Number(state.invalid_count || 0),
        finished_at: state.finished_at || null,
      });
      return step.do("normalize-existing-child-folder-names-v143", async () => {
        await ensureSchema(this.env.DB, now());
        const saved = await this.env.DB.prepare("SELECT value FROM settings WHERE key = ?")
          .bind(maintenanceKey).first();
        if (saved?.value) {
          try {
            const parsed = JSON.parse(saved.value);
            if (parsed.version === maintenanceVersion && parsed.status === "complete") {
              return summary(parsed, true);
            }
          } catch { /* 舊值格式不符時重新執行本版維護 */ }
        }
        const result = await normalizeExistingChildFolderNames(this.env.DB, { timestamp: now, logHistory });
        const state = { version: maintenanceVersion, status: "complete", ...result };
        await this.env.DB.prepare(
          `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        ).bind(maintenanceKey, JSON.stringify(state), now()).run();
        // Workflow step output 會出現在 GitHub Actions log：只回傳數量，不把
        // renamed/conflicts 裡的實際資料夾名稱公開；完整明細只留在 D1 settings。
        return summary(state);
      });
    }

    // v144：把既有根資料夾對齊八個虛擬工作分類。只更新根資料夾的
    // name/category；不改 parent_id，也不移動 entries/attachments。
    if (kind === "normalize_work_sections_v144") {
      const maintenanceKey = "maintenance.work_sections_v144";
      const maintenanceVersion = "2026-08-24-v1";
      const summary = (state, skipped = false) => ({
        success: true,
        skipped,
        version: state.version,
        status: state.status,
        checked: Number(state.checked || 0),
        renamed_count: Number(state.renamed_count || 0),
        recategorized_count: Number(state.recategorized_count || 0),
        conflict_count: Number(state.conflict_count || 0),
        invalid_count: Number(state.invalid_count || 0),
        finished_at: state.finished_at || null,
      });
      return step.do("normalize-existing-work-sections-v144", async () => {
        await ensureSchema(this.env.DB, now());
        const saved = await this.env.DB.prepare("SELECT value FROM settings WHERE key = ?")
          .bind(maintenanceKey).first();
        if (saved?.value) {
          try {
            const parsed = JSON.parse(saved.value);
            if (parsed.version === maintenanceVersion && parsed.status === "complete") {
              return summary(parsed, true);
            }
          } catch { /* 舊值格式不符時重新執行本版維護 */ }
        }
        const result = await normalizeExistingWorkSections(this.env.DB, { timestamp: now, logHistory });
        const state = { version: maintenanceVersion, status: "complete", ...result };
        await this.env.DB.prepare(
          `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        ).bind(maintenanceKey, JSON.stringify(state), now()).run();
        // 公開部署 log 只列數量；含原名稱的完整明細只保存在 D1 settings。
        return summary(state);
      });
    }

    // Cloudflare Access 會正確阻擋未登入瀏覽器，也因此 ChatGPT Cloud Browser
    // 不能安全呼叫管理端點。母體整理改由既有 Workflow binding 從 Cloudflare
    // 後台直接執行：第一次先凍結當下最大 entry id，後續批次永遠只掃這個母體，
    // 不會把部署後新增的正式資料一起搬動。settings 標記讓重複觸發只會回報 skipped。
    if (kind === "baseline_filing_v142") {
      const maintenanceKey = "maintenance.baseline_filing";
      const maintenanceVersion = "2026-08-24-v1";
      const batchLimit = Math.min(100, Math.max(1, Number(payload.batch_limit || 25) || 25));
      const maxBatches = Math.min(100, Math.max(1, Number(payload.max_batches || 40) || 40));
      const initial = await step.do("freeze-existing-filing-corpus", async () => {
        await ensureSchema(this.env.DB, now());
        const saved = await this.env.DB.prepare("SELECT value FROM settings WHERE key = ?")
          .bind(maintenanceKey).first();
        if (saved?.value) {
          try {
            const parsed = JSON.parse(saved.value);
            if (parsed.version === maintenanceVersion) {
              if (parsed.status !== "complete") await enforceAiSoftBudget(this.env);
              return parsed;
            }
          } catch { /* 舊值格式不符時重新建立本版狀態 */ }
        }
        await enforceAiSoftBudget(this.env);
        const row = await this.env.DB.prepare(
          "SELECT COALESCE(MAX(id), 0) AS max_entry_id FROM entries WHERE COALESCE(deleted_at, '') = ''"
        ).first();
        const state = {
          version: maintenanceVersion,
          status: "running",
          max_entry_id: Number(row?.max_entry_id || 0),
          started_at: now(),
        };
        await this.env.DB.prepare(
          `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        ).bind(maintenanceKey, JSON.stringify(state), now()).run();
        return state;
      });
      if (initial.status === "complete") return { success: true, skipped: true, ...initial };

      const totals = {
        checked: Number(initial.totals?.checked || 0),
        moved: Number(initial.totals?.moved || 0),
        kept: Number(initial.totals?.kept || 0),
        suggested: Number(initial.totals?.suggested || 0),
        unresolved: Number(initial.totals?.unresolved || 0),
        errors: Number(initial.totals?.errors || 0),
        remaining: Number(initial.totals?.remaining || 0),
      };
      for (let batch = 1; batch <= maxBatches; batch++) {
        const outcome = await step.do(`baseline-filing-batch-${batch}`, async () => runBaselineFilingReview(this.env, {
          timestamp: now,
          limit: batchLimit,
          maxEntryId: Number(initial.max_entry_id || 0),
          runAi: (model, input) => budgetedAi(this.env).run(model, input),
          logHistory,
        }));
        for (const key of ["checked", "moved", "kept", "suggested", "unresolved", "errors"]) {
          totals[key] += Number(outcome[key] || 0);
        }
        totals.remaining = Number(outcome.remaining || 0);
        if (!totals.remaining) break;
        if (Number(outcome.checked || 0) === 0 || Number(outcome.errors || 0) === Number(outcome.checked || 0)) break;
      }

      const finished = {
        ...initial,
        status: totals.remaining ? "partial" : "complete",
        finished_at: totals.remaining ? null : now(),
        totals,
      };
      await step.do("save-baseline-filing-result", async () => {
        await this.env.DB.prepare(
          `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        ).bind(maintenanceKey, JSON.stringify(finished), now()).run();
      });
      if (totals.remaining) throw new Error(`母體整理尚有 ${totals.remaining} 筆未完成`);
      return { success: true, ...finished };
    }

    const combined = kind === "entry" ? `${title || ""}\n${textContent || ""}` : (textContent || "");
    if (!combined.trim()) {
      return { success: false, reason: "empty_content" };
    }
    const chunks = kind === "entry" ? [combined.slice(0, EMBED_TEXT_CAP)] : chunkText(combined);
    if (!chunks.length) return { success: false, reason: "empty_content" };

    try {
      const vectors = [];
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const vectorId = kind === "entry" ? `entry-${id}` : `att-${id}-${i}`;
        const embedded = await step.do(`embed-${vectorId}`, async () => {
          // 一定要走 budgetedAi()：專案的 AI 費用保護（AI Gateway + spend limit）
          // 全靠這層，直接呼叫 env.AI.run() 等於整批向量化都在保護範圍外跑，
          // 量一大就會擠掉錄音轉逐字稿等其他 AI 呼叫的額度。
          const result = await budgetedAi(this.env).run("@cf/baai/bge-m3", { text: chunk });
          return result.data[0];
        });
        vectors.push({
          id: vectorId,
          values: embedded,
          metadata: {
            kind,
            entryId: String(entryId),
            attachmentId: kind === "attachment" ? String(id) : "",
            chunkIndex: i,
            timestamp: new Date().toISOString(),
          },
        });
      }

      await step.do("upsert-vectorize", async () => {
        if (kind === "attachment") {
          // 先清掉這份附件全部可能的分段 id 範圍，避免這次分段數比上次少時
          // 留下幾支指向舊內容的孤兒向量還會被搜到。
          await this.env.VECTOR_INDEX.deleteByIds(vectorIdsForAttachment(id));
        }
        await this.env.VECTOR_INDEX.upsert(vectors);
      });

      await step.do("update-db-status", async () => {
        const table = kind === "entry" ? "entries" : "attachments";
        await this.env.DB.prepare(
          `UPDATE ${table} SET embedding_status = 'done', vector_id = ?, embedding_error = '' WHERE id = ?`
        ).bind(kind === "entry" ? `entry-${id}` : `att-${id}`, id).run();
      });

      return { success: true, id, chunks: chunks.length };
    } catch (error) {
      try {
        const table = kind === "entry" ? "entries" : "attachments";
        await this.env.DB.prepare(
          `UPDATE ${table} SET embedding_status = 'failed', embedding_error = ? WHERE id = ?`
        ).bind(String(error.message || error), id).run();
      } catch { /* 連狀態都寫不進去就放棄，下次 backfill 還會再試 */ }
      return { success: false, id, error: String(error.message || error) };
    }
  }
}

// 有文字內容且 workflow binding 存在時，非同步排入向量化；排隊失敗不擋主流程
// （呼叫端一律用 await 但吞掉例外，語意搜尋是加值功能，不能因為它掛掉就讓
// 使用者存不了記事、傳不了 OCR 結果）。
async function triggerEmbedding(env, { kind, id, entryId, textContent, title }) {
  if (!env.EMBEDDING_WORKFLOW) return;
  if (!textContent || !String(textContent).trim()) return;
  try {
    await env.EMBEDDING_WORKFLOW.create({ params: { kind, id, entryId, textContent, title } });
  } catch (err) {
    console.error(`[Embedding] 排隊失敗 ${kind} ${id}:`, err.message);
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function bad(message, status = 400) {
  return json({ error: message }, status);
}

async function cloudflareUsage(env) {
  const accountId = (env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const token = (env.CLOUDFLARE_USAGE_API_TOKEN || "").trim();
  if (!accountId || !token) throw new Error("尚未設定 Cloudflare 用量查詢資訊");
  const headers = { authorization: `Bearer ${token}`, accept: "application/json" };
  const endpoints = [`/accounts/${accountId}/billable/usage`, `/accounts/${accountId}/paygo-usage`];
  const failures = [];
  for (const endpoint of endpoints) {
    const res = await fetch(`https://api.cloudflare.com/client/v4${endpoint}`, { headers });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.success === false) {
      failures.push((body.errors || []).map((e) => e.message).join("；") || `HTTP ${res.status}`);
      continue;
    }
    const records = Array.isArray(body.result) ? body.result : (Array.isArray(body) ? body : []);
    const rows = records.map((r) => ({
      family: r.x_ProductFamilyName || r.ServiceFamilyName || "Cloudflare",
      name: r.x_BillableMetricName || r.ServiceName || r.ChargeDescription || "用量",
      quantity: Number(r.ConsumedQuantity ?? r.PricingQuantity ?? 0),
      unit: r.ConsumedUnit || r.PricingUnit || "",
      cost: Number(r.EffectiveCost ?? r.BilledCost ?? r.CumulatedContractedCost ?? r.ContractedCost ?? 0),
      currency: r.BillingCurrency || "USD",
      periodStart: r.ChargePeriodStart || r.BillingPeriodStart || "",
    })).filter((r) => /workers|ai|d1|r2/i.test(`${r.family} ${r.name}`));
    const grouped = new Map();
    for (const row of rows) {
      const key = `${row.family}\u0000${row.name}\u0000${row.unit}\u0000${row.currency}`;
      const item = grouped.get(key) || { ...row, quantity: 0, cost: 0 };
      item.quantity += row.quantity;
      item.cost += row.cost;
      grouped.set(key, item);
    }
    const products = [...grouped.values()].sort((a, b) =>
      a.family.localeCompare(b.family) || a.name.localeCompare(b.name)
    );
    const today = now().slice(0, 10);
    const lagDaysFrom = (dateStr) => (dateStr ? Math.round((new Date(today) - new Date(dateStr)) / 86400000) : null);
    // 每個項目除了加總數量，也記下「這批資料最新是哪一天的」——Cloudflare 帳單 API
    // 本身有回報延遲（實測落後 1-3 天），不是這支 Worker 沒去抓最新資料。
    // 原本只有 AI 那一項算了落後天數，D1／R2／Workers 那幾項完全沒算，導致「查詢時間」
    // 跟「帳單資料實際是哪天的」被混在一起講，使用者分不出兩者。這裡全部項目統一算。
    const findUsage = (family, name) => {
      const matched = rows.filter((r) => family.test(r.family) && name.test(r.name));
      const latestDate = matched.map((r) => r.periodStart.slice(0, 10)).filter(Boolean).sort().at(-1) || "";
      return {
        quantity: matched.reduce((sum, r) => sum + r.quantity, 0),
        latestDate,
        dataLagDays: lagDaysFrom(latestDate),
      };
    };
    const aiRows = rows.filter((r) => /workers ai/i.test(r.family) && /neuron/i.test(r.name));
    const latestAiDate = aiRows.map((r) => r.periodStart.slice(0, 10)).filter(Boolean).sort().at(-1) || "";
    // AI 額度是「每日」上限，只算最新那一天的用量；其他項目是「每月」上限，加總整期
    const aiUsage = aiRows
      .filter((r) => !latestAiDate || r.periodStart.startsWith(latestAiDate))
      .reduce((sum, r) => sum + r.quantity, 0);
    const aiMonthlyPaidCost = aiRows.reduce((sum, r) => sum + r.cost, 0);
    const aiDataLagDays = lagDaysFrom(latestAiDate);
    const d1Read = findUsage(/^D1$/i, /Rows Read/i);
    const d1Write = findUsage(/^D1$/i, /Rows Written/i);
    const r2A = findUsage(/^R2$/i, /Class A/i);
    const r2B = findUsage(/^R2$/i, /Class B/i);
    const wRequests = findUsage(/^Workers$/i, /Standard Requests/i);
    const wCpu = findUsage(/^Workers$/i, /CPU ms/i);
    const wBuild = findUsage(/^Workers$/i, /Build Minutes/i);
    const limits = [
      {
        key: "ai", label: `Workers AI Neurons${latestAiDate ? `（${latestAiDate}）` : ""}`,
        used: aiUsage, limit: AI_DAILY_FREE_NEURONS, safeLimit: AI_AUTO_SAFE_NEURONS,
        monthlyPaidCost: aiMonthlyPaidCost, softBudget: AI_MONTHLY_SOFT_USD,
        hardBudget: AI_MONTHLY_HARD_USD, paidRatePerThousand: AI_RATE_PER_1000_NEURONS,
        gatewayConfigured: !!env.AI_GATEWAY_ID, unit: "／日", dataLagDays: aiDataLagDays,
      },
      { key: "d1-read", label: "D1 讀取列數", used: d1Read.quantity, limit: 25e9, unit: "／月", dataLagDays: d1Read.dataLagDays },
      { key: "d1-write", label: "D1 寫入列數", used: d1Write.quantity, limit: 50e6, unit: "／月", dataLagDays: d1Write.dataLagDays },
      { key: "r2-a", label: "R2 Class A 操作", used: r2A.quantity, limit: 1e6, unit: "／月", dataLagDays: r2A.dataLagDays },
      { key: "r2-b", label: "R2 Class B 操作", used: r2B.quantity, limit: 10e6, unit: "／月", dataLagDays: r2B.dataLagDays },
      { key: "worker-requests", label: "Workers 請求", used: wRequests.quantity, limit: 10e6, unit: "／月", dataLagDays: wRequests.dataLagDays },
      { key: "worker-cpu", label: "Workers CPU", used: wCpu.quantity, limit: 30e6, unit: "ms／月", dataLagDays: wCpu.dataLagDays },
      { key: "worker-build", label: "Worker 建置", used: wBuild.quantity, limit: 6000, unit: "分鐘／月", dataLagDays: wBuild.dataLagDays },
    ].filter((item) => item.key === "ai" || item.used > 0);
    const totalCost = products.reduce((sum, p) => sum + p.cost, 0);
    // 整批帳單資料裡最新的一天，不限任何一個項目——這是「查這次帳單，最新查得到
    // 哪一天的資料」的單一總覽數字，跟下面「查詢時間」（Worker 剛剛去問的時間點）
    // 是兩件不同的事，前端要分開講，不要合成一行讓人誤會成同一件事。
    const allDates = rows.map((r) => r.periodStart.slice(0, 10)).filter(Boolean).sort();
    const billingDataDate = allDates.at(-1) || "";
    return {
      source: endpoint.includes("billable") ? "billable" : "paygo",
      products,
      limits,
      totalCost,
      currency: products[0]?.currency || "USD",
      updatedAt: new Date().toISOString(),
      billingDataDate,
      billingDataLagDays: lagDaysFrom(billingDataDate),
    };
  }
  throw new Error(`Cloudflare 用量 API 無法讀取：${failures.join("；")}`);
}

// 帳單 API 不是即時資料，所以這是提前於 Gateway 硬上限的第二道（軟）保護。
// 查不到帳單時採 fail-closed：寧可暫停 AI，也不要在無法判斷費用時繼續扣款。
async function enforceAiSoftBudget(env) {
  const usage = await cloudflareUsage(env);
  const ai = usage.limits?.find((item) => item.key === "ai");
  if (Number(ai?.monthlyPaidCost || 0) >= AI_MONTHLY_SOFT_USD) {
    const err = new Error(`本月 Workers AI 付費已達 USD ${AI_MONTHLY_SOFT_USD} 軟上限，已停止新的 AI 處理`);
    err.code = "AI_BUDGET_REACHED";
    throw err;
  }
  return usage;
}

// 設定 AI_GATEWAY_ID 後，所有 env.AI.run() 都走同一 Gateway，讓 Dashboard 的
// USD 5 spend limit 成為最後防線。尚未設定時維持原呼叫，避免現有功能突然失效。
function budgetedAi(env) {
  if (!env.AI_GATEWAY_ID) return env.AI;
  return {
    run(model, input, options = {}) {
      return env.AI.run(model, input, {
        ...options,
        gateway: { ...(options.gateway || {}), id: env.AI_GATEWAY_ID },
      });
    },
  };
}

// Cloudflare 回的原始錯誤常是英文技術代碼，使用者看了不知道要做什麼、也
// 容易誤以為是額度問題。目前唯一遇過、而且會讓「所有」AI 呼叫都失敗（不是
// 只有某一段、也跟額度無關）的已知案例：AI_GATEWAY_ID 指到一個 Cloudflare
// Dashboard 裡其實不存在的 Gateway（2026-07-27 使用者截圖：「2001: Please
// configure AI Gateway in the Cloudflare dashboard」）。遇到就直接把修法
// 講清楚，不要留一句英文代碼讓人不知所措。
function friendlyAiError(err) {
  const msg = err?.message || String(err);
  if (/2001/.test(msg) && /AI Gateway/i.test(msg)) {
    return `AI Gateway 設定有誤：Worker 的 AI_GATEWAY_ID 指到一個 Cloudflare Dashboard 裡不存在的 Gateway，導致「所有」AI 呼叫都會失敗，這不是額度用完。修法二選一：(1) 到 Cloudflare Dashboard → AI → AI Gateway 建立同名 Gateway（見 fieldlog/README.md「AI 費用雙層保護」）；(2) 先移除 Worker 的 AI_GATEWAY_ID 變數讓功能立刻恢復，之後再補設定。原始錯誤：${msg}`;
  }
  return msg;
}

// bytes → base64。一定要分段餵給 String.fromCharCode：一次把整個陣列展開成參數，
// 100KB 上下就會 Maximum call stack size exceeded（照片幾乎都超過這個大小）。
function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  const normalized = String(value || "").replace(/^data:[^,]+,/, "").replace(/\s+/g, "");
  if (!normalized || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) throw new Error("PDF 資料格式錯誤");
  const binary = atob(normalized);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

const URL_IMPORT_MAX_BYTES = 50 * 1024 * 1024;
const URL_IMPORT_MAX_REDIRECTS = 5;
const URL_IMPORT_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

function urlImportError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function normalizedIpv4(hostname) {
  if (!/^\d+(?:\.\d+){3}$/.test(hostname)) return null;
  const parts = hostname.split(".").map(Number);
  return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
    ? parts
    : null;
}

function isPrivateOrReservedIpv4(parts) {
  const [a, b, c] = parts;
  return a === 0
    || a === 10
    || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && (b === 0 || b === 168))
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
    || a >= 224;
}

/**
 * 網址匯入會由 Worker 主動連線，不能讓輸入碰到本機、私有網路或 metadata 服務。
 * 每一次重新導向都會重跑這個檢查。IPv6 literal 一律拒絕；一般 IPv6 公開網站仍可
 * 透過網域名稱使用，不需要開放難以完整列舉的 literal 寫法。
 */
export function assertPublicImportUrl(value) {
  const input = String(value || "").trim();
  if (!input) throw urlImportError("請輸入 PDF 或公開網頁網址");
  if (input.length > 2000) throw urlImportError("網址太長，請確認後再試");
  const withScheme = /^[a-z][a-z\d+.-]*:/i.test(input) ? input : `https://${input}`;
  let parsed;
  try { parsed = new URL(withScheme); } catch { throw urlImportError("網址格式不正確"); }
  if (!/^https?:$/.test(parsed.protocol)) throw urlImportError("只接受 http 或 https 網址");
  if (parsed.username || parsed.password) throw urlImportError("網址不可包含帳號或密碼");
  if (parsed.port && parsed.port !== "80" && parsed.port !== "443") {
    throw urlImportError("為了安全，網址只接受標準的 80 或 443 連接埠");
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname || hostname.includes(":")) throw urlImportError("不接受內部或 IPv6 位址");
  if (hostname === "localhost" || /\.(?:localhost|local|internal|home|test|example|invalid|onion)$/.test(hostname)) {
    throw urlImportError("不接受本機或內部網路網址");
  }
  const ipv4 = normalizedIpv4(hostname);
  if (ipv4 && isPrivateOrReservedIpv4(ipv4)) throw urlImportError("不接受私人或保留網路位址");
  if (!ipv4 && !hostname.includes(".")) throw urlImportError("請輸入可公開連線的完整網域名稱");
  parsed.hostname = hostname;
  parsed.hash = "";
  return parsed;
}

/**
 * Google Drive 的 /file/d/.../view 是檔案預覽頁，不是檔案本身。若把該頁交給
 * Browser Run 列印，只會得到當下畫面裡的一頁預覽。公開檔案改走 Drive 的下載
 * 入口，後續仍由 fetchPublicImportUrl() 對每次轉址做公開網址檢查。
 */
export function directDownloadUrlForGoogleDrive(value) {
  const source = value instanceof URL ? new URL(value.toString()) : assertPublicImportUrl(value);
  if (source.hostname !== "drive.google.com") return source;
  const pathMatch = source.pathname.match(/^\/file\/d\/([A-Za-z0-9_-]{10,})(?:\/|$)/);
  const queryId = ["/open", "/uc"].includes(source.pathname) ? source.searchParams.get("id") : "";
  const fileId = pathMatch?.[1] || (queryId && /^[A-Za-z0-9_-]{10,}$/.test(queryId) ? queryId : "");
  if (!fileId) return source;
  const direct = new URL("https://drive.google.com/uc");
  direct.searchParams.set("export", "download");
  direct.searchParams.set("id", fileId);
  const resourceKey = source.searchParams.get("resourcekey");
  if (resourceKey) direct.searchParams.set("resourcekey", resourceKey);
  return direct;
}

async function fetchPublicImportUrl(value, { accept = "application/pdf,text/html,application/xhtml+xml;q=0.9,*/*;q=0.2", referer = "", timeoutMs = 30000 } = {}) {
  let current = assertPublicImportUrl(value);
  for (let redirectCount = 0; redirectCount <= URL_IMPORT_MAX_REDIRECTS; redirectCount++) {
    let response;
    try {
      response = await fetch(current.toString(), {
        redirect: "manual",
        // 沒有 User-Agent 的自動請求常被網站（例如 Google 系列）直接回 403／503
        headers: { accept, "user-agent": URL_IMPORT_USER_AGENT, "accept-language": "zh-TW,zh;q=0.9,en;q=0.8", ...(referer ? { referer } : {}) },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw urlImportError("來源網站連線逾時，請稍後再試", 504);
      }
      throw urlImportError(`無法連線到來源網址：${error.message}`, 502);
    }
    if (response.status < 300 || response.status >= 400) return { response, finalUrl: current };
    const location = response.headers.get("location");
    if (!location) throw urlImportError("來源網站重新導向不完整", 502);
    if (redirectCount === URL_IMPORT_MAX_REDIRECTS) throw urlImportError("來源網站重新導向次數過多", 502);
    current = assertPublicImportUrl(new URL(location, current).toString());
  }
  throw urlImportError("來源網站重新導向次數過多", 502);
}

export async function readUrlImportBytes(response, maxBytes = URL_IMPORT_MAX_BYTES) {
  const declaredLength = Number(response.headers.get("content-length") || 0);
  const limitLabel = `${Math.round(maxBytes / 1048576)}MB`;
  if (declaredLength > maxBytes) throw urlImportError(`檔案超過 ${limitLabel}，無法匯入`, 413);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) throw urlImportError(`檔案超過 ${limitLabel}，無法匯入`, 413);
  return bytes;
}


/** 用 Browser Run 開網頁、等 JavaScript 跑完，取回渲染後的 HTML（擋自動下載或靠 JS 產生內容的網站）。 */
async function renderHtmlWithBrowser(env, url) {
  let rendered;
  try {
    rendered = await env.BROWSER.quickAction("content", { url, gotoOptions: { waitUntil: "networkidle2", timeout: 30000 } });
  } catch (error) {
    throw urlImportError(`瀏覽器轉譯失敗：${String(error.message || error).slice(0, 120)}`, 502);
  }
  if (!rendered.ok) {
    const detail = (await rendered.text().catch(() => "")).slice(0, 160);
    throw urlImportError(rendered.status === 429
      ? "瀏覽器轉譯服務的使用頻率或額度已達上限，請稍後再試"
      : `瀏覽器轉譯失敗（HTTP ${rendered.status}）${detail ? `：${detail}` : ""}`, rendered.status === 429 ? 429 : 502);
  }
  const data = await rendered.json().catch(() => null);
  if (!data?.success || typeof data.result !== "string" || !data.result.trim()) throw urlImportError("瀏覽器轉譯沒有回傳內容", 502);
  return data.result;
}

// ---- v239 網址完整下載：網頁文字＋圖片＋影片＋整頁 PDF，全部存進同一筆紀錄 ----
const FULL_IMPORT_MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const FULL_IMPORT_MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const FULL_IMPORT_MAX_TOTAL_BYTES = 150 * 1024 * 1024;
const FULL_IMPORT_MIN_IMAGE_BYTES = 3000;   // 小於這個多半是追蹤像素或小圖示
const FULL_IMPORT_BATCH = 4;

function htmlCharsetDecode(bytes, contentType) {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.byteLength, 4096)));
  const label = (String(contentType || "").match(/charset=([\w-]+)/i)
    || head.match(/<meta[^>]+charset=["']?([\w-]+)/i) || [])[1] || "utf-8";
  try { return new TextDecoder(label).decode(bytes); } catch { return new TextDecoder().decode(bytes); }
}

/** 下載一個圖片或影片：每個網址都過公開網址檢查（含轉址）、驗 content-type、限制大小。 */
async function fetchFullImportMedia(item, kind, referer) {
  const isVideo = kind === "video";
  const limit = isVideo ? FULL_IMPORT_MAX_VIDEO_BYTES : FULL_IMPORT_MAX_IMAGE_BYTES;
  const fetched = await fetchPublicImportUrl(item.url, {
    accept: isVideo ? "video/*,*/*;q=0.5" : "image/*,*/*;q=0.5", referer, timeoutMs: isVideo ? 120000 : 30000,
  });
  const response = fetched.response;
  if (!response.ok) { await response.body?.cancel?.().catch(() => {}); throw new Error(`HTTP ${response.status}`); }
  const mime = String(response.headers.get("content-type") || "");
  const ext = mediaExtension(mime, fetched.finalUrl.toString());
  if (!ext || mediaKind(ext) !== kind) { await response.body?.cancel?.().catch(() => {}); throw new Error(`不是${isVideo ? "影片" : "圖片"}（${mime.split(";")[0] || "未知類型"}）`); }
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > limit) { await response.body?.cancel?.().catch(() => {}); throw new Error(`超過 ${Math.round(limit / 1048576)}MB`); }
  const bytes = await readUrlImportBytes(response, limit);
  if (!isVideo && bytes.byteLength < FULL_IMPORT_MIN_IMAGE_BYTES) throw new Error("圖片太小（多半是圖示）");
  const outMime = mime.split(";")[0].trim().toLowerCase() || (isVideo ? "video/mp4" : "image/jpeg");
  return { bytes, ext, mime: MIME_FALLBACK[ext] && !/^(?:image|video)\//.test(outMime) ? MIME_FALLBACK[ext] : outMime, url: fetched.finalUrl.toString() };
}
const MIME_FALLBACK = { jpg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", m4v: "video/x-m4v", ogv: "video/ogg" };

function isPdfBytes(bytes) {
  return bytes?.byteLength >= 5
    && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
}

export function contentDispositionFilename(value) {
  const header = String(value || "");
  const encoded = header.match(/filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i)?.[1]?.trim().replace(/^"|"$/g, "");
  if (encoded) {
    try { return decodeURIComponent(encoded).split(/[\\/]/).pop() || ""; } catch { /* 改讀一般 filename */ }
  }
  const plain = header.match(/filename\s*=\s*(?:"([^"]+)"|([^;]+))/i);
  return String(plain?.[1] || plain?.[2] || "").trim().split(/[\\/]/).pop() || "";
}

export function importedPdfFilename(value, fallback = "匯入的文件") {
  let name = String(value || fallback || "匯入的文件").normalize("NFKC")
    .split(/[\\/]/).pop()
    .replace(/[\u0000-\u001f\u007f<>:"|?*]+/g, " ")
    .replace(/\s+/g, " ").replace(/[. ]+$/g, "").trim();
  if (!name) name = fallback || "匯入的文件";
  name = Array.from(name).slice(0, 150).join("");
  name = name.replace(/\.pdf$/i, "").replace(/[. ]+$/g, "").trim() || "匯入的文件";
  return `${name}.pdf`;
}

function urlPathFilename(url) {
  const last = url.pathname.split("/").filter(Boolean).pop() || "";
  try { return decodeURIComponent(last); } catch { return last; }
}

function htmlDocumentTitle(bytes) {
  const sample = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.byteLength, 512 * 1024)));
  const title = sample.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "";
  return htmlToPlainText(title).replace(/\s+/g, " ").trim().slice(0, 160);
}

async function contentHashForBytes(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function storeClipAttachment(db, files, entryId, filename, mime, bytes, sourceUrl, kind = "file") {
  const contentHash = await contentHashForBytes(bytes);
  const safeName = filename.replace(/[^\w.\-一-鿿]+/g, "_");
  const key = `${entryId}/${Date.now()}-${safeName}`;
  await files.put(key, bytes, { httpMetadata: { contentType: mime } });
  try {
    const result = await db.prepare(
      "INSERT INTO attachments (entry_id, kind, filename, original_filename, key, size, mime, content_hash, source_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(entryId, kind, filename, filename, key, bytes.byteLength, mime, contentHash, sourceUrl, now()).run();
    return { id: result.meta.last_row_id, key, filename, mime, size: bytes.byteLength, source_url: sourceUrl, kind };
  } catch (error) {
    await files.delete(key).catch(() => {});
    throw error;
  }
}

function randomShareToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// 帶時效的檔案簽名。origin 要帶進來組完整網址——呼叫端（MCP server）拿到是直接
// 當連結用的，只給相對路徑會是死連結。key 逐段編碼，中文檔名才不會壞。
// 注意：這不是「免驗證的對外分享連結」——/api/* 的 FIELD_PIN 閘門在簽名檢查
// 之前，沒有 PIN 的人拿到簽名網址一樣是 401。簽名的作用是把持有 PIN 的呼叫端
// 再限縮到「這一個 key、這 10 分鐘」。
async function createSignedFileUrl(fileKey, fieldPin, origin = "", expiryMinutes = 10) {
  const expiry = Math.floor(Date.now() / 1000) + expiryMinutes * 60;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(fieldPin || "default-key"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(`${fileKey}:${expiry}`));
  const sig = Array.from(new Uint8Array(signature)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const path = `/api/file/${fileKey.split("/").map(encodeURIComponent).join("/")}?expires=${expiry}&sig=${sig}`;
  return { url: `${origin}${path}`, expires_at: new Date(expiry * 1000).toISOString() };
}

async function verifyFileSignature(fileKey, fieldPin, expires, sig) {
  const expiry = Number(expires);
  if (!Number.isFinite(expiry)) return "簽名無效";
  if (expiry * 1000 < Date.now()) return "簽名已過期";
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(fieldPin || "default-key"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(`${fileKey}:${expiry}`));
  const expected = Array.from(new Uint8Array(signature)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return sig === expected ? null : "簽名無效";
}

// Whisper 拿到靜音或極低音量時，不會老實回空字串，而是反覆吐出訓練資料裡的
// 常見結尾語（英文最常見的是 "Thank you."／"Thank you for watching."，中文是
// 「字幕由…提供」這類）。2026-08-16 使用者實測：麥克風喚醒失敗、實際錄到靜音時，
// 即時逐字稿整段都是 "Thank you. Thank you. Thank you…"。
//
// 這種內容若照單全收，會同時污染三個地方：永久存成逐字稿、被拿去自動命名附件、
// 還餵進語意搜尋的向量庫。判斷主要靠「重複」這個結構特徵而不是單純比對字串：
// 真人講話不會整段只有一兩種句子重複十幾次；已知句型只當輔助訊號。
const SILENCE_HALLUCINATION_PHRASES = [
  "thank you", "thank you.", "thanks for watching", "thank you for watching",
  "please subscribe", "you", "字幕由amara.org社群提供", "字幕志愿者", "谢谢观看", "謝謝觀看",
];

function looksLikeSilenceHallucination(text) {
  const trimmed = (text || "").trim();
  if (!trimmed) return false;
  const norm = (s) => s.toLowerCase().replace(/[\s。．.,，!！?？~-]+/g, " ").trim();
  // 整段就是一句已知的靜音幻覺句
  if (SILENCE_HALLUCINATION_PHRASES.includes(norm(trimmed))) return true;
  const parts = trimmed.split(/(?<=[.。!！?？])\s*/).map(norm).filter(Boolean);
  if (parts.length < 5) return false;
  const unique = new Set(parts);
  // 五句以上卻只有一兩種內容不斷重複＝不是人在講話
  if (unique.size > 2) return false;
  return [...unique].every((p) => SILENCE_HALLUCINATION_PHRASES.includes(p) || p.split(" ").length <= 4);
}

async function transcribeAttachment(env, db, old) {
  const obj = await env.FILES.get(old.key);
  if (!obj) throw new Error("找不到檔案內容");
  const bytes = new Uint8Array(await obj.arrayBuffer());
  // v229：指定中文、專業詞彙提示、去除靜音、不沿用前句（減少重複迴圈），結果再簡轉繁（見 lib/transcribe.js）
  const { terms } = await loadGlossary(db);
  const result = await budgetedAi(env).run("@cf/openai/whisper-large-v3-turbo", whisperInput(bytesToBase64(bytes), terms));
  const raw = toTraditional((result?.text || "").trim());
  const hallucinated = looksLikeSilenceHallucination(raw) || looksLikePromptEcho(raw);
  // 判定成幻覺就存成空的：留著只會讓之後的搜尋、命名、向量庫都以為這段有內容。
  const text = hallucinated ? "" : raw;
  const transcriptVtt = hallucinated ? "" : toTraditional(String(result?.vtt || result?.transcription_info?.vtt || "").trim());
  await db.prepare("UPDATE attachments SET transcript = ?, transcript_vtt = ?, transcribed_at = ? WHERE id = ?")
    .bind(text, transcriptVtt, now(), old.id).run();
  await autoRenameAttachment(db, old, text);
  await logHistory(db, old.entry_id, null, "錄音轉文字",
    hallucinated
      // 講清楚是麥克風沒收到聲音，不要只寫「無語音內容」讓人以為是自己沒講話
      ? `${old.filename}：這段沒有收到聲音（辨識結果為靜音時的重複雜訊，已捨棄），請確認麥克風是否被其他程式佔用或靜音`
      : `${old.filename}：${text.slice(0, 60) || "（無語音內容）"}`);
  await triggerEmbedding(env, { kind: "attachment", id: old.id, entryId: old.entry_id, textContent: text });
  return text;
}

/**
 * 自動產生的錄音文件可以隨後續轉錄／拍照安全重建，但人的修改永遠優先：
 * fields_json 只保存「上次自動產生內容的 hash」。目前 body 若已不同，代表有人
 * 改過，這裡直接保留，不用看時間戳猜誰比較新。
 */
export async function composeRecordingDocument(env, db, entryId) {
  const entry = await db.prepare(
    "SELECT id, body, body_format, fields_json FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''"
  ).bind(entryId).first();
  if (!entry) return { updated: false, reason: "not_found" };
  const { results: attachments } = await db.prepare(
    "SELECT id, kind, filename, original_filename, key, mime, offset_secs, transcript, transcript_vtt FROM attachments WHERE entry_id = ? AND source_pdf_id IS NULL ORDER BY offset_secs, id"
  ).bind(entryId).all();
  if (!(attachments || []).some((item) => item.kind === "audio")) {
    return { updated: false, reason: "no_audio" };
  }
  const html = sanitizeEntryHtml(buildRecordingDocumentHtml(attachments || []));
  if (!html) return { updated: false, reason: "empty" };

  let fields = {};
  try { fields = JSON.parse(entry.fields_json || "{}"); } catch { fields = {}; }
  const currentBody = String(entry.body || "").trim();
  const currentHash = await sha256Hex(currentBody);
  const generatedHash = String(fields._recording_document_hash || "");
  if (!shouldRegenerateRecordingDocument(currentBody, currentHash, generatedHash)) {
    return { updated: false, reason: "manual_body" };
  }

  const nextHash = await sha256Hex(html);
  fields._recording_document_hash = nextHash;
  fields._recording_document_at = now();
  await db.prepare(
    "UPDATE entries SET body = ?, body_format = 'html', fields_json = ?, updated_at = ? WHERE id = ?"
  ).bind(html, JSON.stringify(fields), now(), entryId).run();
  await triggerEmbedding(env, { kind: "entry", id: entryId, entryId, textContent: htmlToPlainText(html) });
  return { updated: true, body: html };
}

async function logHistory(db, entryId, folderId, action, detail) {
  await db
    .prepare("INSERT INTO history (entry_id, folder_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(entryId, folderId, action, (detail || "").slice(0, 200), now())
    .run();
}

function fmtSecs(s) {
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function cleanFilenamePart(value, max = 42) {
  return String(value || "").replace(/\.[a-z0-9]{1,8}$/i, "")
    .replace(/[\\/:*?"<>|#]+/g, " ").replace(/\s+/g, "_")
    .replace(/^_+|_+$/g, "").slice(0, max);
}

function isGenericFilename(name) {
  const stem = String(name || "").replace(/\.[^.]+$/, "");
  return /^(img|dsc|pxl|scan|document|download|file|audio|recording|video|image|未命名|螢幕擷取|已貼上)[-_ (]?\d*/i.test(stem)
    || /^(附件|照片|錄音|影片)[-_ ]?\d*$/i.test(stem);
}

// 只用可驗證的編號與既有記事脈絡命名，不讓 AI 自由猜測。
async function autoRenameAttachment(db, att, extractedText) {
  if (!att?.id || att.source_pdf_id) return false;
  const original = att.original_filename || att.filename || "file";
  const ext = original.match(/(\.[a-z0-9]{1,8})$/i)?.[1]?.toLowerCase() || "";
  const text = `${original}\n${String(extractedText || "").slice(0, 12000)}`;
  let next = "";
  const standard = text.match(/\b(ISO(?:\s*\/\s*(?:TS|TR))?|IEC|ASTM|EN\s+ISO|JIS)\s*[-:]?\s*([A-Z]?\d{3,6}(?:-\d{1,3})?)(?:\s*[:\-]?\s*((?:19|20)\d{2}))?/i);
  if (standard) {
    const org = standard[1].toUpperCase().replace(/\s*\/\s*/g, "_").replace(/\s+/g, "_");
    next = [org, standard[2].toUpperCase(), standard[3] || ""].filter(Boolean).join("_") + ext;
  } else {
    // 部分 ISO PDF 的原始檔名只有正式英文標題，完全沒有標準編號。
    // 只處理能由標題唯一對應的系列；年份無法確認時不自行猜測。
    const syringePart = text.match(/\bSterile\s+hypodermic\s+syringes\s+for\s+single\s+use\s+Part\s+([1-4])\b/i);
    if (syringePart) {
      const currentYear = { "1": "2017", "2": "2020", "3": "2020", "4": "2018" }[syringePart[1]];
      next = `ISO_7886-${syringePart[1]}_${currentYear}${ext}`;
    }
  }
  if (!next) {
    const patent = text.match(/\b(US|EP|WO|CN|JP|TW)\s*[-/]?\s*(\d{6,14})(?:\s*([A-Z]\d?))?\b/i);
    if (patent) {
      next = `${patent[1].toUpperCase()}_${patent[2]}${patent[3] ? `_${patent[3].toUpperCase()}` : ""}${ext}`;
    } else if (isGenericFilename(original)) {
      const context = await db.prepare(
        `SELECT e.title, e.created_at, f.type AS folder_type, f.name AS folder_name
         FROM entries e LEFT JOIN folders f ON f.id = e.folder_id WHERE e.id = ?`
      ).bind(att.entry_id).first();
      const date = String(context?.created_at || att.created_at || now()).slice(0, 10);
      const type = cleanFilenamePart(context?.folder_type || (att.kind === "audio" ? "錄音" : att.kind === "photo" ? "照片" : "文件"), 12);
      const topic = cleanFilenamePart(context?.title || context?.folder_name || "", 32);
      next = [date, type, topic, att.id].filter(Boolean).join("_") + ext;
    }
  }
  if (!next || next === att.filename) return false;
  await db.prepare(
    "UPDATE attachments SET original_filename = CASE WHEN COALESCE(original_filename, '') = '' THEN filename ELSE original_filename END, filename = ? WHERE id = ?"
  ).bind(next, att.id).run();
  await logHistory(db, att.entry_id, null, "自動重新命名", `${original} → ${next}`);
  return true;
}

// v253 錄完／上傳完自動命名＋歸類。使用者原本要自己點「AI 整理」；現在由前端在錄音結束、
// 檔案上傳（轉錄完成）後呼叫一次，後端依 v247 的命名法則與搬移判斷直接套用。
// - 命名：附件依「公司_產品_文件類型」／「日期_主題」；記事標題只有在還是預設標題
//   （錄音 11/16 10:30、檔名原樣）時才改，使用者自己取的標題不動。原檔名保留在 original_filename。
// - 搬移：只搬待分類容器裡的記事（使用者在某個資料夾裡直接錄的，位置是他選的，不動）。
//   AI 沒有明確答案時，用向量找最接近的既有資料夾（使用者選擇「一律搬到最接近的」）。
//   寫入 filing_suggestions（auto_applied），列表上的「復原」鈕可以搬回待分類。
// - 每筆記事只做一次（fields_json._auto_organized_at）；音檔還在轉錄時回 pending，不標記完成。
const DEFAULT_ENTRY_TITLE = /^(錄音|錄影|拍照|照片|影片|快速記事|新記事|未命名|無標題)(\s|$|[-_])/;

async function autoOrganizeEntry(env, db, ai, entryId) {
  const entry = await db.prepare("SELECT * FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(entryId).first();
  if (!entry) return { ok: false, error: "找不到紀錄" };
  let fields = {};
  try { fields = JSON.parse(entry.fields_json || "{}"); } catch { fields = {}; }
  if (fields._kind === "weekly_report") return { ok: true, skipped: "週報由系統固定，不處理" };
  if (fields._auto_organized_at) return { ok: true, skipped: "這筆已經自動整理過" };
  const { results: atts = [] } = await db.prepare(
    "SELECT * FROM attachments WHERE entry_id = ? AND source_pdf_id IS NULL ORDER BY id LIMIT 12"
  ).bind(entryId).all();
  // 音檔還在轉錄：沒有逐字稿就判斷不出主題，等下一輪
  const waiting = atts.some((a) => a.kind === "audio" && !String(a.transcript || "").trim()
    && !["auto_failed", "failed"].includes(String(a.transcribed_at || "")));
  if (waiting) return { ok: true, pending: true };

  const { results: folderRows = [] } = await db.prepare(
    "SELECT id, name, parent_id, type, role FROM folders WHERE COALESCE(deleted_at, '') = ''"
  ).all();
  const folders = withPaths(folderRows);
  const folderById = new Map(folders.map((f) => [Number(f.id), f]));
  const realFolders = folders.filter((f) => f.role !== "staging");
  const pathOf = (fid) => folderById.get(Number(fid))?.path || "";
  const out = { ok: true, title: entry.title || "", renamed: [], moved: null, notes: [] };

  const entryText = htmlToPlainText(entry.body || "").slice(0, 3000);
  const attText = [];
  for (const att of atts) {
    const t = String(att.transcript || att.ocr_text || "").trim();
    attText.push(t ? `${att.filename}：${t.slice(0, 600)}` : att.filename);
  }
  const text = [entryText, ...attText].filter(Boolean).join("\n");
  const folderContext = entry.folder_id ? `所在資料夾：${pathOf(entry.folder_id)}` : "";

  // 1) 附件檔名
  for (const att of atts) {
    try {
      const ruleKey = attachmentRuleKey(att);
      let next = "";
      if (ruleKey === "doc") {
        const body = await ensureAttachmentText(env, db, att).catch(() => "");
        const suggestion = await suggestFilename(ai, { filename: att.filename, sourceUrl: String(fields.source_url || fields.original_url || ""), folderPath: pathOf(entry.folder_id), text: body });
        next = suggestion.filename || "";
      } else {
        const subject = await suggestGenericName(ai, {
          kind: ruleKey, current: att.filename,
          text: String(att.transcript || att.ocr_text || "") || entryText,
          context: [folderContext, entry.title && `所屬記事：${entry.title}`].filter(Boolean).join("；"),
        });
        next = composeOrganizedName(ruleKey, subject, { filename: att.filename, createdAt: att.created_at });
      }
      if (!next || next === att.filename) continue;
      await db.prepare(
        "UPDATE attachments SET original_filename = CASE WHEN COALESCE(original_filename, '') = '' THEN filename ELSE original_filename END, filename = ? WHERE id = ?"
      ).bind(next, att.id).run();
      await logHistory(db, entryId, null, "AI 自動重新命名", `${att.filename} → ${next}`);
      out.renamed.push({ id: att.id, from: att.filename, to: next });
      att.filename = next;
    } catch (err) {
      out.notes.push(`檔名「${att.filename}」未處理：${err.message}`);
    }
  }

  // 2) 記事標題：只改預設標題或「就是檔名」的標題
  const stems = atts.map((a) => String(a.original_filename || a.filename).replace(/\.[^.]+$/, ""));
  const titleIsDefault = !String(entry.title || "").trim()
    || DEFAULT_ENTRY_TITLE.test(entry.title) || stems.includes(String(entry.title).trim()) || isGenericFilename(entry.title);
  if (titleIsDefault && !/^\s*【AI彙整】/.test(entry.title || "")) {
    try {
      let title = "";
      if (atts.length === 1 && atts[0].kind !== "audio") title = String(atts[0].filename).replace(/\.[^.]+$/, "");
      if (!title) title = cleanName(await suggestGenericName(ai, { kind: "entry", current: entry.title, text, context: folderContext }), 60);
      if (title && title !== entry.title) {
        await db.prepare("UPDATE entries SET title = ?, updated_at = ? WHERE id = ?").bind(title, now(), entryId).run();
        await logHistory(db, entryId, null, "AI 自動命名", `${entry.title || "（無標題）"} → ${title}`);
        out.title = title;
        out.title_changed = true;
      }
    } catch (err) {
      out.notes.push(`標題未處理：${err.message}`);
    }
  }

  // 3) 歸類（v262 起改為關鍵字特徵分類，v263 改為單一分類代理人）：詞典派貼關鍵字，
  //    再依「資料夾對應」放進傳統資料夾。只在工作日跑；非工作日留在待分類，
  //    下一個工作日凌晨的排程會補跑。只搬待分類或沒有資料夾的記事，使用者自己放的位置不動。
  if (!entry.parent_entry_id) {
    try {
      const day = await isWorkday(db);
      if (!day.workday) {
        out.notes.push(`今天不是工作日（${day.reason}），關鍵字分類會在下一個工作日自動補跑`);
      } else {
        const filing = await fileEntryByKeywords(env, {
          entryId, runAi: (model, input) => ai.run(model, input), logHistory, stamp: now(),
        });
        out.keywords = filing;
        if (filing.moved && filing.folder) out.moved = { folder_id: filing.folder.id, path: filing.folder.path, from_path: "⏳ 待分類" };
        for (const n of filing.notes || []) out.notes.push(n);
      }
    } catch (err) {
      out.notes.push(`關鍵字分類未完成：${err.message}`);
    }
  }

  fields._auto_organized_at = now();
  await db.prepare("UPDATE entries SET fields_json = ? WHERE id = ?").bind(JSON.stringify(fields), entryId).run();
  return out;
}

// ---- v254 實體關聯圖（知識圖譜試做）。純函式在 lib/kg.js，這裡是資料庫存取 ----
const KG_SOURCE_STAMP = `COALESCE(NULLIF(e.updated_at, ''), e.created_at) || ':' || COALESCE((
    SELECT MAX(COALESCE(NULLIF(a.ocr_at, ''), NULLIF(a.transcribed_at, ''), a.created_at))
    FROM attachments a WHERE a.entry_id = e.id), '')`;

/** 資料夾子樹裡的記事（含擷取狀態）。folderId 為空＝全庫 */
async function kgScopeEntries(db, folderId) {
  const scoped = Number(folderId) > 0;
  const sql = `${scoped ? `WITH RECURSIVE sub(id) AS (
      SELECT id FROM folders WHERE id = ? AND COALESCE(deleted_at, '') = ''
      UNION ALL SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id WHERE COALESCE(f.deleted_at, '') = '')` : ""}
    SELECT e.id, e.title, e.folder_id, e.fields_json, e.body, e.created_at, ${KG_SOURCE_STAMP} AS stamp,
           COALESCE(s.source_stamp, '') AS done_stamp, COALESCE(s.status, '') AS kg_status
    FROM entries e LEFT JOIN kg_entry_state s ON s.entry_id = e.id
    WHERE COALESCE(e.deleted_at, '') = '' ${scoped ? "AND e.folder_id IN (SELECT id FROM sub)" : ""}
    ORDER BY e.id`;
  const stmt = db.prepare(sql);
  const { results = [] } = await (scoped ? stmt.bind(Number(folderId)) : stmt).all();
  return results;
}

/** 週報、AI 綜整、【AI彙整】是整理過的二手內容，不當實體來源（避免同一件事被重複計算） */
function kgSkipEntry(entry) {
  let fields = {};
  try { fields = JSON.parse(entry.fields_json || "{}"); } catch { fields = {}; }
  return ["weekly_report", "graph_synthesis"].includes(fields._kind) || /^\s*【AI彙整】/.test(entry.title || "");
}

async function kgEntryText(db, entry) {
  const { results: atts = [] } = await db.prepare(
    "SELECT filename, transcript, ocr_text FROM attachments WHERE entry_id = ? AND source_pdf_id IS NULL ORDER BY id LIMIT 12"
  ).bind(entry.id).all();
  const parts = [htmlToPlainText(entry.body || "")];
  for (const a of atts) {
    const t = String(a.transcript || a.ocr_text || "").trim();
    parts.push(t ? `【${a.filename}】\n${t}` : `【檔案】${a.filename}`);
  }
  return parts.filter(Boolean).join("\n\n").slice(0, KG_TEXT_CHARS);
}

async function kgResolveEntity(db, row) {
  let current = row;
  for (let hop = 0; hop < 5 && current?.status === "merged" && current.merged_into; hop++) {
    current = await db.prepare("SELECT id, name, norm_key, status, merged_into FROM kg_entities WHERE id = ?").bind(current.merged_into).first();
  }
  return current;
}

/** 擷取一筆：清掉這筆舊的出現紀錄與關係，重新寫入；新實體與既有實體比對，名稱相近的只產生合併建議 */
async function kgExtractOne(db, ai, entry, ctx) {
  const text = await kgEntryText(db, entry);
  const result = await ai.run(KG_MODEL, {
    messages: kgMessages({ title: entry.title, text, knownTypes: ctx.knownTypes, hiddenNames: ctx.hiddenNames }),
    temperature: 0.1, max_tokens: 1800, ...NO_THINKING,
  });
  const parsed = parseKgResult(aiText(result) || result?.response, `${entry.title}\n${text}`);
  const stamp = now();
  await db.prepare("DELETE FROM kg_mentions WHERE entry_id = ?").bind(entry.id).run();
  await db.prepare("DELETE FROM kg_relations WHERE entry_id = ?").bind(entry.id).run();
  const idByKey = new Map();
  const created = [];
  for (const ent of parsed.entities) {
    let row = await db.prepare("SELECT id, name, norm_key, status, merged_into FROM kg_entities WHERE norm_key = ?").bind(ent.key).first();
    if (!row) {
      const ins = await db.prepare(
        "INSERT INTO kg_entities (name, norm_key, type_label, aliases_json, status, created_at, updated_at) VALUES (?, ?, ?, '[]', 'active', ?, ?)"
      ).bind(ent.name, ent.key, ent.type, stamp, stamp).run();
      row = { id: Number(ins.meta.last_row_id), name: ent.name, norm_key: ent.key, status: "active" };
      created.push(row);
      if (!ctx.knownTypes.includes(ent.type)) ctx.knownTypes.push(ent.type);
    }
    row = await kgResolveEntity(db, row);
    if (!row || row.status !== "active") continue;
    idByKey.set(ent.key, Number(row.id));
    await db.prepare(
      `INSERT INTO kg_mentions (entity_id, entry_id, salience, evidence, type_label, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(entity_id, entry_id) DO UPDATE SET salience = MAX(kg_mentions.salience, excluded.salience),
         evidence = CASE WHEN kg_mentions.evidence = '' THEN excluded.evidence ELSE kg_mentions.evidence END`
    ).bind(row.id, entry.id, ent.salience, ent.evidence, ent.type, stamp).run();
  }
  for (const r of parsed.relations) {
    const a = idByKey.get(r.subjectKey), b = idByKey.get(r.objectKey);
    if (!a || !b || a === b) continue;
    await db.prepare("INSERT INTO kg_relations (subject_id, object_id, relation, entry_id, evidence, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(a, b, r.relation, entry.id, r.evidence, stamp).run();
  }
  let merges = 0;
  for (const ent of created) {
    for (const cand of mergeCandidates(ent, ctx.activeEntities)) {
      const [a, b] = [Math.min(ent.id, cand.id), Math.max(ent.id, cand.id)];
      const ins = await db.prepare("INSERT OR IGNORE INTO kg_merge_suggestions (a_id, b_id, reason, status, created_at) VALUES (?, ?, ?, 'pending', ?)")
        .bind(a, b, cand.reason, stamp).run();
      merges += Number(ins.meta.changes || 0);
    }
    ctx.activeEntities.push(ent);
  }
  await db.prepare(
    `INSERT INTO kg_entry_state (entry_id, source_stamp, status, model, error, extracted_at) VALUES (?, ?, 'done', ?, '', ?)
     ON CONFLICT(entry_id) DO UPDATE SET source_stamp = excluded.source_stamp, status = 'done', model = excluded.model, error = '', extracted_at = excluded.extracted_at`
  ).bind(entry.id, entry.stamp, KG_MODEL, stamp).run();
  return { entities: idByKey.size, created: created.length, relations: parsed.relations.length, merges };
}

/** 每個類型群都要有大類：沒有的先用備用規則補上（source=rule），之後 AI 或使用者可以改 */
async function kgEnsureTypeDomains(db) {
  const { results: missing = [] } = await db.prepare(
    `SELECT DISTINCT COALESCE(g.type_group, k.type_label) AS grp
     FROM kg_entities k LEFT JOIN kg_type_groups g ON g.type_label = k.type_label
     LEFT JOIN kg_type_domains d ON d.type_group = COALESCE(g.type_group, k.type_label)
     WHERE k.status IN ('active', 'candidate') AND COALESCE(g.type_group, k.type_label) <> '' AND d.type_group IS NULL`
  ).all();
  for (const row of missing) {
    await db.prepare("INSERT OR IGNORE INTO kg_type_domains (type_group, domain, source, updated_at) VALUES (?, ?, 'rule', ?)")
      .bind(row.grp, guessDomain(row.grp), now()).run();
  }
  return missing.length;
}

/** 新出現的類型名稱交給 AI 歸群，並一併判斷每個群屬於哪一大類（使用者指定過的不覆蓋），一批一次呼叫 */
async function kgConsolidateTypes(db, ai) {
  const { results: rows = [] } = await db.prepare(
    `SELECT DISTINCT k.type_label AS label FROM kg_entities k LEFT JOIN kg_type_groups g ON g.type_label = k.type_label
     WHERE k.status = 'active' AND k.type_label <> '' AND g.type_label IS NULL LIMIT 80`
  ).all();
  if (rows.length) {
    const { results: groups = [] } = await db.prepare("SELECT DISTINCT type_group FROM kg_type_groups LIMIT 60").all();
    const labels = rows.map((r) => r.label);
    const result = await ai.run(KG_MODEL, {
      messages: typeGroupMessages(labels, groups.map((g) => g.type_group)), temperature: 0, max_tokens: 1100, ...NO_THINKING,
    });
    const text = aiText(result) || result?.response;
    const mapping = parseTypeGroups(text, labels);
    const domains = parseTypeDomains(text, [...new Set(Object.values(mapping))]);
    for (const [label, group] of Object.entries(mapping)) {
      await db.prepare("INSERT OR REPLACE INTO kg_type_groups (type_label, type_group, updated_at) VALUES (?, ?, ?)").bind(label, group, now()).run();
    }
    for (const [group, domain] of Object.entries(domains)) {
      await db.prepare("INSERT OR IGNORE INTO kg_type_domains (type_group, domain, source, updated_at) VALUES (?, ?, 'ai', ?)").bind(group, domain, now()).run();
    }
  }
  await kgEnsureTypeDomains(db);
  return rows.length;
}

/** 建圖用的資料：全庫已擷取的實體與出現位置（試做規模不大，一次讀完） */
async function kgGraphData(db) {
  const { results: mentions = [] } = await db.prepare(
    `SELECT m.entity_id, m.entry_id, m.salience, m.evidence FROM kg_mentions m
     JOIN kg_entities k ON k.id = m.entity_id AND k.status = 'active'
     JOIN entries e ON e.id = m.entry_id AND COALESCE(e.deleted_at, '') = ''`
  ).all();
  const { results: entityRows = [] } = await db.prepare(
    `SELECT k.id, k.name, k.type_label, k.aliases_json, COALESCE(g.type_group, k.type_label) AS type_group, d.domain AS domain
     FROM kg_entities k LEFT JOIN kg_type_groups g ON g.type_label = k.type_label
     LEFT JOIN kg_type_domains d ON d.type_group = COALESCE(g.type_group, k.type_label) WHERE k.status = 'active'`
  ).all();
  const entities = new Map(entityRows.map((r) => {
    let aliases = [];
    try { aliases = JSON.parse(r.aliases_json || "[]"); } catch { aliases = []; }
    return [Number(r.id), { ...r, id: Number(r.id), aliases, domain: cleanDomain(r.domain, r.type_group) }];
  }));
  const entryIds = [...new Set(mentions.map((m) => Number(m.entry_id)))];
  const entries = new Map();
  if (entryIds.length) {
    const { results: folderRows = [] } = await db.prepare("SELECT id, name, parent_id FROM folders WHERE COALESCE(deleted_at, '') = ''").all();
    const paths = new Map(withPaths(folderRows).map((f) => [Number(f.id), f.path]));
    for (let i = 0; i < entryIds.length; i += 90) {
      const chunk = entryIds.slice(i, i + 90);
      const { results: rows = [] } = await db.prepare(
        `SELECT e.id, e.title, e.folder_id, e.created_at,
                (SELECT kind FROM attachments a WHERE a.entry_id = e.id AND a.source_pdf_id IS NULL ORDER BY a.id LIMIT 1) AS kind
         FROM entries e WHERE e.id IN (${chunk.map(() => "?").join(",")})`
      ).bind(...chunk).all();
      for (const r of rows) entries.set(Number(r.id), { id: Number(r.id), title: r.title || "（未命名）", path: paths.get(Number(r.folder_id)) || "待分類", kind: r.kind || "note", created_at: r.created_at });
    }
  }
  const { results: relations = [] } = await db.prepare("SELECT subject_id, object_id, relation, entry_id, evidence FROM kg_relations").all();
  return { mentions, entities, entries, relations };
}

const OFFICE_MIME = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

/** 可以在網頁上直接改內容的 Office 檔：xlsx（儲存格）、docx（v224 段落文字） */
function editableOfficeKind(att) {
  const name = String(att.filename || ""), mime = String(att.mime || "");
  if (/\.xlsx$/i.test(name) || /spreadsheetml\.sheet/i.test(mime)) return "xlsx";
  if (/\.docx$/i.test(name) || /wordprocessingml\.document/i.test(mime)) return "docx";
  return "";
}

const VERSION_KEEP = 10;
const VERSION_MERGE_MS = 30 * 60 * 1000;

/**
 * 線上編輯存檔時把被取代的舊檔留成一個版本。自動儲存很頻繁，所以 30 分鐘內
 * 已經留過版本就不再多留（直接刪掉中間稿），每份檔案最多保留 10 個版本。
 */
async function keepAttachmentVersion(env, db, old) {
  const latest = await db.prepare(
    "SELECT id, created_at FROM attachment_versions WHERE attachment_id = ? ORDER BY id DESC LIMIT 1"
  ).bind(old.id).first();
  if (latest && Date.now() - Date.parse(String(latest.created_at).replace(" ", "T")) < VERSION_MERGE_MS) {
    await env.FILES.delete(old.key).catch(() => {});
    return;
  }
  await db.prepare("INSERT INTO attachment_versions (attachment_id, key, size, content_hash, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(old.id, old.key, old.size || 0, old.content_hash || "", now()).run();
  const { results: extra = [] } = await db.prepare(
    "SELECT id, key FROM attachment_versions WHERE attachment_id = ? ORDER BY id DESC LIMIT -1 OFFSET ?"
  ).bind(old.id, VERSION_KEEP).all();
  for (const row of extra) {
    await env.FILES.delete(row.key).catch(() => {});
    await db.prepare("DELETE FROM attachment_versions WHERE id = ?").bind(row.id).run();
  }
}

/** 連結網址：只收 http/https，去掉前後空白，最長 1000 字 */
function cleanLinkUrl(value) {
  try {
    const u = new URL(String(value || "").trim());
    return ["http:", "https:"].includes(u.protocol) ? u.toString().slice(0, 1000) : "";
  } catch { return ""; }
}

/**
 * v231 一次性搬家：v215 首頁「常用網頁」存在 settings 的 widgets.links，改成
 * 待分類裡打星號的連結記事（同網址已存在就略過），之後由使用者分類到主題資料夾。
 */
async function migrateWidgetLinks(db) {
  const done = await db.prepare("SELECT value FROM settings WHERE key = 'links.migrated_v231'").first().catch(() => null);
  if (done) return;
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'widgets.links'").first().catch(() => null);
  let old = [];
  try { old = cleanLinks(JSON.parse(row?.value || "[]")); } catch { old = []; }
  if (old.length) {
    const staging = await ensureStagingFolder(db, now());
    for (const link of old) {
      const exists = await db.prepare(
        "SELECT id FROM entries WHERE COALESCE(deleted_at, '') = '' AND json_extract(fields_json, '$.link_url') = ?"
      ).bind(link.url).first();
      if (exists) continue;
      const stamp = now();
      await db.prepare(
        "INSERT INTO entries (folder_id, title, fields_json, body, body_format, created_at) VALUES (?, ?, ?, ?, 'html', ?)"
      ).bind(staging.id, link.name, JSON.stringify({ link_url: link.url, link_starred: true, link_starred_at: stamp }),
        sanitizeEntryHtml(textToHtml(link.url)), stamp).run();
    }
  }
  await db.prepare("INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('links.migrated_v231', ?, ?)")
    .bind(String(old.length), now()).run();
}

/** 資料夾路徑名稱（由上而下），給 AI 命名當情境用；最多走 6 層避免資料異常時無限迴圈 */
async function folderPathNames(db, folderId) {
  const names = [];
  let id = Number(folderId);
  for (let i = 0; id && i < 6; i++) {
    const row = await db.prepare("SELECT name, parent_id FROM folders WHERE id = ?").bind(id).first();
    if (!row) break;
    names.unshift(row.name);
    id = Number(row.parent_id || 0);
  }
  return names;
}

async function activeAttachment(db, id) {
  return db.prepare(
    `SELECT a.* FROM attachments a JOIN entries e ON e.id = a.entry_id LEFT JOIN folders f ON f.id = e.folder_id
     WHERE a.id = ? AND COALESCE(e.deleted_at, '') = '' AND (f.id IS NULL OR COALESCE(f.deleted_at, '') = '')`
  ).bind(id).first();
}

const AI_SUMMARY_CUTOFF_KEY = "ai_summary.cutoff";

function transcriptFinished(attachment) {
  const state = String(attachment?.transcribed_at || "");
  return Boolean(state) && !["processing", "auto_failed"].includes(state);
}

async function recordingSummaryContext(db, entryId) {
  const { results } = await db.prepare(
    `SELECT id, filename, transcript, transcribed_at, offset_secs, created_at
       FROM attachments
      WHERE entry_id = ? AND kind = 'audio' AND source_pdf_id IS NULL
      ORDER BY COALESCE(offset_secs, 0), id`
  ).bind(entryId).all();
  const audio = results || [];
  const completed = audio.filter(transcriptFinished).length;
  const revisionInput = audio.map((item) => [item.id, item.transcribed_at || "", String(item.transcript || "").length]);
  return {
    audio,
    completed,
    remaining: Math.max(0, audio.length - completed),
    complete: audio.length > 0 && completed === audio.length,
    revision: audio.length ? await sha256Hex(JSON.stringify(revisionInput)) : "",
    transcript: audio.map((item, index) => {
      const text = String(item.transcript || "").trim();
      return text ? `## 錄音 ${index + 1}｜${item.filename}\n\n${text}` : "";
    }).filter(Boolean).join("\n\n"),
  };
}

// 只建立功能切斷點之後的新錄音工作。判斷基準固定用 entries.created_at，
// 舊資料日後改名、移動或補附件都不會突然進入 Agent 佇列。
async function refreshAiSummaryQueue(db) {
  const cutoffRow = await db.prepare("SELECT value FROM settings WHERE key = ?")
    .bind(AI_SUMMARY_CUTOFF_KEY).first();
  const cutoff = String(cutoffRow?.value || "");
  if (!cutoff) return { cutoff: "", scanned: 0 };
  const { results } = await db.prepare(
    `SELECT DISTINCT e.id
       FROM entries e
       JOIN attachments a ON a.entry_id = e.id
       LEFT JOIN entry_ai_notes n ON n.entry_id = e.id
      WHERE e.created_at >= ?
        AND COALESCE(e.deleted_at, '') = ''
        AND a.kind = 'audio' AND a.source_pdf_id IS NULL
        AND (n.entry_id IS NULL OR n.status IN ('waiting_transcription', 'pending', 'failed'))
      ORDER BY e.id LIMIT 250`
  ).bind(cutoff).all();
  for (const row of results || []) {
    const context = await recordingSummaryContext(db, row.id);
    const status = context.complete ? "pending" : "waiting_transcription";
    const stamp = now();
    await db.prepare(
      `INSERT INTO entry_ai_notes
         (entry_id, status, transcript_revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(entry_id) DO UPDATE SET
         status = CASE
           WHEN entry_ai_notes.status = 'waiting_transcription' AND excluded.status = 'pending' THEN 'pending'
           ELSE entry_ai_notes.status
         END,
         transcript_revision = CASE
           WHEN entry_ai_notes.status IN ('waiting_transcription', 'pending', 'failed') THEN excluded.transcript_revision
           ELSE entry_ai_notes.transcript_revision
         END,
         updated_at = CASE
           WHEN entry_ai_notes.status = 'waiting_transcription' AND excluded.status = 'pending' THEN excluded.updated_at
           ELSE entry_ai_notes.updated_at
         END`
    ).bind(row.id, status, context.revision, stamp, stamp).run();
  }
  return { cutoff, scanned: (results || []).length };
}

async function aiNoteForEntry(db, entryId) {
  return db.prepare(
    `SELECT entry_id, markdown, source, model, transcript_revision, status,
            manually_edited, error, attempts, created_at, updated_at
       FROM entry_ai_notes WHERE entry_id = ?`
  ).bind(entryId).first();
}

// 貼上的 Notion 頁面網址 → 32 碼 page ID（補回標準 UUID 格式的連字號）
function parseNotionPageId(input) {
  const raw = (input || "").trim();
  if (!raw) return "";
  const hex = raw.replace(/[^a-f0-9]/gi, "");
  const id32 = hex.slice(-32);
  if (id32.length !== 32) return "";
  return `${id32.slice(0, 8)}-${id32.slice(8, 12)}-${id32.slice(12, 16)}-${id32.slice(16, 20)}-${id32.slice(20)}`;
}

function planError(message, status = 400) {
  return { error: message, status };
}

/**
 * 建資料夾前的共用檢查（名稱、上層存在、四層上限、同層同名、分類）。
 * POST /folders 與「同意 AI 建議」共用，兩條路徑的規則才不會分歧。
 */
async function planFolder(db, body) {
  const requestedName = (body.name || "").trim();
  if (!requestedName) return planError("name 為必填");
  const type = (body.type || "其他").trim() || "其他";
  const parentId = body.parent_id ? Number(body.parent_id) : null;
  const requestedCategory = String(body.category || (parentId ? "" : "project")).trim();
  if (requestedCategory && !FOLDER_CATEGORIES.includes(requestedCategory)) {
    return planError(`category 只能是 ${FOLDER_CATEGORIES.join("／")} 其中之一`);
  }
  // 四層知識架構：第 1 層產品／專案 → 2 文件類型 → 3 主題／試驗／標準系列 → 4 年份／版本。
  // 再深下去分類就失去意義（也會讓匯出與麵包屑難讀），所以擋在第 4 層。
  let depth = 1;
  let category = requestedCategory || "misc";
  if (parentId) {
    let parent = await db.prepare(
      "SELECT id, parent_id, category FROM folders WHERE id = ? AND COALESCE(deleted_at, '') = ''"
    ).bind(parentId).first();
    if (!parent) return planError("找不到上層資料夾", 404);
    while (parent.parent_id) {
      parent = await db.prepare(
        "SELECT id, parent_id, category FROM folders WHERE id = ? AND COALESCE(deleted_at, '') = ''"
      ).bind(parent.parent_id).first();
      if (!parent) return planError("找不到上層資料夾", 404);
    }
    category = FOLDER_CATEGORIES.includes(parent.category) ? parent.category : "misc";
    const parentDepth = await folderDepth(db, parentId);
    if (!parentDepth) return planError("找不到上層資料夾", 404);
    if (parentDepth >= MAX_FOLDER_DEPTH) {
      return planError(`資料夾最多 ${MAX_FOLDER_DEPTH} 層，不能再新增子資料夾`);
    }
    depth = parentDepth + 1;
  }
  // 根資料夾可以保留「專案｜檢體針」這類分類名稱；子資料夾只存本層名稱。
  const name = parentId ? canonicalFolderLocalName(requestedName) : requestedName.slice(0, 80);
  if (!name) return planError("name 為必填");
  const siblingConflict = await findSiblingFolderNameConflict(db, { parentId, name, category });
  if (siblingConflict) return { ...planError(`同一層已經有「${name}」資料夾`, 409), conflict: siblingConflict };
  return { name, type, category, parentId, depth, conflict: null };
}

async function insertPlannedFolder(db, plan, detailSuffix = "") {
  const r = await db.prepare("INSERT INTO folders (name, type, category, parent_id, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(plan.name, plan.type.slice(0, 60), plan.category, plan.parentId, now()).run();
  await logHistory(db, null, r.meta.last_row_id, "建立資料夾", `${plan.name}（${plan.type}，第 ${plan.depth} 層）${detailSuffix}`);
  return Number(r.meta.last_row_id);
}

// MyWiki MCP（GPT、Claude 等 AI）經 Service Binding 呼叫時，網址主機是 fieldlog.internal；
// 瀏覽器不可能打到這個主機，所以可以用來分辨「AI 經 MCP」與「本人在網頁上操作」。
function isMcpCaller(url) {
  return url.hostname === "fieldlog.internal";
}

const AI_FOLDER_MODE_KEY = "ai.folder_create_mode";
const AI_FOLDER_MAX_PENDING = 10;
// v238：「auto」模式＝使用者授權 AI（經 MCP 的 suggest_folder）直接建立資料夾。
// 仍受四層深度、同層同名檢查限制；每天最多自動建 AI_FOLDER_AUTO_DAILY_MAX 個，超過就退回
// 「先建議、等本人同意」，避免 AI 失控一次建一堆。
const AI_FOLDER_AUTO_DAILY_MAX = 10;
const AI_FOLDER_MODES = ["off", "suggest", "auto"];
async function readAiFolderMode(db) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(AI_FOLDER_MODE_KEY).first();
  // 2026-12-11：未設定時預設「AI 可直接建立」（仍受每日上限、四層、同名檢查；首頁可復原或改回）
  return AI_FOLDER_MODES.includes(row?.value) ? row.value : "auto";
}

async function handleApi(request, env, url, identity = {}) {
  const db = env.DB;
  await ensureSchema(db, now());
  const path = url.pathname.replace(/^\/api/, "");
  const method = request.method;

  if (path === "/config" && method === "GET") {
    // ui_version：伺服器上「應該」是哪一版前端。前端拿它跟自己的 APP_VERSION 比，
    // 不一致就代表瀏覽器跑的是快取住的舊 app.js，畫面會直接提示並提供一鍵清除。
    return json({ uploads: !!env.FILES, transcribe: !!(env.FILES && env.AI), ui_version: UI_VERSION });
  }
  if (path === "/usage" && method === "GET") {
    return json(await cloudflareUsage(env));
  }

  // Claude Agent 每晚只讀這個待辦端點；回傳母體已受 cutoff 限制，不會掃舊檔。
  if (path === "/ai-summary/jobs" && method === "GET") {
    const queue = await refreshAiSummaryQueue(db);
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 20) || 20, 1), 50);
    const { results } = await db.prepare(
      `SELECT n.entry_id, n.status, n.transcript_revision, n.attempts,
              e.title, e.created_at
         FROM entry_ai_notes n JOIN entries e ON e.id = n.entry_id
        WHERE n.status IN ('pending', 'failed')
          AND n.manually_edited = 0
          AND COALESCE(e.deleted_at, '') = ''
        ORDER BY e.created_at, e.id LIMIT ?`
    ).bind(limit).all();
    const jobs = [];
    for (const row of results || []) {
      const context = await recordingSummaryContext(db, row.entry_id);
      if (!context.complete) continue;
      jobs.push({
        job_id: `ai-summary-${row.entry_id}-${context.revision.slice(0, 12)}`,
        entry_id: row.entry_id,
        title: row.title,
        created_at: row.created_at,
        status: row.status,
        attempts: Number(row.attempts || 0),
        transcript_revision: context.revision,
        transcript: context.transcript,
      });
    }
    return json({ cutoff: queue.cutoff, jobs });
  }

  // ---- 垃圾桶：一般刪除只進這裡，手動永久刪除與 60 天排程共用同一套清理 ----
  if (path === "/trash" && method === "GET") {
    return json({ retention_days: null, items: await listTrash(db) });
  }
  const trashRestoreMatch = path.match(/^\/trash\/(\d+)\/restore$/);
  if (trashRestoreMatch && method === "POST") {
    const body = await request.json().catch(() => ({}));
    const result = await restoreTrashItem(db, Number(trashRestoreMatch[1]), body, now());
    if (!result) return bad("找不到垃圾桶項目，或正在永久刪除", 404);
    if (result.conflict) return json({ error: result.reason, target_required: true }, 409);
    await logHistory(db, null, null, "從垃圾桶還原", result.item.title || `${result.item.item_type} ${result.item.item_id}`);
    return json({ ok: true, ...result });
  }
  // 2026-12-11 長儒定案：刪除＝移到垃圾桶，任何人（本人、AI、排程）都不可永久刪除。
  // 單項永久刪除與清空垃圾桶一律拒絕；lib/trash.js 的 permanentlyDeleteTrashItem 保留不動。
  const trashItemMatch = path.match(/^\/trash\/(\d+)$/);
  if ((trashItemMatch && method === "DELETE") || (path === "/trash" && method === "DELETE")) {
    return bad("不開放永久刪除：刪除只會移到垃圾桶，可隨時還原", 403);
  }

  // ---- 暫存區 ----
  // 「來不及分類就先丟這裡」要有一個真的、看得見的資料夾。B 模式每天只掃
  // 這個容器裡的新／更新資料；高信心才搬，其他留在這裡等人確認。
  if (path === "/staging" && (method === "GET" || method === "POST")) {
    const folder = await ensureStagingFolder(db, now());
    return json({ ok: true, id: Number(folder.id), name: folder.name });
  }

  // 週報由人或 Claude 整理，不做排程自動覆寫。這個入口只保證「一週一檔」：
  // 同一 ISO 週重複按按鈕會開啟既有檔案，不會產生兩份互相衝突的週報。
  if (path === "/weekly-reports/current" && method === "POST") {
    const report = taipeiIsoWeek();
    let folder = await db.prepare(
      "SELECT id, name FROM folders WHERE role = ? AND COALESCE(deleted_at, '') = '' LIMIT 1"
    ).bind(WEEKLY_REPORT_FOLDER_ROLE).first();
    if (!folder) {
      const existing = await db.prepare(
        "SELECT id, name FROM folders WHERE parent_id IS NULL AND name = ? AND COALESCE(deleted_at, '') = '' LIMIT 1"
      ).bind("工作週報").first();
      if (existing) {
        await db.prepare("UPDATE folders SET role = ?, type = ?, category = ? WHERE id = ?")
          .bind(WEEKLY_REPORT_FOLDER_ROLE, "週報", "routine_report", existing.id).run();
        folder = existing;
      } else {
        const created = await db.prepare(
          "INSERT INTO folders (name, type, category, parent_id, role, created_at) VALUES (?, ?, ?, NULL, ?, ?)"
        ).bind("工作週報", "週報", "routine_report", WEEKLY_REPORT_FOLDER_ROLE, now()).run();
        folder = { id: created.meta.last_row_id, name: "工作週報" };
        await logHistory(db, null, folder.id, "建立資料夾", "工作週報（每週獨立檔案）");
      }
    }
    const title = `${report.key} 工作週報（${report.start.slice(5).replace("-", "/")}–${report.end.slice(5).replace("-", "/")}）`;
    let entry = await db.prepare(
      "SELECT id, title FROM entries WHERE folder_id = ? AND json_extract(fields_json, '$._kind') = 'weekly_report' AND json_extract(fields_json, '$.週次') = ? AND COALESCE(deleted_at, '') = '' LIMIT 1"
    ).bind(folder.id, report.key).first();
    if (!entry) {
      const fields = {
        _kind: "weekly_report",
        "週次": report.key,
        "期間": `${report.start}–${report.end}`,
        "中長期規劃": WEEKLY_REPORT_FIXED_PLAN,
        "本週工作報告": "",
        "下週重要工作計畫": "",
      };
      const created = await db.prepare(
        "INSERT INTO entries (folder_id, title, fields_json, body, body_format, created_at) VALUES (?, ?, ?, ?, 'text', ?)"
      ).bind(folder.id, title, JSON.stringify(fields), weeklyReportText(fields), now()).run();
      entry = { id: created.meta.last_row_id, title };
      await logHistory(db, entry.id, folder.id, "建立週報模板", report.key);
    }
    return json({ ok: true, id: Number(entry.id), folder_id: Number(folder.id), title: entry.title, week: report.key });
  }
  // 使用者確認「分類正確」或自己改過位置之後，把 🤖 標記清掉
  // （舊資料可能還留著歷史上 AI 自動歸類時打的標記，這個入口保留給它們用）
  const confirmFiledMatch = path.match(/^\/entries\/(\d+)\/confirm-filing$/);
  if (confirmFiledMatch && method === "POST") {
    const id = Number(confirmFiledMatch[1]);
    const entry = await db.prepare("SELECT id, title FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(id).first();
    if (!entry) return bad("找不到紀錄", 404);
    await db.prepare("UPDATE entries SET auto_filed_at = '', auto_filed_reason = '' WHERE id = ?").bind(id).run();
    await db.prepare(
      `UPDATE filing_suggestions SET status = 'confirmed', reviewed_at = ?, updated_at = ?
       WHERE entry_id = ? AND status IN ('auto_applied', 'baseline_auto_applied')`
    ).bind(now(), now(), id).run();
    await logHistory(db, id, null, "確認分類", `${entry.title || "（未命名）"}：使用者確認分類正確`);
    return json({ ok: true });
  }

  // B 模式的人工覆核。所有端點都用狀態與目前位置雙重檢查，避免舊分頁上的
  // 按鈕把已經被別人移動過的記事再次搬走。
  const filingActionMatch = path.match(/^\/filing-suggestions\/(\d+)\/(accept|reject|undo)$/);
  if (filingActionMatch && method === "POST") {
    const entryId = Number(filingActionMatch[1]);
    const action = filingActionMatch[2];
    const suggestion = await db.prepare(
      `SELECT s.*, e.title, e.folder_id AS current_folder_id,
              cf.role AS current_folder_role, sf.name AS suggested_folder_name
       FROM filing_suggestions s
       JOIN entries e ON e.id = s.entry_id
       LEFT JOIN folders cf ON cf.id = e.folder_id
       LEFT JOIN folders sf ON sf.id = s.suggested_folder_id
       WHERE s.entry_id = ? AND COALESCE(e.deleted_at, '') = ''
         AND (sf.id IS NULL OR COALESCE(sf.deleted_at, '') = '')`
    ).bind(entryId).first();
    if (!suggestion) return bad("找不到分類建議", 404);
    const reviewedAt = now();
    if (action === "accept") {
      if (suggestion.status !== "pending" || suggestion.current_folder_role !== "staging") {
        return bad("這筆建議已處理，或記事已不在待分類", 409);
      }
      if (!suggestion.suggested_folder_id || !suggestion.suggested_folder_name) return bad("建議的資料夾已不存在", 409);
      const moved = await db.prepare(
        `UPDATE entries SET folder_id = ?, parent_entry_id = NULL, auto_filed_at = '',
           auto_filed_reason = '', updated_at = ? WHERE id = ? AND folder_id = ?`
      ).bind(suggestion.suggested_folder_id, reviewedAt, entryId, suggestion.current_folder_id).run();
      if (!moved?.meta?.changes) return bad("記事位置已變更，請重新整理", 409);
      await db.prepare(
        "UPDATE filing_suggestions SET status = 'accepted', reviewed_at = ?, updated_at = ? WHERE entry_id = ?"
      ).bind(reviewedAt, reviewedAt, entryId).run();
      await logHistory(db, entryId, suggestion.suggested_folder_id, "套用 AI 分類建議", `${suggestion.title || "（未命名）"} → ${suggestion.suggested_folder_name}`);
      return json({ ok: true, folder_id: Number(suggestion.suggested_folder_id) });
    }
    if (action === "reject") {
      if (suggestion.status !== "pending") return bad("這筆建議已處理", 409);
      await db.prepare(
        "UPDATE filing_suggestions SET status = 'rejected', reviewed_at = ?, updated_at = ? WHERE entry_id = ? AND status = 'pending'"
      ).bind(reviewedAt, reviewedAt, entryId).run();
      await logHistory(db, entryId, suggestion.current_folder_id, "忽略 AI 分類建議", suggestion.suggested_folder_name || suggestion.reason || "未指定位置");
      return json({ ok: true });
    }
    if (!["auto_applied", "baseline_auto_applied"].includes(suggestion.status)
        || Number(suggestion.current_folder_id) !== Number(suggestion.suggested_folder_id)) {
      return bad("這筆自動分類已被確認或位置已變更，不能復原", 409);
    }
    const previousFolder = await db.prepare(
      "SELECT id, COALESCE(role, '') AS role FROM folders WHERE id = ? AND COALESCE(deleted_at, '') = ''"
    ).bind(suggestion.previous_folder_id).first();
    if (!previousFolder) return bad("整理前的原位置已不存在", 409);
    if (suggestion.status === "auto_applied" && previousFolder.role !== "staging") {
      return bad("原待分類位置不正確，不能復原", 409);
    }
    const restored = await db.prepare(
      `UPDATE entries SET folder_id = ?, parent_entry_id = NULL, auto_filed_at = '',
         auto_filed_reason = '', updated_at = ? WHERE id = ? AND folder_id = ?`
    ).bind(previousFolder.id, reviewedAt, entryId, suggestion.suggested_folder_id).run();
    if (!restored?.meta?.changes) return bad("記事位置已變更，請重新整理", 409);
    await db.prepare(
      `UPDATE filing_suggestions SET status = 'undone', reviewed_at = ?, updated_at = ?,
         source_updated_at = ? || ':' || COALESCE((
           SELECT MAX(COALESCE(NULLIF(a.ocr_at, ''), NULLIF(a.transcribed_at, ''), a.created_at))
           FROM attachments a WHERE a.entry_id = ?
         ), '')
       WHERE entry_id = ?`
    ).bind(reviewedAt, reviewedAt, reviewedAt, entryId, entryId).run();
    const restoreLabel = suggestion.status === "baseline_auto_applied" ? "原資料夾" : "待分類";
    await logHistory(db, entryId, previousFolder.id, "復原 AI 自動分類", `${suggestion.suggested_folder_name || "原建議位置"} → ${restoreLabel}`);
    return json({ ok: true, folder_id: Number(previousFolder.id) });
  }

  // ---- folders ----
  if (path === "/folders" && method === "GET") {
    const { results } = await db.prepare(
      `SELECT f.*,
        COALESCE(ec.entry_count, 0) AS entry_count,
        COALESCE(cc.child_count, 0) AS child_count
       FROM folders f
       LEFT JOIN (
         SELECT folder_id, COUNT(*) AS entry_count FROM entries
         WHERE parent_entry_id IS NULL AND COALESCE(deleted_at, '') = '' GROUP BY folder_id
       ) ec ON ec.folder_id = f.id
       LEFT JOIN (
         SELECT parent_id, COUNT(*) AS child_count FROM folders
         WHERE COALESCE(deleted_at, '') = '' GROUP BY parent_id
       ) cc ON cc.parent_id = f.id
       WHERE COALESCE(f.deleted_at, '') = ''
       ORDER BY ${FOLDER_CATEGORY_RANK_SQL}, f.status = '進行中' DESC, f.sort_order, f.id DESC`
    ).all();
    return json(results);
  }
  if (path === "/folders" && method === "POST") {
    // v222：AI 不直接打這個端點；一律走 suggest_folder（/folder-suggestions），
    // 由使用者在首頁設定的模式決定是建議、直接建立或禁止（v238）
    if (isMcpCaller(url)) return bad("AI 請改用 suggest_folder 新增資料夾（是否直接建立由使用者在首頁設定）", 403);
    const plan = await planFolder(db, await request.json().catch(() => ({})));
    if (plan.error) return bad(plan.error, plan.status);
    const id = await insertPlannedFolder(db, plan);
    return json({ id, ok: true, depth: plan.depth, max_depth: MAX_FOLDER_DEPTH });
  }

  // ---- v246 Face ID 登入的註冊與管理：必須已登入；AI（MCP）一律不行 ----
  if (path === "/passkeys" && method === "GET") {
    if (isMcpCaller(url)) return bad("只有使用者本人可以管理 Face ID 登入", 403);
    const { results = [] } = await db.prepare("SELECT id, label, created_at, last_used_at FROM passkeys ORDER BY id").all();
    return json({ passkeys: results });
  }
  if (path === "/passkey/register/options" && method === "POST") {
    if (isMcpCaller(url)) return bad("只有使用者本人可以啟用 Face ID 登入", 403);
    if (env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) return bad("已啟用 Cloudflare Access，不使用 Passkey 登入", 404);
    const { results = [] } = await db.prepare("SELECT credential_id FROM passkeys").all();
    return json({ ok: true, options: registrationOptions(await issueChallenge(db, "register"), url, { excludeIds: results.map((r) => r.credential_id) }) });
  }
  if (path === "/passkey/register" && method === "POST") {
    if (isMcpCaller(url)) return bad("只有使用者本人可以啟用 Face ID 登入", 403);
    const body = await request.json().catch(() => ({}));
    try {
      const saved = await verifyRegistration(db, body, url, { label: body.label });
      await logHistory(db, null, null, "啟用 Face ID 登入", String(body.label || "").slice(0, 60));
      return json({ ok: true, ...saved });
    } catch (error) { return bad(`啟用失敗：${error.message}`, 400); }
  }
  const passkeyMatch = path.match(/^\/passkeys\/(\d+)$/);
  if (passkeyMatch && method === "DELETE") {
    if (isMcpCaller(url)) return bad("只有使用者本人可以管理 Face ID 登入", 403);
    const removed = await db.prepare("DELETE FROM passkeys WHERE id = ?").bind(Number(passkeyMatch[1])).run();
    if (!Number(removed.meta?.changes || 0)) return bad("找不到這個登入裝置", 404);
    await logHistory(db, null, null, "移除 Face ID 登入", `passkey ${passkeyMatch[1]}`);
    return json({ ok: true });
  }

  // ---- v270 信任裝置管理：必須已登入；AI（MCP）一律不行 ----
  if (path === "/trusted-devices" && method === "GET") {
    if (isMcpCaller(url)) return bad("只有使用者本人可以管理信任裝置", 403);
    const pinValue = String(env.FIELD_PIN || "").trim();
    const current = pinValue ? await currentDeviceId(db, pinValue, request) : null;
    const devices = (await listTrustedDevices(db)).map((d) => ({ ...d, current: Number(d.id) === current }));
    return json({ devices, current_id: current });
  }
  if (path === "/trusted-devices/current" && method === "POST") {
    // 已登入的裝置事後補「記住這台」（不用登出重來）
    if (isMcpCaller(url)) return bad("只有使用者本人可以管理信任裝置", 403);
    const pinValue = String(env.FIELD_PIN || "").trim();
    if (!pinValue) return bad("尚未設定 FIELD_PIN", 400);
    if (await currentDeviceId(db, pinValue, request)) return json({ ok: true, already: true });
    const body = await request.json().catch(() => ({}));
    const headers = new Headers({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    const token = await createTrustedDevice(db, pinValue, deviceLabel(request, body.device_label));
    headers.append("set-cookie", deviceCookie(token));
    await logHistory(db, null, null, "記住這台裝置", deviceLabel(request, body.device_label));
    return new Response(JSON.stringify({ ok: true }), { headers });
  }
  const trustedMatch = path.match(/^\/trusted-devices\/(\d+)$/);
  if (trustedMatch && method === "DELETE") {
    if (isMcpCaller(url)) return bad("只有使用者本人可以管理信任裝置", 403);
    if (!await removeTrustedDevice(db, trustedMatch[1])) return bad("找不到這台裝置", 404);
    await logHistory(db, null, null, "移除信任裝置", `device ${trustedMatch[1]}`);
    return json({ ok: true });
  }

  // ---- v222 AI 建議新增資料夾：AI 提出 → 使用者在首頁同意／拒絕 ----
  if (path === "/folder-suggestions/mode" && (method === "GET" || method === "PUT")) {
    if (method === "PUT") {
      if (isMcpCaller(url)) return bad("只有使用者本人可以變更這個設定", 403);
      const body = await request.json().catch(() => ({}));
      const mode = AI_FOLDER_MODES.includes(body.mode) ? body.mode : "suggest";
      await db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
        .bind(AI_FOLDER_MODE_KEY, mode, now()).run();
      return json({ mode });
    }
    return json({ mode: await readAiFolderMode(db) });
  }
  if (path === "/folder-suggestions" && method === "GET") {
    const status = ["pending", "approved", "rejected"].includes(url.searchParams.get("status")) ? url.searchParams.get("status") : "pending";
    const { results = [] } = await db.prepare(
      `SELECT s.*, p.name AS parent_name FROM folder_suggestions s
       LEFT JOIN folders p ON p.id = s.parent_id AND COALESCE(p.deleted_at, '') = ''
       WHERE s.status = ? ORDER BY s.id DESC LIMIT 50`
    ).bind(status).all();
    // 近 7 天 AI 自動建立的資料夾（只列還在的），首頁給使用者看、可一鍵復原（移到垃圾桶）
    const { results: autoCreated = [] } = await db.prepare(
      `SELECT s.id, s.name, s.reason, s.requested_by, s.decided_at, s.folder_id
         FROM folder_suggestions s JOIN folders f ON f.id = s.folder_id AND COALESCE(f.deleted_at, '') = ''
        WHERE s.source = 'mcp-auto' AND s.decided_at >= ? ORDER BY s.id DESC LIMIT 20`
    ).bind(new Date(Date.now() - 7 * 86400000).toISOString()).all();
    return json({ mode: await readAiFolderMode(db), suggestions: results, auto_created: autoCreated });
  }
  if (path === "/folder-suggestions" && method === "POST") {
    const mode = await readAiFolderMode(db);
    if (mode === "off") return bad("使用者已關閉「AI 新增資料夾」，請把內容放進既有資料夾或待分類", 403);
    const body = await request.json().catch(() => ({}));
    const plan = await planFolder(db, body);
    if (plan.conflict) {
      return json({ error: `同一層已經有「${plan.conflict.name}」資料夾，請直接使用它`, existing_folder_id: Number(plan.conflict.id) }, 409);
    }
    if (plan.error) return bad(plan.error, plan.status);
    // v238 auto 模式：只有 AI（MCP）送來的建議才直接建立；本人在網頁送的仍走確認流程
    if (mode === "auto" && isMcpCaller(url)) {
      const since = new Date(Date.now() - 86400000).toISOString();
      const used = await db.prepare(
        "SELECT COUNT(*) AS n FROM folder_suggestions WHERE source = 'mcp-auto' AND decided_at >= ?"
      ).bind(since).first();
      if (Number(used?.n || 0) < AI_FOLDER_AUTO_DAILY_MAX) {
        const who = String(body.requested_by || "").trim().slice(0, 40);
        const reason = String(body.reason || "").trim().slice(0, 500);
        const folderId = await insertPlannedFolder(db, plan, `；AI 自動建立${who ? `（${who}）` : ""}${reason ? `，理由：${reason.slice(0, 120)}` : ""}`);
        const r = await db.prepare(
          `INSERT INTO folder_suggestions (name, parent_id, category, type, reason, requested_by, source, status, folder_id, created_at, decided_at)
           VALUES (?, ?, ?, ?, ?, ?, 'mcp-auto', 'approved', ?, ?, ?)`
        ).bind(plan.name, plan.parentId, plan.category, plan.type.slice(0, 60), reason, who, folderId, now(), new Date().toISOString()).run();
        return json({ ok: true, id: Number(r.meta.last_row_id), status: "created", folder_id: folderId, depth: plan.depth });
      }
      // 超過每日上限：退回「先建議」，下面照原流程排進待確認
    }
    const same = await db.prepare(
      "SELECT id FROM folder_suggestions WHERE status = 'pending' AND name = ? AND COALESCE(parent_id, 0) = ?"
    ).bind(plan.name, plan.parentId || 0).first();
    if (same) return json({ ok: true, id: Number(same.id), duplicate: true, status: "pending" });
    const pending = await db.prepare("SELECT COUNT(*) AS n FROM folder_suggestions WHERE status = 'pending'").first();
    if (Number(pending?.n || 0) >= AI_FOLDER_MAX_PENDING) {
      return bad(`已有 ${AI_FOLDER_MAX_PENDING} 筆資料夾建議等待使用者確認，請先把內容放進既有資料夾或待分類`, 429);
    }
    const r = await db.prepare(
      `INSERT INTO folder_suggestions (name, parent_id, category, type, reason, requested_by, source, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
    ).bind(
      plan.name, plan.parentId, plan.category, plan.type.slice(0, 60),
      String(body.reason || "").trim().slice(0, 500),
      String(body.requested_by || "").trim().slice(0, 40),
      isMcpCaller(url) ? "mcp" : "web", now(),
    ).run();
    return json({ ok: true, id: Number(r.meta.last_row_id), status: "pending" });
  }
  const suggestionDecision = path.match(/^\/folder-suggestions\/(\d+)\/(approve|reject)$/);
  if (suggestionDecision && method === "POST") {
    // AI 不能自己同意自己的建議
    if (isMcpCaller(url)) return bad("只有使用者本人可以同意或拒絕資料夾建議", 403);
    const id = Number(suggestionDecision[1]);
    const suggestion = await db.prepare("SELECT * FROM folder_suggestions WHERE id = ? AND status = 'pending'").bind(id).first();
    if (!suggestion) return bad("找不到待確認的建議（可能已處理過）", 404);
    if (suggestionDecision[2] === "reject") {
      await db.prepare("UPDATE folder_suggestions SET status = 'rejected', decided_at = ? WHERE id = ?").bind(now(), id).run();
      return json({ ok: true, status: "rejected" });
    }
    const body = await request.json().catch(() => ({}));
    const plan = await planFolder(db, {
      name: String(body.name || suggestion.name),
      type: suggestion.type || "其他",
      parent_id: suggestion.parent_id,
      category: suggestion.parent_id ? "" : suggestion.category,
    });
    if (plan.error) return bad(plan.error, plan.status);
    const who = suggestion.requested_by ? `AI 建議（${suggestion.requested_by}）` : "AI 建議";
    const folderId = await insertPlannedFolder(db, plan, `；${who}，使用者已確認`);
    await db.prepare("UPDATE folder_suggestions SET status = 'approved', folder_id = ?, name = ?, decided_at = ? WHERE id = ?")
      .bind(folderId, plan.name, now(), id).run();
    return json({ ok: true, status: "approved", folder_id: folderId });
  }

  // ---- 分類字典（資料夾層級分類＋醫材分類，使用者自己增刪改）----
  if (path === "/categories" && method === "GET") {
    return json({
      categories: await listCategories(db, {
        kind: url.searchParams.get("kind") || undefined,
        level: url.searchParams.get("level") ?? undefined,
      }),
      max_folder_depth: MAX_FOLDER_DEPTH,
    });
  }
  if (path === "/categories" && method === "POST") {
    const body = await request.json().catch(() => ({}));
    const result = await createCategory(db, body, { logHistory, timestamp: now });
    return json(result, result.status || 200);
  }
  const categoryMatch = path.match(/^\/categories\/(\d+)$/);
  if (categoryMatch && method === "PUT") {
    const body = await request.json().catch(() => ({}));
    const result = await updateCategory(db, Number(categoryMatch[1]), body, { logHistory });
    return json(result, result.status || 200);
  }
  if (categoryMatch && method === "DELETE") {
    const result = await deleteCategory(db, Number(categoryMatch[1]), { logHistory });
    return json(result, result.status || 200);
  }
  const folderMatch = path.match(/^\/folders\/(\d+)$/);
  if (folderMatch && method === "PUT") {
    const id = Number(folderMatch[1]);
    const body = await request.json().catch(() => ({}));
    const old = await db.prepare("SELECT * FROM folders WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(id).first();
    if (!old) return bad("找不到資料夾", 404);
    const requestedName = body.name !== undefined ? (body.name || "").trim() : old.name;
    const status = body.status !== undefined ? (body.status || "").trim() : old.status;
    // type 也可以改：建立時分類選錯很常見（例如誤選、或舊資料/匯入時類型跟預期不一樣），
    // 之前只能改 name/status，改 type 沒地方修，只能刪掉重建
    const type = body.type !== undefined ? (body.type || "").trim() : old.type;
    if (!requestedName) return bad("name 不可為空");
    if (!type) return bad("type 不可為空");
    // category＝色系分組，跟上面的 type（活動性質）是兩個不同的軸，見
    // lib/schema.js MIGRATIONS 裡 FOLDER_CATEGORIES 上方的說明。空字串代表
    // 清除分類（回到未分類，排序時當 misc 處理）。
    let category = old.category;
    if (body.category !== undefined) {
      const wantCategory = String(body.category || "").trim();
      if (wantCategory && !FOLDER_CATEGORIES.includes(wantCategory)) {
        return bad(`category 只能是 ${FOLDER_CATEGORIES.join("／")} 其中之一，或留空清除分類`);
      }
      category = wantCategory || null;
    }
    const sortOrder = body.sort_order !== undefined
      ? (body.sort_order === null || body.sort_order === "" ? null : Number(body.sort_order))
      : old.sort_order;
    // parent_id 也能改＝資料夾本身可以搬到別的分支（或搬回最上層）。
    // 沒有這個，四層架構一旦建錯就只能刪掉重來，裡面的記事與附件跟著陪葬。
    const nextParent = body.parent_id !== undefined
      ? (body.parent_id ? Number(body.parent_id) : null)
      : (old.parent_id ? Number(old.parent_id) : null);
    if (body.parent_id !== undefined) {
      if (nextParent === id) return bad("不能把資料夾搬到自己底下");
      if (nextParent) {
        const parent = await db.prepare("SELECT id FROM folders WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(nextParent).first();
        if (!parent) return bad("找不到目標上層資料夾", 404);
        if (await isDescendantOf(db, nextParent, id)) return bad("不能把資料夾搬到自己的子資料夾底下");
        const [parentDepth, height] = await Promise.all([folderDepth(db, nextParent), subtreeHeight(db, id)]);
        if (parentDepth + height > MAX_FOLDER_DEPTH) {
          return bad(`搬過去會變成第 ${parentDepth + height} 層，超過 ${MAX_FOLDER_DEPTH} 層上限（這個資料夾底下還有 ${height - 1} 層）`);
        }
      }
    }
    const name = nextParent ? canonicalFolderLocalName(requestedName) : requestedName.slice(0, 80);
    if (!name) return bad("name 不可為空");
    const siblingConflict = await findSiblingFolderNameConflict(db, {
      parentId: nextParent,
      name,
      excludeId: id,
      category: category || "misc",
    });
    if (siblingConflict) return bad(`同一層已經有「${name}」資料夾`, 409);
    if (body.parent_id !== undefined && nextParent !== (old.parent_id ? Number(old.parent_id) : null)) {
      await db.prepare("UPDATE folders SET parent_id = ? WHERE id = ?").bind(nextParent, id).run();
      await logHistory(db, null, id, "移動資料夾", `${name} → ${nextParent ? `folder ${nextParent}` : "最上層"}`);
    }
    await db.prepare("UPDATE folders SET name = ?, status = ?, type = ?, category = ?, sort_order = ? WHERE id = ?")
      .bind(name, status, type, category, sortOrder, id).run();
    await logHistory(db, null, id, "更新資料夾", `${name}／${status}／${type}${category !== old.category ? `／分類：${category || "（未分類）"}` : ""}`);
    return json({ ok: true });
  }
  if (folderMatch && method === "DELETE") {
    const id = Number(folderMatch[1]);
    const folder = await db.prepare("SELECT * FROM folders WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(id).first();
    if (!folder) return bad("找不到資料夾", 404);
    const result = await moveFolderTreeToTrash(db, folder, now());
    await logHistory(db, null, folder.id, "移到垃圾桶", `${folder.name}；${result.folder_count} 個資料夾、${result.entry_count} 筆紀錄`);
    return json({ ok: true, trashed: true, ...result });
  }
  const mergeFolderMatch = path.match(/^\/folders\/(\d+)\/merge$/);
  if (mergeFolderMatch && method === "POST") {
    const sourceId = Number(mergeFolderMatch[1]);
    const body = await request.json().catch(() => ({}));
    const targetId = Number(body.target_id || 0);
    if (!targetId || targetId === sourceId) return bad("合併目標不正確");
    const [source, target] = await Promise.all([
      db.prepare("SELECT * FROM folders WHERE id = ?").bind(sourceId).first(),
      db.prepare("SELECT * FROM folders WHERE id = ?").bind(targetId).first(),
    ]);
    if (!source || !target) return bad("找不到來源或目標資料夾", 404);
    if (source.deleted_at || target.deleted_at) return bad("來源或目標資料夾已在垃圾桶，無法合併", 409);
    if (await isDescendantOf(db, targetId, sourceId)) return bad("不能合併到自己的子資料夾");
    const countRow = await db.prepare("SELECT COUNT(*) AS count FROM entries WHERE folder_id = ?").bind(sourceId).first();
    const moved = Number(countRow?.count || 0);
    const childRow = await db.prepare("SELECT COUNT(*) AS count FROM folders WHERE parent_id = ?").bind(sourceId).first();
    const childCount = Number(childRow?.count || 0);
    // 合併會把來源的直屬子資料夾全部改掛到目標；若目標已經有同名子資料夾，
    // 直接搬會形成同層同名而無法辨認哪一個是哪一個。先擋下，讓使用者先改名
    // 或逐一合併，不在背後任意挑一邊覆蓋。
    const childNameConflict = await db.prepare(
      `SELECT s.name FROM folders s
       JOIN folders t ON t.parent_id = ? AND LOWER(TRIM(t.name)) = LOWER(TRIM(s.name))
       WHERE s.parent_id = ?
         AND COALESCE(s.deleted_at, '') = '' AND COALESCE(t.deleted_at, '') = ''
       LIMIT 1`
    ).bind(targetId, sourceId).first();
    if (childNameConflict) {
      return bad(`兩邊都有「${childNameConflict.name}」子資料夾；請先重新命名或先合併這兩個子資料夾`, 409);
    }
    // 子資料夾要跟著進目標資料夾，不能丟回來源的上層。
    // 舊行為（丟上層）會把「記事在 A/B 底下」拆成「記事進了目標、B 卻跑到別的
    // 分支」——同一批資料被劈成兩半，而且畫面上完全看不出發生過這件事。
    if (childCount) {
      const [targetDepth, height] = await Promise.all([folderDepth(db, targetId), subtreeHeight(db, sourceId)]);
      // height 含來源自己那一層，來源會被刪掉，所以子樹實際只往下長 height - 1
      if (targetDepth + height - 1 > MAX_FOLDER_DEPTH) {
        return bad(`合併後子資料夾會落到第 ${targetDepth + height - 1} 層，超過 ${MAX_FOLDER_DEPTH} 層上限。請先把「${source.name}」底下的子資料夾搬走再合併。`);
      }
    }
    await db.prepare("UPDATE entries SET folder_id = ?, updated_at = ? WHERE folder_id = ?").bind(targetId, now(), sourceId).run();
    await db.prepare("UPDATE folders SET parent_id = ? WHERE parent_id = ?").bind(targetId, sourceId).run();
    // 來源資料夾已清空：移到垃圾桶而不是硬刪，合併後仍可從垃圾桶找回（不可完全刪除）
    await moveFolderTreeToTrash(db, source, now());
    await logHistory(db, null, targetId, "合併資料夾", `${source.name} → ${target.name}；移動 ${moved} 筆記事、${childCount} 個子資料夾`);
    return json({ ok: true, moved, moved_children: childCount, target_id: targetId });
  }

  // ---- entries ----
  // 首頁的全文搜尋（依「MyWiki 首頁改版規格」§1.1）：傳統關鍵字比對，不是
  // 語意搜尋——多詞空白分隔＝AND，查無自動降級成 OR 並標示，簡繁互通，套用
  // 使用者自己在 D1 補的同義詞表。比對邏輯跟 medapi-mcp 的 search_fieldlog
  // 共用同一份（見上方 import 處的說明），不重寫第二套規則以免兩邊之後跑歪。
  //
  // 跟下面 /entries/search（給「新增關聯」選取器用的簡單 LIKE）是兩個不同
  // 端點：那支只比對標題／內文，這支還涵蓋欄位、附件檔名、逐字稿、OCR／PDF
  // 擷取文字，且經過同義詞展開與簡繁摺疊——語意不同，不能合併成一支。
  if (path === "/search" && method === "GET") {
    const q = (url.searchParams.get("q") || "").trim();
    if (!q) return json({ query: "", entries: [], attachments: [], degraded: false, truncated: false });
    await ensureSearchSynonyms(db, now);
    const plan = buildPlan(q);
    const limit = Math.min(Number(url.searchParams.get("limit") || 20) || 20, 50);

    const [{ results: allEntries }, { results: allAtts }] = await Promise.all([
      db.prepare(
        `SELECT e.id, e.folder_id, e.title, e.body, e.body_format, e.fields_json, e.created_at, e.updated_at,
                COALESCE(e.auto_filed_at, '') AS auto_filed_at, COALESCE(e.auto_filed_reason, '') AS auto_filed_reason,
                f.name AS folder_name, f.type AS folder_type, COALESCE(f.role, '') AS folder_role,
                (SELECT COUNT(*) FROM attachments a WHERE a.entry_id = e.id) AS att_count
         FROM entries e LEFT JOIN folders f ON f.id = e.folder_id
         WHERE COALESCE(e.deleted_at, '') = '' AND (f.id IS NULL OR COALESCE(f.deleted_at, '') = '')
         ORDER BY e.id DESC LIMIT ${SEARCH_SCAN_CAP}`
      ).all(),
      db.prepare(
        `SELECT a.id AS att_id, a.entry_id, a.kind, a.filename, a.transcript, COALESCE(a.ocr_text, '') AS ocr_text, a.offset_secs,
                e.title AS entry_title, e.folder_id, f.name AS folder_name, f.type AS folder_type
         FROM attachments a JOIN entries e ON a.entry_id = e.id LEFT JOIN folders f ON f.id = e.folder_id
         WHERE COALESCE(e.deleted_at, '') = '' AND (f.id IS NULL OR COALESCE(f.deleted_at, '') = '')
         ORDER BY a.id DESC LIMIT ${SEARCH_SCAN_CAP}`
      ).all(),
    ]);
    for (const e of allEntries) e._body = e.body_format === "html" ? htmlToPlainText(e.body) : (e.body || "");
    for (const a of allAtts) a._ocr = stripPdfMetadata(a.ocr_text || "");

    const entryHits = runSearch(allEntries, plan, (e) => `${e.title}\n${e._body}\n${e.fields_json}\n${e.folder_name || ""}\n${e.folder_type || ""}`, limit);
    const attHits = runSearch(allAtts, plan, (a) => `${a.transcript}\n${a._ocr}\n${a.filename}\n${a.folder_name || ""}\n${a.folder_type || ""}`, limit);

    const entries = entryHits.hits.map(({ row: e }) => ({
      id: e.id, folder_id: e.folder_id, title: e.title, created_at: e.created_at, updated_at: e.updated_at,
      auto_filed_at: e.auto_filed_at, auto_filed_reason: e.auto_filed_reason,
      folder_name: e.folder_name, folder_type: e.folder_type, folder_role: e.folder_role, att_count: e.att_count,
      snippet: planSnippet(pickHitField([e.title, e._body, e.fields_json], plan) || e._body, plan),
    }));
    const attachments = attHits.hits.map(({ row: a }) => ({
      att_id: a.att_id, entry_id: a.entry_id, kind: a.kind, filename: a.filename, offset_secs: a.offset_secs,
      entry_title: a.entry_title, folder_id: a.folder_id, folder_name: a.folder_name, folder_type: a.folder_type,
      snippet: planSnippet(pickHitField([a.transcript, a._ocr, a.filename], plan) || a.filename, plan),
    }));
    return json({
      query: q,
      entries,
      attachments,
      degraded: isDegraded(entryHits, attHits),
      // 掃描到上限＝可能還有更舊的資料沒進比對，不能讓「沒搜到」被誤讀成
      // 「資料庫裡沒有」——跟 mcp 的 search_fieldlog 同一個誠實回報原則。
      truncated: allEntries.length >= SEARCH_SCAN_CAP || allAtts.length >= SEARCH_SCAN_CAP,
    });
  }
  // 語意搜尋：跟上面 /search（傳統關鍵字）是分開的端點，補「講得出概念但講不出
  // 關鍵字」這種情境——例如「跟滅菌相關的品質問題」不會直接命中「滅菌」兩個字
  // 剛好都出現的記事。查詢文字先轉向量，去 Vectorize 找最相似的內容，再回 D1
  // 撈實際資料。VECTOR_MIN_SCORE 是先抓的起始門檻，之後如果覆蓋率夠了還是常
  // 漏掉相關結果，再回頭調。
  const VECTOR_MIN_SCORE = 0.55;
  if (path === "/search/semantic" && method === "GET") {
    const q = (url.searchParams.get("q") || "").trim();
    if (!q) return bad("查詢詞不可為空");
    if (!env.AI) return bad("AI 未配置", 501);
    if (!env.VECTOR_INDEX) return bad("Vectorize 未配置", 501);
    const topK = Math.min(30, Math.max(1, Number(url.searchParams.get("topK") || "10") || 10));
    const folderId = url.searchParams.get("folder_id") ? Number(url.searchParams.get("folder_id")) : null;

    let queryVector;
    try {
      const embedded = await budgetedAi(env).run("@cf/baai/bge-m3", { text: q.slice(0, 2000) });
      queryVector = embedded.data[0];
    } catch (err) {
      return bad(`查詢向量化失敗：${err.message}`, 502);
    }
    // 多要一些候選（同一份附件的多段命中要去重），實際回傳數量還是看 topK
    const matches = await env.VECTOR_INDEX.query(queryVector, { topK: topK * 3, returnMetadata: true });

    const entryResults = [];
    const attBestByEntryId = new Map(); // attachmentId -> 目前分數最高的一筆
    for (const m of matches.matches || []) {
      if (m.score < VECTOR_MIN_SCORE) continue;
      const meta = m.metadata || {};
      if (meta.kind === "entry") {
        const entry = await db.prepare(
          `SELECT e.*, f.name AS folder_name, f.type AS folder_type FROM entries e LEFT JOIN folders f ON f.id = e.folder_id
           WHERE e.id = ? AND COALESCE(e.deleted_at, '') = '' AND (f.id IS NULL OR COALESCE(f.deleted_at, '') = '')`
        ).bind(Number(meta.entryId)).first();
        if (entry && (!folderId || entry.folder_id === folderId)) entryResults.push({ score: m.score, entry });
      } else if (meta.kind === "attachment") {
        const attId = Number(meta.attachmentId);
        const prev = attBestByEntryId.get(attId);
        if (prev && prev.score >= m.score) continue;
        const att = await db.prepare(
          `SELECT a.*, e.title AS entry_title, e.folder_id, f.name AS folder_name, f.type AS folder_type
           FROM attachments a JOIN entries e ON e.id = a.entry_id LEFT JOIN folders f ON f.id = e.folder_id
           WHERE a.id = ? AND COALESCE(e.deleted_at, '') = '' AND (f.id IS NULL OR COALESCE(f.deleted_at, '') = '')`
        ).bind(attId).first();
        if (att && (!folderId || att.folder_id === folderId)) attBestByEntryId.set(attId, { score: m.score, attachment: att });
      }
    }
    entryResults.sort((a, b) => b.score - a.score);
    const attachmentResults = [...attBestByEntryId.values()].sort((a, b) => b.score - a.score);

    return json({
      query: q,
      entries: entryResults.slice(0, topK),
      attachments: attachmentResults.slice(0, topK),
    });
  }
  // 跨資料夾找記事（給「新增關聯」的選取器用：關聯常常是跨資料夾的，
  // 例如把一筆實驗記事關聯到另一棵資料夾樹下的廠商記事）
  if (path === "/entries/search" && method === "GET") {
    const q = (url.searchParams.get("q") || "").trim();
    const excludeId = Number(url.searchParams.get("exclude_id") || 0);
    if (!q) return json([]);
    const like = `%${q}%`;
    const { results } = await db.prepare(
      `SELECT e.id, e.title, e.folder_id, f.name AS folder_name, f.type AS folder_type, e.created_at
       FROM entries e LEFT JOIN folders f ON f.id = e.folder_id
       WHERE (e.title LIKE ? OR e.body LIKE ?) AND e.id != ?
         AND COALESCE(e.deleted_at, '') = '' AND (f.id IS NULL OR COALESCE(f.deleted_at, '') = '')
       ORDER BY e.id DESC LIMIT 20`
    ).bind(like, like, excludeId).all();
    return json(results);
  }
  // 首頁的「待處理」：只列還沒真正歸檔的東西——收件匣（folder_id 空）、
  // 暫存區（role='staging'），以及 AI 剛自動歸類、使用者還沒確認過的（
  // auto_filed_at 有值且不是 'failed'；'failed' 代表 AI 判斷不出來，那筆
  // 還留在暫存區，已經被上面那條件涵蓋，不用重複判斷）。
  //
  // 2026-08-07 曾經改成「不分資料夾、列最後動過的 25 筆」（不管有沒有歸檔），
  // 想解決「收件匣空了整個面板就消失」的問題；但這樣一來，只要使用者剛剛
  // 手動搬移／編輯過某筆已經歸檔好的記事，它就會佔著清單最上面的位置，
  // 早就處理完的東西反而擠掉真正還沒處理的（2026-08-09 實際回報）。改回
  // 只列「還需要你看一眼」的東西，AI 自動歸類但還沒確認的一樣列進來——
  // 那正是設計 🤖 標記／confirm-filing 的目的，不能讓這批東西完全沒有
  // 入口，只能靠使用者剛好逛進那個資料夾才會發現。
  // ---- 首頁小工具（v215）：Google 日曆、訂閱、常用網頁。設定存在 settings，
  // 外部內容只在 Worker 端抓取並短暫快取在記憶體（同一個 isolate 內）。----
  if (path.startsWith("/widgets/")) {
    const getSetting = async (key) => (await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first())?.value ?? null;
    const putSetting = async (key, value) => db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).bind(key, value, now()).run();
    const delSetting = async (key) => db.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
    const cache = (globalThis.__widgetCache ||= new Map());
    const cached = async (key, ttlMs, loader) => {
      const hit = cache.get(key);
      if (hit && Date.now() - hit.at < ttlMs) return hit.value;
      const value = await loader();
      cache.set(key, { at: Date.now(), value });
      return value;
    };
    const readJson = (raw, fallback) => { try { return JSON.parse(raw ?? "null") ?? fallback; } catch { return fallback; } };

    if (path === "/widgets/calendar") {
      const KEY = "widgets.calendar_url";
      if (method === "PUT") {
        const body = await request.json().catch(() => ({}));
        if (body?.clear) { await delSetting(KEY); cache.delete("calendar"); return json({ configured: false }); }
        const url = validCalendarUrl(body?.url);
        if (!url) return bad("請貼上 Google 日曆「iCal 格式的私人網址」（https://calendar.google.com/calendar/ical/…/basic.ics）");
        await putSetting(KEY, url);
        cache.delete("calendar");
        return json({ configured: true });
      }
      if (method !== "GET") return bad("不支援的方法", 405);
      const url = await getSetting(KEY);
      if (!url) return json({ configured: false, events: [] });
      try {
        const data = await cached("calendar", 5 * 60 * 1000, async () => {
          const ics = await fetchText(url);
          if (!/BEGIN:VCALENDAR/.test(ics)) throw new Error("讀到的內容不是日曆格式，請確認貼的是「iCal 格式的私人網址」");
          const { from, to } = taipeiWindow(Date.now(), 14);
          return eventsInRange(ics, from, to);
        });
        // 只回傳是否已設定，不把私人網址送回前端
        return json({ configured: true, ...data, fetched_at: new Date(cache.get("calendar")?.at || Date.now()).toISOString() });
      } catch (err) {
        return json({ configured: true, events: [], error: `日曆讀取失敗：${err.message}` });
      }
    }

    if (path === "/widgets/feeds") {
      const KEY = "widgets.feeds";
      if (method === "PUT") {
        const body = await request.json().catch(() => ({}));
        const feeds = cleanFeedList(body?.feeds);
        const rejected = (Array.isArray(body?.feeds) ? body.feeds : []).length - feeds.length;
        await putSetting(KEY, JSON.stringify(feeds));
        return json({ feeds, rejected });
      }
      if (method !== "GET") return bad("不支援的方法", 405);
      const feeds = cleanFeedList(readJson(await getSetting(KEY), []));
      const results = await Promise.all(feeds.map(async (url) => {
        try {
          const parsed = await cached(`feed:${url}`, 30 * 60 * 1000, async () => parseFeed(await fetchText(url), 5));
          return { url, title: parsed.title || new URL(url).hostname, items: parsed.items };
        } catch (err) {
          return { url, title: new URL(url).hostname, items: [], error: `讀取失敗：${err.message}` };
        }
      }));
      return json({ feeds: results });
    }

    if (path === "/widgets/links") {
      const KEY = "widgets.links";
      if (method === "PUT") {
        const body = await request.json().catch(() => ({}));
        const links = cleanLinks(body?.links);
        await putSetting(KEY, JSON.stringify(links));
        return json({ links });
      }
      if (method !== "GET") return bad("不支援的方法", 405);
      return json({ links: cleanLinks(readJson(await getSetting(KEY), [])) });
    }
    if (path === "/widgets/todos") {
      const KEY = "widgets.todos";
      if (method === "PUT") {
        const body = await request.json().catch(() => ({}));
        const todos = cleanTodos(body?.todos);
        await putSetting(KEY, JSON.stringify(todos));
        return json({ todos });
      }
      if (method !== "GET") return bad("不支援的方法", 405);
      return json({ todos: cleanTodos(readJson(await getSetting(KEY), [])) });
    }
    return bad("找不到小工具", 404);
  }

  // 桌機首頁排版（v213）：一欄／兩欄與各區塊所在欄位、順序。存在 settings，
  // 所有桌機共用；手機不套用。只接受已知區塊 id，其餘一律丟掉，避免存進任意內容。
  if (path === "/home-layout" && (method === "GET" || method === "PUT")) {
    const KEY = "home.layout";
    const ALLOWED = ["input-panel", "search-panel", "recent-folders-panel", "inbox-panel", "news-panel", "tools-panel", "usage-details",
      "sketch-panel", "calendar-panel", "feeds-panel", "todo-panel"];
    const clean = (raw) => {
      const seen = new Set();
      const pick = (list) => (Array.isArray(list) ? list : [])
        .map(String).filter((id) => ALLOWED.includes(id) && !seen.has(id) && seen.add(id));
      const left = pick(raw?.left);
      const right = pick(raw?.right);
      return { columns: Number(raw?.columns) === 2 ? 2 : 1, left, right };
    };
    if (method === "GET") {
      const row = await db.prepare("SELECT value, updated_at FROM settings WHERE key = ?").bind(KEY).first();
      if (!row) return json({ layout: null });
      let parsed = null;
      try { parsed = JSON.parse(row.value); } catch { parsed = null; }
      return json({ layout: parsed ? clean(parsed) : null, updated_at: row.updated_at });
    }
    const body = await request.json().catch(() => ({}));
    if (body?.reset) {
      await db.prepare("DELETE FROM settings WHERE key = ?").bind(KEY).run();
      return json({ layout: null });
    }
    const layout = clean(body?.layout);
    const stamp = now();
    await db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).bind(KEY, JSON.stringify(layout), stamp).run();
    return json({ layout, updated_at: stamp });
  }

  // 首頁「最新情報」：最近一筆【每日情報】記事（由每日 Routine 透過 MCP 新增），回傳純文字內文。
  if (path === "/intel/latest" && method === "GET") {
    const row = await db.prepare(
      `SELECT id, title, body, body_format, created_at FROM entries
        WHERE title LIKE '【每日情報】%' AND COALESCE(deleted_at, '') = ''
        ORDER BY created_at DESC, id DESC LIMIT 1`
    ).first();
    if (!row) return json({});
    const text = row.body_format === "html" ? htmlToPlainText(row.body || "") : String(row.body || "");
    return json({ id: Number(row.id), title: row.title, created_at: row.created_at, text: text.slice(0, 20000) });
  }
  if (path === "/entries/recent" && method === "GET") {
    const limit = Math.min(Number(url.searchParams.get("limit") || 25) || 25, 100);
    const { results } = await db.prepare(
      `SELECT e.id, e.folder_id, e.title, e.created_at, e.updated_at,
                json_extract(e.fields_json, '$.link_url') AS link_url, json_extract(e.fields_json, '$.link_starred') AS link_starred,
              COALESCE(e.auto_filed_at, '') AS auto_filed_at,
              COALESCE(e.auto_filed_reason, '') AS auto_filed_reason,
              f.name AS folder_name, f.type AS folder_type, COALESCE(f.role, '') AS folder_role,
              COALESCE(s.status, '') AS suggestion_status,
              s.suggested_folder_id, sf.name AS suggested_folder_name,
              COALESCE(s.confidence, 0) AS filing_confidence,
              COALESCE(s.reason, '') AS filing_reason,
              (SELECT COUNT(*) FROM attachments a WHERE a.entry_id = e.id) AS att_count
       FROM entries e
       LEFT JOIN folders f ON f.id = e.folder_id
       LEFT JOIN filing_suggestions s ON s.entry_id = e.id
       LEFT JOIN folders sf ON sf.id = s.suggested_folder_id
       WHERE COALESCE(e.deleted_at, '') = '' AND e.parent_entry_id IS NULL
         AND (f.id IS NULL OR COALESCE(f.deleted_at, '') = '')
         AND (e.folder_id IS NULL
          OR f.role = 'staging'
          OR (COALESCE(e.auto_filed_at, '') <> '' AND e.auto_filed_at <> 'failed'))
       ORDER BY COALESCE(NULLIF(e.updated_at, ''), e.created_at) DESC, e.id DESC
       LIMIT ?`
    ).bind(limit).all();
    return json(results);
  }
  if (path === "/entries" && method === "GET") {
    const folderId = url.searchParams.get("folder_id");
    const inbox = url.searchParams.get("inbox");
    let q;
    if (inbox) {
      q = db.prepare(
        `SELECT e.id, e.folder_id, e.title, e.created_at, e.updated_at,
                json_extract(e.fields_json, '$.link_url') AS link_url, json_extract(e.fields_json, '$.link_starred') AS link_starred,
                COALESCE(e.auto_filed_at, '') AS auto_filed_at,
                COALESCE(e.auto_filed_reason, '') AS auto_filed_reason,
                (SELECT COUNT(*) FROM attachments a WHERE a.entry_id = e.id) AS att_count
         FROM entries e WHERE e.folder_id IS NULL AND e.parent_entry_id IS NULL
           AND COALESCE(e.deleted_at, '') = '' ORDER BY e.id DESC`
      );
    } else if (folderId) {
      q = db.prepare(
        `SELECT e.id, e.folder_id, e.title, e.created_at, e.updated_at,
                json_extract(e.fields_json, '$.link_url') AS link_url, json_extract(e.fields_json, '$.link_starred') AS link_starred,
                COALESCE(e.auto_filed_at, '') AS auto_filed_at,
                COALESCE(e.auto_filed_reason, '') AS auto_filed_reason,
                (SELECT COUNT(*) FROM attachments a WHERE a.entry_id = e.id) AS att_count
         FROM entries e WHERE e.folder_id = ? AND e.parent_entry_id IS NULL
           AND COALESCE(e.deleted_at, '') = '' ORDER BY e.id DESC`
      ).bind(Number(folderId));
    } else {
      return bad("需指定 folder_id 或 inbox=1");
    }
    const { results } = await q.all();
    // include=attachments：資料夾內頁本來是先拿這份摘要，再對每一筆有附件的
    // 記事各發一支 /entries/:id（N+1，資料夾裡記事越多、附件越多就越慢）。
    // 這裡一次用 IN 查完全部附件塞回去，資料夾內頁改成一支 API 打完收工。
    if (url.searchParams.get("include") === "attachments" && results.length) {
      const ids = results.map((e) => e.id);
      const { results: atts } = await db.prepare(
        `SELECT id, entry_id, kind, filename, key, mime, created_at, offset_secs,
                source_pdf_id, rotation, transcribed_at,
                CASE WHEN COALESCE(transcript, '') != '' THEN 1 ELSE 0 END AS has_transcript
         FROM attachments WHERE entry_id IN (${ids.map(() => "?").join(",")}) ORDER BY id`
      ).bind(...ids).all();
      const byEntry = new Map();
      for (const a of atts || []) {
        if (!byEntry.has(a.entry_id)) byEntry.set(a.entry_id, []);
        byEntry.get(a.entry_id).push(a);
      }
      return json(results.map((e) => ({ ...e, attachments: byEntry.get(e.id) || [] })));
    }
    return json(results);
  }
  // ---- v231 連結：連結是一筆記事（fields_json.link_url），放在它所屬主題的資料夾；
  // 常用的打星號（link_starred），首頁「常用網頁」只列打星號的。----
  if (path === "/links" && method === "POST") {
    const body = await request.json().catch(() => ({}));
    const href = cleanLinkUrl(body.url);
    if (!href) return bad("網址需為 http:// 或 https:// 開頭");
    let folderId = body.folder_id ? Number(body.folder_id) : null;
    if (folderId && !await db.prepare("SELECT id FROM folders WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(folderId).first()) {
      return bad("找不到資料夾", 404);
    }
    if (!folderId) folderId = (await ensureStagingFolder(db, now())).id;
    const title = String(body.title || "").trim().slice(0, 160) || new URL(href).hostname.replace(/^www\./, "");
    const note = String(body.note || "").trim().slice(0, 2000);
    const fields = { link_url: href, link_starred: body.starred === true, ...(body.starred === true ? { link_starred_at: now() } : {}) };
    // 內文放備註＋網址：搜尋找得到、打開記事也看得到完整網址
    const html = sanitizeEntryHtml(textToHtml([note, href].filter(Boolean).join("\n")));
    const r = await db.prepare(
      "INSERT INTO entries (folder_id, title, fields_json, body, body_format, created_at) VALUES (?, ?, ?, ?, 'html', ?)"
    ).bind(folderId, title, JSON.stringify(fields), html, now()).run();
    await logHistory(db, r.meta.last_row_id, folderId, "新增連結", `${title}｜${href}`);
    return json({ ok: true, id: Number(r.meta.last_row_id), folder_id: folderId, title, url: href, starred: fields.link_starred });
  }
  const linkStarMatch = path.match(/^\/links\/(\d+)\/star$/);
  if (linkStarMatch && method === "PUT") {
    const id = Number(linkStarMatch[1]);
    const entry = await db.prepare("SELECT id, fields_json FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(id).first();
    if (!entry) return bad("找不到連結", 404);
    let fields = {};
    try { fields = JSON.parse(entry.fields_json || "{}"); } catch { fields = {}; }
    if (!fields.link_url) return bad("這筆不是連結");
    const body = await request.json().catch(() => ({}));
    fields.link_starred = body.starred === true;
    if (fields.link_starred) fields.link_starred_at = now(); else delete fields.link_starred_at;
    await db.prepare("UPDATE entries SET fields_json = ? WHERE id = ?").bind(JSON.stringify(fields), id).run();
    return json({ ok: true, id, starred: fields.link_starred });
  }
  if (path === "/links/starred" && method === "GET") {
    await migrateWidgetLinks(db);
    const { results = [] } = await db.prepare(
      `SELECT e.id, e.title, e.folder_id, f.name AS folder_name,
              json_extract(e.fields_json, '$.link_url') AS url
       FROM entries e LEFT JOIN folders f ON f.id = e.folder_id
       WHERE COALESCE(e.deleted_at, '') = '' AND json_extract(e.fields_json, '$.link_starred') = 1
         AND json_extract(e.fields_json, '$.link_url') IS NOT NULL
       ORDER BY json_extract(e.fields_json, '$.link_starred_at'), e.id LIMIT 50`
    ).all();
    return json({ links: results });
  }

  if (path === "/entries" && method === "POST") {
    const body = await request.json().catch(() => ({}));
    let folderId = body.folder_id ? Number(body.folder_id) : null;
    const parentEntryId = body.parent_entry_id ? Number(body.parent_entry_id) : null;
    if (parentEntryId) {
      const parent = await db.prepare("SELECT id, folder_id FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''")
        .bind(parentEntryId).first();
      if (!parent) return bad("找不到外層紀錄", 404);
      folderId = parent.folder_id;
    }
    if (folderId) {
      const folder = await db.prepare("SELECT id FROM folders WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(folderId).first();
      if (!folder) return bad("找不到資料夾", 404);
    }
    // 新記事一律是富文字，不再有「先建成純文字、之後手動升級」這一段。呼叫端
    // （前端各個採集入口）送來的 body 是純文字，這裡轉成 HTML 段落再存；要直接
    // 送 HTML 就明確帶 body_format: "html"。
    // 來源同步建立的記事不走這條路——sync.js 自己 INSERT、不帶 body_format，
    // 維持欄位預設的 'text'，它的 <!-- sync:start/end --> 標記才不會被清掉。
    const rawBody = (body.body || "").trim();
    const asText = String(body.body_format || "html") === "text";
    const storedBody = asText
      ? rawBody
      : sanitizeEntryHtml(body.body_format === "html" ? rawBody : textToHtml(rawBody));
    const title = (body.title || "").trim();
    const r = await db.prepare(
      "INSERT INTO entries (folder_id, parent_entry_id, title, fields_json, body, body_format, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).bind(folderId, parentEntryId, title, JSON.stringify(body.fields || {}), storedBody, asText ? "text" : "html", now()).run();
    await logHistory(db, r.meta.last_row_id, folderId, "新增紀錄", body.title || "");
    await triggerEmbedding(env, {
      kind: "entry", id: r.meta.last_row_id, entryId: r.meta.last_row_id,
      textContent: asText ? storedBody : htmlToPlainText(storedBody), title,
    });
    return json({ id: r.meta.last_row_id, ok: true });
  }

  // ---- 瀏覽器一鍵剪藏 ----
  // Chrome／Edge 擴充功能先用 DevTools 列印目前（含登入狀態）的分頁為 PDF；
  // 無法列印或檔案過大時改送已移除腳本／表單的 HTML。無論附件是哪一種，正文
  // 與來源網址都寫進 entries，後續搜尋、AI 整理不必重新解析附件。
  if (path === "/clips" && method === "POST") {
    if (!env.FILES) return bad("尚未設定 R2 檔案儲存", 501);
    const body = await request.json().catch(() => null);
    if (!body) return bad("剪藏資料格式錯誤");
    const sourceUrl = String(body.url || "").trim().slice(0, 2000);
    let parsedUrl;
    try { parsedUrl = new URL(sourceUrl); } catch { return bad("來源網址不正確"); }
    if (!/^https?:$/.test(parsedUrl.protocol)) return bad("只接受 http 或 https 網頁");
    const title = String(body.title || parsedUrl.hostname || "網頁剪藏").trim().slice(0, 160) || "網頁剪藏";
    const text = String(body.text || "").trim().slice(0, 300000);
    const html = String(body.html || "");
    if (new TextEncoder().encode(html).byteLength > 3 * 1024 * 1024) return bad("HTML 超過 3MB，請縮短頁面後再試", 413);
    let folderId = body.folder_id ? Number(body.folder_id) : null;
    if (folderId) {
      const folder = await db.prepare("SELECT id FROM folders WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(folderId).first();
      if (!folder) return bad("找不到指定資料夾", 404);
    }
    const clippedAt = now();
    const entryBody = textToHtml([`來源：${sourceUrl}`, `剪藏時間：${clippedAt}`, "", text].join("\n"));
    const fields = { source: "browser_clip", source_url: sourceUrl, clipped_at: clippedAt };
    const created = await db.prepare(
      "INSERT INTO entries (folder_id, title, fields_json, body, body_format, created_at) VALUES (?, ?, ?, ?, 'html', ?)"
    ).bind(folderId, title, JSON.stringify(fields), sanitizeEntryHtml(entryBody), clippedAt).run();
    const entryId = created.meta.last_row_id;
    let attachment;
    let format = "html";
    try {
      if (body.pdf_base64) {
        const pdf = base64ToBytes(body.pdf_base64);
        if (pdf.byteLength > 15 * 1024 * 1024) throw new Error("PDF 超過剪藏上限 15MB");
        if (pdf.byteLength < 5 || String.fromCharCode(...pdf.subarray(0, 5)) !== "%PDF-") throw new Error("PDF 檔頭不正確");
        attachment = await storeClipAttachment(db, env.FILES, entryId, `${title}.pdf`, "application/pdf", pdf, sourceUrl);
        format = "pdf";
      } else if (html) {
        attachment = await storeClipAttachment(db, env.FILES, entryId, `${title}.html`, "text/html; charset=utf-8", new TextEncoder().encode(html), sourceUrl);
      }
      await db.prepare("UPDATE entries SET fields_json = ? WHERE id = ?")
        .bind(JSON.stringify({ ...fields, clip_format: format }), entryId).run();
      await logHistory(db, entryId, folderId, "網頁剪藏", `${title}｜${format.toUpperCase()}｜${sourceUrl}`);
      await triggerEmbedding(env, { kind: "entry", id: entryId, entryId, textContent: text, title });
      return json({ ok: true, entry_id: entryId, attachment, format, destination: folderId ? "folder" : "pending" });
    } catch (error) {
      if (html) {
        try {
          attachment = await storeClipAttachment(db, env.FILES, entryId, `${title}.html`, "text/html; charset=utf-8", new TextEncoder().encode(html), sourceUrl);
          await db.prepare("UPDATE entries SET fields_json = ? WHERE id = ?")
            .bind(JSON.stringify({ ...fields, clip_format: "html", pdf_error: error.message }), entryId).run();
          await logHistory(db, entryId, folderId, "網頁剪藏", `${title}｜HTML 備援｜${sourceUrl}`);
          await triggerEmbedding(env, { kind: "entry", id: entryId, entryId, textContent: text, title });
          return json({ ok: true, entry_id: entryId, attachment, format: "html", fallback: true, pdf_error: error.message, destination: folderId ? "folder" : "pending" });
        } catch (fallbackError) {
          await db.prepare("DELETE FROM entries WHERE id = ?").bind(entryId).run().catch(() => {});
          return bad(`PDF 與 HTML 都無法保存：${fallbackError.message}`, 500);
        }
      }
      await db.prepare("DELETE FROM entries WHERE id = ?").bind(entryId).run().catch(() => {});
      return bad(error.message, 413);
    }
  }

  // ---- 網址匯入：PDF 原檔直接保存；公開 HTML 才交給 Browser Run 轉成 PDF ----
  // ---- v239 網址完整下載：文字、圖片、影片、整頁 PDF 都存進資料夾裡同一筆紀錄 ----
  if (path === "/import-url/full" && method === "POST") {
    if (!env.FILES) return bad("尚未設定 R2 檔案儲存", 501);
    const body = await request.json().catch(() => null);
    if (!body) return bad("網址匯入資料格式錯誤");
    const folderId = Number(body.folder_id);
    if (!Number.isSafeInteger(folderId) || folderId <= 0) return bad("請先進入要存放內容的資料夾");
    const folder = await db.prepare("SELECT id, name FROM folders WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(folderId).first();
    if (!folder) return bad("找不到指定資料夾", 404);
    let sourceUrl;
    try { sourceUrl = assertPublicImportUrl(body.url); } catch (error) { return bad(error.message, error.status || 400); }
    const requestedName = String(body.name || "").trim().slice(0, 160);
    const wantPdf = body.include_pdf !== false;

    let entryId = 0;
    try {
      // 先用一般連線；被擋（403／429／5xx）或連不上時，改用 Browser Run 以真實瀏覽器開網頁
      let fetched = null; let contentType = ""; let pageBytes = null; let renderedHtml = null; let usedBrowser = false;
      try {
        fetched = await fetchPublicImportUrl(directDownloadUrlForGoogleDrive(sourceUrl).toString(), {
          accept: "text/html,application/xhtml+xml,application/pdf;q=0.9,image/*;q=0.5,video/*;q=0.5,*/*;q=0.2",
        });
        const response = fetched.response;
        if (!response.ok) {
          const status = response.status;
          await response.body?.cancel?.().catch(() => {});
          const err = urlImportError(status === 401 || status === 403
            ? "來源網頁需要登入或拒絕存取；請改用 MyWiki Clip 擴充功能"
            : status === 404 ? "來源網址找不到內容（HTTP 404）" : `來源網站回應 HTTP ${status}`,
          status === 401 || status === 403 ? 422 : status === 404 ? 404 : 502);
          err.fallback = [401, 403, 429, 500, 502, 503, 504].includes(status);
          throw err;
        }
        contentType = String(response.headers.get("content-type") || "");
        pageBytes = await readUrlImportBytes(response);
      } catch (error) {
        if (!(error.fallback || error.status === 502 || error.status === 504)) throw error;
        if (!env.BROWSER?.quickAction) {
          throw urlImportError(`${error.message}（網站擋下自動下載，而且尚未啟用瀏覽器轉譯服務）`, error.status);
        }
        try { renderedHtml = await renderHtmlWithBrowser(env, sourceUrl.toString()); usedBrowser = true; }
        catch (renderError) { throw urlImportError(`${error.message}；改用瀏覽器轉譯也失敗：${renderError.message}`, renderError.status || 502); }
      }
      const finalUrlObj = fetched ? fetched.finalUrl : sourceUrl;
      const finalUrl = finalUrlObj.toString();
      const importedAt = now();
      const baseFields = { source: "url_full_import", source_url: finalUrl, original_url: sourceUrl.toString(), imported_at: importedAt, ...(renderedHtml !== null ? { rendered_by_browser: true } : {}) };
      const failures = [];
      const saved = { images: 0, videos: 0, pdf: false, files: 0, max_image_width: 0 };
      let totalBytes = 0;
      const createEntry = async (title, entryBody, fields) => {
        const created = await db.prepare(
          "INSERT INTO entries (folder_id, title, fields_json, body, body_format, created_at) VALUES (?, ?, ?, ?, 'html', ?)"
        ).bind(folderId, title, JSON.stringify(fields), sanitizeEntryHtml(entryBody), importedAt).run();
        return Number(created.meta.last_row_id);
      };

      // 網址本身就是 PDF／圖片／影片：直接存成一個檔案
      const directExt = pageBytes ? mediaExtension(contentType, finalUrl) : "";
      if (pageBytes && (isPdfBytes(pageBytes) || directExt)) {
        const isPdf = isPdfBytes(pageBytes);
        const kind = isPdf ? "file" : mediaKind(directExt);
        const name = requestedName || urlPathFilename(finalUrlObj) || finalUrlObj.hostname;
        const filename = isPdf ? importedPdfFilename(name) : `${name.replace(/\.[a-z0-9]{2,4}$/i, "") || "下載"}.${directExt}`;
        const mime = isPdf ? "application/pdf" : (MIME_FALLBACK[directExt] || contentType.split(";")[0]);
        entryId = await createEntry(filename.replace(/\.[a-z0-9]{2,4}$/i, ""), textToHtml(`來源：${sourceUrl.toString()}\n匯入時間：${importedAt}`), baseFields);
        const attachment = await storeClipAttachment(db, env.FILES, entryId, filename, mime, pageBytes, finalUrl, kind);
        await logHistory(db, entryId, folderId, "網址完整下載", `${filename}｜${finalUrl}`);
        return json({ ok: true, entry_id: entryId, title: filename, saved: { images: kind === "photo" ? 1 : 0, videos: kind === "video" ? 1 : 0, pdf: isPdf, files: 1 }, attachment, failures, embeds: [], skipped: { images: 0, videos: 0 } });
      }

      const isHtml = renderedHtml !== null || /(?:text\/html|application\/xhtml\+xml)/i.test(contentType)
        || /^\s*(?:<!doctype\s+html|<html\b)/i.test(new TextDecoder().decode(pageBytes.subarray(0, 2048)));
      if (!isHtml) throw urlImportError("這個網址不是網頁、PDF、圖片或影片，無法下載", 415);
      let html = renderedHtml ?? htmlCharsetDecode(pageBytes, contentType);
      let resources = extractPageResources(html, finalUrl);
      let text = extractPageText(html);
      // 一般連線抓到的是空殼（內容靠 JavaScript 才出現）：改用瀏覽器轉譯再解析一次
      if (!usedBrowser && env.BROWSER?.quickAction && !text.trim() && !resources.images.length && !resources.videos.length) {
        try {
          html = await renderHtmlWithBrowser(env, sourceUrl.toString());
          usedBrowser = true;
          resources = extractPageResources(html, finalUrl);
          text = extractPageText(html);
        } catch { /* 轉譯失敗就維持原本結果，下面會回報沒有內容 */ }
      }
      const title = requestedName || resources.title || finalUrlObj.hostname;
      entryId = await createEntry(title, textToHtml(`來源：${sourceUrl.toString()}\n匯入時間：${importedAt}\n（下載中…）`), baseFields);

      const seenHashes = new Set();
      const storeMedia = async (media, kind, counter) => {
        const hash = await contentHashForBytes(media.bytes);
        if (seenHashes.has(hash)) return false;
        seenHashes.add(hash);
        const filename = mediaFilename(kind, counter, media.ext, media.url);
        await storeClipAttachment(db, env.FILES, entryId, filename, media.mime, media.bytes, media.url, kind);
        if (kind === "photo") saved.max_image_width = Math.max(saved.max_image_width, imageWidth(media.bytes));
        totalBytes += media.bytes.byteLength;
        return true;
      };
      // 圖片：4 張一批同時抓，依網頁出現順序存檔
      let imageNo = 0;
      let extraFetches = 0;
      const upgraded = { count: 0 };
      for (let i = 0; i < resources.images.length; i += FULL_IMPORT_BATCH) {
        if (totalBytes >= FULL_IMPORT_MAX_TOTAL_BYTES) { failures.push({ url: "", reason: "已達總容量上限，後面的圖片沒有下載" }); break; }
        const batch = resources.images.slice(i, i + FULL_IMPORT_BATCH);
        const results = await Promise.allSettled(batch.map((item) => fetchFullImportMedia(item, "photo", finalUrl)));
        for (let j = 0; j < results.length; j++) {
          const r = results[j];
          let media = r.status === "fulfilled" ? r.value : null;
          // 同檔名的其他網址可能是高清版：也抓下來，留位元組較大的那張
          for (const alt of batch[j].alternates || []) {
            if (extraFetches >= 60) break;
            extraFetches++;
            try {
              const other = await fetchFullImportMedia({ url: alt }, "photo", finalUrl);
              if (!media || other.bytes.byteLength > media.bytes.byteLength) { media = other; upgraded.count++; }
            } catch { /* 這個替代網址抓不到就算了 */ }
          }
          if (!media) {
            if (!/太小/.test(r.reason?.message || "")) failures.push({ url: batch[j].url, reason: String(r.reason?.message || r.reason).slice(0, 80) });
            continue;
          }
          try { if (await storeMedia(media, "photo", imageNo + 1)) { imageNo++; saved.images++; } }
          catch (error) { failures.push({ url: batch[j].url, reason: `儲存失敗：${String(error.message).slice(0, 60)}` }); }
        }
      }
      // 影片：一支一支抓（檔案大，避免同時吃掉記憶體）
      let videoNo = 0;
      for (const item of resources.videos) {
        if (totalBytes >= FULL_IMPORT_MAX_TOTAL_BYTES) { failures.push({ url: item.url, reason: "已達總容量上限，沒有下載" }); continue; }
        try {
          const media = await fetchFullImportMedia(item, "video", finalUrl);
          if (await storeMedia(media, "video", videoNo + 1)) { videoNo++; saved.videos++; }
        } catch (error) { failures.push({ url: item.url, reason: String(error.message || error).slice(0, 80) }); }
      }
      // 網頁宣告的 PDF 原檔（專利、論文）：高清圖面與完整文字都在裡面，優先於「整頁 PDF」
      let sourcePdfs = 0;
      for (const item of resources.pdfs || []) {
        try {
          const f = await fetchPublicImportUrl(item.url, { accept: "application/pdf,*/*;q=0.2", referer: finalUrl, timeoutMs: 60000 });
          if (!f.response.ok) { await f.response.body?.cancel?.().catch(() => {}); throw new Error(`HTTP ${f.response.status}`); }
          const pdfBytes = await readUrlImportBytes(f.response);
          if (!isPdfBytes(pdfBytes)) throw new Error("不是有效的 PDF");
          const hash = await contentHashForBytes(pdfBytes);
          if (seenHashes.has(hash)) continue;
          seenHashes.add(hash);
          const pdfName = contentDispositionFilename(f.response.headers.get("content-disposition")) || urlPathFilename(f.finalUrl) || title;
          const storedPdf = await storeClipAttachment(db, env.FILES, entryId, importedPdfFilename(sourcePdfs ? `${pdfName}-${sourcePdfs + 1}` : pdfName), "application/pdf", pdfBytes, f.finalUrl.toString());
          if (!sourcePdfs) saved.source_pdf = { id: storedPdf.id, key: storedPdf.key, filename: storedPdf.filename };
          totalBytes += pdfBytes.byteLength; saved.files++; sourcePdfs++;
        } catch (error) {
          failures.push({ url: item.url, reason: `PDF 原檔下載失敗：${String(error.message || error).slice(0, 60)}` });
        }
      }
      // 整頁 PDF（保留版面）：盡力而為，失敗不影響其他內容
      if (wantPdf && !sourcePdfs && env.BROWSER?.quickAction) {
        try {
          const rendered = await env.BROWSER.quickAction("pdf", {
            url: finalUrl,
            gotoOptions: { waitUntil: "networkidle2", timeout: 30000 },
            pdfOptions: { format: "a4", printBackground: true, preferCSSPageSize: true, margin: { top: "12mm", right: "10mm", bottom: "12mm", left: "10mm" }, timeout: 30000 },
          });
          if (!rendered.ok) throw new Error(`HTTP ${rendered.status}`);
          const pdfBytes = await readUrlImportBytes(rendered, 30 * 1024 * 1024);
          if (!isPdfBytes(pdfBytes)) throw new Error("沒有回傳有效的 PDF");
          await storeClipAttachment(db, env.FILES, entryId, importedPdfFilename(title), "application/pdf", pdfBytes, finalUrl);
          saved.pdf = true;
        } catch (error) {
          failures.push({ url: "", reason: `整頁 PDF 失敗：${String(error.message || error).slice(0, 80)}` });
        }
      }

      if (!text.trim() && !saved.images && !saved.videos && !saved.pdf && !sourcePdfs) {
        await db.prepare("DELETE FROM attachments WHERE entry_id = ?").bind(entryId).run().catch(() => {});
        await db.prepare("DELETE FROM entries WHERE id = ?").bind(entryId).run().catch(() => {});
        throw urlImportError("沒有抓到任何內容：網頁可能需要登入，或內容要靠 JavaScript 才會出現。需要登入的網頁請改用 MyWiki Clip 擴充功能。", 422);
      }

      saved.upgraded = upgraded.count;
      const lines = [
        `來源：${sourceUrl.toString()}`,
        `匯入時間：${importedAt}`,
        `已下載：${saved.images} 張圖片、${saved.videos} 支影片${sourcePdfs ? `、${sourcePdfs} 份 PDF 原檔` : ""}${saved.pdf ? "、整頁 PDF" : ""}`,
      ];
      if (saved.images && saved.max_image_width && saved.max_image_width < 800) {
        lines.push(`圖片最大寬度只有 ${saved.max_image_width} 像素（網頁只提供小圖）${sourcePdfs ? "，可用 PDF 原檔的「圖面轉高清圖片」取得完整圖面" : ""}`);
      }
      if (resources.skipped.images || resources.skipped.videos) {
        lines.push(`超過數量上限沒有下載：圖片 ${resources.skipped.images} 張、影片 ${resources.skipped.videos} 支`);
      }
      if (resources.embeds.length) {
        lines.push("", "內嵌影片（YouTube、Vimeo、Facebook 等沒有公開檔案網址，無法下載，請用連結開啟）：", ...resources.embeds.map((e) => e.url));
      }
      if (failures.length) lines.push("", `沒有下載成功（${failures.length}）：`, ...failures.slice(0, 10).map((f) => `${f.reason}${f.url ? `：${f.url}` : ""}`));
      lines.push("", "──── 網頁文字 ────", "", text);
      const finalFields = { ...baseFields, image_count: saved.images, video_count: saved.videos, has_page_pdf: saved.pdf, source_pdf_count: sourcePdfs };
      await db.prepare("UPDATE entries SET body = ?, fields_json = ? WHERE id = ?")
        .bind(sanitizeEntryHtml(textToHtml(lines.join("\n"))), JSON.stringify(finalFields), entryId).run();
      await logHistory(db, entryId, folderId, "網址完整下載", `${title}｜圖片 ${saved.images}、影片 ${saved.videos}${saved.pdf ? "、PDF" : ""}｜${finalUrl}`);
      await triggerEmbedding(env, { kind: "entry", id: entryId, entryId, textContent: text, title });
      saved.source_pdfs = sourcePdfs;
      return json({ ok: true, entry_id: entryId, title, saved, failures: failures.slice(0, 10), embeds: resources.embeds, skipped: resources.skipped, destination: "folder" });
    } catch (error) {
      if (entryId && !error.status) {
        // 非預期錯誤：保留已存的部分內容，不要整筆丟掉
        return bad(`下載中斷：${error.message}（已存入的部分在資料夾裡，可到該筆紀錄查看）`, 502);
      }
      return bad(error.message || "網址匯入失敗", error.status || 502);
    }
  }
  if (path === "/import-url" && method === "POST") {
    if (!env.FILES) return bad("尚未設定 R2 檔案儲存", 501);
    const body = await request.json().catch(() => null);
    if (!body) return bad("網址匯入資料格式錯誤");
    const folderId = Number(body.folder_id);
    if (!Number.isSafeInteger(folderId) || folderId <= 0) return bad("請先進入要存放 PDF 的資料夾");
    const folder = await db.prepare("SELECT id, name FROM folders WHERE id = ? AND COALESCE(deleted_at, '') = ''")
      .bind(folderId).first();
    if (!folder) return bad("找不到指定資料夾", 404);

    let sourceUrl;
    try { sourceUrl = assertPublicImportUrl(body.url); } catch (error) { return bad(error.message, error.status || 400); }
    const requestedName = String(body.name || "").trim().slice(0, 160);
    // v232 pdf_only：「加入連結」時先用這支看網址是不是 PDF。是 PDF 就照常下載存檔；
    // 不是（網頁、需要登入、連不到）就回 { pdf: false }，前端改存成連結，不轉網頁 PDF。
    const pdfOnly = body.pdf_only === true;

    try {
      const downloadUrl = directDownloadUrlForGoogleDrive(sourceUrl);
      const fetched = await fetchPublicImportUrl(downloadUrl.toString());
      const response = fetched.response;
      if (pdfOnly) {
        const type = String(response.headers.get("content-type") || "").toLowerCase();
        const maybePdf = /pdf|octet-stream|binary/.test(type) || /\.pdf$/i.test(fetched.finalUrl.pathname);
        if (!response.ok || !maybePdf) {
          await response.body?.cancel?.().catch(() => {});
          return json({ ok: true, pdf: false });
        }
      }
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          throw urlImportError("來源網頁需要登入或拒絕存取；請改用 MyWiki Clip 擴充功能", 422);
        }
        if (response.status === 404) throw urlImportError("來源網址找不到內容（HTTP 404）", 404);
        throw urlImportError(`來源網站回應 HTTP ${response.status}`, 502);
      }

      let sourceBytes = await readUrlImportBytes(response);
      const contentType = String(response.headers.get("content-type") || "").toLowerCase();
      let pdfBytes;
      let format;
      let suggestedName;
      if (pdfOnly && !isPdfBytes(sourceBytes)) return json({ ok: true, pdf: false });
      if (isPdfBytes(sourceBytes)) {
        pdfBytes = sourceBytes;
        format = "pdf";
        suggestedName = contentDispositionFilename(response.headers.get("content-disposition"))
          || urlPathFilename(fetched.finalUrl)
          || fetched.finalUrl.hostname;
      } else {
        const sample = new TextDecoder().decode(sourceBytes.subarray(0, Math.min(sourceBytes.byteLength, 4096))).trimStart();
        const isHtml = /(?:text\/html|application\/xhtml\+xml)/.test(contentType)
          || /^<!doctype\s+html|^<html\b/i.test(sample);
        if (!isHtml) throw urlImportError("這個網址不是 PDF 或可轉換的公開網頁", 415);
        if (!env.BROWSER?.quickAction) throw urlImportError("尚未啟用公開網頁轉 PDF 服務", 501);
        const extractedTitle = htmlDocumentTitle(sourceBytes);
        // 最壞情況下來源 HTML 與輸出 PDF 都可能接近 50MB；先釋放 HTML 參照，
        // 避免兩份大檔同時佔住 Worker 的 128MB isolate 記憶體。
        sourceBytes = null;

        let rendered;
        try {
          rendered = await env.BROWSER.quickAction("pdf", {
            url: fetched.finalUrl.toString(),
            gotoOptions: { waitUntil: "networkidle2", timeout: 45000 },
            pdfOptions: {
              format: "a4",
              printBackground: true,
              preferCSSPageSize: true,
              margin: { top: "12mm", right: "10mm", bottom: "12mm", left: "10mm" },
              timeout: 45000,
            },
          });
        } catch (error) {
          const limited = /429|rate|quota|limit|頻率|額度/i.test(error.message || "");
          throw urlImportError(limited
            ? "公開網頁轉 PDF 的使用頻率或額度已達上限，請稍後再試"
            : `公開網頁轉 PDF 失敗：${error.message}`, limited ? 429 : 502);
        }
        if (!rendered.ok) {
          const detail = (await rendered.text().catch(() => "")).slice(0, 240);
          throw urlImportError(rendered.status === 429
            ? "公開網頁轉 PDF 的使用頻率或額度已達上限，請稍後再試"
            : `公開網頁轉 PDF 失敗${detail ? `：${detail}` : `（HTTP ${rendered.status}）`}`, rendered.status === 429 ? 429 : 502);
        }
        pdfBytes = await readUrlImportBytes(rendered);
        if (!isPdfBytes(pdfBytes)) throw urlImportError("網頁轉換服務沒有回傳有效的 PDF", 502);
        format = "webpage_pdf";
        suggestedName = extractedTitle || fetched.finalUrl.hostname;
      }

      const contentHash = await contentHashForBytes(pdfBytes);
      const duplicate = await db.prepare(
        `SELECT a.id AS attachment_id, e.id AS entry_id, a.filename
         FROM attachments a JOIN entries e ON e.id = a.entry_id
         WHERE e.folder_id = ? AND a.content_hash = ?
           AND COALESCE(e.deleted_at, '') = ''
         LIMIT 1`
      ).bind(folderId, contentHash).first();
      if (duplicate) {
        return json({ error: `相同的 PDF 已存在於目前資料夾：${duplicate.filename}`, duplicate }, 409);
      }

      const filename = importedPdfFilename(requestedName || suggestedName);
      const title = filename.replace(/\.pdf$/i, "");
      const importedAt = now();
      const finalUrl = fetched.finalUrl.toString();
      const fields = {
        source: "url_import",
        source_url: finalUrl,
        original_url: sourceUrl.toString(),
        import_format: format,
        imported_at: importedAt,
      };
      const entryBody = textToHtml([
        `來源：${sourceUrl.toString()}`,
        `匯入方式：${format === "pdf" ? "PDF 網址直接下載" : "公開網頁轉 PDF"}`,
        `匯入時間：${importedAt}`,
      ].join("\n"));
      const created = await db.prepare(
        "INSERT INTO entries (folder_id, title, fields_json, body, body_format, created_at) VALUES (?, ?, ?, ?, 'html', ?)"
      ).bind(folderId, title, JSON.stringify(fields), sanitizeEntryHtml(entryBody), importedAt).run();
      const entryId = created.meta.last_row_id;
      let attachment;
      try {
        attachment = await storeClipAttachment(db, env.FILES, entryId, filename, "application/pdf", pdfBytes, finalUrl);
      } catch (error) {
        await db.prepare("DELETE FROM entries WHERE id = ?").bind(entryId).run().catch(() => {});
        throw urlImportError(`PDF 儲存失敗：${error.message}`, 500);
      }
      await logHistory(db, entryId, folderId, "網址匯入", `${format === "pdf" ? "PDF 下載" : "網頁轉 PDF"}｜${finalUrl}`);
      await triggerEmbedding(env, {
        kind: "entry", id: entryId, entryId,
        textContent: `${title}\n${sourceUrl.toString()}`,
        title,
      });
      return json({
        ok: true,
        pdf: true,
        entry_id: entryId,
        attachment,
        format,
        filename,
        source_url: finalUrl,
        destination: "folder",
      });
    } catch (error) {
      return bad(error.message || "網址匯入失敗", error.status || 502);
    }
  }
  if (path === "/shares" && method === "POST") {
    const body = await request.json().catch(() => ({}));
    const entryId = Number(body.entry_id || 0);
    const attachmentId = body.attachment_id ? Number(body.attachment_id) : null;
    const expiresDays = Math.min(Math.max(Number(body.expires_days) || 7, 1), 30);
    const entry = await db.prepare("SELECT * FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(entryId).first();
    if (!entry) return bad("找不到要分享的資料", 404);
    const { results: allAttachments } = await db.prepare(
      "SELECT id, kind, filename, key, size, mime, created_at FROM attachments WHERE entry_id = ? AND source_pdf_id IS NULL ORDER BY id"
    ).bind(entryId).all();
    const attachments = attachmentId
      ? (allAttachments || []).filter((item) => Number(item.id) === attachmentId)
      : (allAttachments || []);
    if (attachmentId && !attachments.length) return bad("找不到要分享的附件", 404);
    const allowAttachments = body.allow_attachments !== false;
    const allowDownload = body.allow_download === true;
    const snapshot = {
      version: 1,
      entry: { id: entry.id, title: entry.title, body: canonicalEntryBody(entry), body_format: entry.body_format, created_at: entry.created_at, updated_at: entry.updated_at },
      attachments: allowAttachments ? attachments : [],
    };
    const token = randomShareToken();
    const tokenHash = await sha256Hex(token);
    const expiresAt = new Date(Date.now() + expiresDays * 86400000).toISOString();
    const createdAt = now();
    const result = await db.prepare(
      `INSERT INTO share_links (token_hash, entry_id, attachment_id, snapshot_json, expires_at, allow_attachments, allow_download, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(tokenHash, entryId, attachmentId, JSON.stringify(snapshot), expiresAt, allowAttachments ? 1 : 0, allowDownload ? 1 : 0, identity.email || "legacy-pin", createdAt).run();
    await logHistory(db, entryId, entry.folder_id, "建立分享", `到期：${expiresAt}；附件：${allowAttachments ? "是" : "否"}；下載：${allowDownload ? "是" : "否"}`);
    const origin = String(env.SHARE_ORIGIN || "https://share.gogoyankee.workers.dev").replace(/\/$/, "");
    return json({ id: result.meta.last_row_id, url: `${origin}/s/${token}`, expires_at: expiresAt, allow_download: allowDownload });
  }
  if (path === "/shares" && method === "GET") {
    const entryId = Number(url.searchParams.get("entry_id") || 0);
    const query = entryId
      ? db.prepare("SELECT id, entry_id, attachment_id, expires_at, revoked_at, allow_attachments, allow_download, created_by, created_at, access_count, last_accessed_at FROM share_links WHERE entry_id = ? ORDER BY id DESC").bind(entryId)
      : db.prepare("SELECT id, entry_id, attachment_id, expires_at, revoked_at, allow_attachments, allow_download, created_by, created_at, access_count, last_accessed_at FROM share_links ORDER BY id DESC LIMIT 100");
    const { results } = await query.all();
    return json({ shares: results || [] });
  }
  const shareRevokeMatch = path.match(/^\/shares\/(\d+)$/);
  if (shareRevokeMatch && method === "DELETE") {
    const id = Number(shareRevokeMatch[1]);
    const share = await db.prepare("SELECT entry_id FROM share_links WHERE id = ?").bind(id).first();
    if (!share) return bad("找不到分享連結", 404);
    await db.prepare("UPDATE share_links SET revoked_at = ? WHERE id = ?").bind(now(), id).run();
    await logHistory(db, share.entry_id, null, "撤銷分享", `分享編號 ${id}`);
    return json({ ok: true });
  }

  const entryMatch = path.match(/^\/entries\/(\d+)$/);
  if (entryMatch && method === "GET") {
    const id = Number(entryMatch[1]);
    const entry = await db.prepare("SELECT * FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(id).first();
    if (!entry) return bad("找不到紀錄", 404);
    const [{ results: atts }, { results: children }, aiNote] = await Promise.all([
      db.prepare("SELECT * FROM attachments WHERE entry_id = ? ORDER BY id").bind(id).all(),
      db.prepare(`SELECT e.*, (SELECT COUNT(*) FROM attachments a WHERE a.entry_id = e.id) AS att_count,
                  (SELECT COUNT(*) FROM entries c WHERE c.parent_entry_id = e.id AND COALESCE(c.deleted_at, '') = '') AS child_count
                  FROM entries e WHERE e.parent_entry_id = ? AND COALESCE(e.deleted_at, '') = '' ORDER BY e.id DESC`).bind(id).all(),
      aiNoteForEntry(db, id),
    ]);
    return json({ ...entry, body: canonicalEntryBody(entry), attachments: atts, children, ai_note: aiNote || null });
  }
  const entryAiNoteMatch = path.match(/^\/entries\/(\d+)\/ai-note$/);
  if (entryAiNoteMatch && method === "PUT") {
    const entryId = Number(entryAiNoteMatch[1]);
    const entry = await db.prepare("SELECT id, folder_id FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''")
      .bind(entryId).first();
    if (!entry) return bad("找不到紀錄", 404);
    const body = await request.json().catch(() => ({}));
    const markdown = String(body.markdown || "");
    if (markdown.length > 500000) return bad("AI 整理筆記超過 50 萬字元", 413);
    const source = String(body.source || "manual").slice(0, 80);
    const isAgent = source !== "manual";
    const existing = await aiNoteForEntry(db, entryId);
    if (isAgent && existing?.manually_edited && String(existing.markdown || "").trim() && !body.force) {
      return bad("人工修改過的整理筆記不可由 Agent 覆蓋", 409);
    }
    const context = await recordingSummaryContext(db, entryId);
    const requestedRevision = String(body.transcript_revision || "");
    // 逐字稿版本檢查只對錄音記事有意義：確保 Agent 摘要的是最新、完整的逐字稿。
    // 非錄音記事（v201 起每筆記事都有 AI 整理筆記）沒有逐字稿可比對，直接放行。
    if (isAgent && context.audio.length && (!context.complete || !requestedRevision || requestedRevision !== context.revision)) {
      return bad("逐字稿尚未完成或版本已改變，請重新取得待辦", 409);
    }
    const stamp = now();
    const status = isAgent ? (body.status === "failed" ? "failed" : "completed") : "manual";
    const manuallyEdited = isAgent ? 0 : 1;
    await db.prepare(
      `INSERT INTO entry_ai_notes
         (entry_id, markdown, source, model, transcript_revision, status, manually_edited,
          error, attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(entry_id) DO UPDATE SET
         markdown = excluded.markdown, source = excluded.source, model = excluded.model,
         transcript_revision = excluded.transcript_revision, status = excluded.status,
         manually_edited = excluded.manually_edited, error = excluded.error,
         attempts = entry_ai_notes.attempts + CASE WHEN excluded.source = 'manual' THEN 0 ELSE 1 END,
         updated_at = excluded.updated_at`
    ).bind(
      entryId, markdown, source, String(body.model || "").slice(0, 120),
      isAgent ? context.revision : (context.revision || requestedRevision), status, manuallyEdited,
      String(body.error || "").slice(0, 1000), isAgent ? 1 : 0, stamp, stamp
    ).run();
    const action = !isAgent ? "人工更新 AI 整理筆記" : context.audio.length ? "AI 整理逐字稿" : "AI 寫入整理筆記";
    await logHistory(db, entryId, entry.folder_id, action, source);
    return json({ ok: true, ai_note: await aiNoteForEntry(db, entryId) });
  }
  const entryAudioZipMatch = path.match(/^\/entries\/(\d+)\/audio\.zip$/);
  if (entryAudioZipMatch && method === "GET") {
    if (!env.FILES) return bad("尚未設定 R2 檔案儲存", 501);
    const entryId = Number(entryAudioZipMatch[1]);
    const entry = await db.prepare(
      `SELECT e.id, e.title FROM entries e LEFT JOIN folders f ON f.id = e.folder_id
       WHERE e.id = ? AND COALESCE(e.deleted_at, '') = '' AND (f.id IS NULL OR COALESCE(f.deleted_at, '') = '')`
    ).bind(entryId).first();
    if (!entry) return bad("找不到錄音紀錄", 404);
    const { results } = await db.prepare(
      `SELECT id, filename, key, size, created_at FROM attachments
       WHERE entry_id = ? AND kind = 'audio' AND source_pdf_id IS NULL
       ORDER BY COALESCE(offset_secs, 0), id`
    ).bind(entryId).all();
    const audio = results || [];
    if (!audio.length) return bad("這筆紀錄沒有錄音檔", 404);
    if (audio.length > 65535) return bad("錄音分段過多，無法建立 ZIP", 413);
    const heads = await Promise.all(audio.map((item) => env.FILES.head(item.key)));
    const missing = heads.findIndex((item) => !item);
    if (missing >= 0) return bad(`找不到錄音檔：${audio[missing].filename}`, 404);

    const filename = recordingZipFilename(entry.title);
    const stream = createAudioZipStream(audio, (item) => env.FILES.get(item.key));
    return new Response(stream, { headers: {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="recordings.zip"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    } });
  }
  // 一筆記事的操作履歷（history 表是 append-only 的稽核軌跡）。
  // 這張表從第一版就在寫，但一直沒有任何地方讀得到——等於白記。前台的
  // 「這筆資料的來歷」面板用它回答「誰在何時對這筆做了什麼」，對專利／
  // 法規場景要的證據鏈來說，這是最基本的一環。
  const entryHistoryMatch = path.match(/^\/entries\/(\d+)\/history$/);
  if (entryHistoryMatch && method === "GET") {
    const id = Number(entryHistoryMatch[1]);
    const entry = await db.prepare("SELECT id FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(id).first();
    if (!entry) return bad("找不到紀錄", 404);
    const limit = Math.min(Number(url.searchParams.get("limit") || 50) || 50, 200);
    const { results } = await db.prepare(
      "SELECT id, action, detail, folder_id, created_at FROM history WHERE entry_id = ? ORDER BY id DESC LIMIT ?"
    ).bind(id, limit).all();
    return json({ history: results });
  }
  if (entryMatch && method === "PUT") {
    const id = Number(entryMatch[1]);
    const body = await request.json().catch(() => ({}));
    const old = await db.prepare("SELECT * FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(id).first();
    if (!old) return bad("找不到紀錄", 404);
    let oldFields = {};
    try { oldFields = JSON.parse(old.fields_json || "{}"); } catch { /* 壞 JSON 當空 */ }
    const isWeeklyReport = oldFields._kind === "weekly_report";
    // 週報檔名同時是「一週一檔」的識別資訊，固定由系統管理；一般記事仍可自由改名。
    const title = isWeeklyReport ? old.title : (body.title !== undefined ? (body.title || "").trim() : old.title);
    // fields 用合併不用取代：前端只送「模板欄位」，取代會把沒顯示在表單上的鍵
    // 全部抹掉——包括同步機制的 _sid／_content_hash／litdb_id。那些鍵一被抹掉，
    // 每天的來源同步就認不得這筆記事，整批重複匯入。要清空某個欄位送空字串即可。
    let fields = old.fields_json;
    if (body.fields !== undefined && body.fields && typeof body.fields === "object") {
      fields = JSON.stringify(isWeeklyReport ? {
        ...oldFields,
        _kind: "weekly_report",
        "中長期規劃": WEEKLY_REPORT_FIXED_PLAN,
        "本週工作報告": String(body.fields["本週工作報告"] ?? oldFields["本週工作報告"] ?? "").trim(),
        "下週重要工作計畫": String(body.fields["下週重要工作計畫"] ?? oldFields["下週重要工作計畫"] ?? "").trim(),
      } : { ...oldFields, ...body.fields });
    }
    let folderId = body.folder_id !== undefined ? (body.folder_id ? Number(body.folder_id) : null) : old.folder_id;
    let parentEntryId = body.parent_entry_id !== undefined
      ? (body.parent_entry_id ? Number(body.parent_entry_id) : null)
      : old.parent_entry_id;
    // 明確指定 folder_id＝把整個資料包移到該資料夾頂層；不能偷偷沿用舊的外層紀錄。
    if (body.folder_id !== undefined && body.parent_entry_id === undefined) parentEntryId = null;
    const changingContainer = body.folder_id !== undefined || body.parent_entry_id !== undefined;
    if (changingContainer && parentEntryId) {
      if (parentEntryId === id) return bad("不能把紀錄移到自己裡面");
      const parent = await db.prepare("SELECT id, folder_id FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''")
        .bind(parentEntryId).first();
      if (!parent) return bad("找不到目標紀錄", 404);
      const subtree = await entrySubtreeIds(db, id, false);
      if (subtree.includes(parentEntryId)) return bad("不能把紀錄移到自己的子紀錄裡面");
      folderId = parent.folder_id;
    } else if (changingContainer) {
      parentEntryId = null;
      if (folderId) {
        const folder = await db.prepare("SELECT id FROM folders WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(folderId).first();
        if (!folder) return bad("找不到目標資料夾", 404);
      }
    }
    let bodyFormat = isWeeklyReport ? "text" : (old.body_format || "text");
    if (body.body_format !== undefined) {
      const requested = String(body.body_format || "text");
      if (requested === "html") {
        // 來源同步管理的記事（sync.js 用 fields_json._sid／litdb_id 認記事）永遠
        // 鎖在純文字：同步引擎靠 <!-- sync:start/end --> 這組純文字標記圈出管理區，
        // 换成富文字編輯器很容易在瀏覽器序列化時弄丟標記，下次同步會整段覆蓋掉
        // 使用者手動加的備註。前端本來就不會給這類記事顯示升級按鈕，這裡是後端
        // 的第二道防線，擋掉繞過前端直接打 API 的情況。
        let checkFields = {};
        try { checkFields = JSON.parse(fields || "{}"); } catch { /* 壞 JSON 當空 */ }
        if (checkFields._sid || checkFields.litdb_id) {
          return bad("這筆記事由外部來源同步管理，無法升級為富文字");
        }
      }
      bodyFormat = isWeeklyReport ? "text" : (requested === "html" ? "html" : "text");
    }
    let weeklyFields = null;
    if (isWeeklyReport) {
      try { weeklyFields = JSON.parse(fields || "{}"); } catch { weeklyFields = oldFields; }
    }
    const bodyRaw = isWeeklyReport
      ? weeklyReportText(weeklyFields)
      : body.body !== undefined ? (body.body || "").trim() : old.body;
    // 存進資料庫前統一過一次白名單式清理：Quill 正常操作不會產生危險標籤，
    // 但前端可以被繞過，資料庫裡不能留 <script> 之類的東西
    const bodyText = bodyFormat === "html" ? sanitizeEntryHtml(bodyRaw) : bodyRaw;
    const folderChanged = changingContainer && (folderId !== old.folder_id || parentEntryId !== old.parent_entry_id);
    // 這筆是（歷史上）AI 自動歸類的，使用者卻手動搬去別的資料夾——清掉 🤖
    // 標記，不然畫面上會留著指向舊資料夾的過時理由。
    const wasAutoFiled = folderChanged && old.auto_filed_at && old.auto_filed_at !== "failed";
    const autoFiledAt = wasAutoFiled ? "" : (old.auto_filed_at || "");
    const autoFiledReason = wasAutoFiled ? "" : (old.auto_filed_reason || "");
    await db.prepare(
      "UPDATE entries SET title = ?, body = ?, fields_json = ?, folder_id = ?, parent_entry_id = ?, body_format = ?, auto_filed_at = ?, auto_filed_reason = ?, updated_at = ? WHERE id = ?"
    ).bind(title, bodyText, fields, folderId, parentEntryId, bodyFormat, autoFiledAt, autoFiledReason, now(), id).run();
    if (body.title !== undefined || body.body !== undefined || body.body_format !== undefined) {
      await triggerEmbedding(env, {
        kind: "entry", id, entryId: id,
        textContent: bodyFormat === "html" ? htmlToPlainText(bodyText) : bodyText, title,
      });
    }
    if (changingContainer) {
      const subtree = (await entrySubtreeIds(db, id, false)).filter((entryId) => entryId !== id);
      for (let i = 0; i < subtree.length; i += 80) {
        const part = subtree.slice(i, i + 80);
        if (!part.length) continue;
        await db.prepare(`UPDATE entries SET folder_id = ?, updated_at = ? WHERE id IN (${part.map(() => "?").join(",")})`)
          .bind(folderId, now(), ...part).run();
      }
    }
    if (folderChanged) {
      await db.prepare(
        `UPDATE filing_suggestions SET status = 'overridden', reviewed_at = ?, updated_at = ?
         WHERE entry_id = ? AND status IN ('pending', 'auto_applied', 'baseline_auto_applied')`
      ).bind(now(), now(), id).run();
      await logHistory(db, id, folderId, "分類", title);
    } else {
      await logHistory(db, id, folderId, "更新紀錄", title);
    }
    return json({ ok: true });
  }
  if (entryMatch && method === "DELETE") {
    const id = Number(entryMatch[1]);
    const old = await db.prepare("SELECT * FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(id).first();
    if (!old) return bad("找不到紀錄", 404);
    const result = await moveEntryTreeToTrash(db, old, now());
    await logHistory(db, id, old.folder_id, "移到垃圾桶", `${old.title || "（未命名）"}；${result.entry_count} 筆紀錄資料包`);
    return json({ ok: true, trashed: true, ...result });
  }

  // ---- 合併：把來源記事併入目標記事（附件搬過去，來源記事之後刪除）----
  // 給拖放在觸控裝置上用不了的情況用（手機是這個 App 的主要使用場景）：
  // 例如錄音中誤按了獨立的「📷 拍照」而不是浮動列裡的相機鈕，拆成兩筆
  // 記事，事後用這支端點手動合併回去。
  const entryMergeMatch = path.match(/^\/entries\/(\d+)\/merge$/);
  if (entryMergeMatch && method === "POST") {
    const sourceId = Number(entryMergeMatch[1]);
    const body = await request.json().catch(() => ({}));
    const targetId = Number(body.target_id || 0);
    if (!targetId || targetId === sourceId) return bad("合併目標不正確");
    const [source, target] = await Promise.all([
      db.prepare("SELECT * FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(sourceId).first(),
      db.prepare("SELECT * FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(targetId).first(),
    ]);
    if (!source || !target) return bad("找不到來源或目標紀錄", 404);
    const sourceChildren = await db.prepare("SELECT COUNT(*) AS count FROM entries WHERE parent_entry_id = ? AND COALESCE(deleted_at, '') = ''")
      .bind(sourceId).first();
    if (Number(sourceChildren?.count || 0)) return bad("這筆紀錄包含子紀錄，不能使用破壞式合併；請改用移動");

    let sourceFields = {};
    let targetFields = {};
    try { sourceFields = JSON.parse(source.fields_json || "{}"); } catch { /* 壞 JSON 當空 */ }
    try { targetFields = JSON.parse(target.fields_json || "{}"); } catch { /* 壞 JSON 當空 */ }
    // 外部來源同步（sync.js）用 fields_json._sid／litdb_id 認記事；兩邊都有的話
    // 合併只會留一組鍵，下次同步就把「消失」的那筆當新資料重複匯入一份。
    if ((sourceFields._sid || sourceFields.litdb_id) && (targetFields._sid || targetFields.litdb_id)) {
      return bad("兩筆都是外部來源同步管理的記事，合併會弄亂同步追蹤，請改用刪除或調整來源設定");
    }

    // 附件逐筆搬（不是整批一次 UPDATE）：attachments 有 (entry_id, content_hash)
    // 的唯一索引，來源目標剛好有位元組完全相同的檔案時整批搬會直接撞索引失敗。
    // 撞到就當成重複檔，比照既有「移除重複附件」邏輯處理掉。
    const { results: sourceAtts } = await db.prepare("SELECT * FROM attachments WHERE entry_id = ?").bind(sourceId).all();
    let moved = 0;
    let duplicatesRemoved = 0;
    for (const att of sourceAtts || []) {
      try {
        await db.prepare("UPDATE attachments SET entry_id = ? WHERE id = ?").bind(targetId, att.id).run();
        moved++;
      } catch {
        const { results: pages } = await db.prepare("SELECT id, key FROM attachments WHERE source_pdf_id = ?").bind(att.id).all();
        if (env.FILES) {
          for (const page of pages || []) await env.FILES.delete(page.key).catch(() => {});
          await env.FILES.delete(att.key).catch(() => {});
        }
        await db.prepare("DELETE FROM attachments WHERE source_pdf_id = ?").bind(att.id).run();
        await db.prepare("DELETE FROM attachments WHERE id = ?").bind(att.id).run();
        duplicatesRemoved++;
      }
    }

    // relations 雙向重新指向目標，再清掉合併後產生的自我關聯
    await db.prepare("UPDATE relations SET from_entry_id = ? WHERE from_entry_id = ?").bind(targetId, sourceId).run();
    await db.prepare("UPDATE relations SET to_entry_id = ? WHERE to_entry_id = ?").bind(targetId, sourceId).run();
    await db.prepare("DELETE FROM relations WHERE from_entry_id = to_entry_id").run();

    // body 接起來，留下來源標題當分隔線；fields 合併不取代（目標優先），
    // 跟上面 PUT 紀錄的既有規則一致。合併後維持「目標」既有的 body_format——
    // 若目標是富文字、來源是純文字（或反過來），先把來源那段轉成跟目標
    // 一致的格式再接，不然會把沒轉義的純文字塞進 HTML、或把 HTML 標籤原樣
    // 當純文字疊進 textarea。
    const targetIsHtml = target.body_format === "html";
    const sourceBodyText = targetIsHtml
      ? (source.body_format === "html" ? (source.body || "").trim() : textToHtml((source.body || "").trim()))
      : (source.body_format === "html" ? htmlToPlainText(source.body) : (source.body || "").trim());
    const targetBodyText = (target.body || "").trim();
    const sourceTitleMark = source.title
      ? (targetIsHtml ? textToHtml(`【併入：${source.title}】`) : `【併入：${source.title}】`)
      : "";
    const sourcePart = [sourceTitleMark, sourceBodyText].filter(Boolean).join(targetIsHtml ? "" : "\n");
    const mergedBody = [targetBodyText, sourcePart].filter(Boolean).join(targetIsHtml ? "" : "\n\n");
    const mergedFields = JSON.stringify({ ...sourceFields, ...targetFields });
    await db.prepare("UPDATE entries SET body = ?, fields_json = ?, updated_at = ? WHERE id = ?")
      .bind(mergedBody, mergedFields, now(), targetId).run();
    // 來源記事內容已併入目標：移到垃圾桶而不是硬刪（不可完全刪除）。上面已擋掉有子紀錄的情況。
    await moveEntryTreeToTrash(db, source, now());
    await logHistory(db, targetId, target.folder_id, "合併紀錄",
      `${source.title || "（未命名）"} → ${target.title || "（未命名）"}；移動 ${moved} 個附件${duplicatesRemoved ? `，略過 ${duplicatesRemoved} 個重複檔` : ""}`);
    return json({ ok: true, moved, duplicates_removed: duplicatesRemoved, target_id: targetId });
  }

  // 錄音／錄影中「記一句」：在資料庫端直接把一行接到 body 後面。
  // 刻意不做「讀出 body → 前端串接 → 整段寫回」——採集中連續記好幾句時，
  // 那種做法只要有一次請求交錯就會把前一句蓋掉。這裡用一句 SQL 完成附加，
  // 不管幾句同時進來都不會互相蓋掉。
  const noteMatch = path.match(/^\/entries\/(\d+)\/notes$/);
  if (noteMatch && method === "POST") {
    const entryId = Number(noteMatch[1]);
    const body = await request.json().catch(() => ({}));
    const line = String(body.line || "").trim();
    if (!line) return bad("line 為必填");
    const old = await db.prepare("SELECT id, folder_id, body_format FROM entries WHERE id = ?").bind(entryId).first();
    if (!old) return bad("找不到紀錄", 404);
    // 富文字記事（body_format='html'）不能把純文字原樣串進 body——那樣會在
    // HTML 片段外插入沒有標籤包住的裸文字。先包成 <p> 轉義過的段落，再走跟
    // 純文字一樣的原子附加 SQL，不影響「連續多句不互相蓋掉」這個既有保證。
    const appended = old.body_format === "html"
      ? sanitizeEntryHtml(`<p>${line.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</p>`)
      : line;
    const updatedAt = now();
    const result = await db.prepare(
      "UPDATE entries SET body = CASE WHEN body IS NULL OR body = '' THEN ? ELSE body || char(10) || ? END, updated_at = ? WHERE id = ?"
    ).bind(appended, appended, updatedAt, entryId).run();
    if (!result.meta.changes) return bad("找不到紀錄", 404);
    await logHistory(db, entryId, old.folder_id ?? null, "記一句", line);
    return json({ ok: true });
  }

  // ---- relations（記事與記事的關聯：實驗引用標準、專利對照廠商產品……不限類型）----
  // ---- v250 MyLab／藥品櫃 ----
  // 只有使用者本人能改（AI 經 MCP 只能讀）；刪除是軟刪除，修改都留紀錄。
  if (path.startsWith("/lab/")) {
    const labWrite = method !== "GET";
    if (labWrite && isMcpCaller(url)) return bad("只有使用者本人可以修改 MyLab", 403);
    const warnRow = await db.prepare("SELECT value FROM settings WHERE key = 'lab.warn_days'").first();
    const warnDays = Math.min(730, Math.max(1, Number(warnRow?.value) || DEFAULT_WARN_DAYS));
    const statusOpts = { today: taipeiToday(), warnDays };
    const withStatus = (r) => ({ ...r, status: reagentStatus(r, statusOpts), coa: r.coa_key ? { filename: r.coa_filename, size: r.coa_size } : null, coa_key: undefined });
    const logChange = (reagentId, action, changes = {}, note = "") => db.prepare(
      "INSERT INTO lab_reagent_log (reagent_id, action, changes_json, note, created_at) VALUES (?, ?, ?, ?, ?)"
    ).bind(reagentId, action, JSON.stringify(changes), String(note || "").slice(0, 500), now()).run();
    const activeReagent = (id) => db.prepare("SELECT * FROM lab_reagents WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(id).first();

    if (path === "/lab/reagents" && method === "GET") {
      const { results = [] } = await db.prepare("SELECT * FROM lab_reagents WHERE COALESCE(deleted_at, '') = '' ORDER BY code, id").all();
      return json({ reagents: results.map(withStatus), summary: labSummary(results, statusOpts), warn_days: warnDays, today: statusOpts.today });
    }
    if (path === "/lab/reagents" && method === "POST") {
      const body = await request.json().catch(() => ({}));
      const { values, errors } = cleanLabInput(body);
      if (errors.length) return bad(errors.join("；"));
      const { results: codes = [] } = await db.prepare("SELECT code FROM lab_reagents WHERE COALESCE(deleted_at, '') = ''").all();
      if (!values.code) values.code = nextReagentCode(codes.map((c) => c.code));
      if (codes.some((c) => String(c.code).toLowerCase() === values.code.toLowerCase())) return bad(`編號 ${values.code} 已經存在`, 409);
      if (!values.name_zh && !values.name_en) return bad("中文或英文名稱至少要填一個");
      if (!values.unit) values.unit = "g";
      const keys = Object.keys(values);
      const r = await db.prepare(
        `INSERT INTO lab_reagents (${keys.join(", ")}, created_at, updated_at) VALUES (${keys.map(() => "?").join(", ")}, ?, ?)`
      ).bind(...keys.map((k) => values[k]), now(), now()).run();
      const id = Number(r.meta.last_row_id);
      await logChange(id, "create", values, body.log_note);
      return json({ ok: true, reagent: withStatus(await activeReagent(id)) });
    }
    const reagentMatch = path.match(/^\/lab\/reagents\/(\d+)$/);
    if (reagentMatch && method === "PUT") {
      const id = Number(reagentMatch[1]);
      const old = await activeReagent(id);
      if (!old) return bad("找不到這項藥品", 404);
      const body = await request.json().catch(() => ({}));
      const { values, errors } = cleanLabInput(body);
      if (errors.length) return bad(errors.join("；"));
      if ("code" in values) {
        if (!values.code) return bad("編號不可空白");
        const clash = await db.prepare("SELECT id FROM lab_reagents WHERE lower(code) = lower(?) AND id != ? AND COALESCE(deleted_at, '') = ''").bind(values.code, id).first();
        if (clash) return bad(`編號 ${values.code} 已經存在`, 409);
      }
      const changes = diffReagent(old, values);
      if (!Object.keys(changes).length) return json({ ok: true, unchanged: true, reagent: withStatus(old) });
      const keys = Object.keys(changes);
      await db.prepare(`UPDATE lab_reagents SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`)
        .bind(...keys.map((k) => values[k]), now(), id).run();
      const inventoryOnly = keys.every((k) => ["remaining_qty", "location", "opened_date"].includes(k));
      await logChange(id, inventoryOnly ? "inventory" : "update", changes, body.log_note);
      return json({ ok: true, reagent: withStatus(await activeReagent(id)) });
    }
    if (reagentMatch && method === "DELETE") {
      const id = Number(reagentMatch[1]);
      const old = await activeReagent(id);
      if (!old) return bad("找不到這項藥品", 404);
      await db.prepare("UPDATE lab_reagents SET deleted_at = ?, updated_at = ? WHERE id = ?").bind(now(), now(), id).run();
      await logChange(id, "delete", {}, `${old.code} ${old.name_zh || old.name_en || ""}`);
      return json({ ok: true });
    }
    const logMatch = path.match(/^\/lab\/reagents\/(\d+)\/log$/);
    if (logMatch && method === "GET") {
      const { results = [] } = await db.prepare("SELECT * FROM lab_reagent_log WHERE reagent_id = ? ORDER BY id DESC LIMIT 100").bind(Number(logMatch[1])).all();
      return json({ log: results.map((l) => ({ ...l, changes: JSON.parse(l.changes_json || "{}") })) });
    }
    const coaMatch = path.match(/^\/lab\/reagents\/(\d+)\/coa$/);
    if (coaMatch && method === "POST") {
      if (!env.FILES) return bad("尚未設定 R2 檔案儲存", 501);
      const id = Number(coaMatch[1]);
      const old = await activeReagent(id);
      if (!old) return bad("找不到這項藥品", 404);
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (!bytes.byteLength) return bad("沒有收到檔案");
      if (bytes.byteLength > 25 * 1024 * 1024) return bad("COA 檔案超過 25MB", 413);
      const filename = decodeURIComponent(request.headers.get("x-filename") || "COA.pdf").replace(/[\\/\u0000-\u001f]+/g, "_").slice(0, 200);
      const mime = (request.headers.get("content-type") || "application/octet-stream").split(";")[0];
      const key = `lab/coa/${id}-${Date.now()}-${filename.replace(/[^\w.\-一-鿿]+/g, "_")}`;
      await env.FILES.put(key, bytes, { httpMetadata: { contentType: mime } });
      await db.prepare("UPDATE lab_reagents SET coa_key = ?, coa_filename = ?, coa_mime = ?, coa_size = ?, updated_at = ? WHERE id = ?")
        .bind(key, filename, mime, bytes.byteLength, now(), id).run();
      if (old.coa_key) await env.FILES.delete(old.coa_key).catch(() => {});
      await logChange(id, "coa", { coa: [old.coa_filename || null, filename] });
      return json({ ok: true, reagent: withStatus(await activeReagent(id)) });
    }
    if (coaMatch && method === "GET") {
      if (!env.FILES) return bad("尚未設定 R2 檔案儲存", 501);
      const r = await activeReagent(Number(coaMatch[1]));
      if (!r?.coa_key) return bad("這項藥品還沒有 COA", 404);
      const obj = await env.FILES.get(r.coa_key);
      if (!obj) return bad("找不到 COA 檔案", 404);
      return new Response(obj.body, { headers: {
        "content-type": r.coa_mime || "application/octet-stream",
        "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(r.coa_filename || "COA.pdf")}`,
        "cache-control": "private, max-age=300",
      } });
    }
    // ---- v257 儀器設備：清冊與校正期限（讀取 AI 也可以，修改只有本人）----
    if (path.startsWith("/lab/instruments")) {
      const calRow = await db.prepare("SELECT value FROM settings WHERE key = 'lab.inst_warn_days'").first();
      const calWarn = Math.min(365, Math.max(1, Number(calRow?.value) || DEFAULT_CAL_WARN_DAYS));
      const instOpts = { today: taipeiToday(), warnDays: calWarn };
      const withInst = (r) => ({ ...r, status: instrumentStatus(r, instOpts), cert: r.cert_key ? { filename: r.cert_filename, size: r.cert_size } : null, cert_key: undefined });
      const logInst = (id, action, changes = {}, note = "") => db.prepare(
        "INSERT INTO lab_instrument_log (instrument_id, action, changes_json, note, created_at) VALUES (?, ?, ?, ?, ?)"
      ).bind(id, action, JSON.stringify(changes), String(note || "").slice(0, 500), now()).run();
      const activeInst = (id) => db.prepare("SELECT * FROM lab_instruments WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(id).first();

      if (path === "/lab/instruments" && method === "GET") {
        const { results = [] } = await db.prepare("SELECT * FROM lab_instruments WHERE COALESCE(deleted_at, '') = '' ORDER BY code, id").all();
        return json({ instruments: results.map(withInst), summary: instrumentSummary(results, instOpts), warn_days: calWarn, today: instOpts.today });
      }
      if (path === "/lab/instruments/settings" && method === "PUT") {
        const body = await request.json().catch(() => ({}));
        const days = Math.round(Number(body.warn_days));
        if (!Number.isFinite(days) || days < 1 || days > 365) return bad("提醒天數要在 1～365 之間");
        await db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('lab.inst_warn_days', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
          .bind(String(days), now()).run();
        return json({ ok: true, warn_days: days });
      }
      if (path === "/lab/instruments" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const { values, errors } = cleanInstrumentInput(body);
        if (errors.length) return bad(errors.join("；"));
        const { results: codes = [] } = await db.prepare("SELECT code FROM lab_instruments WHERE COALESCE(deleted_at, '') = ''").all();
        if (!values.code) values.code = nextInstrumentCode(codes.map((c) => c.code));
        if (codes.some((c) => String(c.code).toLowerCase() === values.code.toLowerCase())) return bad(`編號 ${values.code} 已經存在`, 409);
        if (!values.name_zh && !values.name_en) return bad("中文或英文名稱至少要填一個");
        if (!("use_status" in values)) values.use_status = "使用中";
        if (!("calibration_required" in values)) values.calibration_required = 1;
        const keys = Object.keys(values);
        const r = await db.prepare(
          `INSERT INTO lab_instruments (${keys.join(", ")}, created_at, updated_at) VALUES (${keys.map(() => "?").join(", ")}, ?, ?)`
        ).bind(...keys.map((k) => values[k]), now(), now()).run();
        const id = Number(r.meta.last_row_id);
        await logInst(id, "create", values, body.log_note);
        return json({ ok: true, instrument: withInst(await activeInst(id)) });
      }
      const instMatch = path.match(/^\/lab\/instruments\/(\d+)$/);
      if (instMatch && method === "PUT") {
        const id = Number(instMatch[1]);
        const old = await activeInst(id);
        if (!old) return bad("找不到這台儀器", 404);
        const body = await request.json().catch(() => ({}));
        const { values, errors } = cleanInstrumentInput(body);
        if (errors.length) return bad(errors.join("；"));
        if ("code" in values) {
          if (!values.code) return bad("編號不可空白");
          const clash = await db.prepare("SELECT id FROM lab_instruments WHERE lower(code) = lower(?) AND id != ? AND COALESCE(deleted_at, '') = ''").bind(values.code, id).first();
          if (clash) return bad(`編號 ${values.code} 已經存在`, 409);
        }
        const changes = diffInstrument(old, values);
        if (!Object.keys(changes).length) return json({ ok: true, unchanged: true, instrument: withInst(old) });
        const keys = Object.keys(changes);
        await db.prepare(`UPDATE lab_instruments SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`)
          .bind(...keys.map((k) => values[k]), now(), id).run();
        const calibrationOnly = keys.every((k) => ["last_calibrated_date", "next_calibration_date", "calibration_vendor"].includes(k));
        await logInst(id, calibrationOnly ? "calibration" : "update", changes, body.log_note);
        return json({ ok: true, instrument: withInst(await activeInst(id)) });
      }
      if (instMatch && method === "DELETE") {
        const id = Number(instMatch[1]);
        const old = await activeInst(id);
        if (!old) return bad("找不到這台儀器", 404);
        await db.prepare("UPDATE lab_instruments SET deleted_at = ?, updated_at = ? WHERE id = ?").bind(now(), now(), id).run();
        await logInst(id, "delete", {}, `${old.code} ${old.name_zh || old.name_en || ""}`);
        return json({ ok: true });
      }
      const instLogMatch = path.match(/^\/lab\/instruments\/(\d+)\/log$/);
      if (instLogMatch && method === "GET") {
        const { results = [] } = await db.prepare("SELECT * FROM lab_instrument_log WHERE instrument_id = ? ORDER BY id DESC LIMIT 100").bind(Number(instLogMatch[1])).all();
        return json({ log: results.map((l) => ({ ...l, changes: JSON.parse(l.changes_json || "{}") })) });
      }
      const certMatch = path.match(/^\/lab\/instruments\/(\d+)\/cert$/);
      if (certMatch && method === "POST") {
        if (!env.FILES) return bad("尚未設定 R2 檔案儲存", 501);
        const id = Number(certMatch[1]);
        const old = await activeInst(id);
        if (!old) return bad("找不到這台儀器", 404);
        const bytes = new Uint8Array(await request.arrayBuffer());
        if (!bytes.byteLength) return bad("沒有收到檔案");
        if (bytes.byteLength > 25 * 1024 * 1024) return bad("檔案超過 25MB", 413);
        const filename = decodeURIComponent(request.headers.get("x-filename") || "校正證書.pdf").replace(/[\\/\u0000-\u001f]+/g, "_").slice(0, 200);
        const mime = (request.headers.get("content-type") || "application/octet-stream").split(";")[0];
        const key = `lab/inst/${id}-${Date.now()}-${filename.replace(/[^\w.\-一-鿿]+/g, "_")}`;
        await env.FILES.put(key, bytes, { httpMetadata: { contentType: mime } });
        await db.prepare("UPDATE lab_instruments SET cert_key = ?, cert_filename = ?, cert_mime = ?, cert_size = ?, updated_at = ? WHERE id = ?")
          .bind(key, filename, mime, bytes.byteLength, now(), id).run();
        if (old.cert_key) await env.FILES.delete(old.cert_key).catch(() => {});
        await logInst(id, "cert", { cert: [old.cert_filename || null, filename] });
        return json({ ok: true, instrument: withInst(await activeInst(id)) });
      }
      if (certMatch && method === "GET") {
        if (!env.FILES) return bad("尚未設定 R2 檔案儲存", 501);
        const r = await activeInst(Number(certMatch[1]));
        if (!r?.cert_key) return bad("這台儀器還沒有校正證書", 404);
        const obj = await env.FILES.get(r.cert_key);
        if (!obj) return bad("找不到檔案", 404);
        return new Response(obj.body, { headers: {
          "content-type": r.cert_mime || "application/octet-stream",
          "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(r.cert_filename || "校正證書.pdf")}`,
          "cache-control": "private, max-age=300",
        } });
      }
      return bad("找不到這個儀器設備功能", 404);
    }

    if (path === "/lab/settings" && method === "PUT") {
      const body = await request.json().catch(() => ({}));
      const days = Math.round(Number(body.warn_days));
      if (!Number.isFinite(days) || days < 1 || days > 730) return bad("提醒天數要在 1～730 之間");
      await db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('lab.warn_days', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
        .bind(String(days), now()).run();
      return json({ ok: true, warn_days: days });
    }
    return bad("找不到這個 MyLab 功能", 404);
  }

  // ---- v248 關聯圖：以一筆記事（或附件所屬記事）為中心，找相關記事與原因 ----
  if (path === "/graph" && method === "GET") {
    const type = url.searchParams.get("type") || "entry";
    let centerId = Number(url.searchParams.get("id") || 0);
    if (type === "attachment") {
      const att = await activeAttachment(db, centerId);
      if (!att) return bad("找不到附件", 404);
      centerId = Number(att.entry_id);
    }
    const center = await db.prepare("SELECT * FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(centerId).first();
    if (!center) return bad("找不到紀錄", 404);
    const minScore = Math.min(0.95, Math.max(0.3, Number(url.searchParams.get("min") || 0.6)));
    const maxSimilar = Math.min(30, Math.max(3, Number(url.searchParams.get("limit") || 15)));
    const edges = [];
    const nodeIds = new Set([centerId]);
    const notes = [];

    // 1) 正式關聯（雙向）
    const { results: rels = [] } = await db.prepare(
      `SELECT r.id, r.from_entry_id, r.to_entry_id, r.relation_type FROM relations r
        JOIN entries ef ON ef.id = r.from_entry_id AND COALESCE(ef.deleted_at, '') = ''
        JOIN entries et ON et.id = r.to_entry_id AND COALESCE(et.deleted_at, '') = ''
       WHERE r.from_entry_id = ? OR r.to_entry_id = ?`
    ).bind(centerId, centerId).all();
    for (const r of rels) {
      nodeIds.add(Number(r.from_entry_id)); nodeIds.add(Number(r.to_entry_id));
      edges.push({ source: r.from_entry_id, target: r.to_entry_id, kind: "relation", label: r.relation_type, relation_id: r.id });
    }

    // 2) 語意相似：用這筆記事（與它前幾個附件）已存的向量查鄰居；還沒向量化就現場算一次
    const { results: centerAtts = [] } = await db.prepare(
      "SELECT id, filename, ocr_text, transcript FROM attachments WHERE entry_id = ? AND source_pdf_id IS NULL ORDER BY id LIMIT 6"
    ).bind(centerId).all();
    const centerText = [center.title, htmlToPlainText(center.body || ""), ...centerAtts.map((a) => `${a.filename}\n${String(a.ocr_text || a.transcript || "").slice(0, 20000)}`)].join("\n");
    let similarCount = 0;
    if (env.VECTOR_INDEX) {
      try {
        const ids = [`entry-${centerId}`, ...centerAtts.slice(0, 3).map((a) => `att-${a.id}-0`)];
        let vectors = (await env.VECTOR_INDEX.getByIds(ids).catch(() => [])) || [];
        vectors = vectors.filter((v) => Array.isArray(v?.values) && v.values.length);
        if (!vectors.length && env.AI) {
          const embedded = await budgetedAi(env).run("@cf/baai/bge-m3", { text: centerText.slice(0, 3000) });
          if (embedded?.data?.[0]) vectors = [{ values: embedded.data[0] }];
          notes.push("這筆還沒建立語意向量，相似度是現場計算的");
        }
        const best = new Map();
        for (const v of vectors) {
          const res = await env.VECTOR_INDEX.query(v.values, { topK: 40, returnMetadata: true });
          for (const m of res?.matches || []) {
            const eid = Number(m?.metadata?.entryId || 0);
            if (!eid || eid === centerId) continue;
            if (m.score > (best.get(eid) || 0)) best.set(eid, m.score);
          }
        }
        const ranked = [...best.entries()].filter(([, score]) => score >= minScore).sort((a, b) => b[1] - a[1]).slice(0, maxSimilar);
        if (ranked.length) {
          const alive = new Set((await db.prepare(
            `SELECT id FROM entries WHERE id IN (${ranked.map(() => "?").join(",")}) AND COALESCE(deleted_at, '') = ''`
          ).bind(...ranked.map(([eid]) => eid)).all()).results.map((r) => Number(r.id)));
          for (const [eid, score] of ranked) {
            if (!alive.has(eid)) continue;
            nodeIds.add(eid); similarCount++;
            edges.push({ source: centerId, target: eid, kind: "similar", label: `相似 ${Math.round(score * 100)}%`, score: Math.round(score * 1000) / 1000 });
          }
        }
      } catch (err) {
        notes.push(`語意相似查詢失敗：${err.message}`);
      }
    } else {
      notes.push("尚未設定語意向量索引，只顯示正式關聯與共同編號");
    }

    // 3) 共同編號（專利號、標準號）
    const identifiers = extractIdentifiers(centerText, 6);
    for (const ident of identifiers) {
      const forms = identifierLikeForms(ident);
      const likeSql = forms.map(() => "(e.title LIKE ? OR e.body LIKE ? OR a.filename LIKE ? OR a.ocr_text LIKE ?)").join(" OR ");
      const params = forms.flatMap((f) => Array(4).fill(`%${f}%`));
      const { results: hits = [] } = await db.prepare(
        `SELECT DISTINCT e.id FROM entries e LEFT JOIN attachments a ON a.entry_id = e.id
          WHERE COALESCE(e.deleted_at, '') = '' AND e.id != ? AND (${likeSql}) LIMIT 6`
      ).bind(centerId, ...params).all();
      for (const h of hits) {
        nodeIds.add(Number(h.id));
        edges.push({ source: centerId, target: h.id, kind: "identifier", label: ident });
      }
    }

    // 4) 周邊節點彼此之間的正式關聯（讓圖看得出群聚）
    const others = [...nodeIds].filter((x) => x !== centerId);
    if (others.length > 1) {
      const ph = others.map(() => "?").join(",");
      const { results: inner = [] } = await db.prepare(
        `SELECT id, from_entry_id, to_entry_id, relation_type FROM relations WHERE from_entry_id IN (${ph}) AND to_entry_id IN (${ph})`
      ).bind(...others, ...others).all();
      for (const r of inner) edges.push({ source: r.from_entry_id, target: r.to_entry_id, kind: "relation", label: r.relation_type, relation_id: r.id });
    }

    // 節點資訊
    const all = [...nodeIds];
    const { results: rows = [] } = await db.prepare(
      `SELECT e.id, e.title, e.folder_id, e.created_at, e.embedding_status, e.fields_json,
              (SELECT COUNT(*) FROM attachments a WHERE a.entry_id = e.id AND a.source_pdf_id IS NULL) AS att_count,
              (SELECT a.kind FROM attachments a WHERE a.entry_id = e.id AND a.source_pdf_id IS NULL ORDER BY a.id LIMIT 1) AS first_kind,
              (SELECT a.filename FROM attachments a WHERE a.entry_id = e.id AND a.source_pdf_id IS NULL ORDER BY a.id LIMIT 1) AS first_file
         FROM entries e WHERE e.id IN (${all.map(() => "?").join(",")})`
    ).bind(...all).all();
    const nodes = await Promise.all(rows.map(async (r) => {
      let fields = {};
      try { fields = JSON.parse(r.fields_json || "{}"); } catch { fields = {}; }
      const path = r.folder_id ? await folderPathNames(db, r.folder_id) : [];
      const root = r.folder_id ? await db.prepare(
        `WITH RECURSIVE up(id, parent_id, category) AS (SELECT id, parent_id, category FROM folders WHERE id = ?
           UNION ALL SELECT f.id, f.parent_id, f.category FROM folders f JOIN up ON f.id = up.parent_id)
         SELECT category FROM up WHERE parent_id IS NULL LIMIT 1`
      ).bind(r.folder_id).first() : null;
      return {
        id: Number(r.id), title: r.title || r.first_file || "（未命名）", folder_id: r.folder_id, path: path.join(" ／ "),
        category: root?.category || "misc", created_at: r.created_at, att_count: Number(r.att_count || 0),
        kind: fields.link_url ? "link" : r.first_kind || (Number(r.att_count) ? "file" : "note"),
        embedded: r.embedding_status === "done", center: Number(r.id) === centerId,
      };
    }));
    const pending = await db.prepare(
      `SELECT (SELECT COUNT(*) FROM entries WHERE COALESCE(deleted_at, '') = '' AND COALESCE(embedding_status, 'pending') = 'pending') AS entries,
              (SELECT COUNT(*) FROM entries WHERE COALESCE(deleted_at, '') = '') AS total`
    ).first();
    return json({
      center: centerId, nodes, edges: mergeEdges(edges), identifiers, notes,
      stats: { similar: similarCount, relations: rels.length, min_score: minScore, pending_embeddings: Number(pending?.entries || 0), total_entries: Number(pending?.total || 0) },
    });
  }

  // ---- v249 關聯圖 AI 綜整：把圖上多筆資料一起交給 AI 做橫向整理（可附問題）----
  // estimate_only＝只回「會讀幾筆、約用多少額度」，使用者確認後才真的呼叫 AI。結果先回給前端看，
  // 使用者按「存成記事」才寫入（/graph/synthesize/save）。
  if (path === "/graph/synthesize" && method === "POST") {
    if (isMcpCaller(url)) return bad("只有使用者本人可以使用 AI 綜整", 403);
    const body = await request.json().catch(() => ({}));
    const centerId = Number(body.center || 0);
    const ids = [...new Set([centerId, ...(Array.isArray(body.ids) ? body.ids : [])].map(Number).filter((x) => Number.isSafeInteger(x) && x > 0))].slice(0, SYNTHESIS_MAX_DOCS);
    if (!centerId) return bad("需指定中心記事");
    const docs = [];
    for (const id of ids) {
      const e = await db.prepare("SELECT id, title, body, folder_id, created_at FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(id).first();
      if (!e) continue;
      const { results: atts = [] } = await db.prepare(
        "SELECT filename, ocr_text, transcript FROM attachments WHERE entry_id = ? AND source_pdf_id IS NULL ORDER BY id LIMIT 4"
      ).bind(id).all();
      const text = [htmlToPlainText(e.body || ""), ...atts.map((a) => `【附件】${a.filename}\n${a.ocr_text || a.transcript || ""}`)].filter((t) => t.trim()).join("\n\n");
      docs.push({ id: Number(e.id), title: e.title || atts[0]?.filename || "（未命名）", path: e.folder_id ? (await folderPathNames(db, e.folder_id)).join(" ／ ") : "", created_at: e.created_at, text });
    }
    if (docs.length < 2) return bad("至少要有兩筆資料才能做橫向綜整", 400);
    const fitted = fitDocuments(docs);
    const estimate = estimateUsage(fitted.chars);
    const summaryDocs = fitted.docs.map((d) => ({ id: d.id, title: d.title, truncated: d.truncated, claims: d.claims }));
    if (body.estimate_only) return json({ ok: true, estimate, docs: summaryDocs, truncated: fitted.truncated });
    if (!env.AI) return bad("尚未啟用 Workers AI", 501);
    try { await enforceAiSoftBudget(env); }
    catch (err) { return bad(err.message, err.code === "AI_BUDGET_REACHED" ? 429 : 503); }
    try {
      const result = await budgetedAi(env).run(SYNTHESIS_MODEL, {
        messages: synthesisMessages({ docs: fitted.docs, centerId, question: body.question }),
        max_tokens: 3000, temperature: 0.2, ...NO_THINKING,
      });
      const raw = aiText(result);
      if (!raw.trim()) return bad("AI 沒有回傳內容，請再試一次", 502);
      const norm = normalizeCitations(raw, fitted.docs.map((d) => d.id));
      return json({
        ok: true, markdown: norm.markdown, html: markdownToHtml(norm.markdown, { citeLinks: true }),
        cited: norm.cited, invalid_citations: norm.invalid, docs: summaryDocs, truncated: fitted.truncated, estimate, model: SYNTHESIS_MODEL,
      });
    } catch (err) {
      return bad(`AI 綜整失敗：${err.message}`, 502);
    }
  }
  if (path === "/graph/synthesize/save" && method === "POST") {
    if (isMcpCaller(url)) return bad("只有使用者本人可以儲存 AI 綜整", 403);
    const body = await request.json().catch(() => ({}));
    const centerId = Number(body.center || 0);
    const markdown = String(body.markdown || "").trim().slice(0, 30000);
    if (!centerId || !markdown) return bad("缺少中心記事或內容");
    const center = await db.prepare("SELECT id, title, folder_id FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(centerId).first();
    if (!center) return bad("找不到中心記事", 404);
    const sourceIds = [];
    for (const id of [...new Set((Array.isArray(body.ids) ? body.ids : []).map(Number))].slice(0, SYNTHESIS_MAX_DOCS)) {
      if (!Number.isSafeInteger(id) || id < 1) continue;
      if (await db.prepare("SELECT id FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(id).first()) sourceIds.push(id);
    }
    if (!sourceIds.includes(centerId)) sourceIds.unshift(centerId);
    const question = String(body.question || "").trim().slice(0, 300);
    const title = `【AI彙整】關聯綜整：${question || center.title || "未命名"}`.slice(0, 120);
    const folderId = center.folder_id || (await ensureStagingFolder(db, now())).id;
    const footer = `\n\n---\nAI 綜整（${SYNTHESIS_MODEL}），依關聯圖上 ${sourceIds.length} 筆資料產生；引用前請回原文確認。\n來源：${sourceIds.map((x) => `[#${x}]`).join(" ")}`;
    const html = sanitizeEntryHtml(markdownToHtml(markdown + footer));
    const fields = { _kind: "graph_synthesis", center_id: centerId, source_ids: sourceIds, question, generated_at: now(), model: SYNTHESIS_MODEL };
    const created = await db.prepare(
      "INSERT INTO entries (folder_id, title, fields_json, body, body_format, created_at) VALUES (?, ?, ?, ?, 'html', ?)"
    ).bind(folderId, title, JSON.stringify(fields), html, now()).run();
    const newId = Number(created.meta.last_row_id);
    for (const sid of sourceIds) {
      await db.prepare("INSERT INTO relations (from_entry_id, to_entry_id, relation_type, note, created_at) VALUES (?, ?, 'AI彙整來源', '關聯圖綜整', ?)")
        .bind(newId, sid, now()).run();
    }
    await logHistory(db, newId, folderId, "AI 關聯綜整", `${title}｜來源 ${sourceIds.length} 筆`);
    await triggerEmbedding(env, { kind: "entry", id: newId, entryId: newId, textContent: markdown, title });
    return json({ ok: true, id: newId, title, folder_id: folderId, sources: sourceIds.length });
  }

  if (path === "/relations" && method === "GET") {
    const entryId = Number(url.searchParams.get("entry_id") || 0);
    if (!entryId) return bad("需指定 entry_id");
    // 雙向都要查：這筆記事可能是關聯的起點，也可能是別人關聯過來的終點
    const { results } = await db.prepare(
      `SELECT r.*, e.title AS other_title, e.folder_id AS other_folder_id,
              f.name AS other_folder_name, f.type AS other_folder_type,
              (r.from_entry_id = ?) AS is_from
       FROM relations r
       JOIN entries e ON e.id = (CASE WHEN r.from_entry_id = ? THEN r.to_entry_id ELSE r.from_entry_id END)
       LEFT JOIN folders f ON f.id = e.folder_id
       WHERE (r.from_entry_id = ? OR r.to_entry_id = ?)
         AND COALESCE(e.deleted_at, '') = '' AND (f.id IS NULL OR COALESCE(f.deleted_at, '') = '')
       ORDER BY r.id DESC`
    ).bind(entryId, entryId, entryId, entryId).all();
    return json(results);
  }
  if (path === "/relations" && method === "POST") {
    const body = await request.json().catch(() => ({}));
    const fromId = Number(body.from_entry_id || 0);
    const toId = Number(body.to_entry_id || 0);
    const relationType = (body.relation_type || "").trim();
    if (!fromId || !toId) return bad("需指定 from_entry_id 與 to_entry_id");
    if (fromId === toId) return bad("不能關聯到自己");
    if (!relationType) return bad("relation_type 為必填");
    const [from, to] = await Promise.all([
      db.prepare("SELECT id FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(fromId).first(),
      db.prepare("SELECT id FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(toId).first(),
    ]);
    if (!from || !to) return bad("找不到其中一筆記事", 404);
    const r = await db.prepare(
      "INSERT INTO relations (from_entry_id, to_entry_id, relation_type, note, created_at) VALUES (?, ?, ?, ?, ?)"
    ).bind(fromId, toId, relationType, (body.note || "").trim(), now()).run();
    await logHistory(db, fromId, null, "新增關聯", `${relationType} → entry ${toId}`);
    return json({ id: r.meta.last_row_id, ok: true });
  }
  const relationMatch = path.match(/^\/relations\/(\d+)$/);
  if (relationMatch && method === "DELETE") {
    const id = Number(relationMatch[1]);
    const old = await db.prepare("SELECT * FROM relations WHERE id = ?").bind(id).first();
    if (!old) return bad("找不到關聯", 404);
    await db.prepare("DELETE FROM relations WHERE id = ?").bind(id).run();
    await logHistory(db, old.from_entry_id, null, "刪除關聯", `${old.relation_type} → entry ${old.to_entry_id}`);
    return json({ ok: true });
  }

  // ---- 一次性匯入：把 Medtec 展商主檔＋團隊拜訪紀錄搬進來，變成「廠商」類型的記事 ----
  // 展商主檔（exhibitors.json）走 MEDTEC Service Binding；團隊狀態／拜訪紀錄／附件擷取文字
  // 直接讀 DB_MEDTEC（唯讀共綁，同一顆 D1，做法跟 mcp/src/worker.js 一樣）。
  // 冪等：用 fields_json 裡的 medtec_exhibitor_id 判斷這家展商是否已經匯入過，
  // 重複呼叫不會產生重複記事（但也不會覆寫匯入後使用者自己編輯過的內容）。
  // 支援 limit/offset 分頁——585 家一次處理容易跑太久，分批呼叫、看回傳的 next_offset 繼續。
  if (path === "/admin/import-exhibitors" && method === "POST") {
    if (!env.MEDTEC) return bad("尚未設定 MEDTEC Service Binding（見 fieldlog/wrangler.jsonc）", 501);
    if (!env.DB_MEDTEC) return bad("尚未設定 DB_MEDTEC D1 binding（見 fieldlog/wrangler.jsonc）", 501);
    const limit = Math.min(Number(url.searchParams.get("limit") || 50) || 50, 200);
    const offset = Math.max(Number(url.searchParams.get("offset") || 0) || 0, 0);

    const exRes = await env.MEDTEC.fetch("https://medtec.internal/data/exhibitors.json");
    if (!exRes.ok) return bad(`讀取 Medtec 展商資料失敗（HTTP ${exRes.status}）`, 502);
    const exData = await exRes.json();
    const allExhibitors = exData.exhibitors || [];
    const categoryNames = new Map((exData.categories || []).map((c) => [c.id, c.name_zh || c.name_en || c.id]));
    const batch = allExhibitors.slice(offset, offset + limit);
    if (!batch.length) {
      return json({ ok: true, processed: 0, imported: 0, skipped: 0, total: allExhibitors.length, next_offset: null });
    }

    let rootFolder = await db.prepare(
      "SELECT id FROM folders WHERE type = '廠商' AND parent_id IS NULL AND name = ?"
    ).bind("廠商（Medtec 2026）").first();
    const rootFolderId = rootFolder
      ? rootFolder.id
      : (await db.prepare("INSERT INTO folders (name, type, parent_id, created_at) VALUES (?, ?, ?, ?)")
          .bind("廠商（Medtec 2026）", "廠商", null, now()).run()).meta.last_row_id;
    const categoryFolderIds = new Map(); // 分類名稱 -> 資料夾 id（懶建立，用到才建）
    async function categoryFolderId(catId) {
      const name = categoryNames.get(catId) || "未分類";
      if (categoryFolderIds.has(name)) return categoryFolderIds.get(name);
      const existing = await db.prepare(
        "SELECT id FROM folders WHERE type = '廠商' AND parent_id = ? AND name = ?"
      ).bind(rootFolderId, name).first();
      if (existing) { categoryFolderIds.set(name, existing.id); return existing.id; }
      const r = await db.prepare("INSERT INTO folders (name, type, parent_id, created_at) VALUES (?, ?, ?, ?)")
        .bind(name, "廠商", rootFolderId, now()).run();
      categoryFolderIds.set(name, r.meta.last_row_id);
      return r.meta.last_row_id;
    }

    let imported = 0, skipped = 0;
    for (const ex of batch) {
      const already = await db.prepare(
        "SELECT id FROM entries WHERE json_extract(fields_json, '$.medtec_exhibitor_id') = ?"
      ).bind(ex.id).first();
      if (already) { skipped++; continue; }
      const folderId = await categoryFolderId(ex.category);
      const [state, notesRes, attsRes] = await Promise.all([
        env.DB_MEDTEC.prepare("SELECT * FROM exhibitor_state WHERE exhibitor_id = ?").bind(ex.id).first(),
        env.DB_MEDTEC.prepare("SELECT * FROM notes WHERE exhibitor_id = ? AND deleted = 0 ORDER BY created_at").bind(ex.id).all(),
        env.DB_MEDTEC.prepare("SELECT * FROM attachments WHERE exhibitor_id = ? ORDER BY id").bind(ex.id).all(),
      ]);
      const bodyParts = [];
      if (ex.description) bodyParts.push(String(ex.description).trim());
      if (state) {
        const deptTags = JSON.parse(state.dept_tags || "[]").join("、");
        const goalTags = JSON.parse(state.goal_tags || "[]").join("、");
        const stateLine = [
          state.status ? `拜訪狀態：${state.status}` : "",
          state.assignee ? `負責人：${state.assignee}` : "",
          deptTags ? `部門標籤：${deptTags}` : "",
          goalTags ? `目標標籤：${goalTags}` : "",
          state.post_class ? `分類後評估：${state.post_class}` : "",
        ].filter(Boolean).join("｜");
        if (stateLine) bodyParts.push(`## 匯入時的團隊狀態\n${stateLine}`);
      }
      const notes = notesRes.results || [];
      if (notes.length) {
        bodyParts.push(`## 拜訪紀錄（匯入自 Medtec 系統，共 ${notes.length} 則）`);
        for (const n of notes) bodyParts.push(`- ${n.created_at}｜${n.author}｜${n.type}：${n.content}`);
      }
      const atts = attsRes.results || [];
      if (atts.length) {
        bodyParts.push(`## 附件擷取內容（匯入自 Medtec 系統，原始檔案仍留在 Medtec；共 ${atts.length} 個）`);
        for (const a of atts) {
          const text = stripPdfMetadata(a.ocr_text || "") || (a.transcript || "");
          bodyParts.push(`- ${a.filename}${text ? `：${text.slice(0, 3000)}${text.length > 3000 ? "…（已截斷，原始檔案在 Medtec 系統）" : ""}` : "（尚無擷取內容）"}`);
        }
      }
      const fields = {
        "攤位／位置": ex.booth_no || "",
        "國家": ex.country || "",
        "產品": (ex.products || []).join("、"),
        "聯絡窗口": "",
        "評估結果": "",
        medtec_exhibitor_id: ex.id,
      };
      const r = await db.prepare(
        "INSERT INTO entries (folder_id, title, fields_json, body, created_at) VALUES (?, ?, ?, ?, ?)"
      ).bind(folderId, ex.name_zh || ex.name_en || ex.id, JSON.stringify(fields), bodyParts.join("\n\n"), now()).run();
      await logHistory(db, r.meta.last_row_id, folderId, "匯入廠商", `來自 Medtec：${ex.name_zh || ex.id}`);
      imported++;
    }
    const nextOffset = offset + batch.length < allExhibitors.length ? offset + batch.length : null;
    return json({ ok: true, processed: batch.length, imported, skipped, total: allExhibitors.length, next_offset: nextOffset });
  }

  // ---- 外部來源同步（sources 表驅動；手動觸發端點，cron 每天也會自動跑）----
  // 前身是一次性的 /admin/import-litdb（來源寫死三個 litdb 收藏、欄位白名單、
  // 只 INSERT 不 UPDATE）。現在來源清單在 sources 表、body 用通用渲染器展開
  // 任何欄位都可搜尋、content hash 判斷該不該更新，引擎在 lib/sync.js。
  // 舊路徑留作別名，之前教過的 curl 指令照樣能用。
  if ((path === "/admin/sync-sources" || path === "/admin/import-litdb") && method === "POST") {
    const only = (url.searchParams.get("source") || "").trim() || null;
    const outcome = await syncSources(db, { only });
    return json(outcome, outcome.ok ? 200 : 502);
  }

  // B 模式平常由每日 cron 執行；保留後臺端點給部署後驗證或需要立刻補跑時使用，
  // 前臺不放手動按鈕。dailyLimit 在引擎內仍有 100 筆硬上限，避免一次誤掃全庫。
  if (path === "/admin/run-hybrid-filing" && method === "POST") {
    if (!env.AI) return bad("Workers AI 未配置", 501);
    try { await enforceAiSoftBudget(env); }
    catch (err) { return bad(err.message, err.code === "AI_BUDGET_REACHED" ? 429 : 503); }
    const dailyLimit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || 25) || 25));
    const outcome = await runHybridAutofile(env, {
      timestamp: now,
      dailyLimit,
      runAi: (model, input) => budgetedAi(env).run(model, input),
      logHistory,
    });
    return json({ ok: true, ...outcome });
  }

  // 既有正式資料的母體整理是「明確下令才跑」的一次性工作，不掛每日 cron。
  // 每筆只評估一次；高信心才搬，原資料夾記在 filing_suggestions，可逐筆復原。
  if (path === "/admin/review-existing-filing" && method === "POST") {
    if (!env.AI) return bad("Workers AI 未配置", 501);
    try { await enforceAiSoftBudget(env); }
    catch (err) { return bad(err.message, err.code === "AI_BUDGET_REACHED" ? 429 : 503); }
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || 25) || 25));
    const outcome = await runBaselineFilingReview(env, {
      timestamp: now,
      limit,
      runAi: (model, input) => budgetedAi(env).run(model, input),
      logHistory,
    });
    return json({ ok: true, scope: "existing_filing_once", ...outcome });
  }

  // 一次性的資料夾分類重整（2026-08-08）手動觸發端點，跟 /admin/sync-sources
  // 同一個道理：本來掛在 scheduled()，每天台灣時間 02:00 才會自動套用一次，
  // 不想等的話用這支立刻跑。函式自己有標記機制，跑第二次也是安全的無事發生。
  if (path === "/admin/reorg-folders-20260808" && method === "POST") {
    await applyFolderReorg20260808(db, now());
    return json({ ok: true });
  }

  // 一次性補跑：語意搜尋上線前就已經存在、但從沒排入向量化的舊記事／附件
  // 一起補上（embedding_status 還是預設的 'pending'）。上線後跑一次即可，
  // 之後新資料靠寫入點各自的 triggerEmbedding() 呼叫，不需要重跑這支。
  //
  // 分批是必要的，不是保守起見：2026-08-16 第一次補跑一口氣排了 298 筆
  // （附件每份最多再切 20 段），把當天的免費 Neurons 額度吃掉，害正在進行的
  // 錄音即時轉錄被安全門檻擋下來停掉。向量化是背景的加值功能，不該跟現場
  // 錄音搶額度——預設一次只跑 limit 筆，剩下的下次再打這支繼續。
  if (path === "/admin/backfill-embeddings" && method === "POST") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 40, 1), 200);
    let queued = 0;
    const { results: entries } = await db.prepare(
      `SELECT id, title, body, body_format FROM entries
       WHERE COALESCE(deleted_at, '') = '' AND COALESCE(embedding_status, 'pending') = 'pending'
       ORDER BY id LIMIT ?`
    ).bind(limit).all();
    for (const e of entries) {
      const text = e.body_format === "html" ? htmlToPlainText(e.body || "") : (e.body || "");
      if (!text.trim() && !(e.title || "").trim()) continue;
      await triggerEmbedding(env, { kind: "entry", id: e.id, entryId: e.id, textContent: text, title: e.title });
      queued++;
    }
    const attBudget = Math.max(0, limit - entries.length);
    const { results: atts } = attBudget ? await db.prepare(
      `SELECT a.id, a.entry_id, a.transcript, a.ocr_text FROM attachments a
       JOIN entries e ON e.id = a.entry_id
       WHERE COALESCE(e.deleted_at, '') = '' AND COALESCE(a.embedding_status, 'pending') = 'pending'
         AND (COALESCE(a.transcript, '') != '' OR COALESCE(a.ocr_text, '') != '')
       ORDER BY a.id LIMIT ?`
    ).bind(attBudget).all() : { results: [] };
    for (const a of atts) {
      const text = a.transcript || stripPdfMetadata(a.ocr_text || "");
      await triggerEmbedding(env, { kind: "attachment", id: a.id, entryId: a.entry_id, textContent: text });
      queued++;
    }
    // 還有沒有剩的一併回報，呼叫端才知道要不要再打一次——不然「跑完了」跟
    // 「這批跑完但還有 200 筆沒動」在回應上看起來一模一樣。
    const { total: remaining } = await db.prepare(
      `SELECT (SELECT COUNT(*) FROM entries
                WHERE COALESCE(deleted_at, '') = '' AND COALESCE(embedding_status, 'pending') = 'pending')
             + (SELECT COUNT(*) FROM attachments a JOIN entries e ON e.id = a.entry_id
                WHERE COALESCE(e.deleted_at, '') = '' AND COALESCE(a.embedding_status, 'pending') = 'pending'
                  AND (COALESCE(a.transcript, '') != '' OR COALESCE(a.ocr_text, '') != '')) AS total`
    ).first();
    return json({ ok: true, queued, entries: entries.length, attachments: atts.length, remaining: Number(remaining || 0) - queued });
  }

  // ---- 外部來源管理（新增一個知識庫＝往 sources 表加一列，不用改程式碼）----
  // key 建立後不可改：它是同步進來的每筆記事的內部識別碼前綴（_sid = key:id），
  // 改了會讓既有記事全部變成孤兒、下次同步整批重複匯入。
  if (path === "/sources" && method === "GET") {
    const { results } = await db.prepare("SELECT * FROM sources ORDER BY id").all();
    return json({ sources: results });
  }
  if (path === "/sources" && method === "POST") {
    const body = await request.json().catch(() => ({}));
    const key = (body.key || "").trim();
    const label = (body.label || "").trim();
    const sourceUrl = (body.url || "").trim();
    if (!key || !label || !sourceUrl) return bad("key、label、url 為必填");
    if (!/^[a-z0-9_-]+$/i.test(key)) return bad("key 只能用英數、底線、連字號（會當作資料的內部識別碼前綴）");
    const clash = await db.prepare("SELECT id FROM sources WHERE key = ?").bind(key).first();
    if (clash) return bad(`來源「${key}」已經存在`, 409);
    const r = await db.prepare(
      `INSERT INTO sources (key, label, url, items_path, id_field, title_field, folder_parent, folder_type, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      key, label, sourceUrl,
      String(body.items_path || "papers").trim(), String(body.id_field || "id").trim(), String(body.title_field || "title").trim(),
      String(body.folder_parent || "").trim(), String(body.folder_type || "文獻庫").trim(),
      body.enabled === false || body.enabled === 0 ? 0 : 1, now()
    ).run();
    return json({ id: r.meta.last_row_id, ok: true });
  }
  const sourceMatch = path.match(/^\/sources\/(\d+)$/);
  if (sourceMatch && method === "PUT") {
    const id = Number(sourceMatch[1]);
    const old = await db.prepare("SELECT * FROM sources WHERE id = ?").bind(id).first();
    if (!old) return bad("找不到來源", 404);
    const body = await request.json().catch(() => ({}));
    const next = {
      label: body.label !== undefined ? String(body.label).trim() : old.label,
      url: body.url !== undefined ? String(body.url).trim() : old.url,
      items_path: body.items_path !== undefined ? String(body.items_path).trim() : old.items_path,
      id_field: body.id_field !== undefined ? String(body.id_field).trim() : old.id_field,
      title_field: body.title_field !== undefined ? String(body.title_field).trim() : old.title_field,
      folder_parent: body.folder_parent !== undefined ? String(body.folder_parent).trim() : old.folder_parent,
      folder_type: body.folder_type !== undefined ? String(body.folder_type).trim() : old.folder_type,
      enabled: body.enabled !== undefined ? (body.enabled ? 1 : 0) : old.enabled,
    };
    if (!next.label || !next.url) return bad("label 與 url 不可空白");
    await db.prepare(
      "UPDATE sources SET label = ?, url = ?, items_path = ?, id_field = ?, title_field = ?, folder_parent = ?, folder_type = ?, enabled = ? WHERE id = ?"
    ).bind(next.label, next.url, next.items_path, next.id_field, next.title_field, next.folder_parent, next.folder_type, next.enabled, id).run();
    return json({ ok: true });
  }
  if (sourceMatch && method === "DELETE") {
    const old = await db.prepare("SELECT id, key FROM sources WHERE id = ?").bind(Number(sourceMatch[1])).first();
    if (!old) return bad("找不到來源", 404);
    await db.prepare("DELETE FROM sources WHERE id = ?").bind(old.id).run();
    return json({ ok: true, note: `來源「${old.key}」已移除；已同步進來的記事保留不動` });
  }

  // ---- 附件上傳（R2）----
  if (path === "/upload" && method === "POST") {
    if (!env.FILES) return bad("尚未設定 R2 檔案儲存（見 fieldlog/README.md）", 501);
    const entryId = Number(request.headers.get("x-entry-id") || 0);
    if (!entryId) return bad("缺 x-entry-id");
    const filename = decodeURIComponent(request.headers.get("x-filename") || "file").trim();
    const mime = request.headers.get("content-type") || "application/octet-stream";
    const offsetRaw = request.headers.get("x-offset-secs");
    const offsetSecs = offsetRaw !== null && offsetRaw !== "" ? Number(offsetRaw) : null;
    const kind = mime.startsWith("image/") ? "photo" : mime.startsWith("audio/") ? "audio" : "file";
    const body = await request.arrayBuffer();
    if (!body.byteLength) return bad("空檔案");
    if (body.byteLength > 50 * 1024 * 1024) return bad("檔案過大（上限 50MB）");
    const digest = await crypto.subtle.digest("SHA-256", body);
    const contentHash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const sourcePdfRaw = request.headers.get("x-source-pdf-id");
    const sourcePdfId = sourcePdfRaw !== null && sourcePdfRaw !== "" ? Number(sourcePdfRaw) : null;
    // 節錄版偵測用：只在頂層檔案（不是深度處理拆出來的頁面圖）記來源網址
    const sourceUrlRaw = request.headers.get("x-source-url");
    const sourceUrl = !sourcePdfId && sourceUrlRaw ? decodeURIComponent(sourceUrlRaw).trim().slice(0, 500) : "";
    const entry = await db.prepare(
      `SELECT e.folder_id FROM entries e LEFT JOIN folders f ON f.id = e.folder_id
       WHERE e.id = ? AND COALESCE(e.deleted_at, '') = '' AND (f.id IS NULL OR COALESCE(f.deleted_at, '') = '')`
    ).bind(entryId).first();
    if (!entry) return bad("找不到附件所屬記事", 404);
    // 新檔直接比 SHA-256；舊檔尚無 hash 時，只針對同檔名同大小者讀 R2 補算一次，
    // 避免誤判不同內容。一般附件在同一資料夾內去重；PDF 拆頁仍只在同一記事內比對。
    // 錄音是一次事件的原始資料，即使兩段都是靜音、位元完全相同，也不能跨
    // 記事去重，否則新記事會留下空殼、附件卻仍掛在舊記事。錄音只在同一資料包
    // 內去重（防止補傳重試重複建立）；一般文件才維持資料夾層級去重。
    const candidateQuery = sourcePdfId || kind === "audio"
      ? db.prepare(
        `SELECT id, key, filename, size, content_hash FROM attachments
         WHERE entry_id = ? AND (content_hash = ? OR (COALESCE(content_hash, '') = '' AND filename = ? AND size = ?))`
      ).bind(entryId, contentHash, filename, body.byteLength)
      : db.prepare(
        `SELECT a.id, a.key, a.filename, a.size, a.content_hash
         FROM attachments a JOIN entries e ON e.id = a.entry_id
         WHERE a.source_pdf_id IS NULL AND COALESCE(e.deleted_at, '') = '' AND e.folder_id IS ?
           AND (a.content_hash = ? OR (COALESCE(a.content_hash, '') = '' AND a.filename = ? AND a.size = ?))`
      ).bind(entry.folder_id ?? null, contentHash, filename, body.byteLength);
    const { results: candidates } = await candidateQuery.all();
    for (const old of candidates || []) {
      let oldHash = old.content_hash || "";
      if (!oldHash) {
        const oldObj = await env.FILES.get(old.key);
        if (oldObj) {
          const oldDigest = await crypto.subtle.digest("SHA-256", await oldObj.arrayBuffer());
          oldHash = [...new Uint8Array(oldDigest)].map((b) => b.toString(16).padStart(2, "0")).join("");
          await db.prepare("UPDATE attachments SET content_hash = ? WHERE id = ?").bind(oldHash, old.id).run().catch(() => {});
        }
      }
      if (oldHash === contentHash) {
        return json({ ok: true, duplicate: true, id: old.id, error: "相同檔案已存在，已略過上傳" }, 409);
      }
    }
    const key = `${entryId}/${Date.now()}-${filename.replace(/[^\w.\-一-鿿]+/g, "_")}`;
    await env.FILES.put(key, body, { httpMetadata: { contentType: mime } });
    // Tier 2 深度處理：PDF 逐頁 render 成圖片上傳時，帶回來源 PDF 的 id 與頁碼
    const pageNoRaw = request.headers.get("x-page-no");
    const pageNo = pageNoRaw !== null && pageNoRaw !== "" ? Number(pageNoRaw) : null;
    const durationRaw = request.headers.get("x-duration-secs");
    const durationSecs = durationRaw !== null && durationRaw !== "" ? Math.max(0, Math.round(Number(durationRaw))) : null;
    const r = await db.prepare(
      "INSERT INTO attachments (entry_id, kind, filename, original_filename, key, size, mime, offset_secs, source_pdf_id, page_no, duration_secs, content_hash, source_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(entryId, kind, filename, filename, key, body.byteLength, mime, offsetSecs, sourcePdfId, pageNo, durationSecs, contentHash, sourceUrl, now()).run();
    const attachmentId = r.meta.last_row_id;
    if (!sourcePdfId) {
      await autoRenameAttachment(db, {
        id: attachmentId, entry_id: entryId, filename, original_filename: filename,
        kind, mime, created_at: now(),
      }, "");
    }
    await logHistory(db, entryId, null, "上傳附件", `${filename}（${(body.byteLength / 1024 / 1024).toFixed(1)}MB）`);
    // 錄音進行中補拍的照片立即回到同一份 Word 時間軸。若使用者已經手動改過
    // 文件，composeRecordingDocument 會以 hash 判斷並保留人工版本。
    const document = kind === "photo" ? await composeRecordingDocument(env, db, entryId) : null;
    return json({ id: attachmentId, key, ok: true, document });
  }
  const fileMatch = path.match(/^\/file\/(.+)$/);
  if (fileMatch && method === "GET") {
    if (!env.FILES) return bad("尚未設定 R2 檔案儲存", 501);
    const key = decodeURIComponent(fileMatch[1]);
    const activeFile = await db.prepare(
      `SELECT a.id, a.mime, a.filename FROM attachments a JOIN entries e ON e.id = a.entry_id LEFT JOIN folders f ON f.id = e.folder_id
       WHERE a.key = ? AND COALESCE(e.deleted_at, '') = '' AND (f.id IS NULL OR COALESCE(f.deleted_at, '') = '')`
    ).bind(key).first();
    if (!activeFile) return bad("找不到檔案", 404);
    // 帶 expires+sig 就一定要通過驗證（篡改或過期都 403）；不帶的照舊，
    // 因為前端 <img src>／下載連結本來就是靠 ?pin= 走同一個閘門
    const expires = url.searchParams.get("expires");
    const sig = url.searchParams.get("sig");
    if (expires || sig) {
      const err = await verifyFileSignature(key, env.FIELD_PIN, expires, sig);
      if (err) return bad(err, 403);
    }
    const obj = await env.FILES.get(key);
    if (!obj) return bad("找不到檔案", 404);
    // 舊檔案的 R2 httpMetadata 曾經只存 application/octet-stream；如果直接把
    // 這個值送給 Chrome，PDF 在 iframe／預覽欄會顯示破損圖示。資料庫的 mime
    // 是上傳時保存的實際類型，優先使用；再以副檔名補救更早期的舊資料。
    const storedMime = String(activeFile.mime || "").trim();
    let contentType = storedMime && storedMime !== "application/octet-stream"
      ? storedMime
      : (obj.httpMetadata?.contentType || storedMime || "application/octet-stream");
    const displayName = activeFile.filename || key;
    if (!contentType || /^(?:application|binary)\/octet-stream$/i.test(contentType)) {
      const ext = displayName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || "";
      const knownMime = {
        pdf: "application/pdf", html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", xhtml: "application/xhtml+xml",
        txt: "text/plain; charset=utf-8", md: "text/markdown; charset=utf-8", csv: "text/csv; charset=utf-8", json: "application/json; charset=utf-8", xml: "application/xml; charset=utf-8",
        yaml: "text/yaml; charset=utf-8", yml: "text/yaml; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8",
        jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", avif: "image/avif",
        mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", aac: "audio/aac", flac: "audio/flac", opus: "audio/ogg",
        mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", m4v: "video/x-m4v",
        docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      }[ext];
      if (knownMime) contentType = knownMime;
    }
    const headers = {
      "content-type": contentType,
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
    };
    // 使用者上傳的 HTML 屬於不可信內容。即使另開原檔也套 CSP sandbox，避免它
    // 在 MyWiki 同網域執行腳本、讀 localStorage/PIN 或送出表單。預覽 iframe 本身
    // 還有 sandbox 屬性，這裡是伺服器端第二道防線。
    if (/^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(contentType) || /\.(?:html?|xhtml)$/i.test(key)) {
      headers["content-security-policy"] = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
    } else if (/^image\/svg\+xml(?:;|$)/i.test(contentType) || /\.svg$/i.test(key)) {
      headers["content-security-policy"] = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
    }
    return new Response(obj.body, { headers });
  }
  // 後臺整理既有附件名稱：只用已入庫的 OCR／逐字稿與記事脈絡，不重新呼叫 AI。
  // 前臺沒有按鈕；這支路由保留給 scheduled() 共用同一套整理邏輯。
  if (path === "/attachments/rename-existing" && method === "POST") {
    await db.prepare(
      "UPDATE attachments SET original_filename = filename WHERE COALESCE(original_filename, '') = ''"
    ).run();
    const { results } = await db.prepare(
      `SELECT * FROM attachments
       WHERE source_pdf_id IS NULL
       ORDER BY id`
    ).all();
    let renamed = 0;
    for (const att of results || []) {
      const text = att.ocr_text || att.transcript || "";
      if (await autoRenameAttachment(db, att, text)) renamed++;
    }
    // 同一資料夾內僅刪除 SHA-256 完全相同的附件，保留最早上傳的一份。
    // 舊附件若尚無 hash，只為「同檔名且同大小」的疑似重複組補算，避免大量讀取 R2。
    const { results: current } = await db.prepare(
      `SELECT a.*, e.folder_id FROM attachments a
       JOIN entries e ON e.id = a.entry_id
       WHERE a.source_pdf_id IS NULL ORDER BY a.id`
    ).all();
    const suspectCounts = new Map();
    for (const att of current || []) {
      const key = `${att.folder_id ?? "inbox"}\n${att.filename}\n${att.size}`;
      suspectCounts.set(key, (suspectCounts.get(key) || 0) + 1);
    }
    for (const att of current || []) {
      if (att.content_hash || !env.FILES) continue;
      const suspectKey = `${att.folder_id ?? "inbox"}\n${att.filename}\n${att.size}`;
      if ((suspectCounts.get(suspectKey) || 0) < 2) continue;
      const obj = await env.FILES.get(att.key);
      if (!obj) continue;
      const digest = await crypto.subtle.digest("SHA-256", await obj.arrayBuffer());
      att.content_hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
      await db.prepare("UPDATE attachments SET content_hash = ? WHERE id = ?").bind(att.content_hash, att.id).run();
    }
    let duplicatesRemoved = 0;
    const kept = new Map();
    for (const att of current || []) {
      if (!att.content_hash) continue;
      const duplicateKey = `${att.folder_id ?? "inbox"}\n${att.content_hash}`;
      if (!kept.has(duplicateKey)) {
        kept.set(duplicateKey, att.id);
        continue;
      }
      const { results: pages } = await db.prepare(
        "SELECT id, key FROM attachments WHERE source_pdf_id = ?"
      ).bind(att.id).all();
      if (env.FILES) {
        for (const page of pages || []) await env.FILES.delete(page.key).catch(() => {});
        await env.FILES.delete(att.key).catch(() => {});
      }
      await db.prepare("DELETE FROM attachments WHERE source_pdf_id = ?").bind(att.id).run();
      await db.prepare("DELETE FROM attachments WHERE id = ?").bind(att.id).run();
      await logHistory(db, att.entry_id, null, "移除重複附件", `${att.filename}（保留相同內容的較早版本）`);
      duplicatesRemoved++;
    }
    // 第二階段：標準文件專屬的整理——統一成「組織_編號_年份_中文標題.pdf」，
    // 並清掉同一個資料夾裡同一份標準的重複檔（僅二進位完全相同才刪，見
    // cleanup.js 開頭的說明：原本還有一層「內文幾乎相同」的模糊比對，
    // 因為會誤刪 ISO 這類本來就大量共用樣板文字的文件，已經拿掉）。
    //
    // 這一段會刪列，而 attachments 有一個 (entry_id, content_hash) 的唯一索引；
    // 整理過程中會出現「暫時兩列同 hash」的中間狀態而撞索引，所以先卸索引、
    // 做完再建回去。建不回來的話一定要讓呼叫端知道（資料庫少了防重索引），
    // 不能默默成功。
    await db.prepare("DROP INDEX IF EXISTS idx_att_entry_hash").run();
    let standardCleanup = null;
    let cleanupError = null;
    try {
      standardCleanup = await cleanupStandardAttachments(env, db, { logHistory });
    } catch (err) {
      cleanupError = err.message;
    }
    try {
      await db.prepare(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_att_entry_hash ON attachments(entry_id, content_hash) WHERE content_hash IS NOT NULL AND content_hash <> ''"
      ).run();
    } catch (err) {
      return bad(`重複檔整理後無法恢復資料庫索引：${err.message}`, 500);
    }
    if (cleanupError) return bad(`標準檔名整理失敗：${cleanupError}`, 500);

    return json({
      ok: true,
      checked: (results || []).length,
      renamed: renamed + standardCleanup.renamed,
      duplicates_removed: duplicatesRemoved + standardCleanup.duplicates_removed,
    });
  }
  const attContentMatch = path.match(/^\/attachments\/(\d+)\/content$/);
  if (attContentMatch && method === "PUT") {
    if (!env.FILES) return bad("尚未設定 R2 檔案儲存", 501);
    const id = Number(attContentMatch[1]);
    const old = await activeAttachment(db, id);
    if (!old) return bad("找不到附件", 404);
    const kind = editableOfficeKind(old);
    if (!kind) return bad("只有 .xlsx 與 .docx 檔案可以直接編輯");
    const body = await request.arrayBuffer();
    if (!body.byteLength) return bad("空檔案");
    if (body.byteLength > 50 * 1024 * 1024) return bad("檔案過大（上限 50MB）");
    const digest = await crypto.subtle.digest("SHA-256", body);
    const contentHash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (contentHash === old.content_hash) return json({ ok: true, id, key: old.key, filename: old.filename, size: old.size, mime: old.mime, content_hash: contentHash, unchanged: true });
    const duplicate = await db.prepare(
      "SELECT id, filename FROM attachments WHERE entry_id = ? AND id <> ? AND content_hash = ?"
    ).bind(old.entry_id, id, contentHash).first();
    if (duplicate) return json({ ok: false, error: `相同檔案已存在：${duplicate.filename || "另一份附件"}` }, 409);
    const safeFilename = String(old.filename || `file.${kind}`).replace(/[^\w.\-一-鿿]+/g, "_");
    const key = `${old.entry_id}/${Date.now()}-${id}-${safeFilename}`;
    const mime = OFFICE_MIME[kind];
    await env.FILES.put(key, body, { httpMetadata: { contentType: mime } });
    try {
      await db.prepare(
        "UPDATE attachments SET key = ?, size = ?, mime = ?, content_hash = ?, ocr_text = '', ocr_at = '' WHERE id = ?"
      ).bind(key, body.byteLength, mime, contentHash, id).run();
    } catch (error) {
      await env.FILES.delete(key).catch(() => {});
      throw error;
    }
    if (old.key && old.key !== key) await keepAttachmentVersion(env, db, old);
    await logHistory(db, old.entry_id, null, kind === "docx" ? "編輯 Word 檔案" : "編輯 Excel 檔案", `${old.filename}（${(body.byteLength / 1024 / 1024).toFixed(1)}MB）`);
    return json({ ok: true, id, key, filename: old.filename, size: body.byteLength, mime, content_hash: contentHash });
  }
  // v224 檔案版本：列出可還原的舊版；還原＝把目前的檔案存成一個舊版，再換回選定的版本
  const attVersionsMatch = path.match(/^\/attachments\/(\d+)\/versions$/);
  if (attVersionsMatch && method === "GET") {
    const id = Number(attVersionsMatch[1]);
    if (!await activeAttachment(db, id)) return bad("找不到附件", 404);
    const { results = [] } = await db.prepare(
      "SELECT id, size, created_at FROM attachment_versions WHERE attachment_id = ? ORDER BY id DESC"
    ).bind(id).all();
    return json({ versions: results });
  }
  const attRestoreMatch = path.match(/^\/attachments\/(\d+)\/versions\/(\d+)\/restore$/);
  if (attRestoreMatch && method === "POST") {
    const id = Number(attRestoreMatch[1]);
    const old = await activeAttachment(db, id);
    if (!old) return bad("找不到附件", 404);
    const version = await db.prepare("SELECT * FROM attachment_versions WHERE id = ? AND attachment_id = ?")
      .bind(Number(attRestoreMatch[2]), id).first();
    if (!version) return bad("找不到這個版本", 404);
    await db.batch([
      db.prepare("UPDATE attachments SET key = ?, size = ?, content_hash = ?, ocr_text = '', ocr_at = '' WHERE id = ?")
        .bind(version.key, version.size, version.content_hash || "", id),
      db.prepare("UPDATE attachment_versions SET key = ?, size = ?, content_hash = ?, created_at = ? WHERE id = ?")
        .bind(old.key, old.size || 0, old.content_hash || "", now(), version.id),
    ]);
    await logHistory(db, old.entry_id, null, "還原檔案版本", `${old.filename}（還原到 ${version.created_at} 的版本）`);
    return json({ ok: true, id, key: version.key, size: version.size });
  }
  const attMatch = path.match(/^\/attachments\/(\d+)$/);
  if (attMatch && method === "PUT") {
    const id = Number(attMatch[1]);
    const body = await request.json().catch(() => ({}));
    const old = await activeAttachment(db, id);
    if (!old) return bad("找不到附件", 404);
    if (body.filename !== undefined) {
      let filename = String(body.filename || "").trim();
      if (!filename) return bad("檔名不可空白");
      if (filename.length > 240) return bad("檔名不可超過 240 個字元");
      if (/[\\/\u0000-\u001f\u007f]/.test(filename) || filename === "." || filename === "..") {
        return bad("檔名不可包含路徑符號或控制字元");
      }
      const oldExt = String(old.filename || "").match(/(\.[^./\\]+)$/)?.[1] || "";
      const newExt = filename.match(/(\.[^./\\]+)$/)?.[1] || "";
      // UI 會自動補副檔名；API 仍做第二道防線，避免直接呼叫 API 把檔案類型改壞。
      if (oldExt && !newExt) filename += oldExt;
      else if (oldExt && newExt.toLowerCase() !== oldExt.toLowerCase()) return bad(`副檔名必須保留為 ${oldExt}`);
      if (filename === old.filename) return json({ ok: true, filename });
      await db.prepare(
        "UPDATE attachments SET original_filename = CASE WHEN COALESCE(original_filename, '') = '' THEN filename ELSE original_filename END, filename = ? WHERE id = ?"
      ).bind(filename, id).run();
      await logHistory(db, old.entry_id, null, "重新命名附件", `${old.filename} → ${filename}`);
      return json({ ok: true, filename });
    }
    if (body.transcript !== undefined) {
      // 人工校正逐字稿屬於正式內容，不應被「編輯後又自動排隊轉錄」覆蓋；
      // 以 manual_edit 標記已處理。使用者若真的要重跑 AI，仍可從 ⋯ 明確選擇
      // 重新轉錄，該流程會覆寫 transcript 與 transcribed_at。
      const transcript = String(body.transcript || "").trim().slice(0, 500000);
      await db.prepare("UPDATE attachments SET transcript = ?, transcribed_at = 'manual_edit' WHERE id = ?")
        .bind(transcript, id).run();
      await logHistory(db, old.entry_id, null, "編輯錄音逐字稿", `${old.filename}（${transcript.length} 字）`);
      await triggerEmbedding(env, { kind: "attachment", id, entryId: old.entry_id, textContent: transcript });
      return json({ ok: true, transcript, transcribed_at: "manual_edit" });
    }
    if (body.ocr_text !== undefined) {
      const ocrText = (body.ocr_text || "").trim();
      await db.prepare("UPDATE attachments SET ocr_text = ? WHERE id = ?").bind(ocrText, id).run();
      await logHistory(db, old.entry_id, null, "編輯擷取文字", `${old.filename}：「${ocrText.slice(0, 80)}」`);
      await triggerEmbedding(env, { kind: "attachment", id, entryId: old.entry_id, textContent: ocrText });
      return json({ ok: true });
    }
    // 標記「不整理」：把 *_at 設成 'skipped'（不呼叫 AI、不花額度），
    // 待整理數字與批次整理都會跳過；之後按「還是要整理」跑 AI 會覆寫回真正時間戳
    if (body.skip_transcribe) {
      await db.prepare("UPDATE attachments SET transcribed_at = 'skipped' WHERE id = ?").bind(id).run();
      await logHistory(db, old.entry_id, null, "設為不整理", `${old.filename}（錄音不轉文字）`);
      return json({ ok: true });
    }
    if (body.skip_ocr) {
      await db.prepare("UPDATE attachments SET ocr_at = 'skipped' WHERE id = ?").bind(id).run();
      await logHistory(db, old.entry_id, null, "設為不整理", `${old.filename}（不擷取文字）`);
      return json({ ok: true });
    }
    // Tier 2 深度處理時前端用 pdf.js 讀到這份 PDF「實際」有幾頁，存起來跟目錄
    // 推算的頁數比對，抓節錄版（見 schema.js total_pages 欄位註解）
    if (body.total_pages !== undefined) {
      const totalPages = Number(body.total_pages) || null;
      await db.prepare("UPDATE attachments SET total_pages = ? WHERE id = ?").bind(totalPages, id).run();
      return json({ ok: true });
    }
    const category = (body.category !== undefined ? body.category : old.category) || "";
    await db.prepare("UPDATE attachments SET category = ? WHERE id = ?").bind(category.trim(), id).run();
    return json({ ok: true });
  }
  if (attMatch && method === "DELETE") {
    // 連同深度處理產生的逐頁圖片與 AI 用量預約一起清掉；若記事因此變成完全空的
    // （沒檔案也沒文字），記事本身也收掉，不留下使用者看不懂的空殼
    const id = Number(attMatch[1]);
    if (!await activeAttachment(db, id)) return bad("找不到附件", 404);
    const result = await deleteAttachmentDeep(db, env.FILES, id, { logHistory, vectorIndex: env.VECTOR_INDEX });
    return json(result, result.status || 200);
  }

  // ---- 單一檔案的操作（搬移／附屬記事／檔名整理／醫材分類）----
  const attTrashMatch = path.match(/^\/attachments\/(\d+)\/trash$/);
  if (attTrashMatch && method === "POST") {
    const result = await trashStandaloneFile(db, Number(attTrashMatch[1]), now());
    if (result.ok) await logHistory(db, result.entry_id, null, "移到垃圾桶", "檔案及附屬內容；保留 60 天");
    return json(result, result.status || 200);
  }
  const attMoveMatch = path.match(/^\/attachments\/(\d+)\/move$/);
  if (attMoveMatch && method === "POST") {
    const body = await request.json().catch(() => ({}));
    const folderId = Number(body.folder_id || 0);
    if (!folderId) return bad("請指定目標資料夾");
    const id = Number(attMoveMatch[1]);
    if (!await activeAttachment(db, id)) return bad("找不到附件", 404);
    const result = await moveAttachment(db, id, folderId, { logHistory, timestamp: now });
    return json(result, result.status || 200);
  }
  const attNoteMatch = path.match(/^\/attachments\/(\d+)\/note$/);
  if (attNoteMatch && method === "PUT") {
    const id = Number(attNoteMatch[1]);
    const body = await request.json().catch(() => ({}));
    const note = String(body.note || "").trim().slice(0, 50000);
    const attachment = await activeAttachment(db, id);
    if (!attachment) return bad("找不到附件", 404);
    await db.prepare("UPDATE attachments SET note = ? WHERE id = ?").bind(note, id).run();
    await logHistory(db, attachment.entry_id, null, "更新附件記事", `${attachment.filename}：${note.slice(0, 120)}`);
    return json({ ok: true });
  }
  // 純顯示層的旋轉——只改 attachments.rotation 這個中繼資料欄位，R2 裡的原始
  // 檔案完全不動（raw data 只增不刪）。每次點擊 +90° mod 360，跟前端「每點一下
  // 轉一格」的按鈕行為對應，角度算在伺服器端，不靠前端自己算再回傳絕對值，
  // 避免兩個分頁同時點時互相蓋掉對方的旋轉。
  const attRotateMatch = path.match(/^\/attachments\/(\d+)\/rotate$/);
  if (attRotateMatch && method === "POST") {
    const id = Number(attRotateMatch[1]);
    const attachment = await activeAttachment(db, id);
    if (!attachment) return bad("找不到附件", 404);
    const rotation = (Number(attachment.rotation) + 90) % 360;
    await db.prepare("UPDATE attachments SET rotation = ? WHERE id = ?").bind(rotation, id).run();
    return json({ ok: true, rotation });
  }
  const attNormalizeMatch = path.match(/^\/attachments\/(\d+)\/normalize-name$/);
  if (attNormalizeMatch && method === "POST") {
    const id = Number(attNormalizeMatch[1]);
    if (!await activeAttachment(db, id)) return bad("找不到附件", 404);
    const result = await normalizeAttachmentName(db, id, { logHistory });
    return json(result, result.status || 200);
  }
  const attCategoryMatch = path.match(/^\/attachments\/(\d+)\/category$/);
  if (attCategoryMatch && (method === "GET" || method === "PUT")) {
    const id = Number(attCategoryMatch[1]);
    const attachment = await activeAttachment(db, id);
    if (!attachment) return bad("找不到附件", 404);
    if (method === "GET") {
      return json({
        ok: true,
        id: attachment.id,
        filename: attachment.filename,
        category: attachment.device_category || "",
        categories: await deviceCategoryNames(db),
      });
    }
    const body = await request.json().catch(() => ({}));
    const category = String(body.category || "").trim();
    // 空字串＝清掉分類，一律允許；非空的話要在分類字典裡（避免打錯字產生幽靈分類）
    if (category) {
      const names = await deviceCategoryNames(db);
      if (!names.includes(category)) {
        return bad(`「${category}」不在醫材分類清單裡——先到「管理分類」新增，或改選現有分類`);
      }
    }
    await db.prepare("UPDATE attachments SET device_category = ? WHERE id = ?").bind(category, id).run();
    await logHistory(db, attachment.entry_id, null, "更新醫材分類", `${attachment.filename}：${category || "未分類"}`);
    return json({ ok: true, category });
  }

  // ---- 錄音轉文字（Workers AI Whisper）----
  // ---- 附件原始檔存取（給 MCP／外部工具用）----
  // 既有的 /attachments/:id 回的是「擷取後的文字」，但把照片嵌進 Word 報告這種
  // 用途要的是原始 bytes。小圖直接 base64 回去（省一趟 round-trip、拿到就能用），
  // 大檔改回帶簽名的下載網址，避免一次把幾十 MB 塞進 JSON。
  const rawMatch = path.match(/^\/attachments\/(\d+)\/raw$/);
  if (rawMatch && method === "GET") {
    if (!env.FILES) return bad("尚未設定 R2 檔案儲存", 501);
    const id = Number(rawMatch[1]);
    const att = await activeAttachment(db, id);
    if (!att) return bad("找不到附件", 404);
    const obj = await env.FILES.get(att.key);
    if (!obj) return bad("找不到檔案內容", 404);
    const size = Number(att.size || 0) || obj.size || 0;
    const mode = url.searchParams.get("mode") || (size <= INLINE_RAW_MAX_BYTES ? "inline" : "url");
    if (mode !== "inline" && mode !== "url") return bad("mode 只能是 inline 或 url");
    if (mode === "inline") {
      // 超過門檻不要硬塞：base64 會再膨脹約 4/3，Worker 回應與呼叫端的 JSON
      // 解析都扛不住，直接告訴呼叫端改用 url
      if (size > INLINE_RAW_MAX_BYTES) {
        return bad(`檔案 ${(size / 1024 / 1024).toFixed(1)}MB 超過 inline 上限 ${INLINE_RAW_MAX_BYTES / 1024 / 1024}MB，請改用 mode=url`, 413);
      }
      const bytes = new Uint8Array(await obj.arrayBuffer());
      return json({
        id, filename: att.filename, mime_type: att.mime,
        encoding: "base64", data: bytesToBase64(bytes), size_bytes: bytes.byteLength,
      });
    }
    const signed = await createSignedFileUrl(att.key, env.FIELD_PIN, url.origin);
    return json({
      id, filename: att.filename, mime_type: att.mime,
      url: signed.url, expires_at: signed.expires_at, size_bytes: size,
    });
  }

  // ---- 批次擷取文字：把一個資料夾／一筆紀錄裡還沒整理的照片一次跑完 ----
  // 只做照片 OCR，不碰錄音：錄音已經有 /entries/:id/auto-transcribe，那支帶了
  // Neurons 預估、ai_usage_reservations 佔位與 transcribed_at 鎖，能防重複扣額度
  // 也能在逼近門檻時提早收手。在這裡另寫一套等於繞過那層保護，所以改成把「還有
  // 錄音待處理」的 entry id 一併回報，讓呼叫端去打那支正規端點。
  if (path === "/batch/ocr" && method === "POST") {
    if (!env.AI || !env.FILES) return bad("尚未啟用 Workers AI 與 R2", 501);
    const body = await request.json().catch(() => ({}));
    const folderId = body.folder_id ? Number(body.folder_id) : null;
    const entryId = body.entry_id ? Number(body.entry_id) : null;
    if (!folderId && !entryId) return bad("需指定 folder_id 或 entry_id");
    if (folderId && entryId) return bad("folder_id 與 entry_id 只能擇一");
    // 上限擋住的是 Worker 的 30 秒 CPU 時間：一張照片 OCR 要好幾秒，
    // 一次收太多必定逾時，逾時的話已經扣掉的額度也拿不回來
    const limit = Math.min(Math.max(Number(body.limit) || 8, 1), 20);
    const scope = folderId
      ? db.prepare(
          `SELECT a.* FROM attachments a JOIN entries e ON e.id = a.entry_id
           WHERE e.folder_id = ? AND a.kind = 'photo' AND COALESCE(a.ocr_at, '') = ''
           ORDER BY a.id LIMIT ?`
        ).bind(folderId, limit)
      : db.prepare(
          `SELECT a.* FROM attachments a
           WHERE a.entry_id = ? AND a.kind = 'photo' AND COALESCE(a.ocr_at, '') = ''
           ORDER BY a.id LIMIT ?`
        ).bind(entryId, limit);
    const { results: pending } = await scope.all();

    // 還有多少錄音沒轉——回報給呼叫端，讓它自己去打 auto-transcribe
    const audioSql = folderId
      ? `SELECT DISTINCT a.entry_id AS id FROM attachments a JOIN entries e ON e.id = a.entry_id
         WHERE e.folder_id = ? AND a.kind = 'audio' AND COALESCE(a.transcript, '') = '' AND COALESCE(a.transcribed_at, '') = ''`
      : `SELECT DISTINCT a.entry_id AS id FROM attachments a
         WHERE a.entry_id = ? AND a.kind = 'audio' AND COALESCE(a.transcript, '') = '' AND COALESCE(a.transcribed_at, '') = ''`;
    const { results: audioEntries } = await db.prepare(audioSql).bind(folderId || entryId).all();
    const pendingAudioEntryIds = (audioEntries || []).map((r) => r.id);

    if (!pending.length) {
      return json({ processed: 0, results: [], remaining: 0, pending_audio_entry_ids: pendingAudioEntryIds });
    }
    // 預算檢查放在真的要呼叫 AI 之前做一次就好；逐張再檢查會讓已經跑一半的批次
    // 中途噴錯，不如在入口擋掉
    try { await enforceAiSoftBudget(env); }
    catch (err) { return bad(err.message, err.code === "AI_BUDGET_REACHED" ? 429 : 503); }

    const ai = budgetedAi(env);
    const results = [];
    for (const att of pending) {
      // 搶鎖：ocr_at 從空字串換成 'processing'，同一張不會被兩個請求重複跑
      const lock = await db.prepare(
        "UPDATE attachments SET ocr_at = 'processing' WHERE id = ? AND COALESCE(ocr_at, '') = ''"
      ).bind(att.id).run();
      if (!lock.meta.changes) continue;
      try {
        const obj = await env.FILES.get(att.key);
        if (!obj) throw new Error("找不到檔案內容（R2 無此物件）");
        const r = await extractImageText(ai, new Uint8Array(await obj.arrayBuffer()));
        if (!r.ok) throw new Error(r.error);
        let text = r.text;
        // 跟單張 /ocr 同一套關聯判斷：照片落在哪一段錄音的區間，就拿那段逐字稿
        // 判斷「拍這張時在講什麼」
        if (att.offset_secs !== null && att.offset_secs !== undefined) {
          const { results: siblings } = await db.prepare(
            "SELECT * FROM attachments WHERE entry_id = ? AND kind = 'audio' AND offset_secs IS NOT NULL ORDER BY offset_secs ASC"
          ).bind(att.entry_id).all();
          let seg = null;
          for (const s of siblings) if (s.offset_secs <= att.offset_secs) seg = s;
          const transcript = seg ? (seg.transcript || "").trim() : "";
          if (transcript) {
            const relation = await judgeRelation(ai, transcript, text);
            if (relation && !relation.includes("看不出明顯關聯")) {
              text += `\n\n【對話關聯】${relation}（錄音 ${fmtSecs(att.offset_secs)} 時拍攝）`;
            }
          }
        }
        await db.prepare("UPDATE attachments SET ocr_text = ?, ocr_at = ? WHERE id = ?").bind(text, now(), att.id).run();
        await autoRenameAttachment(db, att, text);
        await logHistory(db, att.entry_id, null, "批次照片擷取文字", `${att.filename}：${text.slice(0, 60) || "（照片上沒有文字）"}`);
        await triggerEmbedding(env, { kind: "attachment", id: att.id, entryId: att.entry_id, textContent: text });
        results.push({ attachment_id: att.id, filename: att.filename, success: true, message: `擷取文字成功，${text.length} 字` });
      } catch (err) {
        // 單張失敗不中斷整批。ocr_at 標成 failed 而不是還原成空字串：還原的話
        // 下次批次又會重跑同一張、再失敗一次，白白耗額度
        const message = friendlyAiError(err);
        await db.prepare("UPDATE attachments SET ocr_at = 'failed' WHERE id = ?").bind(att.id).run();
        await logHistory(db, att.entry_id, null, "批次照片擷取文字失敗", `${att.filename}：${message}`);
        results.push({ attachment_id: att.id, filename: att.filename, success: false, message });
      }
    }
    const remainingRow = folderId
      ? await db.prepare(
          `SELECT COUNT(*) AS n FROM attachments a JOIN entries e ON e.id = a.entry_id
           WHERE e.folder_id = ? AND a.kind = 'photo' AND COALESCE(a.ocr_at, '') = ''`
        ).bind(folderId).first()
      : await db.prepare(
          `SELECT COUNT(*) AS n FROM attachments WHERE entry_id = ? AND kind = 'photo' AND COALESCE(ocr_at, '') = ''`
        ).bind(entryId).first();
    return json({
      processed: results.length,
      results,
      remaining: Number(remainingRow?.n || 0),
      pending_audio_entry_ids: pendingAudioEntryIds,
    });
  }

  // ---------- 巡廠頁面（Jeremy 功能規格書）：截圖 OCR → LLM 整理 → 存檔 ----------
  // 存檔本身沿用既有的 POST /entries（body_format:"text"，保留巡廠紀錄的固定
  // 縮排／換行/『』符號不被富文字轉換動到）＋ POST /upload（把原始截圖當附件
  // 保留，方便日後追溯核對），不另外開端點；這裡只加「整理」流程真正新增的
  // 兩支：單張截圖 OCR（不需要先有 entry，存檔前只是預覽，可能整批放棄）、
  // 和把已 OCR 好的文字送給 Claude 整理成固定格式。
  const patrolOcrMatch = path === "/patrol/ocr" && method === "POST";
  if (patrolOcrMatch) {
    if (!env.AI) return bad("尚未啟用 Workers AI（見 fieldlog/README.md）", 501);
    const mime = request.headers.get("content-type") || "application/octet-stream";
    if (!mime.startsWith("image/")) return bad("只接受圖片");
    const body = await request.arrayBuffer();
    if (!body.byteLength) return bad("空檔案");
    if (body.byteLength > 50 * 1024 * 1024) return bad("檔案過大（上限 50MB）");
    try { await enforceAiSoftBudget(env); }
    catch (err) { return bad(err.message, err.code === "AI_BUDGET_REACHED" ? 429 : 503); }
    const ai = budgetedAi(env);
    const r = await extractImageText(ai, new Uint8Array(body));
    if (!r.ok) return bad(friendlyAiError(new Error(r.error)), 502);
    return json({ text: r.text });
  }

  if (path === "/patrol/format" && method === "POST") {
    const body = await request.json().catch(() => ({}));
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length) return bad("需要至少一張截圖的 OCR 文字");
    try {
      const formatted = await formatPatrolReport(env, items);
      return json({ formatted_text: formatted });
    } catch (err) {
      return bad(err.message, 502);
    }
  }

  if (path === "/patrol/folder" && method === "GET") {
    const folderId = await ensurePatrolFolder(db, now());
    return json({ folder_id: folderId });
  }

  // v229 錄音轉文字的專業詞彙（Whisper initial_prompt 用）；未自訂時回預設清單
  if (path === "/transcribe/glossary" && (method === "GET" || method === "PUT")) {
    if (method === "PUT") {
      const body = await request.json().catch(() => ({}));
      const terms = cleanGlossary(body?.terms);
      await db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
        .bind(GLOSSARY_SETTING_KEY, JSON.stringify(terms), now()).run();
    }
    const { terms, custom } = await loadGlossary(db);
    return json({ terms, custom, prompt: whisperInput("", terms).initial_prompt });
  }

  const transcribeMatch = path.match(/^\/attachments\/(\d+)\/transcribe$/);
  if (transcribeMatch && method === "POST") {
    if (!env.AI) return bad("尚未啟用 Workers AI（見 fieldlog/README.md）", 501);
    const id = Number(transcribeMatch[1]);
    const old = await activeAttachment(db, id);
    if (!old) return bad("找不到附件", 404);
    if (old.kind !== "audio") return bad("只有錄音檔可以轉文字");
    try { await enforceAiSoftBudget(env); }
    catch (err) { return bad(err.message, err.code === "AI_BUDGET_REACHED" ? 429 : 503); }
    try {
      const text = await transcribeAttachment(env, db, old);
      const document = await composeRecordingDocument(env, db, old.entry_id);
      return json({ text, document });
    } catch (err) {
      // 附件上的「手動重試」／「重抄」連結呼叫的就是這支端點，原本沒有接住
      // transcribeAttachment 的錯誤，會直接洩漏到最外層變成一句不知所云的
      // 「伺服器錯誤：500」，既不會標記這筆附件、也不會留下任何紀錄可查，
      // 使用者只會看到同一顆按鈕一直失敗、猜不出原因。
      const message = friendlyAiError(err);
      await db.prepare("UPDATE attachments SET transcribed_at = 'auto_failed' WHERE id = ?").bind(id).run();
      await logHistory(db, old.entry_id, null, "手動轉錄失敗", `${old.filename}：${message}`);
      return bad(message, 502);
    }
  }

  const composeTimelineMatch = path.match(/^\/entries\/(\d+)\/compose-timeline$/);
  if (composeTimelineMatch && method === "POST") {
    const entryId = Number(composeTimelineMatch[1]);
    const document = await composeRecordingDocument(env, db, entryId);
    if (document.reason === "not_found") return bad("找不到紀錄", 404);
    return json(document);
  }

  const autoOrganizeMatch = path.match(/^\/entries\/(\d+)\/auto-organize$/);
  // ---- v262 關鍵字特徵分類 ----
  // 手動或經 MCP 執行分類：{ entry_ids?: number[], dry_run?: bool, manual?: bool }。
  // 沒給 entry_ids＝處理待分類與沒有資料夾的記事。自動執行只在工作日；manual=true 是使用者明確下令的試跑，不受工作日限制。
  if (path === "/keywords/file" && method === "POST") {
    if (!env.AI) return bad("Workers AI 未配置", 501);
    const body = await request.json().catch(() => ({}));
    const day = await isWorkday(db);
    if (!day.workday && !body.manual) return json({ ok: true, skipped: `今天不是工作日（${day.reason}）`, date: day.date });
    try { await enforceAiSoftBudget(env); }
    catch (err) { return bad(err.message, err.code === "AI_BUDGET_REACHED" ? 429 : 503); }
    const entryIds = Array.isArray(body.entry_ids) ? body.entry_ids.map(Number).filter((n) => n > 0).slice(0, 25) : null;
    const outcome = await runKeywordFiling(env, {
      stamp: now(), entryIds, dryRun: !!body.dry_run, limit: Number(body.limit) || undefined,
      runAi: (model, input) => budgetedAi(env).run(model, input), logHistory,
    });
    return json({ ok: true, workday: day.workday, date: day.date, ...outcome });
  }
  // 詞典管理員：?days=7|30|90|365&limit=50。不另做畫面，前台關鍵字目錄與 MCP 都讀這裡。
  if (path === "/keywords/ranking" && method === "GET") {
    const days = Number(url.searchParams.get("days") || 0);
    const windows = RANK_WINDOWS.includes(days) ? [days] : RANK_WINDOWS;
    const limit = Number(url.searchParams.get("limit") || 50);
    const out = {};
    for (const d of windows) out[d] = await keywordRanking(db, { days: d, limit });
    return json({ ok: true, ranking: out });
  }
  // v264 關鍵字目錄：30 天文字雲
  if (path === "/keywords/cloud" && method === "GET") {
    // v266 所有開發／改善案件都是關鍵字：超過 20 小時沒整理就先補
    await ensureCaseKeywords(db, now()).catch((err) => console.error(JSON.stringify({ event: "case_keywords_failed", error: err.message })));
    return json({ ok: true, days: 30, hot_days: 7, kinds: KW_KINDS, words: await keywordCloud(db) });
  }
  // v264 以一個關鍵字為中心的局部關係圖：源頭、子代（依型別分泳道）、旁系前 5、記事
  const keywordGraphMatch = path.match(/^\/keywords\/(\d+)\/graph$/);
  if ((keywordGraphMatch || path === "/keywords/graph") && method === "GET") {
    const keywordId = keywordGraphMatch ? Number(keywordGraphMatch[1]) : await findKeywordByName(db, url.searchParams.get("name") || "");
    if (!keywordId) return bad("找不到這個關鍵字", 404);
    await ensureKeywordLinks(db, now());
    const graph = await keywordGraph(db, keywordId, { entryLimit: 300 }); // v268 Roam 式清單要全部記事
    if (!graph) return bad("找不到這個關鍵字", 404);
    return json({ ok: true, kinds: KW_KINDS, ...graph });
  }
  const keywordKindMatch = path.match(/^\/keywords\/(\d+)\/kind$/);
  if (keywordKindMatch && method === "POST") {
    const body = await request.json().catch(() => ({}));
    if (body.kind && !KW_KINDS.includes(body.kind)) return bad(`型別只能是：${KW_KINDS.join("、")}`);
    const ok = await setKeywordKind(db, Number(keywordKindMatch[1]), body.kind || "", now());
    if (!ok) return bad("找不到這個關鍵字", 404);
    return json({ ok: true, id: Number(keywordKindMatch[1]), kind: body.kind || "" });
  }
  const entryKeywordsMatch = path.match(/^\/entries\/(\d+)\/keywords$/);
  if (entryKeywordsMatch && method === "GET") {
    const { results = [] } = await db.prepare(
      `SELECT k.id, k.name, k.type_label AS type, k.kw_status, ek.state, ek.source, ek.is_primary, ek.evidence, ek.updated_at
       FROM entry_keywords ek JOIN kg_entities k ON k.id = ek.keyword_id
       WHERE ek.entry_id = ? ORDER BY ek.is_primary DESC, ek.state, k.name`
    ).bind(Number(entryKeywordsMatch[1])).all();
    return json({ ok: true, entry_id: Number(entryKeywordsMatch[1]), keywords: results });
  }
  // 辦公日曆匯入：{ days: [{ date: "2027-01-01", is_off: 1, name: "開國紀念日" }] }（政府資料開放平臺「行政機關辦公日曆表」）
  if (path === "/admin/workday-calendar" && method === "POST") {
    const body = await request.json().catch(() => ({}));
    const days = Array.isArray(body.days) ? body.days : [];
    let written = 0;
    for (const d of days.slice(0, 800)) {
      const date = String(d?.date || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      await db.prepare("INSERT OR REPLACE INTO workday_calendar (date, is_off, name) VALUES (?, ?, ?)")
        .bind(date, d.is_off === 0 || d.is_off === false ? 0 : 1, String(d.name || "").slice(0, 40)).run();
      written++;
    }
    return json({ ok: true, written });
  }

  if (autoOrganizeMatch && method === "POST") {
    if (isMcpCaller(url)) return bad("只有使用者本人可以使用 AI 整理", 403);
    if (!env.AI) return bad("尚未啟用 Workers AI", 501);
    try { await enforceAiSoftBudget(env); }
    catch (err) { return bad(err.message, err.code === "AI_BUDGET_REACHED" ? 429 : 503); }
    try {
      return json(await autoOrganizeEntry(env, db, budgetedAi(env), Number(autoOrganizeMatch[1])));
    } catch (err) {
      return bad(`自動整理失敗：${err.message}`, 502);
    }
  }

  const autoTranscribeMatch = path.match(/^\/entries\/(\d+)\/auto-transcribe$/);
  if (autoTranscribeMatch && method === "POST") {
    if (!env.AI || !env.FILES) return bad("尚未啟用自動轉錄", 501);
    const entryId = Number(autoTranscribeMatch[1]);
    const { results: candidates } = await db.prepare(
      "SELECT * FROM attachments WHERE entry_id = ? AND kind = 'audio' AND COALESCE(transcript, '') = '' AND COALESCE(transcribed_at, '') = '' AND (duration_secs > 0 OR (duration_secs IS NULL AND size > 0)) ORDER BY offset_secs, id"
    ).bind(entryId).all();
    if (!candidates.length) return json({ processed: 0, reason: "沒有可安全自動轉錄的新錄音" });
    if (await transcriptionPausedToday(db)) {
      return json({ processed: 0, stopped: true, queued: true, reason: "今日轉錄額度已滿，已排入隔日自動轉錄" });
    }
    let usage;
    try { usage = await enforceAiSoftBudget(env); }
    catch (err) { return bad(err.message, err.code === "AI_BUDGET_REACHED" ? 429 : 503); }
    const today = new Date().toISOString().slice(0, 10);
    const aiLimit = usage.limits?.find((x) => x.key === "ai");
    const cloudUsed = aiLimit?.label.includes(today) ? aiLimit.used : 0;
    const reservedRow = await db.prepare("SELECT COALESCE(SUM(estimated_neurons), 0) AS total FROM ai_usage_reservations WHERE usage_date = ?").bind(today).first();
    let reserved = Number(reservedRow?.total || 0);
    let processed = 0;
    const transcripts = [];
    const failed = [];
    for (const audio of candidates) {
      // v133 以前的離線佇列補傳時會遺失 duration_secs。這些 R2 音檔仍是真實資料，
      // 不能因此永遠排除在轉錄之外；未知長度以單段上限 10 分鐘保守預留額度。
      const estimateDurationSecs = Number(audio.duration_secs) > 0 ? Number(audio.duration_secs) : 10 * 60;
      const estimate = Math.ceil(estimateDurationSecs / 60 * 46.63);
      // 門檻一律讀 AI_AUTO_SAFE_NEURONS，不要再寫死數字：上次把常數從 7000 調到
      // 10000 時只改了下面的訊息，這行的比較值卻留在 7000，變成畫面說「超過
      // 10,000」、實際上 7,000 就停——白白少用 30% 的免費額度，而且從訊息完全
      // 看不出來。訊息與實際門檻必須同一個來源。
      if (cloudUsed + reserved + estimate > AI_AUTO_SAFE_NEURONS) {
        await pauseTranscriptionForToday(db);
        const document = await composeRecordingDocument(env, db, entryId);
        return json({ processed, stopped: true, queued: true, reason: `今日安全額度已滿，剩餘錄音已排入隔日自動轉錄`, cloudUsed, reserved, transcripts, document });
      }
      let claim = await db.prepare(
        "INSERT OR IGNORE INTO ai_usage_reservations (attachment_id, usage_date, estimated_neurons, status, created_at) VALUES (?, ?, ?, 'reserved', ?)"
      ).bind(audio.id, today, estimate, now()).run();
      // attachment_id 是主鍵：昨天因額度排隊留下的 reservation，今天必須更新日期
      // 才能重新取得處理權；同一天的既有 reservation 則維持不動，阻止重複送件。
      if (!claim.meta.changes) {
        const previous = await db.prepare(
          "SELECT usage_date, status FROM ai_usage_reservations WHERE attachment_id = ?"
        ).bind(audio.id).first();
        if (previous && previous.usage_date !== today && ["queued", "failed"].includes(previous.status)) {
          claim = await db.prepare(
            "UPDATE ai_usage_reservations SET usage_date = ?, estimated_neurons = ?, status = 'reserved', created_at = ? WHERE attachment_id = ? AND usage_date != ? AND status IN ('queued', 'failed')"
          ).bind(today, estimate, now(), audio.id, today).run();
        }
      }
      if (!claim.meta.changes) continue;
      const lock = await db.prepare("UPDATE attachments SET transcribed_at = 'processing' WHERE id = ? AND COALESCE(transcribed_at, '') = ''").bind(audio.id).run();
      if (!lock.meta.changes) continue;
      reserved += estimate;
      try {
        const text = await transcribeAttachment(env, db, audio);
        await db.prepare("UPDATE ai_usage_reservations SET status = 'completed' WHERE attachment_id = ?").bind(audio.id).run();
        transcripts.push({ attachmentId: audio.id, offsetSecs: Number(audio.offset_secs || 0), text });
        processed++;
      } catch (err) {
        // 只讓「這一段」失敗，不中斷整批：舊寫法一遇到單一段落轉錄出錯就整批
        // return，還把 stopped:true 一起回給前端。前端看到 stopped 會把
        // AUDIO.liveTranscriptionStopped 設成 true，永久關掉這次錄音剩下所有
        // 段落的即時轉錄——結果是一次偶發的轉錄錯誤（例如 Whisper 短暫故障），
        // 讓使用者往後每一段都卡在「⏳ 未整理」，看起來像「錄音完全壞掉」，
        // 其實只是這支端點把「單段失敗」跟「額度保護，該停下來」混為一談。
        // 兩者分開：額度保護還是提早 return＋stopped:true（上面那個 if），
        // 這裡單純繼續跑下一個候選段落。
        const message = friendlyAiError(err);
        if (isRetryableTranscriptionError(err)) {
          // 額度或頻率限制不是音檔失敗。清掉 processing 鎖、保留當日 reservation
          // 當防重標記，隔日日期改變後才允許重新 claim，避免每半小時重複送件。
          await db.prepare("UPDATE attachments SET transcribed_at = '' WHERE id = ?").bind(audio.id).run();
          await db.prepare("UPDATE ai_usage_reservations SET status = 'queued' WHERE attachment_id = ?").bind(audio.id).run();
          await pauseTranscriptionForToday(db);
          await logHistory(db, entryId, null, "等待隔日自動轉錄", `${audio.filename}：${message}`);
          const document = await composeRecordingDocument(env, db, entryId);
          return json({ processed, stopped: true, queued: true, reason: "今日轉錄額度已滿，已排入隔日自動轉錄", cloudUsed, reserved, transcripts, failed, document });
        }
        await db.prepare("UPDATE attachments SET transcribed_at = 'auto_failed' WHERE id = ?").bind(audio.id).run();
        await db.prepare("UPDATE ai_usage_reservations SET status = 'failed' WHERE attachment_id = ?").bind(audio.id).run();
        await logHistory(db, entryId, null, "自動轉錄失敗", `${audio.filename}：${message}（可在附件上手動重試）`);
        failed.push({ attachmentId: audio.id, reason: message });
      }
    }
    const document = await composeRecordingDocument(env, db, entryId);
    return json({ processed, stopped: false, cloudUsed, reserved, transcripts, failed, document });
  }

  // ---- 照片擷取文字（影像 skill，與 Medtec 共用同一份模組）----
  // 同一筆紀錄（entry）就是一段採集經驗：照片的 offset_secs 落在哪一段錄音
  // 的範圍，就拿那段的逐字稿判斷「拍這張時在講什麼」，附上關聯句
  // v233 AI 命名：只回建議，不改檔名（使用者確認後前端用 PUT /attachments/:id 套用）。
  // 還沒擷取文字的 PDF／Office 先擷取並存起來（之後搜尋也用得到），但不觸發自動改名。
  const suggestNameMatch = path.match(/^\/attachments\/(\d+)\/suggest-name$/);
  if (suggestNameMatch && method === "POST") {
    if (!env.AI) return bad("尚未啟用 Workers AI", 501);
    const id = Number(suggestNameMatch[1]);
    const att = await activeAttachment(db, id);
    if (!att) return bad("找不到附件", 404);
    if (att.kind === "audio") return bad("錄音檔請用逐字稿自動命名");
    try { await enforceAiSoftBudget(env); }
    catch (err) { return bad(err.message, err.code === "AI_BUDGET_REACHED" ? 429 : 503); }
    const text = await ensureAttachmentText(env, db, att);
    const context = await db.prepare(
      `SELECT e.fields_json, e.folder_id FROM entries e WHERE e.id = ?`
    ).bind(att.entry_id).first();
    let fields = {};
    try { fields = JSON.parse(context?.fields_json || "{}"); } catch { fields = {}; }
    const sourceUrl = String(fields.source_url || fields.original_url || att.source_url || "");
    const folderPath = context?.folder_id ? (await folderPathNames(db, context.folder_id)).join(" / ") : "";
    if (!text && !sourceUrl) return bad("這份檔案擷取不到文字，也沒有來源網址，無法判斷名稱", 422);
    try {
      const suggestion = await suggestFilename(budgetedAi(env), { filename: att.filename, sourceUrl, folderPath, text });
      if (!suggestion.filename) return bad("AI 判斷不出公司或產品，請手動命名", 422);
      return json({ id, current: att.filename, ...suggestion });
    } catch (err) {
      return bad(`AI 命名失敗：${err.message}`, 502);
    }
  }

  // ---- v247 AI 整理：任何檔案／記事／資料夾 → 建議名稱（固定命名法則）＋建議搬到哪裡 ----
  // 只回建議，不改任何東西；前端對話框讓使用者逐項確認後，才用既有的改名／搬移 API 套用。
  // ---- v254 實體關聯圖 ----
  if (path === "/kg/status" && method === "GET") {
    const rows = await kgScopeEntries(db, Number(url.searchParams.get("folder_id") || 0));
    const eligible = rows.filter((r) => !kgSkipEntry(r));
    const done = eligible.filter((r) => r.done_stamp === r.stamp && r.kg_status === "done").length;
    const failed = eligible.filter((r) => r.done_stamp === r.stamp && r.kg_status === "failed").length;
    const counts = await db.prepare(
      `SELECT (SELECT COUNT(*) FROM kg_entities WHERE status = 'active') AS entities,
              (SELECT COUNT(*) FROM kg_merge_suggestions WHERE status = 'pending') AS pending_merges`
    ).first();
    return json({ total: eligible.length, done, failed, pending: eligible.length - done - failed, skipped: rows.length - eligible.length, entities: Number(counts?.entities || 0), pending_merges: Number(counts?.pending_merges || 0) });
  }

  if (path === "/kg/extract" && method === "POST") {
    if (isMcpCaller(url)) return bad("只有使用者本人可以擷取實體", 403);
    if (!env.AI) return bad("尚未啟用 Workers AI", 501);
    const body = await request.json().catch(() => ({}));
    const folderId = Number(body.folder_id || 0);
    if (!folderId) return bad("請指定資料夾");
    try { await enforceAiSoftBudget(env); }
    catch (err) { return bad(err.message, err.code === "AI_BUDGET_REACHED" ? 429 : 503); }
    const limit = Math.min(6, Math.max(1, Number(body.limit || 3)));
    const rows = (await kgScopeEntries(db, folderId)).filter((r) => !kgSkipEntry(r));
    const todo = rows.filter((r) => r.done_stamp !== r.stamp || (body.retry_failed && r.kg_status === "failed"));
    const ai = budgetedAi(env);
    const { results: typeRows = [] } = await db.prepare("SELECT DISTINCT type_label FROM kg_entities WHERE status = 'active' AND type_label <> '' LIMIT 80").all();
    const { results: hiddenRows = [] } = await db.prepare("SELECT name FROM kg_entities WHERE status = 'hidden' ORDER BY updated_at DESC LIMIT 40").all();
    const { results: activeRows = [] } = await db.prepare("SELECT id, name, norm_key FROM kg_entities WHERE status = 'active'").all();
    const ctx = { knownTypes: typeRows.map((r) => r.type_label), hiddenNames: hiddenRows.map((r) => r.name), activeEntities: activeRows };
    const out = { processed: 0, failed: 0, new_entities: 0, new_merges: 0, stopped: false, errors: [] };
    for (const entry of todo.slice(0, limit)) {
      try {
        const r = await kgExtractOne(db, ai, entry, ctx);
        out.processed++; out.new_entities += r.created; out.new_merges += r.merges;
      } catch (err) {
        const message = friendlyAiError(err);
        if (err?.code === "AI_BUDGET_REACHED" || /429|額度|上限|budget/i.test(message)) { out.stopped = true; out.errors.push(message); break; }
        out.failed++;
        out.errors.push(`${entry.title}：${message}`);
        await db.prepare(
          `INSERT INTO kg_entry_state (entry_id, source_stamp, status, model, error, extracted_at) VALUES (?, ?, 'failed', ?, ?, ?)
           ON CONFLICT(entry_id) DO UPDATE SET source_stamp = excluded.source_stamp, status = 'failed', error = excluded.error, extracted_at = excluded.extracted_at`
        ).bind(entry.id, entry.stamp, KG_MODEL, message.slice(0, 300), now()).run();
      }
    }
    if (out.processed) await kgConsolidateTypes(db, ai).catch(() => 0);
    out.remaining = Math.max(0, todo.length - out.processed - out.failed);
    out.total = rows.length;
    return json(out);
  }

  if (path === "/kg/search" && method === "GET") {
    const q = String(url.searchParams.get("q") || "").trim().slice(0, 60);
    if (!q) {
      // 沒輸入關鍵字：列出出現在最多份資料的實體，當作起點
      const { results = [] } = await db.prepare(
        `SELECT k.id, k.name, k.type_label, COALESCE(g.type_group, k.type_label) AS type_group, d.domain AS domain, COUNT(m.entry_id) AS docs
         FROM kg_entities k JOIN kg_mentions m ON m.entity_id = k.id LEFT JOIN kg_type_groups g ON g.type_label = k.type_label
         LEFT JOIN kg_type_domains d ON d.type_group = COALESCE(g.type_group, k.type_label)
         WHERE k.status = 'active' GROUP BY k.id ORDER BY docs DESC, k.name LIMIT 24`
      ).all();
      return json({ results, top: true });
    }
    const like = `%${q}%`;
    const key = `%${normalizeEntityKey(q)}%`;
    const { results = [] } = await db.prepare(
      `SELECT k.id, k.name, k.type_label, COALESCE(g.type_group, k.type_label) AS type_group, d.domain AS domain,
              (SELECT COUNT(*) FROM kg_mentions m WHERE m.entity_id = k.id) AS docs
       FROM kg_entities k LEFT JOIN kg_type_groups g ON g.type_label = k.type_label
       LEFT JOIN kg_type_domains d ON d.type_group = COALESCE(g.type_group, k.type_label)
       WHERE k.status = 'active' AND (k.name LIKE ? OR k.norm_key LIKE ? OR k.aliases_json LIKE ?)
       ORDER BY docs DESC, length(k.name) LIMIT 15`
    ).bind(like, key, like).all();
    return json({ results });
  }

  if (path === "/kg/graph" && method === "GET") {
    await kgEnsureTypeDomains(db);
    const data = await kgGraphData(db);
    let center = null;
    if (url.searchParams.get("entity")) center = { type: "entity", id: Number(url.searchParams.get("entity")) };
    else if (url.searchParams.get("entry")) center = { type: "entry", id: Number(url.searchParams.get("entry")) };
    else if (url.searchParams.get("q")) {
      const q = normalizeEntityKey(url.searchParams.get("q"));
      const match = [...data.entities.values()].find((e) => normalizeEntityKey(e.name) === q)
        || [...data.entities.values()].find((e) => normalizeEntityKey(e.name).includes(q) || e.aliases.some((a) => normalizeEntityKey(a) === q));
      if (match) center = { type: "entity", id: match.id };
    }
    if (!center) return bad("找不到這個關鍵字；請先擷取實體，或換個寫法", 404);
    const graph = buildEntityGraph({ center, ...data });
    if (!graph.center) {
      if (center.type === "entry") {
        const st = await db.prepare("SELECT status FROM kg_entry_state WHERE entry_id = ?").bind(center.id).first();
        return bad(st ? "這筆資料沒有擷取到可連結的實體" : "這筆資料還沒擷取實體：請在它所在的資料夾按「擷取實體」", 404);
      }
      return bad("找不到這個實體", 404);
    }
    const pending = await db.prepare("SELECT COUNT(*) AS n FROM kg_merge_suggestions WHERE status = 'pending'").first();
    return json({ ...graph, pending_merges: Number(pending?.n || 0) });
  }

  if (path === "/kg/tree" && method === "GET") {
    await kgEnsureTypeDomains(db);
    const { results = [] } = await db.prepare(
      `SELECT k.id, k.name, k.status, COALESCE(g.type_group, k.type_label) AS type_group, d.domain AS domain, COUNT(m.entry_id) AS docs
       FROM kg_entities k LEFT JOIN kg_mentions m ON m.entity_id = k.id LEFT JOIN kg_type_groups g ON g.type_label = k.type_label
       LEFT JOIN kg_type_domains d ON d.type_group = COALESCE(g.type_group, k.type_label)
       WHERE k.status IN ('active', 'candidate') GROUP BY k.id`
    ).all();
    const { results: sources = [] } = await db.prepare("SELECT type_group, source FROM kg_type_domains").all();
    const sourceOf = new Map(sources.map((r) => [r.type_group, r.source]));
    const tree = buildKgTree(results.map((r) => ({ ...r, domain: cleanDomain(r.domain, r.type_group) })));
    for (const d of tree) for (const t of d.types) t.source = sourceOf.get(t.type) || "rule";
    return json({ domains: KG_DOMAINS.map((d) => ({ key: d.key, label: d.label })), tree });
  }

  const kgTypeMatch = path.match(/^\/kg\/types\/(.+)$/);
  if (kgTypeMatch && method === "POST") {
    if (isMcpCaller(url)) return bad("只有使用者本人可以改大類", 403);
    const body = await request.json().catch(() => ({}));
    if (!KG_DOMAIN_KEYS.includes(body.domain)) return bad("domain 要是 project、tech 或 reg");
    const type = decodeURIComponent(kgTypeMatch[1]).slice(0, 40);
    if (!type) return bad("缺少類型");
    await db.prepare(
      `INSERT INTO kg_type_domains (type_group, domain, source, updated_at) VALUES (?, ?, 'user', ?)
       ON CONFLICT(type_group) DO UPDATE SET domain = excluded.domain, source = 'user', updated_at = excluded.updated_at`
    ).bind(type, body.domain, now()).run();
    return json({ ok: true, type, domain: body.domain });
  }

  if (path === "/kg/merges" && method === "GET") {
    const { results = [] } = await db.prepare(
      `SELECT s.id, s.reason, a.id AS a_id, a.name AS a_name, a.type_label AS a_type, b.id AS b_id, b.name AS b_name, b.type_label AS b_type,
              (SELECT COUNT(*) FROM kg_mentions m WHERE m.entity_id = a.id) AS a_docs,
              (SELECT COUNT(*) FROM kg_mentions m WHERE m.entity_id = b.id) AS b_docs
       FROM kg_merge_suggestions s JOIN kg_entities a ON a.id = s.a_id JOIN kg_entities b ON b.id = s.b_id
       WHERE s.status = 'pending' AND a.status = 'active' AND b.status = 'active' ORDER BY s.id LIMIT 100`
    ).all();
    return json({ results });
  }

  const kgMergeMatch = path.match(/^\/kg\/merges\/(\d+)$/);
  if (kgMergeMatch && method === "POST") {
    if (isMcpCaller(url)) return bad("只有使用者本人可以確認合併", 403);
    const body = await request.json().catch(() => ({}));
    const s = await db.prepare("SELECT * FROM kg_merge_suggestions WHERE id = ?").bind(Number(kgMergeMatch[1])).first();
    if (!s) return bad("找不到這筆建議", 404);
    if (s.status !== "pending") return bad("這筆建議已處理", 409);
    const stamp = now();
    if (body.action === "reject") {
      await db.prepare("UPDATE kg_merge_suggestions SET status = 'rejected', reviewed_at = ? WHERE id = ?").bind(stamp, s.id).run();
      return json({ ok: true });
    }
    if (body.action !== "accept") return bad("action 要是 accept 或 reject");
    const a = await db.prepare("SELECT * FROM kg_entities WHERE id = ?").bind(s.a_id).first();
    const b = await db.prepare("SELECT * FROM kg_entities WHERE id = ?").bind(s.b_id).first();
    if (!a || !b || a.status !== "active" || b.status !== "active") return bad("其中一個實體已經不存在或已合併", 409);
    const count = async (id) => Number((await db.prepare("SELECT COUNT(*) AS n FROM kg_mentions WHERE entity_id = ?").bind(id).first())?.n || 0);
    // 保留的名稱：使用者指定 keep_id，否則保留出現較多的那個
    let keep = a, drop = b;
    if (Number(body.keep_id) === Number(b.id) || (!body.keep_id && (await count(b.id)) > (await count(a.id)))) { keep = b; drop = a; }
    const aliases = new Set();
    for (const src of [keep, drop]) { try { for (const x of JSON.parse(src.aliases_json || "[]")) aliases.add(x); } catch { /* 舊資料 */ } }
    aliases.add(drop.name);
    aliases.delete(keep.name);
    await db.prepare(
      `INSERT OR IGNORE INTO kg_mentions (entity_id, entry_id, salience, evidence, type_label, created_at)
       SELECT ?, entry_id, salience, evidence, type_label, created_at FROM kg_mentions WHERE entity_id = ?`
    ).bind(keep.id, drop.id).run();
    await db.prepare("DELETE FROM kg_mentions WHERE entity_id = ?").bind(drop.id).run();
    await db.prepare("UPDATE kg_relations SET subject_id = ? WHERE subject_id = ?").bind(keep.id, drop.id).run();
    await db.prepare("UPDATE kg_relations SET object_id = ? WHERE object_id = ?").bind(keep.id, drop.id).run();
    await db.prepare("DELETE FROM kg_relations WHERE subject_id = object_id").run();
    await db.prepare("UPDATE kg_entities SET status = 'merged', merged_into = ?, updated_at = ? WHERE id = ?").bind(keep.id, stamp, drop.id).run();
    await db.prepare("UPDATE kg_entities SET aliases_json = ?, updated_at = ? WHERE id = ?").bind(JSON.stringify([...aliases]), stamp, keep.id).run();
    await db.prepare("UPDATE kg_merge_suggestions SET status = 'accepted', reviewed_at = ? WHERE id = ?").bind(stamp, s.id).run();
    await db.prepare("UPDATE kg_merge_suggestions SET status = 'obsolete', reviewed_at = ? WHERE status = 'pending' AND (a_id = ? OR b_id = ?)").bind(stamp, drop.id, drop.id).run();
    return json({ ok: true, keep_id: keep.id, keep_name: keep.name, merged: drop.name });
  }

  const kgEntityMatch = path.match(/^\/kg\/entities\/(\d+)$/);
  if (kgEntityMatch && method === "POST") {
    if (isMcpCaller(url)) return bad("只有使用者本人可以修改實體", 403);
    const body = await request.json().catch(() => ({}));
    const id = Number(kgEntityMatch[1]);
    const entity = await db.prepare("SELECT * FROM kg_entities WHERE id = ?").bind(id).first();
    if (!entity) return bad("找不到這個實體", 404);
    if (!["hide", "unhide"].includes(body.action)) return bad("action 要是 hide 或 unhide");
    if (entity.status === "merged") return bad("這個實體已合併到別的名稱", 409);
    await db.prepare("UPDATE kg_entities SET status = ?, updated_at = ? WHERE id = ?").bind(body.action === "hide" ? "hidden" : "active", now(), id).run();
    return json({ ok: true });
  }

  if (path === "/ai-organize" && method === "POST") {
    if (isMcpCaller(url)) return bad("只有使用者本人可以使用 AI 整理", 403);
    if (!env.AI) return bad("尚未啟用 Workers AI", 501);
    const body = await request.json().catch(() => ({}));
    const type = String(body.type || "");
    const id = Number(body.id);
    const wantName = body.want_name !== false;
    const wantMove = body.want_move !== false;
    if (!["attachment", "entry", "folder"].includes(type) || !Number.isSafeInteger(id) || id < 1) return bad("type 或 id 不正確");
    try { await enforceAiSoftBudget(env); }
    catch (err) { return bad(err.message, err.code === "AI_BUDGET_REACHED" ? 429 : 503); }
    const ai = budgetedAi(env);
    const out = { type, id, current: "", name: "", name_note: "", move: null, move_note: "" };
    const { results: folderRows = [] } = await db.prepare(
      "SELECT id, name, parent_id, type, role FROM folders WHERE COALESCE(deleted_at, '') = ''"
    ).all();
    const folders = withPaths(folderRows);
    const folderById = new Map(folders.map((f) => [Number(f.id), f]));
    const realFolders = folders.filter((f) => f.role !== "staging");
    const pathOf = (fid) => folderById.get(Number(fid))?.path || "";

    // 找出可以放進哪些資料夾；new_folder 提議要再確認上層深度與同名
    const resolveMove = async (suggestion, { currentFolderId, depthLimit = ORGANIZE_MAX_DEPTH }) => {
      if (!suggestion) return { move: null, note: "AI 判斷不出適合的位置" };
      if (suggestion.stay) return { move: null, note: suggestion.reason || "目前位置已經合適" };
      if (suggestion.new_folder) {
        const nf = suggestion.new_folder;
        const parent = folderById.get(Number(nf.parent_id));
        if (!parent || parent.depth + 1 > depthLimit) return { move: null, note: "AI 想建立新資料夾，但層級超過上限，請自行決定位置" };
        const plan = await planFolder(db, { name: nf.name, parent_id: nf.parent_id, type: parent.type || "其他" });
        if (plan.conflict) {
          return { move: { folder_id: Number(plan.conflict.id), path: pathOf(plan.conflict.id), reason: suggestion.reason, confidence: "中" }, note: "" };
        }
        if (plan.error) return { move: null, note: `AI 想建立新資料夾「${nf.name}」，但無法建立：${plan.error}` };
        return { move: { new_folder: { name: plan.name, parent_id: nf.parent_id, parent_path: nf.parent_path, type: plan.type }, reason: suggestion.reason }, note: "" };
      }
      return { move: { ...suggestion, current_path: pathOf(currentFolderId) }, note: "" };
    };

    try {
      if (type === "attachment") {
        const att = await activeAttachment(db, id);
        if (!att) return bad("找不到附件", 404);
        out.current = att.filename;
        const entry = await db.prepare("SELECT id, title, body, fields_json, folder_id, created_at FROM entries WHERE id = ?").bind(att.entry_id).first();
        let fields = {};
        try { fields = JSON.parse(entry?.fields_json || "{}"); } catch { fields = {}; }
        const folderPath = entry?.folder_id ? pathOf(entry.folder_id) : "";
        const ruleKey = attachmentRuleKey(att);
        const text = await ensureAttachmentText(env, db, att);
        const entryText = htmlToPlainText(entry?.body || "").slice(0, 1500);
        const sourceUrl = String(fields.source_url || fields.original_url || att.source_url || "");
        if (wantName) {
          if (ruleKey === "doc") {
            if (!text && !sourceUrl) out.name_note = "擷取不到文字也沒有來源網址，無法判斷名稱";
            else {
              const suggestion = await suggestFilename(ai, { filename: att.filename, sourceUrl, folderPath, text });
              if (suggestion.filename) { out.name = suggestion.filename; out.parts = { company: suggestion.company, product: suggestion.product, doc_type: suggestion.doc_type }; out.rule = "公司_產品_文件類型"; }
              else out.name_note = "AI 判斷不出公司或產品，請手動命名";
            }
          } else {
            const subject = await suggestGenericName(ai, {
              kind: ruleKey, current: att.filename, text: text || entryText,
              context: [folderPath && `所在資料夾：${folderPath}`, entry?.title && `所屬記事：${entry.title}`].filter(Boolean).join("；"),
            });
            const name = composeOrganizedName(ruleKey, subject, { filename: att.filename, createdAt: att.created_at });
            if (name) { out.name = name; out.rule = "日期_主題"; } else out.name_note = "資料不足，判斷不出主題（照片請先「擷取文字」，或手動命名）";
          }
          if (out.name && out.name === att.filename) { out.name = ""; out.name_note = "名稱已經符合命名法則"; }
        }
        if (wantMove) {
          const currentId = Number(entry?.folder_id || 0) || null;
          const suggestion = await suggestMove(env, ai, {
            kind: "檔案", entryId: att.entry_id, title: `${att.filename}（所屬記事：${entry?.title || ""}）`, text: [text, entryText].filter(Boolean).join("\n"),
            currentFolderId: currentId, candidates: realFolders,
          });
          const r = await resolveMove(suggestion, { currentFolderId: currentId });
          out.move = r.move; out.move_note = r.note;
          if (out.move) out.move.current_path = out.move.current_path ?? pathOf(currentId);
        }
      } else if (type === "entry") {
        const entry = await db.prepare("SELECT * FROM entries WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(id).first();
        if (!entry) return bad("找不到紀錄", 404);
        out.current = entry.title || "";
        let fields = {};
        try { fields = JSON.parse(entry.fields_json || "{}"); } catch { fields = {}; }
        const { results: atts = [] } = await db.prepare(
          "SELECT filename, ocr_text, transcript FROM attachments WHERE entry_id = ? AND source_pdf_id IS NULL ORDER BY id LIMIT 12"
        ).bind(id).all();
        const text = [htmlToPlainText(entry.body || "").slice(0, 3000), ...atts.map((a) => `${a.filename}：${String(a.ocr_text || a.transcript || "").slice(0, 300)}`)].filter(Boolean).join("\n");
        if (wantName) {
          if (fields._kind === "weekly_report") out.name_note = "週報的標題由系統固定，不改名";
          else if (/^\s*【AI彙整】/.test(entry.title || "")) out.name_note = "【AI彙整】開頭是系統慣例，不改名";
          else {
            const name = cleanName(await suggestGenericName(ai, {
              kind: "entry", current: entry.title, text,
              context: entry.folder_id ? `所在資料夾：${pathOf(entry.folder_id)}` : "",
            }), 60);
            if (name && name !== entry.title) { out.name = name; out.rule = "簡短主題"; }
            else out.name_note = name ? "標題已經合適" : "資料不足，判斷不出主題";
          }
        }
        if (wantMove) {
          const currentId = Number(entry.folder_id || 0) || null;
          const suggestion = await suggestMove(env, ai, { kind: "記事", entryId: id, title: entry.title, text, currentFolderId: currentId, candidates: realFolders });
          const r = await resolveMove(suggestion, { currentFolderId: currentId });
          out.move = r.move; out.move_note = r.note;
          if (out.move) out.move.current_path = out.move.current_path ?? pathOf(currentId);
        }
      } else {
        const folder = folderById.get(id);
        if (!folder) return bad("找不到資料夾", 404);
        out.current = folder.name;
        const siblings = folders.filter((f) => Number(f.parent_id || 0) === Number(folder.parent_id || 0) && Number(f.id) !== id).map((f) => f.name);
        const children = folders.filter((f) => Number(f.parent_id || 0) === id).map((f) => f.name);
        const { results: entryRows = [] } = await db.prepare(
          "SELECT title FROM entries WHERE folder_id = ? AND COALESCE(deleted_at, '') = '' ORDER BY id DESC LIMIT 25"
        ).bind(id).all();
        const { results: fileRows = [] } = await db.prepare(
          `SELECT a.filename FROM attachments a JOIN entries e ON e.id = a.entry_id
            WHERE e.folder_id = ? AND COALESCE(e.deleted_at, '') = '' AND a.source_pdf_id IS NULL ORDER BY a.id DESC LIMIT 25`
        ).bind(id).all();
        const text = [
          `路徑：${folder.path}`, children.length && `子資料夾：${children.slice(0, 30).join("、")}`,
          entryRows.length && `記事：${entryRows.map((r) => r.title).join("、")}`, fileRows.length && `檔案：${fileRows.map((r) => r.filename).join("、")}`,
        ].filter(Boolean).join("\n");
        if (wantName) {
          if (folder.role === "staging") out.name_note = "待分類容器是系統資料夾，不改名";
          else {
            const name = cleanName(await suggestGenericName(ai, { kind: "folder", current: folder.name, text, depth: folder.depth, siblings }), 60);
            if (name && name !== folder.name) { out.name = name; out.rule = `第 ${folder.depth} 層`; }
            else out.name_note = name ? "名稱已經符合命名法則" : "資料不足，判斷不出主題";
          }
        }
        if (wantMove) {
          const sub = folderSubtree(folders, id);
          const candidates = realFolders.filter((f) => !sub.ids.has(Number(f.id)) && f.depth + sub.height <= ORGANIZE_MAX_DEPTH);
          const currentParent = folder.parent_id ? Number(folder.parent_id) : null;
          const suggestion = await suggestMove(env, ai, { kind: "資料夾", title: folder.name, text, currentFolderId: currentParent, candidates, level: folder.depth });
          // 新資料夾放在它底下時，資料夾本身也要塞得進四層：上層深度＋1＋子樹高度
          const r = await resolveMove(suggestion, { currentFolderId: currentParent, depthLimit: ORGANIZE_MAX_DEPTH - sub.height });
          out.move = r.move; out.move_note = r.note;
          if (out.move) out.move.current_path = out.move.current_path ?? (currentParent ? pathOf(currentParent) : "最上層");
        }
      }
    } catch (err) {
      return bad(`AI 整理失敗：${err.message}`, 502);
    }
    return json(out);
  }

  const ocrMatch = path.match(/^\/attachments\/(\d+)\/ocr$/);
  if (ocrMatch && method === "POST") {
    if (!env.FILES) return bad("尚未啟用附件儲存（需 R2）", 501);
    const id = Number(ocrMatch[1]);
    const old = await activeAttachment(db, id);
    if (!old) return bad("找不到附件", 404);
    const isPdf = (old.mime || "") === "application/pdf" || old.filename.toLowerCase().endsWith(".pdf");
    // docx／xlsx／pptx／純文字：直接從檔案結構解出文字，不經過 AI——免費、瞬間、
    // 沒有 OCR 辨識誤差，也不用管 Neurons 額度或軟預算
    const nativeKind = !isPdf ? detectNativeTextKind(old.filename, old.mime) : null;
    if (old.kind !== "photo" && !isPdf && !nativeKind) return bad("只有照片、PDF、Word/Excel/PowerPoint（docx/xlsx/pptx）與純文字檔可以擷取文字");
    const obj = await env.FILES.get(old.key);
    if (!obj) return bad("找不到檔案內容", 404);
    if (nativeKind) {
      let text;
      try {
        text = await extractNativeText(nativeKind, new Uint8Array(await obj.arrayBuffer()));
      } catch (err) {
        // legacy-office（.doc/.xls/.ppt 舊格式）給的是操作指引，不是系統錯誤，用 400
        return bad(err.message, nativeKind === "legacy-office" ? 400 : 502);
      }
      await db.prepare("UPDATE attachments SET ocr_text = ?, ocr_at = ? WHERE id = ?").bind(text, now(), id).run();
      await autoRenameAttachment(db, old, text);
      await logHistory(db, old.entry_id, null, "文件擷取文字", `${old.filename}：${text.slice(0, 60) || "（沒有擷取到文字）"}`);
      await triggerEmbedding(env, { kind: "attachment", id, entryId: old.entry_id, textContent: text });
      return json({ ocr_text: text });
    }
    if (!env.AI) return bad("尚未啟用圖片擷取文字（需 Workers AI）", 501);
    try { await enforceAiSoftBudget(env); }
    catch (err) { return bad(err.message, err.code === "AI_BUDGET_REACHED" ? 429 : 503); }
    if (isPdf) {
      // PDF（文獻、型錄、講義）走 Workers AI 的 toMarkdown 轉文字，內容才進得了搜尋跟 MCP
      const converted = await env.AI.toMarkdown([
        { name: old.filename, blob: new Blob([await obj.arrayBuffer()], { type: "application/pdf" }) },
      ]).catch((err) => { throw new Error(`PDF 轉文字失敗：${err.message}`); });
      // 剝掉 toMarkdown 開頭的檔案 metadata，只留本文；剝完可能是空（圖形型 PDF、
      // 無文字層）→ ocr_at 有時間戳但 ocr_text 空 → 顯示「已整理（沒有文字內容）」
      const pdfText = stripPdfMetadata(converted?.[0]?.data || "").slice(0, 60000);
      await db.prepare("UPDATE attachments SET ocr_text = ?, ocr_at = ? WHERE id = ?").bind(pdfText, now(), id).run();
      await autoRenameAttachment(db, old, pdfText);
      await logHistory(db, old.entry_id, null, "PDF 擷取文字", `${old.filename}：${pdfText.slice(0, 60) || "（沒有擷取到文字，可能是圖形型 PDF）"}`);
      await triggerEmbedding(env, { kind: "attachment", id, entryId: old.entry_id, textContent: pdfText });
      return json({ ocr_text: pdfText });
    }
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const ai = budgetedAi(env);
    const r = await extractImageText(ai, bytes);
    if (!r.ok) return bad(r.error, 502);
    let text = r.text;
    if (old.offset_secs !== null && old.offset_secs !== undefined) {
      // 找同一筆紀錄裡「起始秒數 ≤ 照片秒數」最近的那段錄音（分段錄音的起點都記在 offset_secs）
      const { results: siblings } = await db
        .prepare("SELECT * FROM attachments WHERE entry_id = ? AND kind = 'audio' AND offset_secs IS NOT NULL ORDER BY offset_secs ASC")
        .bind(old.entry_id)
        .all();
      let seg = null;
      for (const a of siblings) {
        if (a.offset_secs <= old.offset_secs) seg = a;
      }
      const transcript = seg ? (seg.transcript || "").trim() : "";
      if (transcript) {
        const relation = await judgeRelation(ai, transcript, text);
        if (relation && !relation.includes("看不出明顯關聯")) {
          text += `\n\n【對話關聯】${relation}（錄音 ${fmtSecs(old.offset_secs)} 時拍攝）`;
        }
      }
    }
    await db.prepare("UPDATE attachments SET ocr_text = ?, ocr_at = ? WHERE id = ?").bind(text, now(), id).run();
    await autoRenameAttachment(db, old, text);
    await logHistory(db, old.entry_id, null, "照片擷取文字", `${old.filename}：${text.slice(0, 60) || "（照片上沒有文字）"}`);
    await triggerEmbedding(env, { kind: "attachment", id, entryId: old.entry_id, textContent: text });
    return json({ ocr_text: text });
  }

  // ---- 匯出：整個資料夾 → Markdown 原料包（給 AI 彙整用）----
  const exportMatch = path.match(/^\/export\/folder\/(\d+)$/);
  if (exportMatch && method === "GET") {
    const id = Number(exportMatch[1]);
    const folder = await db.prepare("SELECT * FROM folders WHERE id = ? AND COALESCE(deleted_at, '') = ''").bind(id).first();
    if (!folder) return bad("找不到資料夾", 404);
    const { results: entries } = await db.prepare(
      "SELECT * FROM entries WHERE folder_id = ? AND COALESCE(deleted_at, '') = '' ORDER BY id"
    ).bind(id).all();
    const lines = [
      `# ${folder.name}（${folder.type}）`,
      ``,
      `> 隨身記事本原始資料匯出｜共 ${entries.length} 筆紀錄｜匯出於 ${now()}`,
      `> 這是現場採集的 raw data（速記、錄音轉文字、照片時間點），`,
      `> 請依內容彙整成一份結構清楚的報告。照片無法直接檢視，`,
      `> 但每張都標注了「錄音第幾分幾秒拍攝」，可對照轉錄文字判斷拍攝當下的語境。`,
      ``,
    ];
    for (const e of entries) {
      const { results: atts } = await db.prepare("SELECT * FROM attachments WHERE entry_id = ? ORDER BY id").bind(e.id).all();
      lines.push(`---`, ``, `## ${e.title || "（未命名紀錄）"}`, ``, `建立：${e.created_at}${e.updated_at ? `｜更新：${e.updated_at}` : ""}`);
      const fields = JSON.parse(e.fields_json || "{}");
      const isWeeklyReport = fields._kind === "weekly_report";
      // 一般記事保留欄位列表；週報欄位本身就是完整文件，若再列一次欄位、
      // 接著又輸出 body，會把整份週報重複兩遍，而且可能把舊 body 一併帶出。
      const filled = isWeeklyReport
        ? []
        : Object.entries(fields).filter(([key, v]) => !key.startsWith("_") && v && String(v).trim());
      if (filled.length) {
        lines.push(``);
        for (const [k, v] of filled) lines.push(`- **${k}**：${v}`);
      }
      const canonicalBody = canonicalEntryBody(e);
      const bodyOut = e.body_format === "html" ? htmlToPlainText(canonicalBody) : canonicalBody;
      if (bodyOut) lines.push(``, bodyOut);
      const audios = atts.filter((a) => a.kind === "audio");
      const photos = atts.filter((a) => a.kind === "photo");
      const files = atts.filter((a) => a.kind === "file");
      if (audios.length) {
        lines.push(``, `### 錄音轉文字`);
        for (const a of audios) {
          const label = a.offset_secs !== null ? `（起於 ${fmtSecs(a.offset_secs)}）` : "";
          lines.push(``, `**${a.filename}**${label}`, a.transcript ? a.transcript : "（尚未轉文字）");
        }
      }
      if (photos.length) {
        lines.push(``, `### 照片（共 ${photos.length} 張）`);
        for (const a of photos) {
          const when = a.offset_secs !== null ? `錄音 ${fmtSecs(a.offset_secs)} 時拍攝` : a.created_at;
          lines.push(`- ${a.filename}｜${when}${a.category ? `｜分類：${a.category}` : ""}`);
          if (a.ocr_text) lines.push(`  - 照片內文字（AI 擷取）：${a.ocr_text.replace(/\n+/g, " ／ ")}`);
        }
      }
      if (files.length) {
        lines.push(``, `### 其他檔案`);
        for (const a of files) {
          lines.push(`- ${a.filename}（${(a.size / 1024 / 1024).toFixed(1)}MB）`);
          const fileText = stripPdfMetadata(a.ocr_text || ""); // 剝掉 PDF metadata 雜訊再匯出
          if (fileText) lines.push(`  - 檔案內容（AI 擷取）：${fileText.slice(0, 8000).replace(/\n+/g, " ／ ")}`);
        }
      }
      lines.push(``);
    }
    // UTF-8 BOM：部分 Windows 瀏覽器／文字工具即使看到 charset=utf-8，仍會
    // 把直接開啟的 .md 猜成 ANSI/Big5。BOM 不改內容，只讓解碼器明確使用 UTF-8。
    return new Response(`\uFEFF${lines.join("\n")}`, {
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename="fieldlog-folder-${id}.md"`,
      },
    });
  }

  return bad("不存在的 API 路徑", 404);
}

// App 殼：這幾個檔案幾乎每次部署都會變。Cloudflare Assets 預設的快取表頭
// 是為了長年不變的靜態檔案設計的，套在這幾個檔案上就會讓瀏覽器／CDN 快取住
// 舊版本——部署明明是最新的，使用者卻看到舊介面，而且沒有任何錯誤訊息。
// 要進到這裡強制蓋掉表頭，前提是 wrangler.jsonc 的 run_worker_first 要包含這些路徑
// （不然 Cloudflare Assets 會直接回應，Worker 根本不會執行）。
const NO_CACHE_SHELL_PATHS = new Set([
  "/", "/index.html", "/app.js", "/style.css",
  "/pdf-editor.js", "/home.css", "/sw.js", "/manifest.json",
  "/help.html", "/wiki.html", "/patrol.html", "/pm.html", "/aging.html",
]);

async function noStoreAsset(request, env) {
  const response = await env.ASSETS.fetch(request);
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store, no-cache, must-revalidate, max-age=0");
  headers.set("pragma", "no-cache");
  return new Response(response.body, { status: response.status, headers });
}

/** v270 信任裝置補發的 Session／裝置 cookie 掛到回應上（沒有就原樣回傳）。 */
function withIdentityCookies(response, identity) {
  if (!identity?.setCookies?.length) return response;
  const headers = new Headers(response.headers);
  for (const cookie of identity.setCookies) headers.append("set-cookie", cookie);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** v270 登入時勾了「記住這台裝置」→ 建一筆信任裝置並附上 cookie。 */
async function rememberDeviceIfAsked(env, request, headers, fieldPin, body) {
  if (body?.remember !== true) return false;
  const token = await createTrustedDevice(env.DB, fieldPin, deviceLabel(request, body.device_label));
  headers.append("set-cookie", deviceCookie(token));
  return true;
}

function secureResponse(response) {
  const headers = securityHeaders(new Headers(response.headers));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function privateIdentity(request, env, url) {
  const access = await verifyAccessRequest(request, env);
  if (access.configured) return access;
  const pin = (env.FIELD_PIN || "").trim();
  if (!pin) return { ok: false, error: "尚未設定 FIELD_PIN 或 Cloudflare Access" };
  if (await verifyLegacySession(request, pin)) return { ok: true, email: "legacy-session" };
  const given = (request.headers.get("x-pin") || url.searchParams.get("pin") || "").trim();
  if (given === pin) return { ok: true, email: "legacy-pin" };
  // v270 信任裝置：Session 過期但這台裝置被記住 → 直接補發 Session，不跳登入畫面
  if (!isMcpCaller(url)) {
    const device = await useTrustedDevice(env.DB, pin, request);
    if (device) {
      const session = await createLegacySession(pin, SESSION_TTL_SECONDS);
      return { ok: true, email: "trusted-device", setCookies: [sessionCookie(session), deviceCookie(device.token)] };
    }
  }
  return { ok: false, error: "PIN 錯誤或未提供" };
}

function aiSummaryAgentIdentity(request, env, url) {
  const allowed = url.pathname === "/api/ai-summary/jobs"
    || /^\/api\/entries\/\d+\/ai-note$/.test(url.pathname);
  if (!allowed) return null;
  const configured = String(env.AI_SUMMARY_TOKEN || "").trim();
  const authorization = String(request.headers.get("authorization") || "");
  const given = authorization.replace(/^Bearer\s+/i, "").trim();
  return configured && given === configured ? { ok: true, email: "claude-ai-agent" } : null;
}

/** 附件的可讀文字：已有的 OCR／逐字稿優先；PDF 與 Office 文件現場擷取並存起來（之後搜尋也用得到）。 */
async function ensureAttachmentText(env, db, att) {
  let text = String(att.ocr_text || att.transcript || "").trim();
  const id = Number(att.id);
  const isPdf = (att.mime || "") === "application/pdf" || /\.pdf$/i.test(att.filename || "");
  const nativeKind = !isPdf ? detectNativeTextKind(att.filename, att.mime) : null;
  if (!text && env.FILES && (isPdf || (nativeKind && nativeKind !== "legacy-office"))) {
    const obj = await env.FILES.get(att.key);
    if (obj) {
      try {
        if (isPdf) {
          const converted = await env.AI.toMarkdown([{ name: att.filename, blob: new Blob([await obj.arrayBuffer()], { type: "application/pdf" }) }]);
          text = stripPdfMetadata(converted?.[0]?.data || "").slice(0, 60000);
        } else {
          text = (await extractNativeText(nativeKind, new Uint8Array(await obj.arrayBuffer()))).trim();
        }
        await env.DB.prepare("UPDATE attachments SET ocr_text = ?, ocr_at = ? WHERE id = ?").bind(text, now(), id).run();
        await triggerEmbedding(env, { kind: "attachment", id, entryId: att.entry_id, textContent: text });
      } catch { /* 擷取失敗就只用檔名與來源網址判斷 */ }
    }
  }
  return text;
}

async function handleSession(request, env) {
  if (env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) return bad("已啟用 Cloudflare Access，不接受 PIN Session", 404);
  await ensureSchema(env.DB, now());
  const headers = new Headers({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  if (request.method === "DELETE") {
    // 登出＝同時忘記這台裝置（不然下次開啟又會自動登入）
    const pinForLogout = String(env.FIELD_PIN || "").trim();
    const deviceId = pinForLogout ? await currentDeviceId(env.DB, pinForLogout, request) : null;
    if (deviceId) await removeTrustedDevice(env.DB, deviceId);
    headers.append("set-cookie", "__Host-myw_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict");
    headers.append("set-cookie", clearDeviceCookie());
    return new Response(JSON.stringify({ ok: true }), { headers });
  }
  if (request.method !== "POST") return bad("只接受 POST", 405);
  const fieldPin = String(env.FIELD_PIN || "").trim();
  if (!fieldPin) return bad("尚未設定登入方式", 401);
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const clientKey = await sha256Hex(`${ip}:${fieldPin}`);
  const attempt = await env.DB.prepare("SELECT * FROM auth_attempts WHERE client_key = ?").bind(clientKey).first();
  if (attempt?.blocked_until && Date.parse(attempt.blocked_until) > Date.now()) return bad("登入嘗試過多，請稍後再試", 429);
  const body = await request.json().catch(() => ({}));
  if (String(body.pin || "").trim() !== fieldPin) {
    const activeWindow = attempt && Date.now() - Date.parse(attempt.window_started_at) < 10 * 60 * 1000;
    const failures = activeWindow ? Number(attempt.failures || 0) + 1 : 1;
    const blockedUntil = failures >= 5 ? new Date(Date.now() + 15 * 60 * 1000).toISOString() : "";
    await env.DB.prepare(
      `INSERT INTO auth_attempts (client_key, failures, window_started_at, blocked_until) VALUES (?, ?, ?, ?)
       ON CONFLICT(client_key) DO UPDATE SET failures = excluded.failures, window_started_at = excluded.window_started_at, blocked_until = excluded.blocked_until`
    ).bind(clientKey, failures, activeWindow ? attempt.window_started_at : new Date().toISOString(), blockedUntil).run();
    return bad(failures >= 5 ? "登入嘗試過多，已暫時鎖定" : "PIN 錯誤", failures >= 5 ? 429 : 401);
  }
  await env.DB.prepare("DELETE FROM auth_attempts WHERE client_key = ?").bind(clientKey).run();
  const session = await createLegacySession(fieldPin, SESSION_TTL_SECONDS);
  headers.append("set-cookie", sessionCookie(session));
  const remembered = await rememberDeviceIfAsked(env, request, headers, fieldPin, body);
  return new Response(JSON.stringify({ ok: true, expires_in: SESSION_TTL_SECONDS, remembered }), { headers });
}

/**
 * v246 Face ID 登入：不需要先登入（它就是登入），所以放在驗證閘門之前。
 * 換到的 Session 跟 PIN 登入完全相同；失敗過多會跟 PIN 一樣暫時鎖定。
 */
async function handlePasskeyLogin(request, env, url) {
  if (env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) return bad("已啟用 Cloudflare Access，不接受 Passkey 登入", 404);
  if (isMcpCaller(url)) return bad("不開放", 403);
  const fieldPin = String(env.FIELD_PIN || "").trim();
  if (!fieldPin) return bad("尚未設定登入方式", 401);
  await ensureSchema(env.DB, now());
  const headers = new Headers({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  if (request.method !== "POST") return bad("只接受 POST", 405);
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const clientKey = await sha256Hex(`passkey:${ip}:${fieldPin}`);
  const attempt = await env.DB.prepare("SELECT * FROM auth_attempts WHERE client_key = ?").bind(clientKey).first();
  if (attempt?.blocked_until && Date.parse(attempt.blocked_until) > Date.now()) return bad("登入嘗試過多，請稍後再試", 429);

  if (url.pathname === "/api/passkey/login/options") {
    const any = await env.DB.prepare("SELECT id FROM passkeys LIMIT 1").first();
    if (!any) return bad("尚未啟用 Face ID 登入", 404);
    return new Response(JSON.stringify({ ok: true, options: loginOptions(await issueChallenge(env.DB, "login"), url) }), { headers });
  }

  const body = await request.json().catch(() => ({}));
  try {
    await verifyAssertion(env.DB, body, url);
  } catch (error) {
    const activeWindow = attempt && Date.now() - Date.parse(attempt.window_started_at) < 10 * 60 * 1000;
    const failures = activeWindow ? Number(attempt.failures || 0) + 1 : 1;
    const blockedUntil = failures >= 8 ? new Date(Date.now() + 15 * 60 * 1000).toISOString() : "";
    await env.DB.prepare(
      `INSERT INTO auth_attempts (client_key, failures, window_started_at, blocked_until) VALUES (?, ?, ?, ?)
       ON CONFLICT(client_key) DO UPDATE SET failures = excluded.failures, window_started_at = excluded.window_started_at, blocked_until = excluded.blocked_until`
    ).bind(clientKey, failures, activeWindow ? attempt.window_started_at : new Date().toISOString(), blockedUntil).run();
    return bad(`Face ID 登入失敗：${error.message}`, failures >= 8 ? 429 : 401);
  }
  await env.DB.prepare("DELETE FROM auth_attempts WHERE client_key = ?").bind(clientKey).run();
  const session = await createLegacySession(fieldPin, SESSION_TTL_SECONDS);
  headers.append("set-cookie", sessionCookie(session));
  const remembered = await rememberDeviceIfAsked(env, request, headers, fieldPin, body);
  return new Response(JSON.stringify({ ok: true, expires_in: SESSION_TTL_SECONDS, remembered }), { headers });
}

const FILENAME_MAINTENANCE_KEY = "maintenance.filename_cleanup";
const FILENAME_MAINTENANCE_VERSION = "2026-08-24-v1";

/**
 * 舊附件整理屬於一次性資料維護，不是前臺功能。
 *
 * 版本存在 D1，只有排程成功完成後才寫入；失敗時隔天可重試。這避免原本以
 * localStorage 判斷造成每台電腦、每個瀏覽器各自重跑一次全庫掃描。
 */
async function runFilenameMaintenanceOnce(env) {
  const state = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
    .bind(FILENAME_MAINTENANCE_KEY).first();
  if (state?.value === FILENAME_MAINTENANCE_VERSION) {
    return { ok: true, skipped: true, version: FILENAME_MAINTENANCE_VERSION };
  }

  // 直接呼叫同一個後端處理器，不經網路，也不需要使用者登入或開啟資料夾。
  const request = new Request("https://fieldlog.internal/api/attachments/rename-existing", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const response = await handleApi(request, env, new URL(request.url), { email: "scheduled-maintenance" });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) {
    throw new Error(result.error || `檔名整理回傳 HTTP ${response.status}`);
  }

  await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).bind(FILENAME_MAINTENANCE_KEY, FILENAME_MAINTENANCE_VERSION, now()).run();
  return { ...result, version: FILENAME_MAINTENANCE_VERSION };
}

/**
 * 每日免費額度在 00:00 UTC（台灣 08:00）重置後，依最舊錄音優先補跑。
 * 每個 entry 仍走既有 auto-transcribe 端點，沿用額度預估、reservation 防重與
 * 逐字稿文件重建，不另寫一套會逐漸分岔的轉錄邏輯。
 */
export async function runPendingAudioTranscriptions(env) {
  if (!env.AI || !env.FILES) return { processed: 0, skipped: "not_configured" };
  if (await transcriptionPausedToday(env.DB)) return { processed: 0, stopped: true, reason: "paused_today" };
  const recovered = await recoverPreviousDayTranscriptionClaims(env.DB);

  const { results: entries } = await env.DB.prepare(
    `SELECT a.entry_id, MIN(a.created_at) AS first_audio_at
       FROM attachments a
       JOIN entries e ON e.id = a.entry_id
      WHERE a.kind = 'audio'
        AND COALESCE(a.transcript, '') = ''
        AND COALESCE(a.transcribed_at, '') = ''
        AND (a.duration_secs > 0 OR (a.duration_secs IS NULL AND a.size > 0))
        AND COALESCE(e.deleted_at, '') = ''
      GROUP BY a.entry_id
      ORDER BY first_audio_at, a.entry_id
      LIMIT 100`
  ).all();

  let processed = 0;
  let visited = 0;
  for (const row of entries || []) {
    visited++;
    const request = new Request(`https://fieldlog.internal/api/entries/${row.entry_id}/auto-transcribe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const response = await handleApi(request, env, new URL(request.url), { email: "scheduled-transcription" });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 429 || isRetryableTranscriptionError(result.error)) {
        await pauseTranscriptionForToday(env.DB);
        return { processed, visited, recovered, stopped: true, reason: result.error || "quota" };
      }
      console.error(JSON.stringify({ event: "scheduled_transcription_entry_failed", entry_id: row.entry_id, error: result.error || response.status }));
      continue;
    }
    processed += Number(result.processed || 0);
    if (result.stopped) return { processed, visited, recovered, stopped: true, reason: result.reason || "quota" };
  }
  return { processed, visited, recovered, stopped: false };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/session") return secureResponse(await handleSession(request, env));
    if (url.pathname === "/api/passkey/login/options" || url.pathname === "/api/passkey/login") {
      return secureResponse(await handlePasskeyLogin(request, env, url));
    }
    // /wiki/* 是個人知識庫內容（wrangler run_worker_first 導進來的），
    // 與 API 同一套 PIN 驗證，通過才放行到靜態資產
    if (url.pathname.startsWith("/wiki/")) {
      const identity = await privateIdentity(request, env, url);
      if (!identity.ok) return secureResponse(bad(identity.error, 401));
      return withIdentityCookies(secureResponse(await env.ASSETS.fetch(new Request(new URL(url.pathname, url.origin), request))), identity);
    }
    if (NO_CACHE_SHELL_PATHS.has(url.pathname)) {
      return secureResponse(await noStoreAsset(request, env));
    }
    if (url.pathname.startsWith("/api/")) {
      // Claude Agent 只能用專用 token 存取待整理清單與 AI 筆記寫回；其餘 API
      // 仍走原有 Access/PIN，不因外部自動化而擴權。
      const identity = aiSummaryAgentIdentity(request, env, url) || await privateIdentity(request, env, url);
      if (!identity.ok) return secureResponse(bad(identity.error, 401));
      try {
        return withIdentityCookies(secureResponse(await handleApi(request, env, url, identity)), identity);
      } catch (err) {
        return withIdentityCookies(secureResponse(bad(`伺服器錯誤：${err.message}`, 500)), identity);
      }
    }
    return secureResponse(await env.ASSETS.fetch(request));
  },

  // 每天自動同步 sources 表裡的外部來源（cron 排程見 wrangler.jsonc 的 triggers；
  // 0 18 * * * UTC＝台灣時間 02:00）。「記得手動跑同步」不是機制——沒人記得跑，
  // 資料就永遠停在最後一次手動的那天。錯誤處理在 syncSources 裡：單一來源失敗
  // 不中斷其他來源，結果一律記進 sync_log，事後用 MCP 的 sync_status 就查得到。
  async scheduled(event, env) {
    await ensureSchema(env.DB, now());
    if (event?.cron === TRANSCRIPTION_RETRY_CRON) {
      try {
        const transcription = await runPendingAudioTranscriptions(env);
        console.log(JSON.stringify({ event: "scheduled_transcription_complete", ...transcription }));
      } catch (err) {
        console.error(JSON.stringify({ event: "scheduled_transcription_failed", error: err.message }));
      }
      return;
    }
    try {
      await syncSources(env.DB, {});
    } catch (err) {
      // 外部來源同步失敗不能阻止垃圾桶到期清理；兩件維護工作互不依賴。
      console.error(JSON.stringify({ event: "source_sync_failed", error: err.message }));
    }
    // 一次性的資料夾分類重整（2026-08-08）。自帶標記、只會真的套用一次，
    // 之後每天的排程呼叫都是立即返回的無事發生，跟上面的同步分開 try，
    // 不讓一次性遷移失敗連帶擋到當天的同步。
    try {
      await applyFolderReorg20260808(env.DB, now());
    } catch (err) {
      console.error("資料夾分類重整失敗", err);
    }
    // 舊附件檔名與完全相同的重複檔只需整理一次。新附件在上傳／文字擷取流程
    // 已逐檔自動命名與防重，不需要每天全庫掃描。
    try {
      const cleanup = await runFilenameMaintenanceOnce(env);
      if (!cleanup.skipped) console.log(JSON.stringify({ event: "filename_maintenance_complete", ...cleanup }));
    } catch (err) {
      console.error(JSON.stringify({ event: "filename_maintenance_failed", error: err.message }));
    }
    // v262 關鍵字特徵分類（取代 v142 B 模式）：只在工作日（台灣週一至週五、非國定假日）執行。
    // 這個排程是 UTC 18:00＝台灣隔天 02:00，所以用「現在」換算台灣日期判斷。
    // 處理待分類與沒有資料夾的記事（含週末、假日累積下來的），並存一份詞典管理員的排名快照。
    try {
      const day = await isWorkday(env.DB);
      if (!day.workday) {
        console.log(JSON.stringify({ event: "keyword_filing_skipped", date: day.date, reason: day.reason }));
      } else {
        if (!env.AI) throw new Error("Workers AI 未配置");
        await enforceAiSoftBudget(env);
        const filing = await runKeywordFiling(env, {
          stamp: now(), runAi: (model, input) => budgetedAi(env).run(model, input), logHistory,
        });
        const snapshot = await snapshotRanking(env.DB, { date: day.date });
        const links = await syncKeywordLinks(env.DB, now()).catch((err) => ({ error: err.message }));
        const cases = await syncCaseKeywords(env.DB, now()).catch((err) => ({ error: err.message }));
        console.log(JSON.stringify({ event: "keyword_filing_complete", date: day.date, checked: filing.checked, moved: filing.moved, errors: filing.errors, snapshot, links, cases }));
      }
    } catch (err) {
      console.error(JSON.stringify({ event: "keyword_filing_schedule_failed", error: err.message }));
    }
    // 2026-12-11：長儒要求「刪除＝移到垃圾桶，不可完全刪除」。排程不再自動
    // 永久刪除放滿 60 天的垃圾桶項目（原本呼叫 lib/trash.js purgeExpiredTrash）。
    // 手動永久刪除的去留另案檢討。
  },
};
