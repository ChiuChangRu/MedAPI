// ===== 隨身記（fieldlog）=====
// 採集優先：先記再說，分類與移動留到之後處理。

const $ = (id) => document.getElementById(id);

// 這份 app.js 的版本。要跟 worker.js 的 UI_VERSION、index.html 的 ?v=、
// sw.js 的 CACHE 名稱一致（有測試在把關）。
// 為什麼需要：曾經發生「Cloudflare 部署確認是最新版，但瀏覽器跑的是快取住的舊
// app.js」，而畫面上完全看不出版本，只能靠反覆試誤。現在啟動時會跟伺服器對版，
// 不一致就直接在畫面上講，並給一顆按鈕清掉 service worker 與快取。
const APP_VERSION = "270";

// 工作分類是虛擬顯示層；分類內仍採四層知識架構，既有 parent_id 不需改動。
const MAX_FOLDER_DEPTH = 4;
const LEVEL_HINTS = {
  1: "分類內的主題／專案",
  2: "文件類型",
  3: "主題／試驗／標準系列",
  4: "年份／版本／特定文件群",
};

// 分類字典——從 /api/categories 載入，使用者可以自己增刪改（見「管理分類」）。
// 下面那份寫死的清單只是 API 讀不到時的退路，不是真相來源；平常都以 API 為準。
let CATEGORIES = { folder_type: [], device: [] };

// API 讀不到分類時的退路（離線、或第一次啟動還沒建表），至少讓建資料夾不會壞掉
const FALLBACK_FOLDER_TYPES = [
  { level: 0, name: "參展", icon: "🏢", note: "展會與廠商", fields: ["廠商名", "攤位", "目標", "取得資料", "下一步"] },
  { level: 0, name: "拜訪", icon: "🤝", note: "客戶與供應商", fields: ["對象", "聯絡人", "討論事項", "結論", "待辦"] },
  { level: 0, name: "實驗", icon: "🧪", note: "條件與結果", fields: ["主題", "條件／參數", "觀察結果", "判定", "下次調整"] },
  { level: 0, name: "上課", icon: "🎓", note: "課程與筆記", fields: ["課程名", "講者", "重點", "待查資料"] },
  { level: 0, name: "會議", icon: "👥", note: "決議與待辦", fields: ["會議主題", "與會者", "討論事項", "決議", "待辦／負責人"] },
  { level: 0, name: "查廠", icon: "🔎", note: "查核與改善", fields: ["廠商／廠區", "查核範圍", "觀察結果", "缺失／風險", "改善追蹤"] },
  { level: 0, name: "標準", icon: "📐", note: "ISO／ASTM 等規範", fields: ["標準編號", "版本／年份", "適用範圍", "關鍵要求", "對應產品／實驗"] },
  { level: 0, name: "廠商", icon: "🏭", note: "供應商與產品", fields: ["攤位／位置", "國家", "產品", "聯絡窗口", "評估結果"] },
  { level: 0, name: "專利", icon: "💡", note: "專利與技術", fields: ["專利號", "申請／公告日", "專利權人", "技術重點", "與我方關聯"] },
  { level: 0, name: "其他", icon: "🗂️", note: "自由分類", fields: [] },
];

function folderTypes() {
  return CATEGORIES.folder_type.length ? CATEGORIES.folder_type : FALLBACK_FOLDER_TYPES;
}

/** 這個分類的記事欄位模板 */
function templateFor(type) {
  const found = folderTypes().find((item) => item.name === type);
  return found ? found.fields || [] : [];
}

/** 建第 N 層資料夾時可以選的分類：該層專屬 ＋ level 0 的通用分類 */
function choicesForLevel(level) {
  const wanted = Math.min(MAX_FOLDER_DEPTH, Math.max(1, Number(level || 1)));
  const list = folderTypes().filter((item) => item.level === wanted);
  const general = folderTypes().filter((item) => item.level === 0);
  return [...list, ...general];
}

/** 色系分類的卡片底色（未分類或 misc／透明不覆蓋，維持預設白底），純色碼，不含 style= 包裝——
 * 呼叫端如果自己還要加別的 inline style（例如樹狀縮排的 margin-left），要合併成同一個 style
 * 屬性，不能各自輸出一個 style="..."：同一個元素出現兩個 style 屬性時瀏覽器只認第一個，
 * 第二個會被靜默忽略（2026-08-09 樹狀清單上線時就是這樣把顏色弄不見的）。 */
function folderCategoryBg(f) {
  const section = folderSectionKey(f);
  const meta = FOLDER_CATEGORY_META[section];
  if (!meta || section === "misc" || meta.bg === "transparent") return "";
  return meta.bg;
}

/** 給只需要單獨這一個 style 屬性的呼叫端用（沒有其他 inline style 要合併時） */
function folderCategoryStyle(f) {
  const bg = folderCategoryBg(f);
  return bg ? ` style="background:${bg}"` : "";
}

/** 色系分類徽章：未分類或 misc 不顯示，避免每個資料夾都掛一個「暫存／其他」而失去辨識度 */
function folderCategoryChipHtml(f) {
  const section = folderSectionKey(f);
  const meta = FOLDER_CATEGORY_META[section];
  if (!meta || section === "misc") return "";
  return `<span class="folder-category">${esc(meta.label)}</span>`;
}

/** 分類排序用的位置（資料夾清單依分類分群時用） */
function typeOrderOf(type) {
  const index = folderTypes().findIndex((item) => item.name === type);
  return index < 0 ? 999 : index;
}

// 資料夾的色系分組（folders.category，2026-08-08 分類重整）。跟上面的
// folder_type／typeOrderOf（既有的「活動性質」欄位，例如「參展／實驗／
// 會議」）是完全不同的軸，這裡刻意不共用同一份清單——category 是固定的
// 八個工作分類，不像 type 可以在「管理分類」裡自由增刪。這是虛擬顯示層，
// 不占用 folders.parent_id 的四層知識架構。
const WORK_SECTION_ORDER = ["project", "training", "admin", "literature", "routine_report", "ai_adoption", "qa_reg", "misc"];
const FOLDER_CATEGORY_META = {
  project: { label: "專案", icon: "🧩", bg: "#FEE2E2", accent: "#DC2626", rank: 1 },
  training: { label: "教育訓練", icon: "🎓", bg: "#DCFCE7", accent: "#15803D", rank: 2 },
  admin: { label: "行政", icon: "🏢", bg: "#FEF9C3", accent: "#A16207", rank: 3 },
  literature: { label: "文獻", icon: "📚", bg: "#DBEAFE", accent: "#1D4ED8", rank: 4 },
  routine_report: { label: "例行報告", icon: "📊", bg: "#EDE9FE", accent: "#6D28D9", rank: 5 },
  ai_adoption: { label: "AI導用", icon: "✨", bg: "#CCFBF1", accent: "#0F766E", rank: 6 },
  qa_reg: { label: "法規", icon: "⚖️", bg: "#FFEDD5", accent: "#C2410C", rank: 7 },
  misc: { label: "其他", icon: "🗂️", bg: "transparent", accent: "#64748B", rank: 8 },
};

/** 還沒設定 category 的資料夾（NULL）當 misc 處理，排在最後，不排最前面造成視覺混亂 */
function categoryRankOf(category) {
  return FOLDER_CATEGORY_META[category]?.rank ?? FOLDER_CATEGORY_META.misc.rank;
}

async function loadCategories() {
  try {
    const data = await api("/categories");
    const all = data.categories || [];
    CATEGORIES = {
      folder_type: all.filter((item) => item.kind === "folder_type"),
      device: all.filter((item) => item.kind === "device"),
    };
  } catch (err) {
    console.error("分類清單載入失敗，改用內建預設清單", err);
  }
}

let FOLDERS = [];
let CURRENT_FOLDER = null; // 開啟中的資料夾物件
const RECENT_FOLDER_STORAGE_KEY = "fieldlog_recent_folder_ids";
const RECENT_FOLDER_LIMIT = 5;

/**
 * 最近使用目錄是介面捷徑，不是文件內容，因此存在瀏覽器即可，不替資料庫增加一張
 * 只服務首頁的表。只存 id、不存名稱或路徑：資料夾改名或搬家後，首頁會用目前的
 * FOLDERS 重新算出正確顯示；已刪除／已無權限的 id 也會在 render 時剔除。
 */
function readRecentFolderIds() {
  try {
    const parsed = JSON.parse(localStorage.getItem(RECENT_FOLDER_STORAGE_KEY) || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0)
      .filter((id, index, ids) => ids.indexOf(id) === index)
      .slice(0, RECENT_FOLDER_LIMIT);
  } catch {
    return [];
  }
}

function saveRecentFolderIds(ids) {
  try {
    localStorage.setItem(RECENT_FOLDER_STORAGE_KEY, JSON.stringify(ids.slice(0, RECENT_FOLDER_LIMIT)));
  } catch {
    // 無痕模式或瀏覽器停用儲存時，捷徑不應阻斷資料夾本身的開啟。
  }
}

// 便利貼要把「最近開的資料夾」與「最近開的記事」混在一起照時間排，所以另外
// 記每個資料夾的最後開啟時間；舊資料沒有時間就沿用原本的先後順序。
const RECENT_FOLDER_AT_KEY = "fieldlog_recent_folder_at";
const RECENT_ENTRY_STORAGE_KEY = "fieldlog_recent_entries";
const RECENT_ENTRY_LIMIT = 5;

function readJsonStorage(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "null");
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function writeJsonStorage(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 捷徑存不了不影響本體 */ }
}

/** 記事只存 id、標題與所在資料夾的快照；標題以最後一次開啟時為準，找不到時點了會自動剔除。 */
function readRecentEntries() {
  const list = readJsonStorage(RECENT_ENTRY_STORAGE_KEY, []);
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => item && Number.isInteger(Number(item.id)) && Number(item.id) > 0)
    .filter((item, index, all) => all.findIndex((other) => Number(other.id) === Number(item.id)) === index)
    .slice(0, RECENT_ENTRY_LIMIT);
}

function rememberRecentEntry(entry) {
  const id = Number(entry?.id);
  if (!Number.isInteger(id) || id <= 0) return;
  const item = { id, title: String(entry.title || "（未命名）"), folderId: entry.folder_id ?? null, at: Date.now() };
  writeJsonStorage(RECENT_ENTRY_STORAGE_KEY,
    [item, ...readRecentEntries().filter((other) => Number(other.id) !== id)].slice(0, RECENT_ENTRY_LIMIT));
  renderRecentFolders();
}

function forgetRecentEntry(id) {
  writeJsonStorage(RECENT_ENTRY_STORAGE_KEY, readRecentEntries().filter((item) => Number(item.id) !== Number(id)));
  renderRecentFolders();
}

function recentFolders() {
  const storedIds = readRecentFolderIds();
  const byId = new Map(FOLDERS.map((folder) => [Number(folder.id), folder]));
  const folders = storedIds.map((id) => byId.get(id)).filter(Boolean);
  const validIds = folders.map((folder) => Number(folder.id));
  if (validIds.length !== storedIds.length) saveRecentFolderIds(validIds);
  return folders;
}

// 便利貼風格比照「PDCA 品質輔助系統」工具卡：粉彩紙色＋深色線條插圖。
// 紙色與分類的語意色同一色相，只是調淡，首頁的色系分類仍一眼對得上。
const STICKY_PAPER = {
  project: "#F9D9DF", training: "#D5F0DC", admin: "#FBF1B9", literature: "#D7E9F8",
  routine_report: "#E4E0F6", ai_adoption: "#D2EEEA", qa_reg: "#F8DDCB", misc: "#E3E8EE",
};
const STICKY_SVG = (body) => `<svg viewBox="0 0 48 48" fill="none" stroke="#1F2933" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const STICKY_ICONS = {
  project: STICKY_SVG('<rect x="11" y="9" width="26" height="32" rx="3"/><path d="M18 9v-2h12v2"/><path d="M17 22l4 4 8-9"/><path d="M17 33h14"/>'),
  training: STICKY_SVG('<path d="M4 19l20-9 20 9-20 9z"/><path d="M12 23v9c0 3 5 6 12 6s12-3 12-6v-9"/><path d="M44 19v11"/><circle cx="44" cy="32" r="1.6" fill="#1F2933"/>'),
  admin: STICKY_SVG('<rect x="10" y="8" width="20" height="33" rx="1.5"/><path d="M30 18h9v23H30"/><path d="M15 14h3M22 14h3M15 20h3M22 20h3M15 26h3M22 26h3"/><path d="M17 41v-7h6v7"/>'),
  literature: STICKY_SVG('<path d="M24 13c-4-3-10-4-17-3v26c7-1 13 0 17 3 4-3 10-4 17-3V10c-7-1-13 0-17 3z"/><path d="M24 13v26"/><path d="M12 17h7M12 22h7M29 17h7M29 22h7"/>'),
  routine_report: STICKY_SVG('<path d="M7 40h34"/><rect x="10" y="26" width="6" height="14"/><rect x="21" y="18" width="6" height="22"/><rect x="32" y="11" width="6" height="29"/><circle cx="13" cy="20" r="1.6" fill="#1F2933"/><circle cx="24" cy="12" r="1.6" fill="#1F2933"/><circle cx="35" cy="6" r="1.6" fill="#1F2933"/><path d="M13 20l11-8 11-6"/>'),
  ai_adoption: STICKY_SVG('<path d="M22 8l3 9 9 3-9 3-3 9-3-9-9-3 9-3z"/><path d="M36 28l1.5 4.5L42 34l-4.5 1.5L36 40l-1.5-4.5L30 34l4.5-1.5z"/>'),
  qa_reg: STICKY_SVG('<path d="M24 8v32"/><path d="M14 40h20"/><path d="M10 14h28"/><path d="M10 14l-5 12h10z"/><path d="M38 14l-5 12h10z"/><circle cx="24" cy="10" r="2" fill="#1F2933"/>'),
  misc: STICKY_SVG('<path d="M6 14a3 3 0 0 1 3-3h9l4 4h17a3 3 0 0 1 3 3v19a3 3 0 0 1-3 3H9a3 3 0 0 1-3-3z"/><path d="M6 20h36"/>'),
  entry: STICKY_SVG('<path d="M13 6h15l9 9v25a2 2 0 0 1-2 2H13a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z"/><path d="M28 6v9h9"/><path d="M17 23h14M17 29h14M17 35h9"/>'),
  attachment: STICKY_SVG('<path d="M33 22L21.5 33.5a6 6 0 0 1-8.5-8.5L26 12a4 4 0 0 1 5.7 5.7L19 30.3a2 2 0 0 1-2.8-2.8L27 16.6"/>'),
};

STICKY_ICONS.box = STICKY_SVG('<path d="M6 15l18-8 18 8v19l-18 8-18-8z"/><path d="M6 15l18 8 18-8"/><path d="M24 23v19"/><path d="M15 11l18 8v6"/>');
STICKY_ICONS.patent = STICKY_SVG('<path d="M12 6h18l7 7v18"/><path d="M12 6a2 2 0 0 0-2 2v30a2 2 0 0 0 2 2h10"/><path d="M16 15h12M16 21h12M16 27h6"/><circle cx="32" cy="34" r="6"/><path d="M28.5 39l-1.5 6 5-2.5 5 2.5-1.5-6"/>');
STICKY_ICONS.needle = STICKY_SVG('<path d="M8 40l9-9"/><path d="M14 28l6 6"/><path d="M17 25l14-14 6 6-14 14z"/><path d="M31 11l4-4 6 6-4 4"/><path d="M38 6l4 4"/><path d="M22 26l3 3M26 22l3 3"/>');
STICKY_ICONS.droplet = STICKY_SVG('<path d="M24 6c6 9 12 15 12 22a12 12 0 0 1-24 0c0-7 6-13 12-22z"/><path d="M18 30a6 6 0 0 0 6 6"/>');
STICKY_ICONS.chat = STICKY_SVG('<path d="M6 10h24a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H16l-7 6v-6H6a3 3 0 0 1-3-3V13a3 3 0 0 1 3-3z"/><path d="M33 18h6a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3h-2v5l-6-5h-8"/><path d="M10 18h16M10 23h10"/>');
STICKY_ICONS.mic = STICKY_SVG('<rect x="18" y="6" width="12" height="22" rx="6"/><path d="M12 22a12 12 0 0 0 24 0"/><path d="M24 34v8M17 42h14"/><path d="M18 14h4M18 19h4"/>');
STICKY_ICONS.factory = STICKY_SVG('<path d="M5 41V22l10 6v-6l10 6v-6l10 6V8h7v33z"/><path d="M5 41h37"/><path d="M11 34h4M20 34h4M29 34h4"/>');
STICKY_ICONS.flask = STICKY_SVG('<path d="M19 6h10"/><path d="M21 6v12L9 38a3 3 0 0 0 2.6 4.5h24.8A3 3 0 0 0 39 38L27 18V6"/><path d="M14 30h20"/><circle cx="20" cy="36" r="1.6" fill="#1F2933"/><circle cx="27" cy="34" r="1.6" fill="#1F2933"/>');
STICKY_ICONS.chart = STICKY_ICONS.routine_report;
STICKY_ICONS.book = STICKY_ICONS.literature;
STICKY_ICONS.scales = STICKY_ICONS.qa_reg;
STICKY_ICONS.cap = STICKY_ICONS.training;
STICKY_ICONS.clipboard = STICKY_ICONS.project;

// 依名稱挑插圖：同一分類的資料夾不會全部長得一樣。對不到關鍵字才退回分類圖示。
const STICKY_KEYWORD_ICONS = [
  [/包裝|包材|滅菌/, "box"],
  [/專利/, "patent"],
  [/針|穿刺|活檢/, "needle"],
  [/塗層|塗佈|親水|抗結痂|膠/, "droplet"],
  [/錄音|逐字/, "mic"],
  [/會議|週會|討論|臨時/, "chat"],
  [/市場|月報|週報|周報|KPI|報告/i, "chart"],
  [/ISO|法規|標準|TFDA|FDA|規格/i, "scales"],
  [/課|訓練|OJT|聯聖/i, "cap"],
  [/廠商|供應商|請購|設備|查廠|巡廠/, "factory"],
  [/實驗|測試|試驗|驗證|分析|量測/, "flask"],
  [/文獻|論文|期刊/, "book"],
];
function stickyIconFor(name, fallbackKey) {
  const hit = STICKY_KEYWORD_ICONS.find(([re]) => re.test(String(name || "")));
  return STICKY_ICONS[hit ? hit[1] : fallbackKey] || STICKY_ICONS.misc;
}
// 工作台工具卡的 8 色紙，依位置輪替，讓同一分類的便利貼也看得出是不同張
const STICKY_PALETTE = ["#D6E9F8", "#DEDCF5", "#FAF0B4", "#F8DCCB", "#D3F0DA", "#E5D9F7", "#F8D3DD", "#D2EEEA"];

function stickyColorsFor(folder) {
  const key = folder ? folderSectionKey(folder) : "misc";
  const section = FOLDER_CATEGORY_META[key] || FOLDER_CATEGORY_META.misc;
  return { section, bg: STICKY_PAPER[key] || STICKY_PAPER.misc, accent: section.accent, icon: STICKY_ICONS[key] || STICKY_ICONS.misc };
}

function renderRecentFolders() {
  const wrap = $("recent-folder-list");
  if (!wrap) return;
  const folders = recentFolders();
  const folderAt = readJsonStorage(RECENT_FOLDER_AT_KEY, {}) || {};
  const items = [
    ...folders.map((folder, index) => ({ kind: "folder", folder, at: Number(folderAt[folder.id]) || (1000 - index) })),
    ...readRecentEntries().map((entry) => ({ kind: "entry", entry, at: Number(entry.at) || 0 })),
  ].sort((a, b) => b.at - a.at);
  if (!items.length) {
    wrap.innerHTML = `<p class="sub">尚無最近開啟的目錄或檔案。</p>`;
    return;
  }
  wrap.innerHTML = items.map((item, index) => {
    if (item.kind === "folder") {
      const folder = item.folder;
      const path = folderDisplayPath(folder);
      const { section, accent } = stickyColorsFor(folder);
      const parentPath = path.slice(0, -1).join("／") || section.label;
      return `<button class="recent-folder-card sticky-note" type="button" data-kind="folder" data-id="${folder.id}"
        title="開啟 ${esc(path.join("／"))}" style="--recent-accent:${accent};--recent-bg:${STICKY_PALETTE[index % STICKY_PALETTE.length]}">
        <span class="recent-folder-icon">${stickyIconFor(folder.name, folderSectionKey(folder))}</span>
        <span class="recent-folder-copy"><strong>${esc(folder.name)}</strong><small><i class="sticky-dot"></i>${esc(parentPath)}</small></span>
      </button>`;
    }
    const entry = item.entry;
    const folder = entry.folderId ? FOLDERS.find((f) => Number(f.id) === Number(entry.folderId)) : null;
    const { accent } = stickyColorsFor(folder);
    const where = folder ? folder.name : "待分類";
    return `<button class="recent-folder-card sticky-note" type="button" data-kind="entry" data-id="${entry.id}"
      title="開啟 ${esc(entry.title)}" style="--recent-accent:${accent};--recent-bg:${STICKY_PALETTE[index % STICKY_PALETTE.length]}">
      <span class="recent-folder-icon">${stickyIconFor(entry.title, "entry")}</span>
      <span class="recent-folder-copy"><strong>${esc(entry.title)}</strong><small><i class="sticky-dot"></i>檔案｜${esc(where)}</small></span>
    </button>`;
  }).join("");
  wrap.querySelectorAll(".recent-folder-card").forEach((button) => {
    const id = Number(button.dataset.id);
    button.onclick = button.dataset.kind === "entry"
      ? async () => {
        try { await openEntry(id); }
        catch (err) {
          if (/找不到/.test(err?.message || "")) { forgetRecentEntry(id); showToast("這筆記事已不存在，已從最近使用移除"); }
          else showToast("開啟失敗：" + (err?.message || err));
        }
      }
      : () => openFolder(id);
  });
}

function rememberRecentFolder(id) {
  const numericId = Number(id);
  if (!FOLDERS.some((folder) => Number(folder.id) === numericId)) return;
  const nextIds = [numericId, ...readRecentFolderIds().filter((storedId) => storedId !== numericId)]
    .slice(0, RECENT_FOLDER_LIMIT);
  saveRecentFolderIds(nextIds);
  const folderAt = readJsonStorage(RECENT_FOLDER_AT_KEY, {}) || {};
  folderAt[numericId] = Date.now();
  writeJsonStorage(RECENT_FOLDER_AT_KEY, Object.fromEntries(nextIds.map((fid) => [fid, folderAt[fid] || 0])));
  renderRecentFolders();
}

/** 取得實體資料夾樹的根；工作分類以根資料夾的 category 為準。 */
function rootFolderOf(folder) {
  let current = folder;
  const visited = new Set();
  while (current?.parent_id && !visited.has(Number(current.id))) {
    visited.add(Number(current.id));
    const parent = FOLDERS.find((item) => Number(item.id) === Number(current.parent_id));
    if (!parent) break;
    current = parent;
  }
  return current || folder;
}

function folderSectionKey(folder) {
  const category = rootFolderOf(folder)?.category;
  return WORK_SECTION_ORDER.includes(category) ? category : "misc";
}

function folderDisplayPath(folder) {
  const path = folderPathOf(folder);
  const section = FOLDER_CATEGORY_META[folderSectionKey(folder)] || FOLDER_CATEGORY_META.misc;
  if (path[0] !== section.label) path.unshift(section.label);
  return path;
}
let TRANSCRIBE_ENABLED = false;
// v237：資料夾內頁的「卡片」模式拿掉（使用者從沒用過），只留清單／詳細；
// 舊設定存的是 grid 就當清單。
let INNER_FOLDER_VIEW = localStorage.getItem("fieldlog_inner_folder_view") === "details" ? "details" : "list";
// 待分類預設清單模式（本來就是待整理的內容，清單本來就夠緊湊），卡片模式
// 是給想要一眼看縮圖式排版的人選的，不像資料夾內頁的卡片那麼大張。
// v208：待分類預設回到清單（使用者回饋：待處理項目用清單掃比較快）；便利貼仍可手動切換。
// 換新的儲存鍵，v205–v207 期間存下的「sticky」預設不會留著。
const INBOX_VIEW_STORAGE_KEY = "fieldlog_inbox_view_v3";
let INBOX_VIEW = (() => { try { return localStorage.getItem(INBOX_VIEW_STORAGE_KEY) || "list"; } catch { return "list"; } })();
// 資料夾內的檔案排序。預設「新到舊」：一直往資料夾裡加東西的人，最需要看到的
// 是剛剛丟進來的那一份，它不該被排在幾十個舊檔案後面。想按檔名找（同一系列的
// 標準編號連號排在一起）再切到 name。
let FILE_SORT = localStorage.getItem("fieldlog_file_sort") || "new";
// 桌機右欄是唯一的閱讀／編輯表面，不再允許用舊偏好把它關掉後退回置中 modal。
// 手機沒有三欄空間，才使用原本的單頁詳情流程。
let PREVIEW_ENABLED = true;

function usesDesktopRightPane() {
  return !!CURRENT_FOLDER && matchMedia("(min-width: 1000px)").matches;
}
let MERGE_SOURCE_ID = null;
let MERGE_ENTRY_SOURCE_ID = null;
let CREATE_FOLDER_RESOLVE = null;
// 開啟「單一檔案」詳情時記住是哪一份，這樣整理完重新開啟仍停在同一個檔案上
let FOCUSED_FILE = null;
// 待分類系統容器的 id，由 /api/staging 帶回來；B 模式每天在後臺處理新／更新資料。
let STAGING_FOLDER_ID = null;

// 資料夾排序模式：套用在每一層——首頁根層、每一層子資料夾、搬移選擇器、
// 採集畫面的資料夾 chip，全部共用同一個開關，不用每層各記各的。
// "name"＝原本的規則（進行中優先／依類型分組／再依名稱）；"time"＝新到舊。
let FOLDER_SORT = localStorage.getItem("fieldlog_folder_sort") || "name";

function compareFolders(a, b) {
  // 待分類系統容器永遠排第一：它裝的是「還沒分類、需要你回頭看一眼」的東西，
  // 排在一堆已經整理好的資料夾後面就失去意義了
  const staging = Number(b.role === "staging") - Number(a.role === "staging");
  if (staging) return staging;
  // 色系分組（category）優先於進行中／類型——同一色系的資料夾要能連在一起看，
  // 不然上色分組也沒有意義。未分類（NULL）當 misc 排最後。
  const byCategory = categoryRankOf(folderSectionKey(a)) - categoryRankOf(folderSectionKey(b));
  if (byCategory) return byCategory;
  const active = Number(b.status === "進行中") - Number(a.status === "進行中");
  if (active) return active;
  // 手動排序（sort_order）：同一色系內數字小的排前面，沒設定的（null/undefined）排最後
  const bySortOrder = (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity);
  if (bySortOrder) return bySortOrder;
  const byType = typeOrderOf(a.type) - typeOrderOf(b.type);
  if (byType) return byType;
  return String(a.name || "").localeCompare(String(b.name || ""), "zh-Hant", {
    numeric: true,
    sensitivity: "base",
  });
}

/** 新到舊：待分類系統容器一樣置頂，其餘依建立時間；同時間建立的用 id 當第二鍵。 */
function compareFoldersByTime(a, b) {
  const staging = Number(b.role === "staging") - Number(a.role === "staging");
  if (staging) return staging;
  return String(b.created_at || "").localeCompare(String(a.created_at || ""))
    || Number(b.id) - Number(a.id);
}

/** 目前排序模式對應的比較函式——資料夾清單無論在哪一層都呼叫這支，不要直接寫死 compareFolders */
function folderComparator() {
  return FOLDER_SORT === "time" ? compareFoldersByTime : compareFolders;
}

// ---------- API ----------
function pin() { return localStorage.getItem("fieldlog_pin") || ""; }

async function api(path, options = {}) {
  const res = await fetch("/api" + path, {
    ...options,
    headers: { "content-type": "application/json", "x-pin": pin(), ...(options.headers || {}) },
  });
  if (res.status === 401) { showLogin(); throw new Error("PIN 錯誤"); }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  return res.json();
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// 後端 now() 存的是 UTC（"YYYY-MM-DD HH:MM:SSZ"），畫面一律要轉台北時間再顯示，
// 不能直接切字串——半夜 0~8 點建立的記事切字串會顯示成前一天的日期。
function taipeiParts(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).formatToParts(d);
  const get = (t) => parts.find((p) => p.type === t)?.value || "";
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
}

/** "2026-08-10" */
function localDate(iso) {
  const p = taipeiParts(iso);
  return p ? `${p.year}-${p.month}-${p.day}` : "";
}

/** "08-13 22:19" —— 資料夾／記事清單常用的精簡格式 */
function localDateTimeShort(iso) {
  const p = taipeiParts(iso);
  return p ? `${p.month}-${p.day} ${p.hour}:${p.minute}` : "";
}

/** "2026-08-13 22:19:05" —— 記事詳情、履歷這類需要看完整時間的地方 */
function localDateTime(iso) {
  const p = taipeiParts(iso);
  return p ? `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}` : "";
}

function isPdfAtt(a) {
  return (a.mime || "") === "application/pdf" || (a.filename || "").toLowerCase().endsWith(".pdf");
}

// docx／xlsx／pptx／純文字：後端直接從檔案結構解出文字，不經過 AI（見 imageSkill.js
// 的 detectNativeTextKind），前端只需要知道「這種檔案也可以按擷取文字」
function isNativeDocAtt(a) {
  return /\.(docx|xlsx|pptx|txt|md|csv|json|log)$/i.test(a.filename || "");
}

// 標準文件節錄版偵測（2026-07-27 長儒回報：ISO 10555-8 只到 p6、缺 Annex A/B）。
// 已知只提供節錄頁數的標準預覽站——這份清單會一直長，遇到新的直接加進來即可
const PREVIEW_SOURCE_DOMAINS = ["standards.iteh.ai", "sai-global.com", "webstore.ansi.org"];
function matchPreviewDomain(url) {
  if (!url) return null;
  const lower = url.toLowerCase();
  return PREVIEW_SOURCE_DOMAINS.find((d) => lower.includes(d)) || null;
}

// 從目錄文字 best-effort 推算「這份標準應該有幾頁」：目錄常見「Annex A ... 3」
// 這種章節名稱後面跟著頁碼（不論用點狀引導線還是純空白對齊），取抓到的最大
// 頁碼。抓不到就回 null——這只是提示用的粗略推算，不是精確剖析，不能保證每份
// 文件的目錄格式都吃得到，抓錯或抓不到都不該讓人以為「系統說沒問題」。
function deriveExpectedPages(text) {
  if (!text) return null;
  let max = null;
  for (const line of text.split(/\n+/)) {
    if (!/\b(Annex|Bibliography|Appendix)\b/i.test(line)) continue;
    const m = line.match(/(\d{1,4})\s*$/);
    if (!m) continue;
    const n = Number(m[1]);
    if (n > 0 && n < 2000 && (max === null || n > max)) max = n;
  }
  return max;
}

// 長文（PDF 全文可達數萬字）在清單裡只顯示開頭
function clipText(s, n) {
  s = String(s ?? "").trim();
  return s.length > n ? s.slice(0, n) + `…（共 ${s.length} 字）` : s;
}

function showToast(text, { actionLabel, onAction } = {}) {
  const t = $("toast");
  t.innerHTML = `<span>${esc(text)}</span>`;
  t.classList.toggle("has-action", !!actionLabel);
  if (actionLabel) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "toast-action";
    btn.textContent = actionLabel;
    btn.onclick = () => { t.classList.remove("show"); onAction(); };
    t.appendChild(btn);
  }
  t.classList.add("show");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.remove("show"), actionLabel ? 6000 : 2600);
}

// 全螢幕編輯框：轉文字稿／擷取文字（PDF 全文可達數萬字）用瀏覽器原生 prompt()
// 編輯區太小根本編不動，改用這個大文字框＋明確的儲存/取消按鈕
const EDIT_MODAL_FONT_SIZES = [15, 17, 19, 21, 24, 28];
function editModalFontSize() {
  const saved = Number(localStorage.getItem("editModalFontSize") || 15);
  return EDIT_MODAL_FONT_SIZES.includes(saved) ? saved : 15;
}
function setEditModalFontSize(px) {
  localStorage.setItem("editModalFontSize", String(px));
  $("edit-modal-textarea").style.fontSize = `${px}px`;
}
function openEditModal({ title, value, onSave }) {
  $("edit-modal-title").textContent = title;
  const ta = $("edit-modal-textarea");
  ta.value = value || "";
  setEditModalFontSize(editModalFontSize());
  const countEl = $("edit-modal-count");
  const updateCount = () => { countEl.textContent = `${ta.value.length} 字`; };
  updateCount();
  ta.oninput = updateCount;
  const overlay = $("edit-overlay");
  overlay.classList.add("open");
  ta.focus();
  const close = () => { overlay.classList.remove("open"); ta.oninput = null; };
  $("edit-modal-close").onclick = close;
  $("edit-modal-cancel").onclick = close;
  $("edit-modal-font-smaller").onclick = () => {
    const i = EDIT_MODAL_FONT_SIZES.indexOf(editModalFontSize());
    if (i > 0) setEditModalFontSize(EDIT_MODAL_FONT_SIZES[i - 1]);
  };
  $("edit-modal-font-bigger").onclick = () => {
    const i = EDIT_MODAL_FONT_SIZES.indexOf(editModalFontSize());
    if (i < EDIT_MODAL_FONT_SIZES.length - 1) setEditModalFontSize(EDIT_MODAL_FONT_SIZES[i + 1]);
  };
  $("edit-modal-save").onclick = async () => {
    const saveBtn = $("edit-modal-save");
    saveBtn.disabled = true;
    try {
      await onSave(ta.value.trim());
      close();
    } catch (err) {
      showToast("儲存失敗：" + err.message);
    } finally {
      saveBtn.disabled = false;
    }
  };
}

function fmtSecs(s) {
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** R2 key 可能含資料夾斜線；逐段編碼，避免把整條 key 編成一個路徑段。 */
function fileUrlForKey(key) {
  return `/api/file/${String(key || "").split("/").map(encodeURIComponent).join("/")}`;
}

function fmtBytes(size) {
  const bytes = Math.max(0, Number(size) || 0);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function attachmentHasTranscript(item) {
  return Boolean(String(item?.transcript || "").trim()) || Number(item?.has_transcript || 0) === 1;
}

function recordingStatus(audioAttachments) {
  const audio = audioAttachments || [];
  if (!audio.length) return { tone: "failed", label: "找不到錄音附件", detail: "" };
  const transcriptChars = audio.reduce((sum, item) => sum + String(item.transcript || "").trim().length, 0);
  // 不能只用 transcript 是否有字判斷：正常完成但該段沒有語音時，逐字稿會是空的，
  // transcribed_at 仍有完成時間。processing／失敗／略過都不算已完成轉錄。
  const completedCount = audio.filter((item) => attachmentHasTranscript(item)
    || (item.transcribed_at && !["processing", "auto_failed", "skipped"].includes(item.transcribed_at))).length;
  const remainingCount = Math.max(0, audio.length - completedCount);
  const progress = { completedCount, remainingCount, totalCount: audio.length };
  const countDetail = `已轉錄 ${completedCount} 段｜未轉錄 ${remainingCount} 段`;
  const completedTimes = audio
    .map((item) => Date.parse(String(item.transcribed_at || "")))
    .filter((value) => Number.isFinite(value));
  const latestCompletedAt = completedTimes.length ? new Date(Math.max(...completedTimes)).toISOString() : "";
  const doneDetail = [
    transcriptChars ? `${transcriptChars.toLocaleString("zh-TW")} 字` : "",
    latestCompletedAt ? `完成於 ${localDateTime(latestCompletedAt)}` : "",
  ].filter(Boolean).join("｜");
  if (audio.some((item) => item.transcribed_at === "processing")) {
    return { tone: "working", label: "轉錄中", detail: `${countDetail}｜正在建立逐字稿`, ...progress };
  }
  if (audio.some((item) => item.transcribed_at === "auto_failed")) {
    return { tone: "failed", label: "部分轉錄失敗", detail: `${countDetail}｜隔日排程會接續；也可手動重試失敗段落`, ...progress };
  }
  if (audio.every((item) => item.transcribed_at === "skipped")) {
    return { tone: "muted", label: "未啟用轉錄", detail: `${countDetail}｜這份錄音目前設為不轉錄`, ...progress };
  }
  if (audio.every((item) => item.transcribed_at)) {
    return transcriptChars
      ? { tone: "done", label: "已全部轉錄", detail: `${countDetail}${doneDetail ? `｜${doneDetail}` : ""}`, ...progress }
      : { tone: "done", label: "已全部轉錄", detail: `${countDetail}｜沒有辨識到可轉成文字的語音`, ...progress };
  }
  if (completedCount) {
    return { tone: "pending", label: "等待自動轉錄", detail: `${countDetail}｜額度恢復後自動接續`, ...progress };
  }
  return { tone: "pending", label: "等待自動轉錄", detail: `${countDetail}｜額度恢復後會依錄音時間自動處理`, ...progress };
}

function recordingTranscribeAction(status, audioAttachments) {
  const audio = audioAttachments || [];
  if (status.tone === "working") {
    return { label: "轉錄中…", description: "錄音正在處理，完成後會自動更新", mode: "working", disabled: true, targets: [] };
  }
  if (status.tone === "failed") {
    const targets = audio.filter((item) => !item.transcribed_at || item.transcribed_at === "auto_failed");
    return { label: "重試轉錄", description: "重新處理失敗或尚未完成的錄音", mode: "retry", disabled: false, targets: targets.length ? targets : audio };
  }
  if (status.tone === "pending") {
    const targets = audio.filter((item) => !item.transcribed_at);
    const firstRun = targets.length === audio.length;
    return {
      label: firstRun ? "開始轉錄" : "繼續轉錄",
      description: firstRun ? "建立逐字稿，會使用 AI 額度" : "只處理尚未完成的錄音",
      mode: "start", disabled: false, targets: targets.length ? targets : audio,
    };
  }
  if (status.tone === "muted") {
    return { label: "開始轉錄", description: "建立逐字稿，會使用 AI 額度", mode: "start", disabled: false, targets: audio };
  }
  return { label: "重新轉錄", description: "僅在辨識異常時使用；會覆蓋目前逐字稿並使用 AI 額度", mode: "repeat", disabled: false, targets: audio };
}

function fmtUsageNumber(n) {
  return new Intl.NumberFormat("zh-TW", { maximumFractionDigits: 2 }).format(Number(n || 0));
}

// 「查詢時間」（Worker 剛剛去問 Cloudflare 的時間點）跟「帳單資料本身是哪天的」
// 是兩件事，混在一起講就是使用者會誤會「剛更新＝數字是最新的」的根源。
// 這裡統一算好，個別項目的落後天數只在跟這個總覽數字不同時才需要額外提醒。
function overviewBanner(data) {
  const lag = Number(data.billingDataLagDays);
  const queryTime = new Date(data.updatedAt).toLocaleString("zh-TW");
  const dataLine = data.billingDataDate
    ? (lag >= 1
      ? `⚠ 帳單資料最新到 ${data.billingDataDate}（落後 ${lag} 天，Cloudflare 平台本身的限制，不是這裡沒去抓最新資料）`
      : `✓ 帳單資料最新到 ${data.billingDataDate}（沒有回報延遲）`)
    : "";
  return `<div class="usage-overview">
    <p class="sub">查詢時間：${esc(queryTime)}</p>
    ${dataLine ? `<p class="${lag >= 1 ? "usage-lag-warn" : "sub"}">${dataLine}</p>` : ""}
  </div>`;
}

function renderAiUsage(item, overallLagDays) {
  const used = Number(item.used || 0);
  const freeLimit = Number(item.limit || 10000);
  const safeLimit = Number(item.safeLimit || 7000);
  const paidCost = Number(item.monthlyPaidCost || 0);
  const softBudget = Number(item.softBudget || 4.5);
  const hardBudget = Number(item.hardBudget || 5);
  // 帳單資料本來就有回報延遲（幾乎每天都有）。後端判斷「今天要不要暫停自動
  // 轉錄」時，只認「日期正好是今天」的帳單數字，差一天都當成 0（見 worker.js
  // 的 cloudUsed = aiLimit?.label.includes(today) ? aiLimit.used : 0）。這裡
  // 的 used／limit 顯示的卻是「目前拿得到的最新一天」，只要有延遲就不是
  // 「今天」的數字——「已停止自動轉錄」這種斷言只能在資料確實是今天時講，
  // 不然只是拿舊數字嚇人，讓人誤以為今天已經被擋住了（2026-07-27 使用者
  // 回報：面板連續四天顯示「已停止」，但那其實是回報延遲那一天的舊數字）。
  const isLive = item.dataLagDays === 0; // 嚴格比較：null（沒有日期資訊）不算「今天」
  const bar = (label, value, limit, tone, note, digits = 0) => `<div class="ai-budget-row ${tone}">
    <div><b>${label}</b><span>${digits ? Number(value).toFixed(digits) : fmtUsageNumber(value)} / ${digits ? Number(limit).toFixed(digits) : fmtUsageNumber(limit)}</span></div>
    <div class="usage-bar"><i style="width:${Math.min(100, Number(value) / Number(limit) * 100)}%"></i></div>
    <small>${note}</small>
  </div>`;
  const staleNote = item.dataLagDays === null
    ? "尚無帳單資料可判斷——不代表今天已經被擋，系統只認「當天」的帳單資料才會暫停自動轉錄"
    : `這是 ${fmtUsageNumber(item.dataLagDays)} 天前的數字（帳單回報延遲），不代表今天已經被擋——系統只認「當天」的帳單資料才會暫停自動轉錄`;
  // 三條額度各自獨立判斷是否超過 10%，只顯示真的有量的那幾條——
  // 之前是「這個 AI 項目本身有沒有超過 10%」擋一次就三條全出，0% 的那條也會佔畫面
  // 安全門檻是「免費額度的幾成」用算的，不寫死百分比字面——上次
  // AI_AUTO_SAFE_NEURONS 從 7000 調到 10000（等於免費上限本身，因為這一層
  // 完全不花錢，拉滿也沒風險）之後，畫面若還寫死「70% 安全門檻」就會變成
  // 誤導：其實已經是 100%、用完免費額度才停，不再是留 30% 緩衝。
  const safePct = freeLimit ? Math.round(safeLimit / freeLimit * 100) : 100;
  const rows = [
    { pct: safeLimit ? used / safeLimit * 100 : 0, html: bar("① 自動安全額度", Math.min(used, safeLimit), safeLimit, "safe", isLive ? (used >= safeLimit ? "今日已停止自動轉錄" : safePct >= 100 ? "用完免費額度才停" : `${safePct}% 安全門檻`) : staleNote) },
    { pct: freeLimit ? used / freeLimit * 100 : 0, html: bar("② 免費額度", Math.min(used, freeLimit), freeLimit, "daily", isLive ? (used > freeLimit ? "今日已進入按量計費" : "每日 00:00 UTC 重置") : staleNote) },
    { pct: hardBudget ? paidCost / hardBudget * 100 : 0, html: bar("③ 本月付費 AI 預算（USD）", paidCost, hardBudget, "paid", paidCost >= softBudget ? `已達 USD ${softBudget.toFixed(2)}，Fieldlog AI 已軟停止` : `USD ${softBudget.toFixed(2)} 軟停止｜USD ${hardBudget.toFixed(2)} Gateway 硬停`, 4) },
  ];
  const visible = rows.filter((r) => r.pct >= 10);
  const gridHtml = visible.length ? visible.map((r) => r.html).join("") : `<p class="usage-quiet">✓ 三項額度目前都低於 10%。</p>`;
  // 面板頂端已經統一講過一次落後天數；這裡只在「這一項自己」跟那個總覽數字
  // 不一樣時才需要額外提醒（例如 AI 落後 3 天、但其他項目只落後 1 天）
  const lagNote = Number(item.dataLagDays) >= 1 && Number(item.dataLagDays) !== overallLagDays
    ? `<p class="ai-plan-note">⚠ 這一項的帳單資料另外落後 ${item.dataLagDays} 天，跟上方總覽的天數不同。</p>` : "";
  return `<div class="usage-limit ai-usage">
    <div><strong>${esc(item.label)}</strong><span>${fmtUsageNumber(used)} Neurons</span></div>
    <div class="ai-budget-grid">${gridHtml}</div>
    ${lagNote}
    <p class="ai-plan-note">${item.gatewayConfigured ? "✓ AI Gateway 已接入；請確認 Dashboard 的每月 USD 5 Spend Limit 已啟用。" : "⚠ 尚未設定 AI_GATEWAY_ID；USD 5 Gateway 硬停止尚未生效。"}</p>
  </div>`;
}

function renderUsageLimit(item, overallLagDays) {
  if (item.key === "ai") return renderAiUsage(item, overallLagDays);
  const percent = item.limit ? item.used / item.limit * 100 : 0;
  return `<div class="usage-limit ${percent > 100 ? "over" : ""}">
    <div><strong>${esc(item.label)}</strong><span>${fmtUsageNumber(item.used)} / ${fmtUsageNumber(item.limit)} ${esc(item.unit)}</span></div>
    <div class="usage-bar" role="progressbar" aria-valuenow="${Math.round(percent)}" aria-valuemin="0" aria-valuemax="100"><i style="width:${Math.min(100, percent)}%"></i></div>
    <small>${percent > 100 ? `已超出免費額度 ${fmtUsageNumber(percent - 100)}%` : `已使用 ${fmtUsageNumber(percent)}%`}</small>
  </div>`;
}

// 首頁只列「真的有用量」的項目：完全沒動到的額度列出來只是佔畫面。
// （AI 那三條額度各自的 10% 判斷在 renderAiUsage 裡，是另一層、不衝突。）
function hasActualUsage(item) {
  if (!item) return false;
  if (item.key === "ai") return Number(item.used || 0) > 0 || Number(item.monthlyPaidCost || 0) > 0;
  return Number(item.used || 0) > 0;
}

/** 收合區只顯示綠/黃/紅小圓點：取所有額度裡使用率最高的一個換算燈號 */
function usageStatusOf(data) {
  const percents = (data.limits || [])
    .filter((item) => item.key !== "ai" && item.limit)
    .map((item) => item.used / item.limit * 100);
  if (!percents.length) return "ok";
  const worst = Math.max(...percents);
  if (worst > 100) return "danger";
  if (worst >= 70) return "warn";
  return "ok";
}

function setUsageStatusDot(status) {
  const dot = $("usage-status-dot");
  if (!dot) return;
  if (!status) { dot.hidden = true; return; }
  dot.hidden = false;
  dot.className = `usage-status-dot usage-status-${status}`;
}

async function loadUsage() {
  const wrap = $("usage-content");
  if (!wrap) return;
  wrap.innerHTML = `<p class="usage-quiet">正在讀取 Cloudflare 帳單用量…</p>`;
  try {
    const data = await api("/usage");
    const status = usageStatusOf(data);
    setUsageStatusDot(status);
    localStorage.setItem("fieldlog_usage_status", status);
    const activeLimits = (data.limits || []).filter(hasActualUsage);
    const totalCost = Number(data.totalCost || 0);
    const ai = (data.limits || []).find((item) => item.key === "ai");
    const gatewayWarning = ai && !ai.gatewayConfigured
      ? `<p class="usage-error">⚠ AI Gateway 尚未接入，USD 5 硬停止尚未生效。</p>` : "";

    if (!activeLimits.length && totalCost <= 0) {
      wrap.innerHTML = `${overviewBanner(data)}
        <p class="usage-quiet">目前沒有可顯示的用量。</p>${gatewayWarning}`;
      return;
    }
    const overallLagDays = Number(data.billingDataLagDays);
    const costHtml = totalCost > 0
      ? `<div class="usage-total"><span>本期費用</span><strong>${esc(data.currency || "USD")} ${fmtUsageNumber(totalCost)}</strong></div>`
      : "";
    const limitsHtml = activeLimits.length
      ? `<div class="usage-limits active-usage-list">${activeLimits.map((item) => renderUsageLimit(item, overallLagDays)).join("")}</div>`
      : "";
    wrap.innerHTML = `${overviewBanner(data)}${costHtml}${limitsHtml}${gatewayWarning}
      <p class="sub usage-updated">${data.source === "billable" ? "實際帳單資料" : "Pay-as-you-go 帳單資料"}</p>`;
  } catch (err) {
    // 取數失敗要讓使用者知道「查不到」，不能默默留白讓人誤以為用量是 0
    wrap.innerHTML = `<p class="usage-error">暫時無法讀取用量：${esc(err.message)}</p>`;
  }
}

/** 用量區塊：預設收合，第一次展開才打 /usage；收合時的燈號只讀上次快取，不額外發請求 */
function initUsageDetails() {
  const details = $("usage-details");
  if (!details) return;
  const OPEN_KEY = "fieldlog_usage_expanded";
  if (localStorage.getItem(OPEN_KEY) === "1") details.open = true;
  setUsageStatusDot(localStorage.getItem("fieldlog_usage_status"));
  let loaded = false;
  const maybeLoad = () => {
    if (details.open && !loaded) { loaded = true; loadUsage(); }
  };
  details.addEventListener("toggle", () => {
    localStorage.setItem(OPEN_KEY, details.open ? "1" : "0");
    maybeLoad();
  });
  maybeLoad();
}

// ---------- 登入 ----------
function showLogin() {
  hideBootProgress();
  $("login-overlay").classList.add("open");
  restoreRememberChoice();
  // 支援 Face ID 的裝置顯示登入按鈕；這支裝置註冊過就順手跳出（iOS 要使用者點一下才允許，被擋就維持按鈕）
  passkeySupported().then((ok) => {
    $("btn-passkey-login").hidden = !ok;
    let enrolled = false;
    try { enrolled = localStorage.getItem(PASSKEY_FLAG) === "1"; } catch { /* ignore */ }
    if (ok && enrolled) passkeyLogin().catch(() => {});
  });
}

// ---------- v246 Face ID／Touch ID 登入（WebAuthn passkey）----------
const PASSKEY_FLAG = "fieldlog_passkey";
const b64u = {
  enc: (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
  dec: (text) => Uint8Array.from(atob(String(text).replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(String(text).length / 4) * 4, "=")), (c) => c.charCodeAt(0)),
};
async function passkeySupported() {
  try {
    return !!(window.PublicKeyCredential && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable());
  } catch { return false; }
}
function passkeyErrorText(error) {
  if (error?.name === "NotAllowedError") return "已取消，或這個裝置還沒有可用的 Face ID Passkey";
  if (error?.name === "InvalidStateError") return "這支手機已經註冊過了";
  return error?.message || String(error);
}

async function passkeyLogin() {
  const err = $("login-error");
  err.style.display = "none";
  const button = $("btn-passkey-login");
  button.disabled = true;
  try {
    const optionsRes = await fetch("/api/passkey/login/options", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const optionsData = await optionsRes.json().catch(() => ({}));
    if (!optionsRes.ok) throw new Error(optionsData.error || `HTTP ${optionsRes.status}`);
    const o = optionsData.options;
    const credential = await navigator.credentials.get({ publicKey: {
      challenge: b64u.dec(o.challenge), rpId: o.rpId, userVerification: o.userVerification, timeout: o.timeout,
    } });
    const r = credential.response;
    const loginRes = await fetch("/api/passkey/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: credential.id,
        clientDataJSON: b64u.enc(r.clientDataJSON), authenticatorData: b64u.enc(r.authenticatorData), signature: b64u.enc(r.signature),
        remember: rememberChoice(),
      }),
    });
    const result = await loginRes.json().catch(() => ({}));
    if (!loginRes.ok) throw new Error(result.error || `HTTP ${loginRes.status}`);
    localStorage.removeItem("fieldlog_pin");
    await finishLogin();
  } catch (e) {
    err.textContent = passkeyErrorText(e);
    err.style.display = "block";
  } finally {
    button.disabled = false;
  }
}

async function enablePasskey() {
  const button = $("btn-passkey-enable");
  button.disabled = true;
  try {
    const optionsData = await api("/passkey/register/options", { method: "POST", body: "{}" });
    const o = optionsData.options;
    const credential = await navigator.credentials.create({ publicKey: {
      ...o,
      challenge: b64u.dec(o.challenge),
      user: { ...o.user, id: b64u.dec(o.user.id) },
      excludeCredentials: (o.excludeCredentials || []).map((c) => ({ ...c, id: b64u.dec(c.id) })),
    } });
    const r = credential.response;
    if (typeof r.getPublicKey !== "function") throw new Error("這個瀏覽器不支援讀取 Passkey 公鑰，請更新 iOS／Safari");
    const device = /iPhone/.test(navigator.userAgent) ? "iPhone" : /iPad/.test(navigator.userAgent) ? "iPad" : /Mac/.test(navigator.userAgent) ? "Mac" : "這個裝置";
    await api("/passkey/register", { method: "POST", body: JSON.stringify({
      id: credential.id, clientDataJSON: b64u.enc(r.clientDataJSON), publicKey: b64u.enc(r.getPublicKey()),
      transports: r.getTransports?.() || [], label: `${device}（${new Date().toISOString().slice(0, 10)}）`,
    }) });
    try { localStorage.setItem(PASSKEY_FLAG, "1"); } catch { /* 存不了就算了 */ }
    showToast("已啟用 Face ID 登入：下次開啟可直接用臉部登入");
    await loadPasskeySettings();
  } catch (e) {
    alert(`啟用 Face ID 登入失敗：${passkeyErrorText(e)}`);
  } finally {
    button.disabled = false;
  }
}

async function loadPasskeySettings() {
  const box = $("passkey-settings");
  if (!box) return;
  if (!await passkeySupported()) { box.hidden = true; return; }
  let list = [];
  try { list = (await api("/passkeys")).passkeys || []; } catch { box.hidden = true; return; }
  box.hidden = false;
  $("passkey-status").textContent = list.length ? `已啟用（${list.map((p) => p.label || "裝置").join("、")}）` : "尚未啟用";
  $("btn-passkey-enable").textContent = list.length ? "再加一支裝置" : "啟用這支手機";
  const remove = $("btn-passkey-remove");
  remove.hidden = !list.length;
  remove.onclick = async () => {
    if (!confirm("移除全部 Face ID 登入？之後要用 PIN 登入，需要時可以再啟用。")) return;
    for (const p of list) await api(`/passkeys/${p.id}`, { method: "DELETE" }).catch(() => {});
    try { localStorage.removeItem(PASSKEY_FLAG); } catch { /* ignore */ }
    await loadPasskeySettings();
  };
}

// ---------- v270 信任裝置：記住常用的電腦／手機，不用每 12 小時重打 PIN ----------
const REMEMBER_PREF = "fieldlog_remember_device";
function rememberChoice() {
  const box = $("login-remember");
  const checked = !!box?.checked;
  try { localStorage.setItem(REMEMBER_PREF, checked ? "1" : "0"); } catch { /* ignore */ }
  return checked;
}
function restoreRememberChoice() {
  const box = $("login-remember");
  if (!box) return;
  try { box.checked = localStorage.getItem(REMEMBER_PREF) === "1"; } catch { /* ignore */ }
}
function formatDeviceTime(iso) {
  const time = Date.parse(iso || "");
  if (!time) return "";
  return new Date(time).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
async function loadTrustedDeviceSettings() {
  const box = $("trusted-devices");
  if (!box) return;
  let data;
  try { data = await api("/trusted-devices"); } catch { box.hidden = true; return; }
  box.hidden = false;
  const devices = data.devices || [];
  $("trusted-devices-status").textContent = data.current_id
    ? `這台已記住（${devices.length} 台）`
    : devices.length ? `這台未記住（已記住 ${devices.length} 台）` : "尚未記住任何裝置";
  const trust = $("btn-trust-this-device");
  trust.hidden = !!data.current_id;
  trust.onclick = async () => {
    trust.disabled = true;
    try {
      await api("/trusted-devices/current", { method: "POST", body: "{}" });
      showToast("已記住這台裝置：90 天內有使用就不用再輸入 PIN");
      await loadTrustedDeviceSettings();
    } catch (e) { alert(`記住裝置失敗：${e.message}`); } finally { trust.disabled = false; }
  };
  const list = $("trusted-devices-list");
  list.innerHTML = "";
  for (const device of devices) {
    const li = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = device.label || "裝置";
    if (device.current) { name.classList.add("this-device"); name.textContent += "（這台）"; }
    const when = document.createElement("span");
    when.textContent = `最後使用 ${formatDeviceTime(device.last_used_at)}`;
    const remove = document.createElement("button");
    remove.className = "btn small";
    remove.type = "button";
    remove.textContent = "移除";
    remove.onclick = async () => {
      const warn = device.current ? "移除這台？下次 Session 到期（最多 12 小時）就要重新輸入 PIN。" : `移除「${device.label || "裝置"}」？那台裝置之後要重新輸入 PIN。`;
      if (!confirm(warn)) return;
      try { await api(`/trusted-devices/${device.id}`, { method: "DELETE" }); } catch (e) { alert(e.message); }
      await loadTrustedDeviceSettings();
    };
    li.append(name, when, remove);
    list.append(li);
  }
}

async function finishLogin() {
  $("login-pin").value = "";
  const folders = await api("/folders");
  $("login-overlay").classList.remove("open");
  boot(folders);
}

async function doLogin() {
  const err = $("login-error");
  err.style.display = "none";
  try {
    const response = await fetch("/api/session", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ pin: $("login-pin").value.trim(), remember: rememberChoice() }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
    localStorage.removeItem("fieldlog_pin");
    await finishLogin();
  } catch (e) {
    err.textContent = e.message;
    err.style.display = "block";
  }
}

async function migrateLegacyPinToSession() {
  const legacyPin = pin();
  if (!legacyPin) return;
  const response = await fetch("/api/session", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ pin: legacyPin }),
  });
  if (response.ok) localStorage.removeItem("fieldlog_pin");
}

// ---------- 版本對版：避免「部署是新的、瀏覽器跑的是舊的」無聲卡住 ----------

// 把 service worker 與所有快取清乾淨，然後帶一個時間戳重新載入（順便打破 HTTP 快取）
async function forceReloadLatest(button) {
  if (button) { button.disabled = true; button.textContent = "清除中…"; }
  try {
    if ("serviceWorker" in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map((registration) => registration.unregister()));
    }
    if (window.caches) {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    }
  } catch (err) {
    console.error("清除快取失敗", err);
  }
  location.replace(`${location.pathname}?fresh=${Date.now()}`);
}

function showVersion(serverVersion) {
  const stamp = $("app-version");
  if (stamp) stamp.textContent = `v${APP_VERSION}`;
  const banner = $("stale-version-banner");
  if (!banner) return;
  // 伺服器沒回版本（舊後端）就不判斷，避免誤報
  if (!serverVersion || String(serverVersion) === APP_VERSION) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  banner.innerHTML = `
    <strong>⚠ 你現在看到的是舊版介面</strong>
    <p>這台瀏覽器載到的是 v${esc(APP_VERSION)}，伺服器上已經是 v${esc(String(serverVersion))}。
    這通常是瀏覽器或已安裝的 App 快取住舊檔案，按下面的按鈕清掉就會拿到最新版。</p>
    <button class="btn primary" id="stale-version-reload" type="button">🔄 清除快取並載入最新版</button>`;
  $("stale-version-reload").onclick = (event) => forceReloadLatest(event.currentTarget);
}

// ---------- 首頁搜尋（MyWiki 首頁改版規格 §1.1）----------
// 傳統關鍵字全文搜尋，刻意不是語意搜尋——Vectorize 目前命中率太差，不適合
// 當首頁主要入口（見規格文件）。多詞空白分隔＝AND，查無自動降級成 OR 並
// 標示，簡繁互通，套用既有同義詞表；比對邏輯在後端 /search（worker.js）。

function searchHitHtml(kind, item) {
  if (kind === "entry") {
    const where = item.folder_name
      ? `${esc(item.folder_type)}｜${esc(item.folder_name)}`
      : "⏳ 待分類";
    return `<button type="button" class="search-hit" data-kind="entry" data-id="${item.id}">
      <span class="search-hit-title">${esc(item.title || "（未命名）")}<span class="search-hit-where">${where}</span></span>
      <p class="search-hit-snippet">${esc(item.snippet)}</p>
    </button>`;
  }
  const off = item.offset_secs !== null && item.offset_secs !== undefined ? `｜錄音 ${fmtSecs(item.offset_secs)}` : "";
  const where = item.folder_name ? `${esc(item.folder_type)}｜${esc(item.folder_name)}` : "⏳ 待分類";
  return `<button type="button" class="search-hit" data-kind="attachment" data-id="${item.entry_id}">
    <span class="search-hit-title">📎 ${esc(item.filename)}<span class="search-hit-where">${where}${off}</span></span>
    <p class="search-hit-snippet">所屬記事：${esc(item.entry_title || "（未命名）")}｜${esc(item.snippet)}</p>
  </button>`;
}

function renderSearchResults(data) {
  const box = $("home-search-results");
  const notes = [];
  if (data.degraded) notes.push("⚠ 沒有同時符合全部關鍵字的結果，以下為部分符合。");
  if (data.truncated) notes.push("⚠ 資料量較大，較舊的資料可能未納入本次搜尋。");
  const groups = [];
  if (data.entries.length) {
    groups.push(`<div class="search-hit-group"><h3>紀錄（${data.entries.length}）</h3>${data.entries.map((e) => searchHitHtml("entry", e)).join("")}</div>`);
  }
  if (data.attachments.length) {
    groups.push(`<div class="search-hit-group"><h3>附件（${data.attachments.length}）</h3>${data.attachments.map((a) => searchHitHtml("attachment", a)).join("")}</div>`);
  }
  if (!groups.length) {
    box.innerHTML = `<p class="sub">找不到「${esc(data.query)}」的相關內容（簡繁已互通）。</p>`;
  } else {
    box.innerHTML = `${notes.map((n) => `<p class="home-search-note">${esc(n)}</p>`).join("")}${groups.join("")}`;
  }
  box.querySelectorAll(".search-hit").forEach((btn) => {
    btn.onclick = () => openEntry(Number(btn.dataset.id));
  });
}

const runHomeSearch = debounce(async (q) => {
  try {
    const data = await api(`/search?q=${encodeURIComponent(q)}`);
    // 使用者可能在請求飛行中又改了字或清空——只接受跟目前輸入框內容一致的結果，
    // 避免慢的那次請求晚到蓋掉快的那次（經典的 race condition）
    if ($("home-search-input").value.trim() !== q) return;
    renderSearchResults(data);
  } catch (err) {
    $("home-search-results").innerHTML = `<p class="usage-error">搜尋失敗：${esc(err.message)}</p>`;
  }
}, 300);

function initHomeSearch() {
  const input = $("home-search-input");
  const clearBtn = $("home-search-clear");
  const resultsBox = $("home-search-results");
  // 首頁第一列（輸入與草稿）跟第三～五列分成兩個容器，中間夾著檢索本身——
  // 搜尋啟動時兩個都要藏起來，讓出空間給搜尋結果。
  const mainSections = [$("home-main-top"), $("home-main-sections")].filter(Boolean);
  if (!input) return;
  const setActive = (active) => {
    resultsBox.hidden = !active;
    // 桌機排版（v214）把檢索放進欄位裡：只收起其他區塊，檢索與結果留在原位；
    // 手機維持原本做法，整個收起上下兩個容器。
    const inColumns = !!$("home-main-sections")?.querySelector(".home-cols");
    if (inColumns && $("search-panel")) $("search-panel").after(resultsBox);
    document.body.classList.toggle("home-searching", active && inColumns);
    mainSections.forEach((el) => { el.hidden = active && !inColumns; });
    clearBtn.hidden = !input.value;
  };
  input.addEventListener("input", () => {
    const q = input.value.trim();
    clearBtn.hidden = !input.value;
    if (!q) { setActive(false); return; }
    setActive(true);
    resultsBox.innerHTML = `<p class="sub">搜尋中…</p>`;
    runHomeSearch(q);
  });
  input.addEventListener("keydown", (ev) => { if (ev.key === "Escape") { input.value = ""; setActive(false); } });
  clearBtn.onclick = () => { input.value = ""; setActive(false); input.focus(); };
}

// ---------- 首頁 ----------
// 開啟 App 到畫面填滿內容之間，要打好幾支 API（設定／分類／資料夾／待分類），
// 資料夾、記事、附件越多這幾支就越慢；空白畫面撐久了容易被誤會當機，用
// 百分比讓使用者知道還在跑。
let BOOT_SLOW_TIMER = null;
let BOOT_RETRY_TIMER = null;

function clearBootTimers() {
  clearTimeout(BOOT_SLOW_TIMER);
  clearTimeout(BOOT_RETRY_TIMER);
  BOOT_SLOW_TIMER = null;
  BOOT_RETRY_TIMER = null;
}

function showBootProgress(message = "檢查登入狀態…") {
  clearBootTimers();
  $("boot-loading-overlay")?.classList.add("open");
  $("boot-loading-overlay")?.setAttribute("aria-busy", "true");
  const retry = $("boot-loading-retry");
  const hint = $("boot-loading-hint");
  if (retry) retry.hidden = true;
  if (hint) hint.textContent = "第一次通過安全驗證時可能需要稍等。";
  setBootProgress(5, message);
  BOOT_SLOW_TIMER = setTimeout(() => {
    if (hint) hint.textContent = "資料量較多，系統仍在讀取，請不要關閉頁面。";
  }, 12000);
  BOOT_RETRY_TIMER = setTimeout(() => {
    if (hint) hint.textContent = "載入時間異常偏長，可重新載入後再試。";
    if (retry) retry.hidden = false;
  }, 30000);
}
function setBootProgress(pct, message = "") {
  const fill = $("boot-loading-bar-fill");
  const label = $("boot-loading-pct");
  const stage = $("boot-loading-stage");
  const bar = fill?.parentElement;
  if (fill) fill.style.width = `${pct}%`;
  if (label) label.textContent = `${pct}%`;
  if (stage && message) stage.textContent = message;
  bar?.setAttribute("aria-valuenow", String(pct));
}
function hideBootProgress() {
  clearBootTimers();
  $("boot-loading-overlay")?.setAttribute("aria-busy", "false");
  $("boot-loading-overlay")?.classList.remove("open");
}

// ---------- 分頁／右側內容載入視窗 ----------
// 首頁啟動已有百分比進度；這一組專門處理之後每次切換資料夾、待分類、垃圾桶、
// 紀錄／檔案與分類管理。載入層會蓋住舊內容，避免把空白或上一頁誤認成新結果。
// 計數器讓巢狀載入（例如重新整理資料夾後再開檔案）不會被較早完成的請求提早關掉。
let VIEW_LOADING_COUNT = 0;
const VIEW_LOADING_MIN_MS = 180;

function beginViewLoading(label = "正在載入…") {
  VIEW_LOADING_COUNT += 1;
  const overlay = $("view-loading-overlay");
  const title = $("view-loading-title");
  if (title) title.textContent = label;
  overlay?.classList.add("open");
  document.body.setAttribute("aria-busy", "true");
  return performance.now();
}

async function endViewLoading(startedAt) {
  const remaining = VIEW_LOADING_MIN_MS - (performance.now() - startedAt);
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
  VIEW_LOADING_COUNT = Math.max(0, VIEW_LOADING_COUNT - 1);
  if (VIEW_LOADING_COUNT > 0) return;
  $("view-loading-overlay")?.classList.remove("open");
  document.body.removeAttribute("aria-busy");
}

async function withViewLoading(label, task) {
  const startedAt = beginViewLoading(label);
  try {
    return await task();
  } finally {
    await endViewLoading(startedAt);
  }
}

async function boot(preloadedFolders = null) {
  showBootProgress("讀取系統設定…");
  try {
    const cfg = await api("/config");
    TRANSCRIBE_ENABLED = cfg.transcribe;
    localStorage.setItem("fieldlog_config", JSON.stringify(cfg));
    showVersion(cfg.ui_version);
  } catch {
    // /config 偶發失敗（手機網路不穩）時退回上次成功的值，
    // 避免整理/轉文字按鈕憑空消失；就算誤開，後端也會擋
    TRANSCRIBE_ENABLED = !!JSON.parse(localStorage.getItem("fieldlog_config") || "{}").transcribe;
    showVersion(null);
  }
  setBootProgress(25, "載入分類設定…");
  initHomeSearch();
  // 分類清單要先載入：建資料夾的對話框、資料夾排序、記事欄位模板都靠它
  await loadCategories();
  setBootProgress(50, "建立資料夾與記事清單…");
  await Promise.all([loadFolders(preloadedFolders), loadRecent()]);
  setBootProgress(90, "整理畫面與待同步資料…");
  initUsageDetails();
  syncPendingFiles();
  setBootProgress(100, "載入完成");
  setTimeout(hideBootProgress, 180);
  await openLinkedKnowledgeRecord();
}

// v236 重新整理回到原本位置：瀏覽時把目前資料夾與右欄選取的項目寫進網址
// （?folder=12&att=345&e=67 或 ?folder=12&note=67），用 replaceState 不增加上一頁紀錄。
// 重新整理時 openLinkedKnowledgeRecord 照網址開回資料夾並在右欄打開同一個項目。
function setLocationState({ folder = null, att = null, entry = null, note = null } = {}) {
  try {
    const params = new URLSearchParams();
    if (folder) params.set("folder", String(folder));
    if (att && entry) { params.set("att", String(att)); params.set("e", String(entry)); }
    else if (note) params.set("note", String(note));
    const query = params.toString();
    const next = `${location.pathname}${query ? `?${query}` : ""}`;
    if (next !== `${location.pathname}${location.search}`) history.replaceState(history.state, "", next);
  } catch { /* 某些內嵌環境不允許改網址，忽略 */ }
}

async function restoreLocationState(params) {
  const folderId = Number(params.get("folder"));
  if (!(folderId > 0) || !FOLDERS.some((f) => Number(f.id) === folderId)) return false;
  await openFolder(folderId);
  const att = Number(params.get("att")), entry = Number(params.get("e")), note = Number(params.get("note"));
  const desktop = PREVIEW_ENABLED && matchMedia("(min-width: 1000px)").matches;
  if (!desktop) return true;
  if (att > 0 && entry > 0) {
    const row = document.querySelector(`.folder-file-row[data-att-id="${att}"]`);
    await openInspector({ type: "attachment", id: att, entryId: entry, title: row?.dataset.filename || "" }, "preview");
    row?.classList.add("preview-selected");
    row?.scrollIntoView({ block: "center" });
  } else if (note > 0) {
    const row = document.querySelector(`#folder-entries [data-id="${note}"]`);
    await openInspector({ type: "entry", id: note, entryId: note, title: row?.querySelector(".entry-title, strong")?.textContent || "" }, "preview");
    row?.scrollIntoView({ block: "center" });
  }
  return true;
}

let linkedKnowledgeRecordOpened = false;
async function openLinkedKnowledgeRecord() {
  if (linkedKnowledgeRecordOpened) return;
  const params = new URLSearchParams(location.search);
  if (!params.has("entry") && params.has("folder")) {
    linkedKnowledgeRecordOpened = true;
    try { if (!await restoreLocationState(params)) setLocationState(); }
    catch { setLocationState(); }
    return;
  }
  const entryId = Number(params.get("entry"));
  const folderId = Number(params.get("folder"));
  if (!Number.isSafeInteger(entryId) || !Number.isSafeInteger(folderId)) return;
  if (entryId <= 0 && folderId <= 0) return;
  linkedKnowledgeRecordOpened = true;
  try {
    if (entryId > 0) await openEntry(entryId);
    else if (FOLDERS.some(f => Number(f.id) === folderId)) await openFolder(folderId);
  } catch {
    showToast("無法開啟指定紀錄，請在知識庫內查詢。");
  }
}

async function loadFolders(preloadedFolders = null) {
  FOLDERS = preloadedFolders || await api("/folders");
  renderFolders();
  renderRecentFolders();
}

// 2026-08-09：卡片模式拿掉了——跟清單模式顯示的是同一批資料夾（只有根層），
// 只是排版不同，沒有提供額外功能。改成縮排樹狀清單，重用「移動到資料夾」
// 選擇器已經在用的 folderTreeOrdered()（排序／縮排邏輯只寫一份）。
//
// 預設只顯示根層（跟拿掉卡片模式之前的畫面一樣），有子資料夾的項目前面有
// 展開／收合箭頭，按下去才往下展開一層——不是一次全部攤開整棵樹，跟
// Notion 側欄的頁面樹是同一種互動。EXPANDED_FOLDER_IDS 只存在記憶體裡、
// 重新整理就重置，符合「預設跟上一版一樣」的要求。
let EXPANDED_FOLDER_IDS = new Set();
// 重新整理或首次開啟時，桌機左欄只顯示八個主分類；使用者主動展開後才顯示
// 第一層資料夾。實體資料夾本身也沿用上面的 EXPANDED_FOLDER_IDS，預設不展開子層。
let COLLAPSED_FOLDER_SECTIONS = new Set(WORK_SECTION_ORDER);

/** 只留下「目前看得到」的列：根層一定看得到，其餘要一路往上追到全部祖先都展開才算 */
function visibleFolderRows() {
  const byId = new Map(FOLDERS.map((f) => [Number(f.id), f]));
  const childCountOf = new Map();
  for (const f of FOLDERS) {
    if (!f.parent_id) continue;
    const key = Number(f.parent_id);
    childCountOf.set(key, (childCountOf.get(key) || 0) + 1);
  }
  const isVisible = (folder) => {
    let current = folder;
    while (current.parent_id) {
      const parent = byId.get(Number(current.parent_id));
      // parent_id 指向已經不存在的資料夾（孤兒）：folderTreeOrdered() 把這種
      // 情況當成根層處理，這裡要跟它一致，不然孤兒資料夾會憑空消失
      if (!parent) return true;
      if (!EXPANDED_FOLDER_IDS.has(Number(current.parent_id))) return false;
      current = parent;
    }
    return true;
  };
  return folderTreeOrdered()
    .filter(({ folder }) => isVisible(folder))
    .map(({ folder, depth }) => ({ folder, depth, childCount: childCountOf.get(Number(folder.id)) || 0 }));
}

function homeFolderRowHtml({ folder: f, depth, childCount }) {
  const expanded = EXPANDED_FOLDER_IDS.has(Number(f.id));
  const bg = folderCategoryBg(f);
  const style = `margin-left:${depth * 28}px${bg ? `;background:${bg}` : ""}`;
  const expandBtn = childCount
    ? `<button class="folder-expand" type="button" data-id="${f.id}" aria-expanded="${expanded}" aria-label="${expanded ? "收合" : "展開"}「${esc(f.name)}」的子資料夾">${expanded ? "▾" : "▸"}</button>`
    : `<span class="folder-expand-spacer" aria-hidden="true"></span>`;
  return `
    <div class="folder-card ${f.status !== "進行中" ? "done" : ""}" data-id="${f.id}" style="${style}">
      <button class="folder-drag" type="button" draggable="true" title="拖曳移動或放入垃圾桶" aria-label="拖曳${esc(f.name)}">⠿</button>
      ${expandBtn}
      <div class="folder-card-main">
        <span class="folder-type-group">${f.parent_id ? "📁" : "📂"} <span class="folder-type">${esc(f.type)}</span></span>
        <span class="folder-name">${esc(f.name)}</span>
        <span class="folder-count">${f.entry_count} 筆記事${childCount ? `｜${childCount} 個子資料夾` : ""}</span>
        <span class="folder-date">建立於 ${esc(localDate(f.created_at))}</span>
      </div>
      <button class="folder-more" type="button" aria-label="${esc(f.name)}操作選單">⋯</button>
      <div class="folder-menu" hidden>
        <button type="button" data-act="add-child">新增子資料夾</button>
        <button type="button" data-act="rename">編輯（名稱／類型／工作分類）</button>
        <button type="button" data-act="move">移動到其他資料夾</button>
        <button type="button" data-act="merge">合併至其他資料夾</button>
        <button type="button" data-act="delete" class="danger">刪除資料夾</button>
      </div>
    </div>`;
}

function renderFolders() {
  const wrap = $("folder-list");
  const rows = visibleFolderRows();
  wrap.className = "folder-list";
  syncFolderSortButtons();
  if (!rows.length) {
    wrap.innerHTML = `<p class="sub">還沒有資料夾。新資料會先進待分類；建立資料夾後再移動進去。</p>`;
    renderDesktopFolderTree();
    return;
  }
  wrap.innerHTML = WORK_SECTION_ORDER.map((key) => {
    const sectionRows = rows.filter(({ folder }) => folderSectionKey(folder) === key);
    if (!sectionRows.length) return "";
    const meta = FOLDER_CATEGORY_META[key];
    return `<section class="folder-work-section" data-section="${key}" style="--section-accent:${meta.accent}">
      <div class="folder-work-section-head"><span>${meta.icon}</span><strong>${esc(meta.label)}</strong><small>${sectionRows.length} 個資料夾</small></div>
      <div class="folder-work-section-body">${sectionRows.map(homeFolderRowHtml).join("")}</div>
    </section>`;
  }).join("");
  renderDesktopFolderTree();
  wrap.querySelectorAll(".folder-expand").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const id = Number(btn.dataset.id);
      if (EXPANDED_FOLDER_IDS.has(id)) EXPANDED_FOLDER_IDS.delete(id); else EXPANDED_FOLDER_IDS.add(id);
      renderFolders();
    };
  });
  wrap.querySelectorAll(".folder-card").forEach((el) => {
    el.querySelector(".folder-card-main").onclick = () => openFolder(Number(el.dataset.id));
    el.querySelector(".folder-more").onclick = (ev) => {
      ev.stopPropagation();
      wrap.querySelectorAll(".folder-menu").forEach((m) => { if (m !== el.querySelector(".folder-menu")) m.hidden = true; });
      el.querySelector(".folder-menu").hidden = !el.querySelector(".folder-menu").hidden;
    };
    el.querySelector('[data-act="add-child"]').onclick = async () => {
      const id = Number(el.dataset.id);
      const createdId = await createSubfolderUnder(id);
      // createSubfolderUnder() 內部已經 loadFolders() 重繪過一次，但那時
      // EXPANDED_FOLDER_IDS 還沒加進這個 id，剛建好的子資料夾會被收合藏起來、
      // 看起來像沒建成功——這裡補加狀態後要再重繪一次才看得到
      if (createdId) { EXPANDED_FOLDER_IDS.add(id); renderFolders(); }
    };
    el.querySelector('[data-act="rename"]').onclick = () => renameFolder(Number(el.dataset.id));
    el.querySelector('[data-act="move"]').onclick = () => moveFolder(Number(el.dataset.id));
    el.querySelector('[data-act="merge"]').onclick = () => openMergeFolderDialog(Number(el.dataset.id));
    el.querySelector('[data-act="delete"]').onclick = () => deleteFolder(Number(el.dataset.id));
    const drag = el.querySelector(".folder-drag");
    drag.ondragstart = (ev) => {
      const sourceId = Number(el.dataset.id);
      ev.dataTransfer.effectAllowed = "move";
      ev.dataTransfer.setData("application/x-fieldlog-folder", String(sourceId));
      el.classList.add("dragging");
      document.body.classList.add("folder-dragging");
    };
    drag.ondragend = () => {
      el.classList.remove("dragging");
      document.body.classList.remove("folder-dragging");
      document.querySelectorAll(".drop-target, .folder-merge-target").forEach((x) => x.classList.remove("drop-target", "folder-merge-target"));
    };
    el.ondragover = (ev) => {
      ev.preventDefault();
      const isFolder = Array.from(ev.dataTransfer?.types || []).includes("application/x-fieldlog-folder");
      el.classList.add(isFolder ? "folder-merge-target" : "drop-target");
      ev.dataTransfer.dropEffect = "move";
    };
    el.ondragleave = () => el.classList.remove("drop-target", "folder-merge-target");
    el.ondrop = (ev) => {
      ev.preventDefault();
      el.classList.remove("drop-target", "folder-merge-target");
      const targetId = Number(el.dataset.id);
      const entryId = Number(ev.dataTransfer.getData("application/x-fieldlog-entry"));
      if (entryId) {
        const prevFolder = ev.dataTransfer.getData("application/x-fieldlog-entry-folder");
        moveInboxEntry(entryId, targetId, prevFolder ? Number(prevFolder) : null);
        return;
      }
      const sourceId = Number(ev.dataTransfer.getData("application/x-fieldlog-folder"));
      if (sourceId && sourceId !== targetId) mergeFolderDirect(sourceId, targetId);
    };
  });
}

async function mergeFolderDirect(sourceId, targetId) {
  const source = FOLDERS.find((folder) => Number(folder.id) === Number(sourceId));
  const target = FOLDERS.find((folder) => Number(folder.id) === Number(targetId));
  if (!source || !target || sourceId === targetId) return;
  const ok = confirm(`將資料夾「${source.name}」合併至「${target.name}」？\n\n「${source.name}」裡的記事與子資料夾會全部移入，完成後來源資料夾會消失。`);
  if (!ok) return;
  try {
    const result = await api(`/folders/${sourceId}/merge`, {
      method: "POST",
      body: JSON.stringify({ target_id: targetId }),
    });
    showToast(`已合併至「${target.name}」：${result.moved || 0} 筆記事、${result.moved_children || 0} 個子資料夾`);
    await Promise.all([loadFolders(), loadRecent()]);
    if (Number(CURRENT_FOLDER?.id) === Number(sourceId)) await openFolder(targetId);
    else if (CURRENT_FOLDER) await refreshFolderView();
  } catch (error) { showToast("合併失敗：" + error.message); }
}

function renderDesktopFolderTree() {
  const wrap = $("desktop-folder-tree");
  if (!wrap) return;
  const rows = visibleFolderRows();
  wrap.innerHTML = WORK_SECTION_ORDER.map((key) => {
    const meta = FOLDER_CATEGORY_META[key];
    const sectionRows = rows.filter(({ folder }) => folderSectionKey(folder) === key);
    const total = FOLDERS.filter((folder) => folder.role !== "staging" && folderSectionKey(folder) === key).length;
    const collapsed = COLLAPSED_FOLDER_SECTIONS.has(key);
    const body = collapsed ? "" : sectionRows.map(({ folder, depth, childCount }) => {
      const expanded = EXPANDED_FOLDER_IDS.has(Number(folder.id));
      return `<div class="desktop-tree-row ${Number(CURRENT_FOLDER?.id) === Number(folder.id) ? "active" : ""}" data-id="${folder.id}" data-depth="${depth}" draggable="true" style="--tree-depth:${depth};--section-accent:${meta.accent}">
        ${childCount ? `<button class="desktop-tree-toggle" type="button" aria-label="${expanded ? "收合" : "展開"}${esc(folder.name)}">${expanded ? "▾" : "▸"}</button>` : `<span class="desktop-tree-toggle-spacer"></span>`}
        <span class="desktop-tree-folder-icon" aria-hidden="true"></span>
        <span class="desktop-tree-name">${esc(folder.name)}</span>
      </div>`;
    }).join("");
    return `<section class="desktop-tree-section" data-section="${key}" style="--section-accent:${meta.accent};--section-bg:${meta.bg}">
      <div class="desktop-tree-section-head">
        <button class="desktop-tree-section-toggle" type="button" aria-expanded="${!collapsed}" aria-label="${collapsed ? "展開" : "收合"}${esc(meta.label)}">
          <span class="desktop-tree-section-caret">${collapsed ? "▸" : "▾"}</span>
          <span class="desktop-tree-section-icon" aria-hidden="true"></span>
          <strong>${esc(meta.label)}</strong><small>${total}</small>
        </button>
        <button class="desktop-tree-section-add" type="button" data-section="${key}" aria-label="在${esc(meta.label)}新增資料夾" title="在${esc(meta.label)}新增資料夾">＋</button>
      </div>
      <div class="desktop-tree-section-body">${body || (!collapsed && total === 0 ? `<span class="desktop-tree-empty">尚無資料</span>` : "")}</div>
    </section>`;
  }).join("");
  wrap.querySelectorAll(".desktop-tree-section").forEach((sectionNode) => {
    sectionNode.querySelector(".desktop-tree-section-toggle").onclick = () => {
      const key = sectionNode.dataset.section;
      if (COLLAPSED_FOLDER_SECTIONS.has(key)) COLLAPSED_FOLDER_SECTIONS.delete(key);
      else COLLAPSED_FOLDER_SECTIONS.add(key);
      renderDesktopFolderTree();
    };
    sectionNode.querySelector(".desktop-tree-section-add").onclick = () => newFolderInSection(sectionNode.dataset.section);
    sectionNode.ondragover = (event) => {
      const types = Array.from(event.dataTransfer?.types || []);
      if (!types.includes("application/x-fieldlog-folder") || event.target.closest(".desktop-tree-row")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      sectionNode.classList.add("drop-target");
    };
    sectionNode.ondragleave = (event) => {
      if (!sectionNode.contains(event.relatedTarget)) sectionNode.classList.remove("drop-target");
    };
    sectionNode.ondrop = (event) => {
      const types = Array.from(event.dataTransfer?.types || []);
      if (!types.includes("application/x-fieldlog-folder")) return;
      event.preventDefault();
      event.stopPropagation();
      sectionNode.classList.remove("drop-target");
      const folderId = Number(event.dataTransfer.getData("application/x-fieldlog-folder"));
      const section = sectionNode.dataset.section;
      if (folderId && section) moveFolderToSection(folderId, section);
    };
  });
  wrap.querySelectorAll(".desktop-tree-row").forEach((row) => {
    row.ondragstart = (event) => {
      event.stopPropagation();
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("application/x-fieldlog-folder", row.dataset.id);
      row.classList.add("dragging");
    };
    row.ondragend = () => {
      row.classList.remove("dragging");
      wrap.querySelectorAll(".drop-target, .folder-merge-target").forEach((node) => node.classList.remove("drop-target", "folder-merge-target"));
    };
    row.onclick = () => openFolder(Number(row.dataset.id));
    // 2026-12-11：桌機左欄右鍵選單，不必回首頁清單的「⋯」才能建子資料夾／刪除
    row.oncontextmenu = (event) => {
      event.preventDefault();
      event.stopPropagation();
      openDesktopFolderContextMenu(Number(row.dataset.id), event.clientX, event.clientY);
    };
    row.querySelector(".desktop-tree-toggle")?.addEventListener("click", (event) => {
      event.stopPropagation();
      const id = Number(row.dataset.id);
      if (EXPANDED_FOLDER_IDS.has(id)) EXPANDED_FOLDER_IDS.delete(id); else EXPANDED_FOLDER_IDS.add(id);
      renderFolders();
    });
    row.ondragover = (event) => {
      const types = Array.from(event.dataTransfer?.types || []);
      if (!types.includes("application/x-fieldlog-entry") && !types.includes("application/x-fieldlog-folder") && !types.includes("application/x-fieldlog-attachment")) return;
      event.preventDefault(); event.dataTransfer.dropEffect = "move";
      row.classList.add(types.includes("application/x-fieldlog-folder") ? "folder-merge-target" : "drop-target");
    };
    row.ondragleave = () => row.classList.remove("drop-target", "folder-merge-target");
    row.ondrop = (event) => {
      const types = Array.from(event.dataTransfer?.types || []);
      if (!types.includes("application/x-fieldlog-entry") && !types.includes("application/x-fieldlog-folder") && !types.includes("application/x-fieldlog-attachment")) return;
      event.preventDefault(); event.stopPropagation(); row.classList.remove("drop-target", "folder-merge-target");
      const targetId = Number(row.dataset.id);
      const entryId = Number(event.dataTransfer.getData("application/x-fieldlog-entry"));
      const folderId = Number(event.dataTransfer.getData("application/x-fieldlog-folder"));
      if (types.includes("application/x-fieldlog-attachment")) {
        let payload;
        try { payload = JSON.parse(event.dataTransfer.getData("application/x-fieldlog-attachment")); }
        catch { showToast("無法讀取拖曳的檔案"); return; }
        if (payload?.attachmentId) moveAttachmentToFolder(payload, targetId);
      } else if (entryId) moveInboxEntry(entryId, targetId, Number(event.dataTransfer.getData("application/x-fieldlog-entry-folder")) || null);
      else if (folderId && folderId !== targetId) mergeFolderDirect(folderId, targetId);
    };
  });
}

/** 把右欄的整個資料夾搬到左側工作主目錄：成為該分類的根資料夾。 */
async function moveFolderToSection(folderId, section) {
  const folder = FOLDERS.find((item) => Number(item.id) === Number(folderId));
  const meta = FOLDER_CATEGORY_META[section];
  if (!folder || !meta) return;
  const previousParentId = folder.parent_id ? Number(folder.parent_id) : null;
  const previousCategory = folder.category || null;
  if (!previousParentId && folderSectionKey(folder) === section) {
    showToast(`「${folder.name}」已經在「${meta.label}」`);
    return;
  }
  try {
    await api(`/folders/${folderId}`, {
      method: "PUT",
      body: JSON.stringify({ parent_id: null, category: section }),
    });
    showToast(`已將「${folder.name}」移至「${meta.label}」`, {
      actionLabel: "復原",
      onAction: async () => {
        try {
          await api(`/folders/${folderId}`, {
            method: "PUT",
            body: JSON.stringify({ parent_id: previousParentId, category: previousCategory }),
          });
          showToast("已復原資料夾搬移");
          await loadFolders();
        } catch (error) { showToast("復原失敗：" + error.message); }
      },
    });
    await loadFolders();
  } catch (error) { showToast("移動失敗：" + error.message); }
}

async function moveAttachmentToFolder(payload, targetId) {
  const sourceId = Number(payload.sourceFolderId || 0);
  if (!targetId || targetId === sourceId) { showToast("檔案已經在這個資料夾"); return; }
  const target = FOLDERS.find((folder) => Number(folder.id) === Number(targetId));
  try {
    const result = await api(`/attachments/${payload.attachmentId}/move`, {
      method: "POST", body: JSON.stringify({ folder_id: targetId }),
    });
    if (!result.moved) { showToast("檔案已經在這個資料夾"); return; }
    showToast(`已移到「${target?.name || "資料夾"}」`, sourceId ? {
      actionLabel: "復原",
      onAction: async () => {
        try {
          await api(`/attachments/${payload.attachmentId}/move`, {
            method: "POST", body: JSON.stringify({ folder_id: sourceId }),
          });
          showToast("已復原移動");
          await refreshFolderView();
        } catch (error) { showToast("復原失敗：" + error.message); }
      },
    } : {});
    await refreshFolderView();
  } catch (error) { showToast("移動失敗：" + error.message); }
}

// 側欄寬度：可拖曳調整，記住使用者選的寬度（手機不套用雙欄檔案總管，
// 這裡的寬度只影響桌機）。CSS 變數 --sidebar-width 同時驅動側欄本身的
// width 與 .container 的 margin-left，拖曳時只要改這一個變數就好，
// 不用分別去動兩個元素的 inline style。
const SIDEBAR_WIDTH_KEY = "fieldlog_sidebar_width";
const SIDEBAR_COLLAPSED_KEY = "fieldlog_sidebar_collapsed";
const SIDEBAR_WIDTH_MIN = 220;
const SIDEBAR_WIDTH_MAX = 480;

function setDesktopSidebarCollapsed(collapsed, persist = true) {
  const isCollapsed = !!collapsed;
  document.body.classList.toggle("sidebar-collapsed", isCollapsed);
  $("desktop-sidebar-close")?.setAttribute("aria-expanded", isCollapsed ? "false" : "true");
  $("desktop-sidebar-open")?.setAttribute("aria-expanded", isCollapsed ? "false" : "true");
  if (persist) localStorage.setItem(SIDEBAR_COLLAPSED_KEY, isCollapsed ? "1" : "0");
  window.requestAnimationFrame(() => {
    const current = parseInt(getComputedStyle(document.documentElement).getPropertyValue("--preview-width"), 10);
    if (current) setPreviewWidth(current);
  });
}

function initDesktopSidebarCollapse() {
  const close = $("desktop-sidebar-close");
  const open = $("desktop-sidebar-open");
  if (!close || !open) return;
  setDesktopSidebarCollapsed(localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "1", false);
  close.onclick = () => setDesktopSidebarCollapsed(true);
  open.onclick = () => setDesktopSidebarCollapsed(false);
}

function initDesktopSidebarResize() {
  const handle = $("desktop-explorer-resize");
  if (!handle) return;

  const saved = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
  if (saved) {
    const clamped = Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, saved));
    document.documentElement.style.setProperty("--sidebar-width", `${clamped}px`);
  }

  handle.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    handle.classList.add("dragging");
    document.body.classList.add("sidebar-resizing");

    const onMove = (moveEvent) => {
      const width = Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, moveEvent.clientX));
      document.documentElement.style.setProperty("--sidebar-width", `${width}px`);
      const previewWidth = parseInt(getComputedStyle(document.documentElement).getPropertyValue("--preview-width"), 10);
      if (previewWidth) setPreviewWidth(previewWidth);
    };
    const onUp = () => {
      handle.classList.remove("dragging");
      document.body.classList.remove("sidebar-resizing");
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      const current = getComputedStyle(document.documentElement).getPropertyValue("--sidebar-width").trim();
      if (current) localStorage.setItem(SIDEBAR_WIDTH_KEY, String(parseInt(current, 10)));
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  });

  // 鍵盤可及性：側欄邊界本身是 role="separator"，方向鍵微調寬度
  handle.addEventListener("keydown", (event) => {
    const current = parseInt(getComputedStyle(document.documentElement).getPropertyValue("--sidebar-width"), 10) || 276;
    let next = null;
    if (event.key === "ArrowLeft") next = current - 16;
    else if (event.key === "ArrowRight") next = current + 16;
    if (next === null) return;
    event.preventDefault();
    const clamped = Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, next));
    document.documentElement.style.setProperty("--sidebar-width", `${clamped}px`);
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(clamped));
  });
}

// 編輯資料夾：名稱＋類型一起改。類型也能改是因為建立時選錯很常見
// （或舊資料/匯入資料類型跟預期不同），之前只能刪掉重建才能修正。
async function renameFolder(id) {
  const folder = FOLDERS.find((f) => f.id === id);
  if (!folder) return;
  const details = await askFolderDetails({
    title: "編輯資料夾",
    desc: "調整名稱或類型；最上層也能改工作分類",
    name: folder.name,
    type: folder.type,
    category: folderSectionKey(folder),
    parentId: folder.parent_id || null,
  });
  if (!details) return;
  const categoryChanged = !folder.parent_id && details.category !== folderSectionKey(folder);
  if (details.name === folder.name && details.type === folder.type && !categoryChanged) return;
  await api(`/folders/${id}`, { method: "PUT", body: JSON.stringify(details) });
  showToast("資料夾已更新");
  await loadFolders();
  // 若改的是目前開啟的資料夾，要同步刷新標題、麵包屑及左欄，不能只改資料庫。
  if (Number(CURRENT_FOLDER?.id) === Number(id)) await openFolder(id);
}

function renderFolderBreadcrumb(folder) {
  const chain = [];
  let cursor = folder;
  const visited = new Set();
  while (cursor && !visited.has(Number(cursor.id))) {
    visited.add(Number(cursor.id));
    chain.unshift(cursor);
    cursor = cursor.parent_id ? FOLDERS.find((item) => Number(item.id) === Number(cursor.parent_id)) : null;
  }
  const sectionKey = folderSectionKey(folder);
  const section = FOLDER_CATEGORY_META[sectionKey] || FOLDER_CATEGORY_META.misc;
  const parts = [
    `<button type="button" data-section="${sectionKey}" title="回到${esc(section.label)}根目錄">${esc(section.label)}</button>`,
    ...chain.map((item, index) => `<button type="button" data-folder-id="${item.id}" ${index === chain.length - 1 ? 'aria-current="page"' : ""}>${esc(item.name)}</button>`),
  ];
  const wrap = $("folder-title");
  wrap.innerHTML = parts.join('<span class="folder-breadcrumb-sep" aria-hidden="true">／</span>');
  wrap.querySelector("[data-section]").onclick = () => openWorkSectionRoot(sectionKey);
  wrap.querySelectorAll("[data-folder-id]").forEach((button) => {
    const targetId = Number(button.dataset.folderId);
    if (targetId !== Number(folder.id)) button.onclick = () => openFolder(targetId);
  });
}

async function openWorkSectionRoot(sectionKey) {
  await Promise.all([loadFolders(), loadRecent()]);
  CURRENT_FOLDER = null;
  COLLAPSED_FOLDER_SECTIONS.delete(sectionKey);
  renderDesktopFolderTree();
  $("view-folder").style.display = "none";
  $("view-home").style.display = "block";
}

/**
 * 搬動整個資料夾（連同底下的子資料夾與記事）。
 * 四層架構一旦建錯，沒有這個就只能刪掉重建，裡面的東西跟著陪葬；
 * 層數會超過上限、或想搬進自己的子資料夾時，後端會擋下並說清楚原因。
 */
async function moveFolder(id) {
  const folder = FOLDERS.find((f) => f.id === id);
  if (!folder) return;
  const picked = await openFolderPicker({
    title: `移動資料夾「${folder.name}」`,
    desc: "選一個新的上層資料夾；選「最上層」就是搬成第 1 層。底下的子資料夾與記事會一起搬。",
    currentId: folder.parent_id || null,
    allowInbox: false,
    rootLabel: "⬆️ 移到最上層（第 1 層）",
    excludeSubtreeOf: id,
  });
  if (!picked) return;
  if (Number(picked.id) === id) { showToast("不能搬到自己底下"); return; }
  try {
    await api(`/folders/${id}`, { method: "PUT", body: JSON.stringify({ parent_id: picked.id }) });
    showToast(picked.id ? "資料夾已移動" : "已移到最上層");
    await loadFolders();
    if (CURRENT_FOLDER && CURRENT_FOLDER.id === id) openFolder(id);
  } catch (err) {
    showToast("移動失敗：" + err.message);
  }
}

function closeDesktopFolderContextMenu() {
  document.getElementById("desktop-folder-context-menu")?.remove();
}

function openDesktopFolderContextMenu(id, x, y) {
  closeDesktopFolderContextMenu();
  const folder = FOLDERS.find((f) => Number(f.id) === Number(id));
  if (!folder) return;
  const menu = document.createElement("div");
  menu.id = "desktop-folder-context-menu";
  menu.className = "folder-menu desktop-folder-context-menu";
  menu.setAttribute("role", "menu");
  menu.style.position = "fixed";
  menu.style.zIndex = "1000";
  menu.style.left = `${Math.min(x, window.innerWidth - 220)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - 220)}px`;
  menu.style.right = "auto";
  menu.innerHTML = `
    <button type="button" data-act="add-child">新增子資料夾</button>
    <button type="button" data-act="rename">編輯（名稱／類型／工作分類）</button>
    <button type="button" data-act="move">移動到其他資料夾</button>
    <button type="button" data-act="merge">合併至其他資料夾</button>
    <button type="button" data-act="delete" class="danger">移到垃圾桶</button>`;
  const actions = {
    "add-child": async () => {
      const createdId = await createSubfolderUnder(id);
      if (createdId) { EXPANDED_FOLDER_IDS.add(id); renderFolders(); }
    },
    rename: () => renameFolder(id),
    move: () => moveFolder(id),
    merge: () => openMergeFolderDialog(id),
    delete: () => deleteFolder(id),
  };
  menu.querySelectorAll("[data-act]").forEach((b) => {
    b.onclick = (ev) => { ev.stopPropagation(); closeDesktopFolderContextMenu(); actions[b.dataset.act]?.(); };
  });
  document.body.appendChild(menu);
  setTimeout(() => {
    document.addEventListener("click", closeDesktopFolderContextMenu, { once: true });
    document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closeDesktopFolderContextMenu(); }, { once: true });
  }, 0);
}

async function deleteFolder(id) {
  const folder = FOLDERS.find((f) => f.id === id);
  if (!folder) return;
  const detail = `${folder.entry_count ? `直接包含 ${folder.entry_count} 筆紀錄。` : ""}${folder.child_count ? ` 另有 ${folder.child_count} 個子資料夾及其全部內容。` : ""}`;
  if (!confirm(`將資料夾「${folder.name}」整棵移到垃圾桶？\n\n${detail}\n垃圾桶永久保留，可隨時還原。`)) return;
  let result;
  try {
    result = await api(`/folders/${id}`, { method: "DELETE" });
  } catch (err) { showToast("刪除失敗：" + err.message); return; }
  showToast(`已移到垃圾桶：${result.folder_count || 1} 個資料夾、${result.entry_count || 0} 筆紀錄`);
  await Promise.all([loadFolders(), loadRecent()]);
}

function openMergeFolderDialog(sourceId) {
  const source = FOLDERS.find((f) => f.id === sourceId);
  // 自己的子孫不能當合併目標（後端也會擋）：那等於把父資料夾併進自己底下
  const descendants = new Set();
  const walk = (id) => {
    descendants.add(Number(id));
    for (const f of FOLDERS) if (Number(f.parent_id) === Number(id) && !descendants.has(Number(f.id))) walk(f.id);
  };
  walk(sourceId);
  const targets = FOLDERS.filter((f) => !descendants.has(Number(f.id)));
  if (!source || !targets.length) { showToast("沒有其他資料夾可以合併"); return; }
  MERGE_SOURCE_ID = sourceId;
  $("merge-folder-desc").textContent = `將「${source.name}」的記事移入另一個資料夾；原資料夾會在合併後刪除。`;
  $("merge-folder-target").innerHTML = targets.map((f) => `<option value="${f.id}">${esc(f.type)}｜${esc(f.name)}（${f.entry_count} 筆）</option>`).join("");
  $("merge-folder-overlay").classList.add("open");
}

function closeMergeFolderDialog() {
  MERGE_SOURCE_ID = null;
  $("merge-folder-overlay").classList.remove("open");
}

async function mergeFolder(sourceId, targetId) {
  const source = FOLDERS.find((f) => f.id === sourceId);
  const target = FOLDERS.find((f) => f.id === targetId);
  if (!source || !target) return;
  const childBit = source.child_count ? `，${source.child_count} 個子資料夾也會一起移進去` : "";
  if (!confirm(`確定將「${source.name}」合併到「${target.name}」？\n\n${source.entry_count} 筆記事與附件${childBit}會移入目標資料夾，來源資料夾才會刪除。`)) return;
  let result;
  try {
    result = await api(`/folders/${sourceId}/merge`, { method: "POST", body: JSON.stringify({ target_id: targetId }) });
  } catch (err) {
    showToast("合併失敗：" + err.message);
    return;
  }
  closeMergeFolderDialog();
  showToast(`已合併，移動 ${result.moved} 筆記事${result.moved_children ? `、${result.moved_children} 個子資料夾` : ""}`);
  await Promise.all([loadFolders(), loadRecent()]);
}

function setInboxView(view) {
  INBOX_VIEW = view;
  try { localStorage.setItem(INBOX_VIEW_STORAGE_KEY, view); } catch { /* 偏好存不了就只影響這次 */ }
  loadRecent();
}

/**
 * 待分類便利貼。AI 已經自動歸檔、但使用者還沒確認的記事會留在這裡（使用者選的
 * B 模式）：便利貼直接寫出 AI 放去哪裡，按「確認」或「改位置」之後才會消失——
 * 兩個動作在後端都會清掉 auto_filed 標記，/entries/recent 就不再列出。
 */
function inboxStickyHtml(e) {
  const kindIcon = e.att_count ? STICKY_ICONS.attachment : STICKY_ICONS.entry;
  const dateLabel = `${e.updated_at ? "動過" : "建立"} ${esc(localDateTimeShort(e.updated_at || e.created_at))}`;
  let status;
  if (e.auto_filed_at && e.auto_filed_at !== "failed") {
    status = `<span class="sticky-ai" title="${esc(e.auto_filed_reason || "AI 未說明理由")}">AI 已分到「${esc(e.folder_name || "資料夾")}」，請確認</span>
      <span class="sticky-actions"><button class="sticky-confirm" type="button" data-id="${e.id}">確認</button><button class="entry-move" type="button" data-id="${e.id}">改位置</button></span>`;
  } else if (e.suggestion_status === "pending" && e.suggested_folder_id) {
    const confidence = Math.round(Math.max(0, Math.min(1, Number(e.filing_confidence || 0))) * 100);
    status = `<span class="sticky-ai" title="${esc(e.filing_reason || "等待人工確認")}">建議放「${esc(e.suggested_folder_name || "資料夾")}」${confidence}%</span>
      <span class="sticky-actions"><button class="entry-filing-accept" type="button" data-id="${e.id}">套用</button><button class="entry-move" type="button" data-id="${e.id}">改位置</button></span>`;
  } else {
    status = `<span class="sticky-actions"><button class="entry-move" type="button" data-id="${e.id}">歸檔</button></span>`;
  }
  return `<div class="entry-row sticky-note inbox-sticky" data-id="${e.id}" data-folder-id="${e.folder_id ?? ""}">
    <span class="sticky-icon">${kindIcon}</span>
    <span class="entry-title">${esc(e.title || "（未命名）")}</span>
    <span class="entry-meta">${dateLabel}${e.att_count ? `｜附件 ${e.att_count}` : ""}</span>
    ${status}
  </div>`;
}

// 「待分類」＝只列尚未放入正式資料夾的內容，以及歷史上 AI 分類後尚未確認的內容。
// 不是「不分資料夾、最後動過的全部」。2026-08-07 曾經做成後者，但代價是
// 使用者剛手動搬移／編輯過的已分類記事
// 會佔著最上面的位置，擠掉真正還沒處理的（2026-08-09 實際回報：套用天數
// 會占住最上面的位置，擠掉真正需要處理的內容。
// ===== v213 桌機首頁版面：一欄／兩欄＋拖曳排序，排版存在伺服器（所有桌機共用）=====
// 手機（窄於 HOME_LAYOUT_MIN_WIDTH）完全不套用，維持 index.html 原本的單欄順序。
// v214 起除了頁首，所有區塊（含「輸入與草稿」「檢索」）都可以移動。
const HOME_LAYOUT_SECTIONS = ["search-panel", "todo-panel", "recent-folders-panel", "inbox-panel", "news-panel",
  "sketch-panel", "calendar-panel", "feeds-panel", "tools-panel", "usage-details"];
const HOME_LAYOUT_TOP_DEFAULT = ["search-panel"];   // v218 輸入與草稿移進頁首，不再參與排版
const HOME_LAYOUT_DEFAULT = { columns: 1, left: [...HOME_LAYOUT_SECTIONS], right: [] };
const HOME_LAYOUT_MIN_WIDTH = 1000;
let HOME_LAYOUT = null;
let HOME_LAYOUT_EDITING = false;

function normalizeHomeLayout(raw) {
  const seen = new Set();
  const pick = (list) => (Array.isArray(list) ? list : []).filter((id) => HOME_LAYOUT_SECTIONS.includes(id) && !seen.has(id) && seen.add(id));
  const layout = { columns: Number(raw?.columns) === 2 ? 2 : 1, left: pick(raw?.left), right: pick(raw?.right) };
  // 新增的區塊（或舊排版漏掉的）補回去，不會因為排版存檔而消失：
  // 輸入與草稿／檢索放最上面（v213 存的排版沒有它們），其他補到左欄最後
  const missingTop = HOME_LAYOUT_TOP_DEFAULT.filter((id) => !seen.has(id));
  missingTop.forEach((id) => seen.add(id));
  layout.left.unshift(...missingTop);
  // v217 待辦清單：舊排版沒有它時放在檢索下面，不要沉到最底
  if (!seen.has("todo-panel")) {
    seen.add("todo-panel");
    const at = layout.left.indexOf("search-panel");
    layout.left.splice(at >= 0 ? at + 1 : 0, 0, "todo-panel");
  }
  for (const id of HOME_LAYOUT_SECTIONS) if (!seen.has(id)) layout.left.push(id);
  if (layout.columns === 1) { layout.left = [...layout.left, ...layout.right]; layout.right = []; }
  return layout;
}

function homeLayoutActive() {
  return matchMedia(`(min-width: ${HOME_LAYOUT_MIN_WIDTH}px)`).matches;
}

function applyHomeLayout() {
  const host = $("home-main-sections");
  if (!host) return;
  const sections = HOME_LAYOUT_SECTIONS.map((id) => $(id)).filter(Boolean);
  let cols = host.querySelector(".home-cols");
  if (!homeLayoutActive()) {
    // 手機：放回原本的順序（工具列之後、Wiki 檔案之前），拿掉欄容器
    if (cols) {
      const top = $("home-main-top");   // v218 輸入與草稿已移進頁首，這個容器保留為檢索的定位點
      const search = $("search-panel");
      const results = $("home-search-results");
      if (top && search) top.after(search);
      if (search && results) search.after(results);
      const wiki = host.querySelector(".home-toolbar-files");
      const order = ["todo-panel", "recent-folders-panel", "inbox-panel", "news-panel", "sketch-panel", "calendar-panel", "feeds-panel"];
      for (const id of order) { const el = $(id); if (el) host.insertBefore(el, wiki || null); }
      for (const id of ["tools-panel", "usage-details"]) { const el = $(id); if (el) host.appendChild(el); }
      cols.remove();
    }
    if (HOME_LAYOUT_EDITING) setHomeLayoutEditing(false);
    return;
  }
  const layout = normalizeHomeLayout(HOME_LAYOUT || HOME_LAYOUT_DEFAULT);
  if (!cols) {
    cols = document.createElement("div");
    cols.className = "home-cols";
    cols.innerHTML = `<div class="home-col" data-col="left"></div><div class="home-col" data-col="right"></div>`;
    const toolbar = $("layout-toolbar");
    host.insertBefore(cols, toolbar ? toolbar.nextSibling : host.firstChild);
  }
  cols.classList.toggle("two", layout.columns === 2);
  const [left, right] = cols.querySelectorAll(".home-col");
  for (const id of layout.left) { const el = $(id); if (el) left.appendChild(el); }
  for (const id of layout.right) { const el = $(id); if (el) right.appendChild(el); }
  for (const el of sections) if (!el.parentElement?.classList.contains("home-col")) left.appendChild(el);
  // 搜尋結果永遠緊接在檢索區塊後面，檢索被拖到哪裡結果就出現在哪裡
  const search = $("search-panel");
  const results = $("home-search-results");
  if (search && results) search.after(results);
  $("layout-one")?.classList.toggle("active", layout.columns === 1);
  $("layout-two")?.classList.toggle("active", layout.columns === 2);
}

function readHomeLayoutFromDom() {
  const cols = $("home-main-sections")?.querySelector(".home-cols");
  if (!cols) return normalizeHomeLayout(HOME_LAYOUT || HOME_LAYOUT_DEFAULT);
  const ids = (col) => [...col.children].map((el) => el.id).filter((id) => HOME_LAYOUT_SECTIONS.includes(id));
  const [left, right] = cols.querySelectorAll(".home-col");
  return normalizeHomeLayout({ columns: cols.classList.contains("two") ? 2 : 1, left: ids(left), right: ids(right) });
}

function setHomeLayoutEditing(on) {
  HOME_LAYOUT_EDITING = on && homeLayoutActive();
  document.body.classList.toggle("home-layout-editing", HOME_LAYOUT_EDITING);
  $("layout-toolbar").hidden = !HOME_LAYOUT_EDITING;
  for (const id of HOME_LAYOUT_SECTIONS) {
    const el = $(id);
    if (!el) continue;
    el.draggable = HOME_LAYOUT_EDITING;
    el.classList.toggle("layout-movable", HOME_LAYOUT_EDITING);
  }
}

async function saveHomeLayout(payload) {
  try {
    const r = await api("/home-layout", { method: "PUT", body: JSON.stringify(payload) });
    HOME_LAYOUT = r.layout ? normalizeHomeLayout(r.layout) : null;
    showToast(payload.reset ? "已恢復預設版面" : "版面已儲存");
  } catch (err) {
    showToast("版面儲存失敗：" + err.message);
  }
}

function initHomeLayout() {
  const host = $("home-main-sections");
  if (!host || !$("btn-layout-edit")) return;
  let dragging = null;
  host.addEventListener("dragstart", (ev) => {
    if (!HOME_LAYOUT_EDITING) return;
    const el = ev.target.closest?.(".layout-movable");
    if (!el) return;
    dragging = el;
    el.classList.add("layout-dragging");
    ev.dataTransfer.effectAllowed = "move";
    ev.dataTransfer.setData("text/plain", el.id);
  });
  host.addEventListener("dragend", () => {
    dragging?.classList.remove("layout-dragging");
    if ($("search-panel") && $("home-search-results")) $("search-panel").after($("home-search-results"));
    dragging = null;
    host.querySelectorAll(".home-col.layout-over").forEach((c) => c.classList.remove("layout-over"));
  });
  host.addEventListener("dragover", (ev) => {
    if (!HOME_LAYOUT_EDITING || !dragging) return;
    const col = ev.target.closest?.(".home-col");
    if (!col || (col.dataset.col === "right" && !col.closest(".home-cols").classList.contains("two"))) return;
    ev.preventDefault();
    host.querySelectorAll(".home-col.layout-over").forEach((c) => c !== col && c.classList.remove("layout-over"));
    col.classList.add("layout-over");
    // 依滑鼠高度插在最接近的區塊前面；拖到欄底就放最後
    const after = [...col.querySelectorAll(":scope > .layout-movable:not(.layout-dragging)")]
      .find((el) => ev.clientY < el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2);
    if (after) col.insertBefore(dragging, after);
    else col.appendChild(dragging);
  });
  host.addEventListener("drop", (ev) => { if (HOME_LAYOUT_EDITING) ev.preventDefault(); });

  $("btn-layout-edit").onclick = () => {
    if (!homeLayoutActive()) { showToast("版面編輯只在桌機寬螢幕提供"); return; }
    setHomeLayoutEditing(!HOME_LAYOUT_EDITING);
  };
  $("layout-one").onclick = () => {
    const layout = readHomeLayoutFromDom();
    HOME_LAYOUT = normalizeHomeLayout({ ...layout, columns: 1 });
    applyHomeLayout();
  };
  $("layout-two").onclick = () => {
    const layout = readHomeLayoutFromDom();
    if (layout.columns === 2) return;
    // 從一欄切到兩欄：後半段區塊先放右欄，之後再自己拖
    const half = Math.ceil(layout.left.length / 2);
    HOME_LAYOUT = normalizeHomeLayout({ columns: 2, left: layout.left.slice(0, half), right: layout.left.slice(half) });
    applyHomeLayout();
  };
  $("layout-reset").onclick = async () => {
    HOME_LAYOUT = null;
    applyHomeLayout();
    await saveHomeLayout({ reset: true });
  };
  $("layout-done").onclick = async () => {
    const layout = readHomeLayoutFromDom();
    setHomeLayoutEditing(false);
    await saveHomeLayout({ layout });
  };
  let wasActive = homeLayoutActive();
  window.addEventListener("resize", () => {
    const active = homeLayoutActive();
    if (active !== wasActive) { wasActive = active; applyHomeLayout(); }
  });
  applyHomeLayout();
  api("/home-layout").then((r) => {
    HOME_LAYOUT = r?.layout ? normalizeHomeLayout(r.layout) : null;
    applyHomeLayout();
  }).catch(() => { /* 讀不到排版就維持預設，不影響首頁本身 */ });
}

// ===== v215 首頁小工具：畫板、Google 日曆、訂閱、常用網頁 =====
function initSketchPad() {
  const canvas = $("sketch-canvas");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const state = { color: "#1F2933", size: 4, eraser: false, drawing: false, last: null, undo: [], dirty: false };
  const stage = canvas.parentElement;

  const paintWhite = () => { ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.fillStyle = "#FFFFFF"; ctx.fillRect(0, 0, canvas.width, canvas.height); ctx.restore(); };
  const resize = () => {
    const cssW = Math.max(200, Math.floor(stage.clientWidth));
    const cssH = Math.round(Math.min(520, Math.max(240, cssW * 0.62)));
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(cssW * ratio), h = Math.round(cssH * ratio);
    if (canvas.width === w && canvas.height === h) return;
    // 改變大小時保留已畫的內容（等比縮放到新尺寸）
    const old = canvas.width ? (() => { const c = document.createElement("canvas"); c.width = canvas.width; c.height = canvas.height; c.getContext("2d").drawImage(canvas, 0, 0); return c; })() : null;
    canvas.width = w; canvas.height = h;
    canvas.style.height = `${cssH}px`;
    paintWhite();
    if (old) ctx.drawImage(old, 0, 0, w, h);
  };
  const snapshot = () => {
    try { state.undo.push(ctx.getImageData(0, 0, canvas.width, canvas.height)); } catch { /* 太大就不留 */ }
    if (state.undo.length > 20) state.undo.shift();
  };
  const point = (ev) => {
    const r = canvas.getBoundingClientRect();
    return { x: (ev.clientX - r.left) * (canvas.width / r.width), y: (ev.clientY - r.top) * (canvas.height / r.height) };
  };
  const lineWidth = (ev) => {
    const ratio = canvas.width / canvas.getBoundingClientRect().width;
    const pressure = ev.pointerType === "pen" && ev.pressure ? 0.5 + ev.pressure : 1;
    return state.size * ratio * pressure * (state.eraser ? 4 : 1);
  };
  canvas.addEventListener("pointerdown", (ev) => {
    if (document.body.classList.contains("home-layout-editing")) return;
    ev.preventDefault();
    canvas.setPointerCapture(ev.pointerId);
    snapshot();
    state.drawing = true;
    state.last = point(ev);
    ctx.beginPath();
    ctx.fillStyle = state.eraser ? "#FFFFFF" : state.color;
    ctx.arc(state.last.x, state.last.y, lineWidth(ev) / 2, 0, Math.PI * 2);
    ctx.fill();
    state.dirty = true;
  });
  canvas.addEventListener("pointermove", (ev) => {
    if (!state.drawing) return;
    const p = point(ev);
    ctx.strokeStyle = state.eraser ? "#FFFFFF" : state.color;
    ctx.lineWidth = lineWidth(ev);
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    ctx.beginPath(); ctx.moveTo(state.last.x, state.last.y); ctx.lineTo(p.x, p.y); ctx.stroke();
    state.last = p;
  });
  const stop = () => { state.drawing = false; state.last = null; };
  canvas.addEventListener("pointerup", stop);
  canvas.addEventListener("pointercancel", stop);

  document.querySelectorAll(".sketch-color").forEach((b) => b.onclick = () => {
    state.color = b.dataset.color; state.eraser = false;
    $("sketch-eraser").setAttribute("aria-pressed", "false");
    document.querySelectorAll(".sketch-color").forEach((x) => x.classList.toggle("active", x === b));
  });
  document.querySelectorAll(".sketch-size").forEach((b) => b.onclick = () => {
    state.size = Number(b.dataset.size) || 4;
    document.querySelectorAll(".sketch-size").forEach((x) => x.classList.toggle("active", x === b));
  });
  $("sketch-eraser").onclick = () => { state.eraser = !state.eraser; $("sketch-eraser").setAttribute("aria-pressed", String(state.eraser)); };
  $("sketch-undo").onclick = () => { const img = state.undo.pop(); if (img) ctx.putImageData(img, 0, 0); };
  $("sketch-clear").onclick = () => { snapshot(); paintWhite(); state.dirty = false; };
  $("sketch-photo").onchange = (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = "";
    if (!file) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      snapshot();
      paintWhite();
      // 等比放進畫布中央，讓照片完整看得到，再在上面標註
      const scale = Math.min(canvas.width / img.width, canvas.height / img.height);
      const w = img.width * scale, h = img.height * scale;
      ctx.drawImage(img, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
      URL.revokeObjectURL(url);
      state.dirty = true;
    };
    img.onerror = () => { URL.revokeObjectURL(url); showToast("這個檔案無法當成圖片開啟"); };
    img.src = url;
  };
  const fillFolders = () => {
    const sel = $("sketch-folder");
    const current = sel.value;
    const options = FOLDERS.filter((f) => f.role !== "staging")
      .map((f) => ({ id: f.id, label: folderDisplayPath(f).join("／") }))
      .sort((a, b) => a.label.localeCompare(b.label, "zh-Hant"));
    sel.innerHTML = `<option value="">待分類</option>` + options.map((o) => `<option value="${o.id}">${esc(o.label)}</option>`).join("");
    sel.value = options.some((o) => String(o.id) === current) ? current : "";
  };
  $("sketch-folder").addEventListener("focus", fillFolders);
  $("sketch-folder").addEventListener("pointerdown", fillFolders);
  $("sketch-save").onclick = async () => {
    const btn = $("sketch-save");
    if (!state.dirty) { showToast("畫板是空的，先畫點東西再存"); return; }
    btn.disabled = true;
    $("sketch-status").textContent = "儲存中…";
    try {
      const stamp = new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false }).replace(/\//g, "-");
      const title = $("sketch-title-input").value.trim() || `手繪 ${stamp}`;
      const folderId = $("sketch-folder").value ? Number($("sketch-folder").value) : await stagingFolderId();
      const created = await api("/entries", { method: "POST", body: JSON.stringify({ title, folder_id: folderId || null, body: "" }) });
      const blob = await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("畫布轉圖片失敗"))), "image/png"));
      const t = new Date(Date.now() + 8 * 3600 * 1000).toISOString();
      const filename = `手繪_${t.slice(0, 10).replace(/-/g, "")}-${t.slice(11, 19).replace(/:/g, "")}.png`;
      await putFile(created.id, blob, filename, null, null);
      $("sketch-status").textContent = "";
      $("sketch-title-input").value = "";
      paintWhite(); state.undo = []; state.dirty = false;
      showToast("已存成記事", { actionLabel: "開啟", onAction: () => openEntry(created.id) });
      loadRecent().catch(() => {});
    } catch (err) {
      $("sketch-status").textContent = "";
      showToast("儲存失敗：" + err.message);
    } finally {
      btn.disabled = false;
    }
  };
  resize();
  if (window.ResizeObserver) new ResizeObserver(() => resize()).observe(stage);
  else window.addEventListener("resize", resize);
}

function fmtTaipei(iso, opts) {
  return new Date(iso).toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false, ...opts });
}

async function loadCalendarWidget() {
  const body = $("calendar-body");
  if (!body) return;
  let r;
  try { r = await api("/widgets/calendar"); }
  catch (err) { body.innerHTML = `<p class="sub">行程載入失敗：${esc(err.message)}</p>`; return; }
  if (!r.configured) {
    body.innerHTML = `<p class="sub">還沒有連接 Google 日曆。打開下方「日曆設定」，貼上「iCal 格式的私人網址」即可顯示未來 14 天的行程。</p>`;
    $("calendar-settings").open = true;
    return;
  }
  if (r.error) { body.innerHTML = `<p class="sub">${esc(r.error)}</p>`; return; }
  if (!r.events?.length) { body.innerHTML = `<p class="sub">未來 14 天沒有行程。</p>`; return; }
  const groups = new Map();
  for (const ev of r.events) {
    const key = fmtTaipei(ev.start, { month: "numeric", day: "numeric", weekday: "short" });
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(ev);
  }
  const todayKey = fmtTaipei(new Date().toISOString(), { month: "numeric", day: "numeric", weekday: "short" });
  body.innerHTML = [...groups].map(([day, list]) => `<div class="cal-day${day === todayKey ? " today" : ""}">
      <h3>${esc(day)}${day === todayKey ? '<span class="cal-today">今天</span>' : ""}</h3>
      <ul>${list.map((ev) => `<li><span class="cal-time">${ev.allDay ? "全天" : `${fmtTaipei(ev.start, { hour: "2-digit", minute: "2-digit" })}–${fmtTaipei(ev.end, { hour: "2-digit", minute: "2-digit" })}`}</span><span class="cal-title">${esc(ev.title)}${ev.location ? `<small>${esc(ev.location)}</small>` : ""}</span></li>`).join("")}</ul>
    </div>`).join("") + (r.complex ? `<p class="sub">部分重複行程規則較複雜，只顯示第一次。</p>` : "");
}

async function loadFeedsWidget() {
  const body = $("feeds-body");
  if (!body) return;
  let r;
  try { r = await api("/widgets/feeds"); }
  catch (err) { body.innerHTML = `<p class="sub">訂閱載入失敗：${esc(err.message)}</p>`; return; }
  const feeds = r.feeds || [];
  $("feed-manage").innerHTML = feeds.map((f) => `<li><span>${esc(f.title)}<small>${esc(f.url)}</small></span><button type="button" class="btn small" data-remove-feed="${esc(f.url)}">移除</button></li>`).join("");
  $("feed-manage").querySelectorAll("[data-remove-feed]").forEach((b) => b.onclick = () => saveFeeds(feeds.map((f) => f.url).filter((u) => u !== b.dataset.removeFeed)));
  if (!feeds.length) {
    body.innerHTML = `<p class="sub">還沒有訂閱。打開下方「管理訂閱」，貼上網站的 RSS 或 Atom 網址。</p>`;
    $("feeds-settings").open = true;
    return;
  }
  body.innerHTML = feeds.map((f) => `<div class="feed-group">
      <h3>${esc(f.title)}</h3>
      ${f.error ? `<p class="sub">${esc(f.error)}</p>` : `<ul>${f.items.map((it) => `<li>${it.link ? `<a class="news-title" href="${esc(it.link)}" target="_blank" rel="noopener">${esc(it.title)}</a>` : esc(it.title)}${it.date ? `<small>${esc(fmtTaipei(it.date, { year: "numeric", month: "numeric", day: "numeric" }))}</small>` : ""}</li>`).join("") || '<li class="sub">目前沒有內容</li>'}</ul>`}
    </div>`).join("");
}

async function saveFeeds(list) {
  try {
    const r = await api("/widgets/feeds", { method: "PUT", body: JSON.stringify({ feeds: list }) });
    if (r.rejected) showToast("有網址不符合（需為 https 的 RSS／Atom 網址），已略過");
    await loadFeedsWidget();
  } catch (err) { showToast("訂閱儲存失敗：" + err.message); }
}

// 首頁待辦清單（v217）：整份存在 settings 的 widgets.todos。同一個 group
// 的項目排在一起，group 有來源記事時標題可點開那筆記事（例如會議錄音的 AI 彙整）。
let TODOS = [];
function renderTodos() {
  const wrap = $("todo-list");
  if (!wrap) return;
  const open = TODOS.filter((t) => !t.done).length;
  $("todo-count").textContent = TODOS.length ? `${open} 項未完成／共 ${TODOS.length} 項` : "";
  $("todo-clear-done").hidden = !TODOS.some((t) => t.done);
  if (!TODOS.length) {
    wrap.innerHTML = `<p class="sub">目前沒有待辦。在下方輸入後按 Enter 新增。</p>`;
    return;
  }
  const groups = [];
  for (const t of TODOS) {
    let g = groups.find((x) => x.name === t.group);
    if (!g) groups.push(g = { name: t.group, entryId: t.entry_id, items: [] });
    if (!g.entryId && t.entry_id) g.entryId = t.entry_id;
    g.items.push(t);
  }
  wrap.innerHTML = groups.map((g) => {
    // 未完成在上、已完成沉到組內最下面，順序保持原本加入的先後
    const items = [...g.items.filter((t) => !t.done), ...g.items.filter((t) => t.done)];
    const left = g.items.filter((t) => !t.done).length;
    const head = g.name
      ? `<div class="todo-group-head">${g.entryId
        ? `<button type="button" class="todo-group-link" data-entry="${g.entryId}" title="開啟來源記事">${esc(g.name)}</button>`
        : `<strong>${esc(g.name)}</strong>`}<small>${left ? `剩 ${left} 項` : "全部完成"}</small></div>`
      : "";
    return `<div class="todo-group">${head}<ul>${items.map((t) => `<li class="todo-item${t.done ? " done" : ""}">
      <label><input type="checkbox" data-todo="${esc(t.id)}"${t.done ? " checked" : ""} /><span>${esc(t.text)}</span></label>
      <button type="button" class="todo-del" data-del-todo="${esc(t.id)}" title="刪除這一項" aria-label="刪除這一項"><svg class="ln-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </li>`).join("")}</ul></div>`;
  }).join("");
  wrap.querySelectorAll("[data-todo]").forEach((box) => box.onchange = () => {
    const at = new Date().toISOString();
    saveTodos(TODOS.map((t) => t.id === box.dataset.todo ? { ...t, done: box.checked, done_at: box.checked ? at : "" } : t));
  });
  wrap.querySelectorAll("[data-del-todo]").forEach((b) => b.onclick = () => saveTodos(TODOS.filter((t) => t.id !== b.dataset.delTodo)));
  wrap.querySelectorAll("[data-entry]").forEach((b) => b.onclick = () => openEntry(Number(b.dataset.entry)).catch((err) => showToast("開啟失敗：" + err.message)));
}

async function loadTodosWidget() {
  try { TODOS = (await api("/widgets/todos")).todos || []; }
  catch (err) { $("todo-list").innerHTML = `<p class="sub">待辦清單載入失敗：${esc(err.message)}</p>`; return; }
  renderTodos();
}

async function saveTodos(list) {
  // 先更新畫面，勾選不用等網路；失敗時重新讀回伺服器上的版本
  TODOS = list;
  renderTodos();
  try {
    TODOS = (await api("/widgets/todos", { method: "PUT", body: JSON.stringify({ todos: list }) })).todos || [];
    renderTodos();
  } catch (err) {
    showToast("待辦儲存失敗：" + err.message);
    await loadTodosWidget();
  }
}

// v229 錄音轉文字專業詞彙：展開時才讀取；提示有長度上限，超過的詞不會送出，這裡顯示實際用到幾個
function renderGlossary(data) {
  $("glossary-terms").value = (data.terms || []).join("\n");
  $("glossary-prompt").textContent = data.prompt || "";
  const used = (data.terms || []).filter((t) => String(data.prompt || "").includes(t)).length;
  $("glossary-status").textContent = `${data.custom ? "自訂詞彙" : "預設詞彙"}｜提示用到 ${used}／${(data.terms || []).length} 個${used < (data.terms || []).length ? "（提示有長度上限，排在前面的優先）" : ""}`;
}

function initTranscribeGlossary() {
  const box = $("transcribe-glossary");
  if (!box) return;
  let loaded = false;
  box.addEventListener("toggle", async () => {
    if (!box.open || loaded) return;
    try { renderGlossary(await api("/transcribe/glossary")); loaded = true; }
    catch (err) { $("glossary-status").textContent = "讀取失敗：" + err.message; }
  });
  $("glossary-save").onclick = async () => {
    const terms = $("glossary-terms").value.split(/\n+/).map((t) => t.trim()).filter(Boolean);
    try {
      renderGlossary(await api("/transcribe/glossary", { method: "PUT", body: JSON.stringify({ terms }) }));
      showToast("已儲存，之後的新錄音會使用這些詞彙");
    } catch (err) { showToast("儲存失敗：" + err.message); }
  };
}

// v247 AI 整理（v233 AI 命名的擴充）：選取任何檔案、記事或資料夾，逐一請伺服器讀內容，
// 依固定命名法則建議名稱，並建議搬到合適的位置（POST /ai-organize）。
// 使用者可改名稱、換目標資料夾、取消勾選；按「套用」才用一般的改名／搬移 API 動手，AI 自己不改任何東西。
let AI_NAMING_RUN = 0;
const AI_ORGANIZE_TYPE_LABEL = { attachment: "檔案", entry: "記事", folder: "資料夾" };
async function openAiNaming(items) {
  items = (items || []).filter((item) => ["attachment", "entry", "folder"].includes(item.type));
  if (!items.length) { showToast("請先選取要整理的檔案、記事或資料夾"); return; }
  if (items.length > 30 && !confirm(`一次選了 ${items.length} 項，AI 會逐項分析，耗時較久也會用到 AI 額度。確定繼續嗎？`)) return;
  const run = ++AI_NAMING_RUN;
  const overlay = $("ai-naming-overlay");
  const list = $("ai-naming-list");
  list.innerHTML = items.map((f) => `<div class="ai-naming-row" data-type="${f.type}" data-id="${f.id}" data-entry="${f.entryId || ""}">
      <div class="ai-naming-body">
        <small class="ai-naming-current"><b>${AI_ORGANIZE_TYPE_LABEL[f.type]}</b>　${esc(f.title)}</small>
        <label class="ai-naming-line"><input type="checkbox" class="ai-name-check" disabled><input class="ai-naming-input" type="text" maxlength="240" placeholder="分析中…" disabled></label>
        <small class="ai-naming-status ai-name-status">讀取內容中…</small>
        <label class="ai-naming-line ai-move-line" hidden><input type="checkbox" class="ai-move-check" disabled><span class="ai-move-text"></span><button type="button" class="btn small ai-move-change">換位置</button></label>
        <small class="ai-naming-status ai-move-status"></small>
      </div>
    </div>`).join("");
  overlay.classList.add("open");
  overlay.setAttribute("aria-hidden", "false");
  $("ai-naming-apply").disabled = true;
  const wantName = $("ai-want-name").checked;
  const wantMove = $("ai-want-move").checked;
  $("ai-naming-cancel").onclick = () => { AI_NAMING_RUN++; overlay.classList.remove("open"); overlay.setAttribute("aria-hidden", "true"); };
  $("ai-naming-apply").onclick = () => applyAiNaming(run);
  for (const f of items) {
    if (run !== AI_NAMING_RUN) return;
    const row = list.querySelector(`[data-type="${f.type}"][data-id="${f.id}"]`);
    const input = row.querySelector(".ai-naming-input");
    const check = row.querySelector(".ai-name-check");
    const status = row.querySelector(".ai-name-status");
    const moveLine = row.querySelector(".ai-move-line");
    const moveCheck = row.querySelector(".ai-move-check");
    const moveText = row.querySelector(".ai-move-text");
    const moveStatus = row.querySelector(".ai-move-status");
    try {
      const r = await api("/ai-organize", { method: "POST", body: JSON.stringify({ type: f.type, id: f.id, want_name: wantName, want_move: wantMove }) });
      if (run !== AI_NAMING_RUN) return;
      input.value = r.name || r.current || f.title;
      input.disabled = !wantName;
      check.disabled = !r.name;
      check.checked = !!r.name;
      const parts = r.parts ? [r.parts.company && `公司：${r.parts.company}`, r.parts.product && `產品：${r.parts.product}`, r.parts.doc_type && `類型：${r.parts.doc_type}`].filter(Boolean).join("｜") : "";
      status.textContent = wantName ? (r.name ? [r.rule && `法則：${r.rule}`, parts].filter(Boolean).join("｜") : (r.name_note || "沒有名稱建議")) : "";
      row._move = r.move || null;
      if (r.move) {
        moveLine.hidden = false;
        moveCheck.disabled = false;
        moveCheck.checked = true;
        const m = r.move;
        moveText.textContent = m.new_folder
          ? `建立新資料夾「${m.new_folder.name}」（在 ${m.new_folder.parent_path} 底下）並搬入${m.reason ? `：${m.reason}` : ""}`
          : `搬到「${m.path}」${m.confidence ? `（把握：${m.confidence}）` : ""}${m.reason ? `：${m.reason}` : ""}`;
        moveStatus.textContent = m.current_path ? `目前位置：${m.current_path}` : "";
        row.querySelector(".ai-move-change").onclick = async () => {
          const picked = await openFolderPicker({ title: "改搬到哪個資料夾", allowInbox: false });
          if (!picked) return;
          const name = picked.name || FOLDERS.find((x) => x.id === picked.id)?.name || "資料夾";
          row._move = { folder_id: picked.id, path: folderDisplayPath(FOLDERS.find((x) => Number(x.id) === Number(picked.id)) || { name, id: picked.id }).join(" ／ ") || name, reason: "手動指定", current_path: m.current_path };
          moveText.textContent = `搬到「${row._move.path}」（手動指定）`;
          moveCheck.checked = true;
        };
      } else if (wantMove) {
        moveLine.hidden = true;
        moveStatus.textContent = r.move_note ? `位置：${r.move_note}` : "";
      }
    } catch (err) {
      if (run !== AI_NAMING_RUN) return;
      input.value = f.title;
      input.disabled = false;
      check.disabled = false;
      check.checked = false;
      status.textContent = `無法建議：${err.message}（可手動輸入後勾選）`;
      status.classList.add("error");
    }
    $("ai-naming-apply").disabled = false;
  }
}

async function applyAiNaming(run) {
  const rows = [...$("ai-naming-list").querySelectorAll(".ai-naming-row")].filter((row) =>
    (row.querySelector(".ai-name-check").checked && row.querySelector(".ai-naming-input").value.trim())
    || (row.querySelector(".ai-move-check").checked && row._move));
  if (!rows.length) { showToast("沒有勾選要套用的項目"); return; }
  $("ai-naming-apply").disabled = true;
  let renamed = 0, moved = 0, failed = 0, createdFolders = 0;
  const newFolderIds = new Map();
  for (const row of rows) {
    const type = row.dataset.type, id = Number(row.dataset.id);
    const status = row.querySelector(".ai-name-status");
    try {
      if (row.querySelector(".ai-name-check").checked && row.querySelector(".ai-naming-input").value.trim()) {
        const name = row.querySelector(".ai-naming-input").value.trim();
        if (type === "attachment") {
          const r = await api(`/attachments/${id}`, { method: "PUT", body: JSON.stringify({ filename: name }) });
          if (typeof updateInspectorFilename === "function") updateInspectorFilename(id, r.filename || name);
        } else if (type === "entry") await api(`/entries/${id}`, { method: "PUT", body: JSON.stringify({ title: name }) });
        else await api(`/folders/${id}`, { method: "PUT", body: JSON.stringify({ name }) });
        renamed++;
      }
      if (row.querySelector(".ai-move-check").checked && row._move) {
        const m = row._move;
        let targetId = m.folder_id;
        if (m.new_folder) {
          // 使用者在對話框勾選同意，才由這裡（使用者本人的操作）建立新資料夾
          const key = `${m.new_folder.parent_id}:${m.new_folder.name}`;
          if (!newFolderIds.has(key)) {
            const created = await api("/folders", { method: "POST", body: JSON.stringify({ name: m.new_folder.name, parent_id: m.new_folder.parent_id, type: m.new_folder.type || "其他" }) });
            newFolderIds.set(key, created.id);
            createdFolders++;
          }
          targetId = newFolderIds.get(key);
        }
        if (type === "attachment") await api(`/attachments/${id}/move`, { method: "POST", body: JSON.stringify({ folder_id: targetId }) });
        else if (type === "entry") await api(`/entries/${id}`, { method: "PUT", body: JSON.stringify({ folder_id: targetId }) });
        else await api(`/folders/${id}`, { method: "PUT", body: JSON.stringify({ parent_id: targetId }) });
        moved++;
      }
    } catch (err) {
      failed++;
      status.textContent = `套用失敗：${err.message}`;
      status.classList.add("error");
    }
  }
  if (run === AI_NAMING_RUN && !failed) {
    $("ai-naming-overlay").classList.remove("open");
    $("ai-naming-overlay").setAttribute("aria-hidden", "true");
  }
  $("ai-naming-apply").disabled = false;
  showToast(`已改名 ${renamed} 項、搬動 ${moved} 項${createdFolders ? `、新建 ${createdFolders} 個資料夾` : ""}${failed ? `；${failed} 項失敗` : ""}`);
  if (typeof clearFileSelection === "function") clearFileSelection();
  await loadFolders().catch(() => {});
  if (CURRENT_FOLDER && FOLDERS.some((x) => Number(x.id) === Number(CURRENT_FOLDER.id))) openFolder(CURRENT_FOLDER.id); else backHome?.();
}

function initHomeWidgets() {
  initSketchPad();
  if ($("calendar-save")) {
    $("calendar-save").onclick = async () => {
      const url = $("calendar-url").value.trim();
      if (!url) { showToast("請先貼上 iCal 私人網址"); return; }
      try {
        await api("/widgets/calendar", { method: "PUT", body: JSON.stringify({ url }) });
        $("calendar-url").value = "";
        $("calendar-settings").open = false;
        showToast("已連接 Google 日曆");
        await loadCalendarWidget();
      } catch (err) { showToast(err.message); }
    };
    $("calendar-clear").onclick = async () => {
      try { await api("/widgets/calendar", { method: "PUT", body: JSON.stringify({ clear: true }) }); showToast("已移除日曆連結"); await loadCalendarWidget(); }
      catch (err) { showToast("移除失敗：" + err.message); }
    };
  }
  if ($("feed-add")) {
    $("feed-add").onclick = async () => {
      const url = $("feed-url").value.trim();
      if (!/^https:\/\//i.test(url)) { showToast("請貼上 https 開頭的 RSS 或 Atom 網址"); return; }
      const current = [...$("feed-manage").querySelectorAll("[data-remove-feed]")].map((b) => b.dataset.removeFeed);
      $("feed-url").value = "";
      await saveFeeds([...current, url]);
    };
  }
  loadCalendarWidget().catch(() => {});
  loadFeedsWidget().catch(() => {});
  if ($("todo-form")) {
    $("todo-form").onsubmit = (ev) => {
      ev.preventDefault();
      const text = $("todo-text").value.trim();
      if (!text) return;
      $("todo-text").value = "";
      saveTodos([...TODOS, { id: `t${Date.now().toString(36)}`, text, done: false, group: "", entry_id: null, created_at: new Date().toISOString() }]);
    };
    $("todo-clear-done").onclick = () => saveTodos(TODOS.filter((t) => !t.done));
    loadTodosWidget().catch(() => {});
  }
}

// 最新情報：首頁顯示最近一筆【每日情報】記事。內文是 Routine 寫的固定格式純文字：
// 【區塊】、■ 小標、「1. 項目」、「來源：網址」。只解析這幾種行，其他行略過；
// 格式對不上時退回顯示前幾行原文，不會整塊空白。
let NEWS_LOADED_AT = 0;
async function loadNews(force = false) {
  const body = $("news-body");
  if (!body) return;
  if (!force && Date.now() - NEWS_LOADED_AT < 5 * 60 * 1000) return;
  NEWS_LOADED_AT = Date.now();
  let intel;
  try {
    intel = await api("/intel/latest");
  } catch (err) {
    body.innerHTML = `<p class="sub">最新情報載入失敗：${esc(err.message)}</p>`;
    return;
  }
  if (!intel?.id) {
    $("news-meta").textContent = "";
    body.innerHTML = `<p class="sub">還沒有每日情報。每日 Routine 啟用後，會在這裡顯示最近一次蒐集到的課程與 AI 動態。</p>`;
    return;
  }
  $("news-meta").textContent = `${localDateTimeShort(intel.created_at)} 蒐集`;
  const sections = [];
  let current = null;
  let lastItem = null;
  const safeUrl = (u) => (/^https?:\/\//i.test(u) ? u : "");
  for (const raw of String(intel.text || "").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (/^【.+】$/.test(line)) { current = { title: line.replace(/^【|】$/g, ""), items: [] }; sections.push(current); lastItem = null; continue; }
    if (!current) continue;
    if (/^■/.test(line)) { current.items.push({ sub: line.replace(/^■\s*/, "") }); lastItem = null; continue; }
    const item = line.match(/^(\d+)\.\s*(.+)$/);
    if (item) { lastItem = { text: item[2], links: [] }; current.items.push(lastItem); continue; }
    const src = line.match(/^來源[:：]\s*(\S+)/);
    if (src && safeUrl(src[1])) {
      const target = lastItem || [...current.items].reverse().find((it) => it.sub);
      if (target) (target.links ||= []).push(src[1]);
    }
  }
  const visible = sections.filter((sec) => sec.items.some((it) => it.text));
  const MAX_ITEMS = 12;
  let shown = 0;
  const html = visible.map((sec) => {
    const rows = [];
    for (const it of sec.items) {
      if (shown >= MAX_ITEMS) break;
      const links = (it.links || []).map((u, i) => `<a href="${esc(u)}" target="_blank" rel="noopener">來源${it.links.length > 1 ? i + 1 : ""}</a>`).join(" ");
      if (it.sub) { rows.push(`<li class="news-sub">${esc(it.sub)}${links ? ` <span class="news-links">${links}</span>` : ""}</li>`); continue; }
      shown += 1;
      const hot = /^🔥/.test(it.text) || sec.title.includes("新課程");
      const free = /免費|免報名費/.test(it.text);
      const label = esc(it.text.replace(/^🔥\s*/, ""));
      // 每則都要能點：有連結就讓整段標題本身成為超連結；第二個以後的連結才另外列在後面
      const firstLink = (it.links || [])[0];
      const more = (it.links || []).slice(1).map((u, i) => `<a href="${esc(u)}" target="_blank" rel="noopener">連結${i + 2}</a>`).join(" ");
      const title = firstLink ? `<a class="news-title" href="${esc(firstLink)}" target="_blank" rel="noopener">${label}</a>` : `${label}<span class="news-nolink">（無連結）</span>`;
      rows.push(`<li class="news-item${hot ? " hot" : ""}"><span class="news-text">${hot ? '<span class="news-badge">新</span>' : ""}${free ? '<span class="news-badge free">免費</span>' : ""}${title}${more ? `<span class="news-links">${more}</span>` : ""}</span></li>`);
    }
    return rows.length ? `<div class="news-group"><h3>${esc(sec.title)}</h3><ul>${rows.join("")}</ul></div>` : "";
  }).join("");
  const total = visible.reduce((n, sec) => n + sec.items.filter((it) => it.text).length, 0);
  body.innerHTML = `<div class="news-head"><strong>${esc(intel.title)}</strong><button class="btn small" id="news-open" type="button">開啟完整記事</button></div>`
    + (html || `<pre class="news-raw">${esc(String(intel.text || "").split("\n").slice(0, 12).join("\n"))}</pre>`)
    + (total > shown ? `<p class="sub news-more">另有 ${total - shown} 項，開啟完整記事查看。</p>` : "");
  $("news-open").onclick = () => openEntry(intel.id);
}

// v222 AI 建議新增資料夾：GPT、Claude 經 MyWiki MCP 只能「建議」，
// 這裡列出待確認的建議，使用者可先改名再同意，或拒絕。同意／拒絕只有網頁能做。
function folderSuggestionPath(s) {
  if (!s.parent_id) return FOLDER_CATEGORY_META[s.category]?.label || "最上層";
  const parent = FOLDERS.find((f) => Number(f.id) === Number(s.parent_id));
  return parent ? folderDisplayPath(parent).join(" ／ ") : (s.parent_name || `資料夾 ${s.parent_id}`);
}

async function loadFolderSuggestions() {
  const wrap = $("folder-suggestions");
  if (!wrap) return;
  let data;
  try { data = await api("/folder-suggestions"); } catch { wrap.hidden = true; return; }
  if ($("ai-folder-mode")) $("ai-folder-mode").value = ["off", "auto"].includes(data.mode) ? data.mode : "suggest";
  const list = data.suggestions || [];
  const autoCreated = data.auto_created || [];
  wrap.hidden = !list.length && !autoCreated.length;
  const autoHtml = autoCreated.length ? `<p class="folder-suggestions-title">AI 最近自動建立的資料夾（${autoCreated.length}）</p>` + autoCreated.map((s) => `
    <div class="folder-suggestion folder-auto-created" data-folder-id="${s.folder_id}">
      <div class="folder-suggestion-main">
        <button type="button" class="link-btn" data-open-folder="${s.folder_id}">${esc(s.name)}</button>
        <small>${s.requested_by ? `提出：${esc(s.requested_by)}｜` : ""}${esc(localDateTimeShort(s.decided_at))}</small>
        ${s.reason ? `<small class="folder-suggestion-reason">理由：${esc(s.reason)}</small>` : ""}
      </div>
      <div class="folder-suggestion-actions"><button type="button" class="btn small" data-undo-folder="${s.folder_id}">復原</button></div>
    </div>`).join("") : "";
  wrap.innerHTML = autoHtml + (list.length ? `<p class="folder-suggestions-title">AI 建議新增資料夾（${list.length}）</p>` + list.map((s) => `
    <div class="folder-suggestion" data-id="${s.id}">
      <div class="folder-suggestion-main">
        <input class="folder-suggestion-name" type="text" value="${esc(s.name)}" maxlength="80" aria-label="資料夾名稱，可修改後再同意" />
        <small>位置：${esc(folderSuggestionPath(s))}${s.requested_by ? `｜提出：${esc(s.requested_by)}` : ""}</small>
        ${s.reason ? `<small class="folder-suggestion-reason">理由：${esc(s.reason)}</small>` : ""}
      </div>
      <div class="folder-suggestion-actions">
        <button type="button" class="btn small primary" data-approve="${s.id}">同意建立</button>
        <button type="button" class="btn small" data-reject="${s.id}">拒絕</button>
      </div>
    </div>`).join("") : "");
  wrap.querySelectorAll("[data-open-folder]").forEach((b) => b.onclick = () => openFolder(Number(b.dataset.openFolder)));
  wrap.querySelectorAll("[data-undo-folder]").forEach((b) => b.onclick = async () => {
    if (!confirm("把這個 AI 建立的資料夾（連同裡面已放的內容）移到垃圾桶？垃圾桶永久保留，可隨時還原。")) return;
    b.disabled = true;
    try {
      await api(`/folders/${b.dataset.undoFolder}`, { method: "DELETE" });
      showToast("已移到垃圾桶");
      await Promise.all([loadFolders(), loadFolderSuggestions()]);
    } catch (err) { b.disabled = false; showToast("復原失敗：" + err.message); }
  });
  wrap.querySelectorAll("[data-approve]").forEach((b) => b.onclick = async () => {
    const card = b.closest(".folder-suggestion");
    const name = card.querySelector(".folder-suggestion-name").value.trim();
    if (!name) { showToast("請先填資料夾名稱"); return; }
    b.disabled = true;
    try {
      await api(`/folder-suggestions/${b.dataset.approve}/approve`, { method: "POST", body: JSON.stringify({ name }) });
      showToast(`已建立資料夾「${name}」`);
      await Promise.all([loadFolders(), loadFolderSuggestions()]);
    } catch (err) { b.disabled = false; showToast("建立失敗：" + err.message); }
  });
  wrap.querySelectorAll("[data-reject]").forEach((b) => b.onclick = async () => {
    b.disabled = true;
    try {
      await api(`/folder-suggestions/${b.dataset.reject}/reject`, { method: "POST", body: "{}" });
      await loadFolderSuggestions();
    } catch (err) { b.disabled = false; showToast("操作失敗：" + err.message); }
  });
}

function initFolderSuggestions() {
  const select = $("ai-folder-mode");
  if (!select) return;
  select.onchange = async () => {
    try {
      await api("/folder-suggestions/mode", { method: "PUT", body: JSON.stringify({ mode: select.value }) });
      showToast({ off: "已禁止 AI 新增資料夾", auto: "AI 可直接建立資料夾（每天最多 10 個，可在這裡復原）" }[select.value] || "AI 新增資料夾：先建議，由你確認");
    } catch (err) { showToast("設定失敗：" + err.message); }
  };
}

async function loadRecent() {
  loadFolderSuggestions().catch(() => {});
  loadPasskeySettings().catch(() => {});
  loadTrustedDeviceSettings().catch(() => {});
  window.loadLabHome?.();
  const entries = await api("/entries/recent?limit=25");
  $("inbox-count").textContent = entries.length ? `（${entries.length}）` : "";
  $("inbox-panel").style.display = "block";
  $("btn-inbox-sticky")?.classList.toggle("active", INBOX_VIEW === "sticky");
  $("btn-inbox-grid").classList.toggle("active", INBOX_VIEW === "grid");
  $("btn-inbox-list").classList.toggle("active", INBOX_VIEW === "list");
  $("inbox-list").className = `entry-list ${INBOX_VIEW}-view`;
  // 全部處理完了不再另外印一句「太好了」——標題旁的數字本來就會歸零，
  // 清單留白就是最直接的訊號，多一句話反而是視覺雜訊。
  $("inbox-list").innerHTML = entries.length
    ? entries.map((e) => INBOX_VIEW === "sticky" ? inboxStickyHtml(e) : entryRowHtml(e, { showRecency: true })).join("")
    : "";
  bindEntryRows($("inbox-list"));
  loadNews().catch(() => {});
  $("inbox-list").querySelectorAll(".sticky-confirm").forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      btn.disabled = true;
      try {
        await api(`/entries/${Number(btn.dataset.id)}/confirm-filing`, { method: "POST", body: "{}" });
        showToast("已確認分類");
        await loadRecent();
      } catch (err) {
        btn.disabled = false;
        showToast("確認失敗：" + err.message);
      }
    };
  });
}

/** 這筆現在待在哪裡：待處理清單要一眼看得出來，不然「移動」按下去也不知道從哪搬 */
function entryLocationLabel(e) {
  if (e.folder_role === "staging") return "待分類";
  if (e.folder_name) return e.folder_name;
  if (e.folder_id) {
    const folder = FOLDERS.find((f) => f.id === e.folder_id);
    return folder ? folder.name : "資料夾";
  }
  return "待分類";
}

/**
 * showRecency：true 時顯示的日期要跟排序依據一致——只有「最近作業」是照
 * updated_at（沒有就退回 created_at）DESC 排的，資料夾內頁的筆記清單是照
 * id DESC（＝建立順序），兩邊排序依據不同，硬套同一顯示邏輯會變成「畫面上
 * 的日期看起來沒照順序排」（2026-08-09 實際回報：明明設定只留 1 天，最近
 * 作業最上面卻還看得到一週前的日期——因為顯示的是 created_at，但排序用的
 * 是 updated_at，兩者對不上，使用者根本看不出排序邏輯有沒有在動）。
 */
/**
 * v237 資料夾清單的顯示名稱：前面的【AI彙整】這類括號標籤、後面的（2026-09-30）
 * 日期、檔案副檔名，各自包成 .title-affix 小段。資料夾內頁用 CSS 把它們藏起來，
 * 清單看起來就一致；textContent 仍是完整原名，重新命名／拖曳帶出的名稱不受影響。
 */
function explorerNameHtml(name, { ext = false } = {}) {
  let rest = String(name || "");
  let pre = "", post = "";
  const head = rest.match(/^\s*(?:【[^】]{1,20}】|\[[^\]]{1,20}\])\s*/);
  if (head && head[0].length < rest.length) { pre = head[0]; rest = rest.slice(pre.length); }
  const tail = ext
    ? rest.match(/\.[A-Za-z0-9]{1,6}$/)
    : rest.match(/\s*[（(]\s*\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\s*[）)]\s*$/);
  if (tail && tail.index > 0) { post = tail[0]; rest = rest.slice(0, tail.index); }
  const affix = (t) => t ? `<span class="title-affix">${esc(t)}</span>` : "";
  return `${affix(pre)}${esc(rest)}${affix(post)}`;
}

/** 清單裡每一列最前面的圖示：一律有，記事也不例外。 */
function entryIconFor(e) {
  if (e.link_url) return "🔗";
  if (/^\s*【\s*AI/i.test(e.title || "")) return "🤖";
  return "📝";
}

function entryRowHtml(e, { showRecency = false, explorer = false } = {}) {
  // 🤖＝這個位置是 AI 挑的，不是人放的。這個區別對法規／專利場景很重要：
  // 引用之前要知道哪些判斷出自機器。點一下可以確認或改掉。
  const aiChip = e.auto_filed_at && e.auto_filed_at !== "failed"
    ? `<span class="entry-ai-actions"><button class="entry-ai-chip" type="button" data-id="${e.id}" title="AI 分類：${esc(e.auto_filed_reason || "未說明理由")}。點一下確認或改位置">AI 分類</button>${["auto_applied", "baseline_auto_applied"].includes(e.suggestion_status) ? `<button class="entry-filing-undo" type="button" data-id="${e.id}" title="復原到整理前的位置">復原</button>` : ""}</span>`
    : e.auto_filed_at === "failed"
      ? `<span class="entry-ai-chip failed" title="${esc(e.auto_filed_reason || "AI 判斷不出來")}">待人工</span>`
      : "";
  const confidence = Math.round(Math.max(0, Math.min(1, Number(e.filing_confidence || 0))) * 100);
  const filingSuggestion = e.suggestion_status === "pending" && e.suggested_folder_id
    ? `<span class="entry-filing-suggestion" title="${esc(e.filing_reason || "等待人工確認")}"><span>建議：${esc(e.suggested_folder_name || "資料夾")} ${confidence}%</span><button class="entry-filing-accept" type="button" data-id="${e.id}">套用</button><button class="entry-filing-reject" type="button" data-id="${e.id}">忽略</button></span>`
    : "";
  const dateLabel = showRecency
    ? `${e.updated_at ? "動過" : "建立"} ${esc(localDateTimeShort(e.updated_at || e.created_at))}`
    : esc(localDateTimeShort(e.created_at));
  // 資料夾內頁已由標題／麵包屑清楚標示目前位置，不要在每一筆下面重複一次路徑。
  // 最近作業與待分類仍要顯示位置，否則使用者看不出記事現在放在哪裡。
  const location = explorer ? "" : `<span class="entry-where">${esc(entryLocationLabel(e))}</span>`;
  // v231 連結記事：標題直接是外部連結（新分頁），旁邊的星號決定是否出現在首頁「常用網頁」
  let linkHost = "";
  if (e.link_url) { try { linkHost = new URL(e.link_url).hostname.replace(/^www\./, ""); } catch { linkHost = ""; } }
  const titleHtml = e.link_url
    ? `<a class="entry-title entry-link" href="${esc(e.link_url)}" target="_blank" rel="noopener" title="${esc(e.link_url)}">${esc(e.title || linkHost || "連結")}</a><span class="entry-link-host">${esc(linkHost)}</span>`
    : `<span class="entry-title" title="${esc(e.title || "")}">${explorer && e.title ? explorerNameHtml(e.title) : esc(e.title || "（未命名）")}</span>`;
  return `<div class="entry-row${explorer ? " explorer-item" : ""}${e.link_url ? " is-link" : ""}" data-id="${e.id}" data-folder-id="${e.folder_id ?? ""}">
    <button class="entry-drag" draggable="true" type="button" aria-label="拖曳${esc(e.title || "未命名記事")}">⠿</button>
    ${explorer ? `<span class="explorer-icon" aria-hidden="true">${entryIconFor(e)}</span>` : ""}
    <span class="entry-main">${titleHtml}
      <button class="entry-rename" data-id="${e.id}" type="button" title="重新命名" aria-label="重新命名${esc(e.title || "未命名記事")}"><svg class="ln-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20l1-4L16 5l3 3L8 19z"/></svg></button>
    </span>
    <span class="entry-secondary">${location}${aiChip}${filingSuggestion}
      <span class="entry-meta">${dateLabel}${e.att_count ? `｜附件 ${e.att_count}` : ""}</span></span>
    <button class="entry-move" data-id="${e.id}" type="button" title="移至資料夾">移動</button>
    <button class="entry-merge" data-id="${e.id}" type="button" title="合併到另一筆記事">合併</button>
    <button class="entry-del" data-id="${e.id}" type="button" title="刪除這筆紀錄"><svg class="ln-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg></button>
  </div>`;
}

function bindEntryRows(wrap) {
  prepareFileSelection(wrap);
  // 連結本身開新分頁，不要同時觸發整列的預覽／開啟
  wrap.querySelectorAll(".entry-link").forEach((a) => a.addEventListener("click", (ev) => ev.stopPropagation()));
  wrap.querySelectorAll(".entry-row").forEach((el) => {
    el.onclick = () => {
      const entryId = Number(el.dataset.id);
      if (CURRENT_FOLDER && PREVIEW_ENABLED && matchMedia("(min-width: 1000px)").matches) {
        showEntryPreview(entryId).catch((error) => showToast("預覽失敗：" + error.message));
      } else {
        openEntry(entryId);
      }
    };
    // 拖一筆紀錄資料包到另一筆＝完整放入，不再破壞式合併。
    el.ondragover = (ev) => {
      const types = Array.from(ev.dataTransfer?.types || []);
      if (!types.includes("application/x-fieldlog-entry") && !types.includes("Files")) return;
      ev.preventDefault();
      el.classList.add("merge-target");
      ev.dataTransfer.dropEffect = types.includes("application/x-fieldlog-entry") ? "move" : "copy";
    };
    el.ondragleave = () => el.classList.remove("merge-target");
    el.ondrop = (ev) => {
      const types = Array.from(ev.dataTransfer?.types || []);
      if (!types.includes("application/x-fieldlog-entry") && !types.includes("Files")) return;
      ev.preventDefault();
      ev.stopPropagation();
      el.classList.remove("merge-target");
      if (types.includes("application/x-fieldlog-entry")) {
        const sourceId = Number(ev.dataTransfer.getData("application/x-fieldlog-entry"));
        const targetId = Number(el.dataset.id);
        if (sourceId && targetId && sourceId !== targetId) nestEntry(sourceId, targetId);
        return;
      }
      const files = Array.from(ev.dataTransfer.files || []);
      if (files.length) uploadFiles(Number(el.dataset.id), files);
    };
  });
  wrap.querySelectorAll(".entry-del").forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation(); // 不要連帶觸發外層 .entry-row 的開啟
      const id = Number(btn.dataset.id);
      if (!await inspectorGuardAction()) return;
      if (!confirm("將這筆紀錄資料包及其中全部內容移到垃圾桶？垃圾桶永久保留，可隨時還原。")) return;
      try {
        await api(`/entries/${id}`, { method: "DELETE" });
        showToast("已移到垃圾桶");
        if (CURRENT_FOLDER) openFolder(CURRENT_FOLDER.id); else { loadRecent(); loadFolders(); }
      } catch (err) { showToast("刪除失敗：" + err.message); }
    };
  });
  wrap.querySelectorAll(".entry-rename").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      if (usesDesktopRightPane()) {
        inspectSingleItem({ type: "entry", id: Number(btn.dataset.id) }, "info").catch((err) => showToast("開啟編輯失敗：" + err.message));
        return;
      }
      const row = btn.closest(".entry-row");
      renameEntry(Number(btn.dataset.id), row?.querySelector(".entry-title")?.textContent || "")
        .catch((err) => showToast("重新命名失敗：" + err.message));
    };
  });
  wrap.querySelectorAll(".entry-move").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      openMoveEntryDialog(Number(btn.dataset.id)).catch((err) => showToast("移動失敗：" + err.message));
    };
  });
  wrap.querySelectorAll(".entry-merge").forEach((btn) => {
    btn.onclick = (ev) => { ev.stopPropagation(); openMergeEntryDialog(Number(btn.dataset.id), wrap); };
  });
  wrap.querySelectorAll(".entry-ai-chip[data-id]").forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      const id = Number(btn.dataset.id);
      if (confirm(`${btn.title}\n\n按「確定」表示分類正確（拿掉 🤖 標記）；按「取消」則改由你自己選位置。`)) {
        try {
          await api(`/entries/${id}/confirm-filing`, { method: "POST", body: "{}" });
          showToast("已確認分類");
          await refreshFolderView();
        } catch (err) { showToast("確認失敗：" + err.message); }
        return;
      }
      openMoveEntryDialog(id).catch((err) => showToast("移動失敗：" + err.message));
    };
  });
  wrap.querySelectorAll(".entry-filing-accept").forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      try {
        await api(`/filing-suggestions/${Number(btn.dataset.id)}/accept`, { method: "POST", body: "{}" });
        showToast("已套用分類建議");
        await refreshFolderView();
      } catch (err) { showToast("套用失敗：" + err.message); }
    };
  });
  wrap.querySelectorAll(".entry-filing-reject").forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      try {
        await api(`/filing-suggestions/${Number(btn.dataset.id)}/reject`, { method: "POST", body: "{}" });
        showToast("已忽略建議，記事仍留在待分類");
        await refreshFolderView();
      } catch (err) { showToast("忽略失敗：" + err.message); }
    };
  });
  wrap.querySelectorAll(".entry-filing-undo").forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      if (!confirm("復原這次 AI 自動分類，將記事移回待分類？")) return;
      try {
        await api(`/filing-suggestions/${Number(btn.dataset.id)}/undo`, { method: "POST", body: "{}" });
        showToast("已復原並移回待分類");
        await refreshFolderView();
      } catch (err) { showToast("復原失敗：" + err.message); }
    };
  });
  wrap.querySelectorAll(".entry-drag").forEach((drag) => {
    drag.onclick = (ev) => ev.stopPropagation();
    drag.ondragstart = (ev) => {
      ev.stopPropagation();
      ev.dataTransfer.effectAllowed = "move";
      ev.dataTransfer.setData("application/x-fieldlog-entry", drag.closest(".entry-row").dataset.id);
      ev.dataTransfer.setData("application/x-fieldlog-entry-title", drag.closest(".entry-row").querySelector(".entry-title")?.textContent || "新資料夾");
      ev.dataTransfer.setData("application/x-fieldlog-entry-folder", drag.closest(".entry-row").dataset.folderId || "");
      drag.closest(".entry-row").classList.add("dragging");
      document.body.classList.add("entry-dragging");
    };
    drag.ondragend = () => {
      drag.closest(".entry-row").classList.remove("dragging");
      document.body.classList.remove("entry-dragging");
      $("entry-new-folder-zone").classList.remove("active");
    };
  });
}

async function nestEntry(sourceId, targetId) {
  try {
    await api(`/entries/${sourceId}`, { method: "PUT", body: JSON.stringify({ parent_entry_id: targetId }) });
    showToast("紀錄資料包已移入");
    await refreshFolderView();
  } catch (error) { showToast("移動失敗：" + error.message); }
}

// ---------- 搬移用的資料夾選擇器（樹狀，四層通吃）----------
// 為什麼不是原本那個平的 <select>：四層架構下「法規與標準」「年份／版本」這種
// 名字會在好幾個分支底下重複出現，平的清單裡看起來一模一樣，選錯了也不知道。
// 這裡列成有縮排的樹並附完整路徑；已分類的檔案／記事也能搬到任何一層，
// 或移回待分類。
let FOLDER_PICKER_RESOLVE = null;

/** 依樹狀順序（父在子之前）攤平成 [{ folder, depth }]，同層照既有排序規則 */
function folderTreeOrdered() {
  const byParent = new Map();
  for (const f of FOLDERS) {
    // role='staging' 是待分類系統容器，不屬於第一～四階資料夾樹。
    if (f.role === "staging") continue;
    const key = f.parent_id ? Number(f.parent_id) : 0;
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(f);
  }
  const out = [];
  const seen = new Set();
  const walk = (parentKey, depth) => {
    for (const f of (byParent.get(parentKey) || []).slice().sort(folderComparator())) {
      if (seen.has(f.id)) continue; // parent_id 有環時不會無限遞迴
      seen.add(f.id);
      out.push({ folder: f, depth });
      walk(Number(f.id), depth + 1);
    }
  };
  walk(0, 0);
  // parent_id 指向已刪除資料夾的孤兒也要出現，不然它們永遠選不到
  for (const f of FOLDERS) {
    if (f.role !== "staging" && !seen.has(f.id)) out.push({ folder: f, depth: 0 });
  }
  return out;
}

function renderFolderPickerList(filter, { currentId, allowInbox, rootLabel, excludeSubtreeOf }) {
  const wrap = $("folder-picker-list");
  const keyword = String(filter || "").trim().toLowerCase();
  const rows = [];
  // 搬資料夾時「不掛在任何人底下」也是一個合法目的地，跟搬記事時的「待分類」
  // 共用同一列（都是 folder_id = null），只是說法不一樣
  if (allowInbox || rootLabel) {
    rows.push(`<button class="fp-row" type="button" data-id="" ${currentId === null ? "disabled" : ""}>
      <span class="fp-name">${esc(rootLabel || "⏳ 待分類")}</span>${currentId === null ? `<span class="fp-here">目前位置</span>` : ""}
    </button>`);
  }
  // 搬資料夾不能選自己或自己的子孫（搬進自己底下＝把整棵樹從畫面上弄丟）
  const excluded = new Set();
  if (excludeSubtreeOf) {
    const walk = (id) => {
      excluded.add(Number(id));
      for (const f of FOLDERS) if (Number(f.parent_id) === Number(id) && !excluded.has(Number(f.id))) walk(f.id);
    };
    walk(excludeSubtreeOf);
  }
  const treeRows = folderTreeOrdered();
  for (const key of WORK_SECTION_ORDER) {
    const sectionRows = treeRows.filter(({ folder }) => folderSectionKey(folder) === key);
    const matched = sectionRows.filter(({ folder }) => {
      if (excluded.has(Number(folder.id))) return false;
      const path = folderDisplayPath(folder).join(" ／ ");
      return !keyword || path.toLowerCase().includes(keyword) || String(folder.type || "").toLowerCase().includes(keyword);
    });
    if (!matched.length) continue;
    const meta = FOLDER_CATEGORY_META[key];
    rows.push(`<div class="fp-section-head" style="--section-accent:${meta.accent}">${meta.icon} <strong>${esc(meta.label)}</strong></div>`);
    for (const { folder, depth } of matched) {
      const path = folderDisplayPath(folder).join(" ／ ");
      const here = Number(currentId) === Number(folder.id);
      rows.push(`<button class="fp-row" type="button" data-id="${folder.id}" style="padding-left:${12 + depth * 18}px" ${here ? "disabled" : ""} title="${esc(path)}">
        <span class="fp-name">${folder.parent_id ? "📁" : "📂"} ${esc(folder.name)}</span>
        <span class="fp-meta">第${depth + 1}層｜${esc(folder.type)}｜${folder.entry_count} 筆</span>
        ${here ? `<span class="fp-here">目前位置</span>` : ""}
      </button>`);
    }
  }
  wrap.innerHTML = rows.length ? rows.join("") : `<p class="sub">沒有符合的資料夾。可以按下面「＋ 建立新資料夾」。</p>`;
  wrap.querySelectorAll(".fp-row").forEach((el) => {
    el.onclick = () => closeFolderPicker({ id: el.dataset.id ? Number(el.dataset.id) : null });
  });
}

/**
 * 開啟資料夾選擇器。回傳 Promise：選了資料夾得到 { id }（待分類是 { id: null }），
 * 取消是 null——呼叫端要能分辨「選了待分類」跟「按取消」，所以不能都用 null。
 */
function openFolderPicker({ title = "移動到資料夾", desc = "", currentId, allowInbox = true, rootLabel, excludeSubtreeOf } = {}) {
  if (FOLDER_PICKER_RESOLVE) closeFolderPicker(null);
  $("folder-picker-title").textContent = title;
  $("folder-picker-desc").textContent = desc;
  $("folder-picker-search").value = "";
  const options = { currentId: currentId === undefined ? undefined : currentId, allowInbox, rootLabel, excludeSubtreeOf };
  renderFolderPickerList("", options);
  $("folder-picker-search").oninput = (ev) => renderFolderPickerList(ev.target.value, options);
  $("folder-picker-new").onclick = async () => {
    const folder = await createFolderForArchive("");
    if (!folder) return;
    closeFolderPicker({ id: Number(folder.id) });
  };
  $("folder-picker-overlay").classList.add("open");
  setTimeout(() => $("folder-picker-search").focus(), 0);
  return new Promise((resolve) => { FOLDER_PICKER_RESOLVE = resolve; });
}

function closeFolderPicker(result = null) {
  $("folder-picker-overlay").classList.remove("open");
  const resolve = FOLDER_PICKER_RESOLVE;
  FOLDER_PICKER_RESOLVE = null;
  if (resolve) resolve(result);
}

/** 記事的「移動」：待分類內容與已分類記事共用同一條路 */
async function openMoveEntryDialog(entryId, { currentFolderId, title } = {}) {
  if (!await inspectorGuardAction()) return;
  const row = document.querySelector(`.entry-row[data-id="${entryId}"]`);
  const entryTitle = title || row?.querySelector(".entry-title")?.textContent || "這筆記事";
  const previous = currentFolderId !== undefined
    ? currentFolderId
    : (row?.dataset.folderId ? Number(row.dataset.folderId) : null);
  const picked = await openFolderPicker({
    title: "移動記事",
    desc: `把「${entryTitle}」移到哪裡？已分類的也可以再搬，或移回待分類。`,
    currentId: previous,
    allowInbox: true,
  });
  if (!picked) return;
  if (picked.id === null) {
    await api(`/entries/${entryId}`, { method: "PUT", body: JSON.stringify({ folder_id: null }) });
    showToast("已移回待分類");
    await refreshFolderView();
    return;
  }
  await moveInboxEntry(entryId, picked.id, previous);
}

// 合併目標直接從同一個列表容器（待分類或資料夾內頁）現有的 .entry-row 讀，
// 不用另外呼叫 API——候選名單自動只列出「目前畫面上看得到的」那些記事
function openMergeEntryDialog(sourceId, wrap) {
  const rows = [...wrap.querySelectorAll(".entry-row[data-id]")].filter((el) => Number(el.dataset.id) !== sourceId);
  if (!rows.length) { showToast("沒有其他記事可以合併"); return; }
  const sourceTitle = wrap.querySelector(`.entry-row[data-id="${sourceId}"] .entry-title`)?.textContent || "這筆記事";
  MERGE_ENTRY_SOURCE_ID = sourceId;
  $("merge-entry-desc").textContent = `將「${sourceTitle}」合併進另一筆記事；合併後這筆會被刪除，無法復原。`;
  $("merge-entry-target").innerHTML = rows.map((el) =>
    `<option value="${el.dataset.id}">${esc(el.querySelector(".entry-title")?.textContent || "（未命名）")}</option>`
  ).join("");
  $("merge-entry-overlay").classList.add("open");
}

function closeMergeEntryDialog() {
  MERGE_ENTRY_SOURCE_ID = null;
  $("merge-entry-overlay").classList.remove("open");
}

async function mergeEntry(sourceId, targetId) {
  if (!confirm("確定合併這兩筆記事？來源記事會被刪除，無法復原。")) return;
  try {
    const result = await api(`/entries/${sourceId}/merge`, { method: "POST", body: JSON.stringify({ target_id: targetId }) });
    closeMergeEntryDialog();
    showToast(`已合併，移動 ${result.moved} 個附件${result.duplicates_removed ? `，略過 ${result.duplicates_removed} 個重複檔` : ""}`);
    if (CURRENT_FOLDER) openFolder(CURRENT_FOLDER.id); else { loadRecent(); loadFolders(); }
  } catch (err) { showToast("合併失敗：" + err.message); }
}

function closeCreateFolderDialog(result = null) {
  $("create-folder-overlay").classList.remove("open");
  if (CREATE_FOLDER_RESOLVE) CREATE_FOLDER_RESOLVE(result);
  CREATE_FOLDER_RESOLVE = null;
}

/** 資料夾在四層架構裡的深度（用已載入的 FOLDERS 往上追，1＝最上層） */
function folderDepthOf(folder) {
  if (!folder) return 0;
  let depth = 0;
  let current = folder;
  const visited = new Set();
  while (current) {
    const id = Number(current.id || 0);
    if (!id || visited.has(id)) break;
    visited.add(id);
    depth++;
    current = current.parent_id ? FOLDERS.find((item) => Number(item.id) === Number(current.parent_id)) : null;
  }
  return depth;
}

/** 從最上層到這個資料夾的完整路徑（麵包屑標題用） */
function folderPathOf(folder) {
  const path = [];
  let current = folder;
  const visited = new Set();
  while (current) {
    const id = Number(current.id || 0);
    if (!id || visited.has(id)) break;
    visited.add(id);
    path.unshift(current.name);
    current = current.parent_id ? FOLDERS.find((item) => Number(item.id) === Number(current.parent_id)) : null;
  }
  return path;
}

/**
 * 建資料夾的對話框。第 1 層先選工作分類，分類內的第 2 層再選文件類型；
 * 工作分類只是顯示層，不會把既有實體資料夾推成第五層。
 */
function askFolderDetails({ title = "", desc = "", name = "", type = "", category = "project", parentId = null } = {}) {
  if (CREATE_FOLDER_RESOLVE) closeCreateFolderDialog(null);
  const parent = parentId ? FOLDERS.find((item) => Number(item.id) === Number(parentId)) : null;
  const level = parent ? Math.min(MAX_FOLDER_DEPTH, folderDepthOf(parent) + 1) : 1;
  const choices = choicesForLevel(level);
  const selected = choices.some((item) => item.name === type) ? type : (choices[0]?.name || "其他");

  $("create-folder-title").textContent = title || (level === 1 ? "新增最上層資料夾" : `新增第 ${level} 層資料夾`);
  $("create-folder-desc").textContent =
    `${desc || "建立可延伸到所有文件的共用架構"}｜第 ${level} 層：${LEVEL_HINTS[level]}`;
  $("create-folder-name").value = name;
  const categoryRow = $("create-folder-category-row");
  const categorySelect = $("create-folder-category");
  categoryRow.hidden = !!parent;
  categorySelect.innerHTML = WORK_SECTION_ORDER.map((key) => {
    const meta = FOLDER_CATEGORY_META[key];
    return `<option value="${key}">${meta.icon} ${esc(meta.label)}</option>`;
  }).join("");
  categorySelect.value = WORK_SECTION_ORDER.includes(category) ? category : "project";
  $("create-folder-types").innerHTML = choices.map((item) => `
    <label class="folder-type-option">
      <input type="radio" name="folder-type" value="${esc(item.name)}" ${item.name === selected ? "checked" : ""}>
      <span><b>${esc(item.icon || "🗂️")}</b><strong>${esc(item.name)}</strong><small>${esc(item.note || "")}</small></span>
    </label>`).join("");
  $("create-folder-overlay").classList.add("open");
  setTimeout(() => $("create-folder-name").focus(), 0);
  return new Promise((resolve) => { CREATE_FOLDER_RESOLVE = resolve; });
}

async function createFolderForArchive(suggestedName) {
  const defaultName = String(suggestedName || "待分類專案").replace(/（未命名）/g, "").trim() || "待分類專案";
  const details = await askFolderDetails({
    title: "建立資料夾並移入",
    desc: "選擇工作分類並建立第 1 層，後續可再加入文件類型與主題",
    name: defaultName,
    category: "project",
    parentId: null,
  });
  if (!details) return null;
  const folder = await api("/folders", { method: "POST", body: JSON.stringify(details) });
  return { id: Number(folder.id), ...details };
}

async function createFolderAndMoveEntry(entryId, title) {
  const folder = await createFolderForArchive(title);
  if (!folder) return;
  try {
    await api(`/entries/${entryId}`, { method: "PUT", body: JSON.stringify({ folder_id: folder.id }) });
  } catch (err) {
    // 移動失敗時清掉剛建的空資料夾，避免留下半套結果；原記事仍在待分類。
    await api(`/folders/${folder.id}`, { method: "DELETE" }).catch(() => {});
    throw err;
  }
  showToast(`已建立「${folder.name}」並移入`);
  await Promise.all([loadFolders(), loadRecent()]);
}

// previousFolderId：搬移前所在的資料夾（待分類是 null）。拖曳偶爾會放錯位置，
// 資料夾，這裡記住原本位置，讓 toast 上的「上一動」能一鍵搬回去，不用重新找。
async function moveInboxEntry(entryId, folderId, previousFolderId = null) {
  const folder = FOLDERS.find((f) => f.id === folderId);
  if (!folder) return;
  await api(`/entries/${entryId}`, { method: "PUT", body: JSON.stringify({ folder_id: folderId }) });
  showToast(`已移至「${folder.name}」`, {
    actionLabel: "上一動",
    onAction: async () => {
      await api(`/entries/${entryId}`, { method: "PUT", body: JSON.stringify({ folder_id: previousFolderId }) });
      showToast(previousFolderId ? "已復原" : "已復原至待分類");
      await refreshFolderView();
    },
  });
  await refreshFolderView();
}

async function newFolder() {
  const details = await askFolderDetails({
    title: "新增最上層資料夾",
    desc: "先選擇專案、教育訓練、行政、文獻、例行報告、AI導用、法規或其他",
    category: "project",
    parentId: null,
  });
  if (!details) return;
  try {
    await api("/folders", { method: "POST", body: JSON.stringify(details) });
  } catch (err) { showToast("建立失敗：" + err.message); return; }
  showToast("資料夾已建立");
  loadFolders();
}

/** 彩色主分類是虛擬目錄；此入口在該分類建立真正可搬移的第一層資料夾。 */
async function newFolderInSection(section) {
  const meta = FOLDER_CATEGORY_META[section];
  if (!meta) return;
  const details = await askFolderDetails({
    title: `在「${meta.label}」新增資料夾`,
    desc: `建立「${meta.label}」的第一層資料夾`,
    category: section,
    parentId: null,
  });
  if (!details) return;
  try {
    await api("/folders", { method: "POST", body: JSON.stringify({ ...details, category: section, parent_id: null }) });
  } catch (err) { showToast("建立失敗：" + err.message); return; }
  COLLAPSED_FOLDER_SECTIONS.delete(section);
  showToast(`已在「${meta.label}」建立資料夾`);
  await loadFolders();
}

/**
 * 在指定資料夾底下建一個子資料夾。抽出來是因為現在有兩個入口都要用同一套
 * 邏輯（深度檢查／問名稱類型／建立／重新整理）：資料夾內頁的「＋ 子資料夾」
 * 按鈕（parent 就是目前開著的 CURRENT_FOLDER），跟首頁樹狀清單每一列
 * 「⋯」選單新增的「新增子資料夾」（parent 是選單所在那一列，不用先點進去）。
 * 回傳新建資料夾的 id；使用者取消或超過層數上限則回傳 null。
 */
async function createSubfolderUnder(parentId) {
  const parent = FOLDERS.find((f) => Number(f.id) === Number(parentId));
  if (!parent) return null;
  const nextLevel = folderDepthOf(parent) + 1;
  if (nextLevel > MAX_FOLDER_DEPTH) {
    showToast(`資料夾最多 ${MAX_FOLDER_DEPTH} 層，「${parent.name}」這一層不能再新增子資料夾`);
    return null;
  }
  const details = await askFolderDetails({
    title: `新增第 ${nextLevel} 層資料夾`,
    desc: `建立在「${parent.name}」裡面`,
    parentId,
  });
  if (!details) return null;
  let created;
  try {
    created = await api("/folders", { method: "POST", body: JSON.stringify({ ...details, parent_id: parentId }) });
  } catch (err) { showToast("建立失敗：" + err.message); return null; }
  await loadFolders();
  showToast(`已建立第 ${nextLevel} 層資料夾`);
  return Number(created.id);
}

async function newSubfolder() {
  if (!CURRENT_FOLDER) return;
  const parentId = CURRENT_FOLDER.id;
  const createdId = await createSubfolderUnder(parentId);
  if (createdId) openFolder(parentId);
}

/** 已經在第 4 層時就藏起「＋ 子資料夾」，而不是讓使用者按下去才被拒絕 */
function syncSubfolderButton() {
  const button = $("btn-new-subfolder");
  if (!button) return;
  const depth = folderDepthOf(CURRENT_FOLDER);
  const atLimit = depth >= MAX_FOLDER_DEPTH;
  button.hidden = atLimit;
  button.disabled = atLimit;
  button.title = atLimit
    ? `資料夾最多 ${MAX_FOLDER_DEPTH} 層`
    : `新增第 ${Math.max(1, depth + 1)} 層子資料夾（最多 ${MAX_FOLDER_DEPTH} 層）`;
}

function renderChildFolders(parentId) {
  const activeView = matchMedia("(max-width: 719px)").matches ? "list" : INNER_FOLDER_VIEW;
  const children = FOLDERS
    .filter((f) => Number(f.parent_id) === Number(parentId))
    .sort(folderComparator());
  const wrap = $("folder-children");
  wrap.innerHTML = children.length ? `<h3>📂 子資料夾</h3><div class="child-folder-list ${activeView}-view">${children.map(childFolderHtml).join("")}</div>` : "";
  bindChildFolderCards(wrap);
  bindFolderDropTargets();
}

function childFolderHtml(f) {
  return `<div class="child-folder-card explorer-item" draggable="true" data-id="${f.id}"${folderCategoryStyle(f)}>
    <span class="explorer-icon">📁</span><strong title="${esc(f.name)}">${esc(f.name)}</strong>
    <button class="child-folder-edit" type="button" data-id="${f.id}" title="編輯資料夾名稱／類型" aria-label="編輯${esc(f.name)}資料夾">✏️</button>
    <button class="child-folder-move" type="button" data-id="${f.id}" title="把這個子資料夾搬到別的地方" aria-label="移動${esc(f.name)}資料夾">📂</button>
  </div>`;
}

function bindChildFolderCards(wrap) {
  prepareFileSelection(wrap);
  wrap.querySelectorAll(".child-folder-card").forEach((el) => {
    el.onclick = (ev) => {
      if (ev.target.closest(".child-folder-edit") || ev.target.closest(".child-folder-move")) return;
      openFolder(Number(el.dataset.id));
    };
    el.querySelector(".child-folder-edit").onclick = (ev) => { ev.stopPropagation(); renameFolder(Number(el.dataset.id)); };
    el.querySelector(".child-folder-move").onclick = (ev) => { ev.stopPropagation(); moveFolder(Number(el.dataset.id)); };
    el.ondragstart = (event) => {
      const folderId = Number(el.dataset.id);
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("application/x-fieldlog-folder", String(folderId));
      event.dataTransfer.setData("text/plain", el.querySelector("strong")?.textContent || "資料夾");
      el.classList.add("dragging");
      document.body.classList.add("folder-dragging");
    };
    el.ondragend = () => {
      el.classList.remove("dragging");
      document.body.classList.remove("folder-dragging");
      document.querySelectorAll(".drop-target, .folder-merge-target").forEach((target) => target.classList.remove("drop-target", "folder-merge-target"));
    };
  });
}

function folderFileHtml(a, entryId) {
  const url = fileUrlForKey(a.key);
  const ext = (a.filename || "").split(".").pop().toLowerCase();
  const icon = isPdfAtt(a) ? "📕" : a.kind === "photo" ? "🖼️" : a.kind === "audio" ? "🎙️"
    : ["doc", "docx"].includes(ext) ? "📘" : ["xls", "xlsx", "csv"].includes(ext) ? "📊"
      : ["ppt", "pptx"].includes(ext) ? "📙"
        : (a.kind === "video" || ["mp4", "mov", "m4v", "webm", "avi", "mkv"].includes(ext)) ? "🎬" : "📄";
  // 照片走站內檢視器；其他檔案（PDF、Office）交給瀏覽器開新分頁，那邊的檢視器比較好用
  const nameLink = isImageAtt(a)
    ? `<a class="folder-file-name is-photo" href="${url}" data-image-url="${url}" data-image-name="${esc(a.filename)}" data-image-id="${a.id}" data-image-rotation="${Number(a.rotation) || 0}" title="${esc(a.filename)}">${explorerNameHtml(a.filename, { ext: true })}</a>`
    : `<a class="folder-file-name" href="${url}" target="_blank" rel="noopener" title="${esc(a.filename)}">${explorerNameHtml(a.filename, { ext: true })}</a>`;
  // 每一列是「一份檔案」而不是「一筆記事」：可以拖到上方子資料夾搬移，
  // 🗑 只刪這一份，⋯ 開這一份的詳情（附屬記事、分類、AI 整理）
  return `<div class="folder-file-row explorer-item" draggable="true" data-entry-id="${entryId}" data-att-id="${a.id}" data-filename="${esc(a.filename)}" data-key="${esc(a.key)}" data-mime="${esc(a.mime || "")}" data-kind="${esc(a.kind || "")}">
    <span class="folder-file-icon explorer-icon" title="拖曳到上方子資料夾">${icon}</span>
    ${nameLink}
    <span class="folder-file-meta">${esc(localDateTimeShort(a.created_at))}</span>
    <button class="folder-file-delete" type="button" data-entry-id="${entryId}" data-att-id="${a.id}" title="刪除這份檔案" aria-label="刪除這份檔案">🗑</button>
    <button class="folder-file-manage" type="button" data-entry-id="${entryId}" data-att-id="${a.id}" title="管理／重新命名這一份檔案" aria-label="管理或重新命名這一份檔案">⋯</button>
  </div>`;
}

/**
 * 資料夾內的檔案排序：預設新到舊（剛加進來的排最上面），可切成檔名排序。
 * 新舊用 created_at，同一秒內建立的（一次拖進來一整批）再用 attachment id
 * 當第二鍵，順序才穩定，不會每次重整都跳來跳去。
 */
function sortFolderFiles(items) {
  const byName = (a, b) => String(a.attachment.filename || "").localeCompare(
    String(b.attachment.filename || ""), "zh-Hant", { numeric: true, sensitivity: "base" },
  );
  if (FILE_SORT === "name") return items.sort(byName);
  return items.sort((a, b) =>
    String(b.attachment.created_at || "").localeCompare(String(a.attachment.created_at || ""))
    || Number(b.attachment.id) - Number(a.attachment.id));
}

// v225 資料夾內容排序：new（日期新到舊，預設）／old（舊到新）／name（名稱 A→Z）／
// name-desc（Z→A）／type（類型）／type-desc。子資料夾一律排在內容前面。
const FILE_SORT_LABELS = {
  new: "日期：新到舊", old: "日期：舊到新", name: "名稱：A→Z", "name-desc": "名稱：Z→A",
  type: "類型：A→Z", "type-desc": "類型：Z→A",
};

function setFileSort(sort) {
  FILE_SORT = FILE_SORT_LABELS[sort] ? sort : "new";
  localStorage.setItem("fieldlog_file_sort", FILE_SORT);
  if (CURRENT_FOLDER) openFolder(CURRENT_FOLDER.id);
}

// 工具列按鈕：在日期、名稱、類型三種之間輪替（方向在詳細模式的排序列切換）
function cycleFileSort() {
  const order = ["new", "name", "type"];
  const current = FILE_SORT.startsWith("name") ? "name" : FILE_SORT.startsWith("type") ? "type" : "new";
  setFileSort(order[(order.indexOf(current) + 1) % order.length]);
}

// 排序列：點同一欄就反向，點別欄用該欄的預設方向（日期新到舊、名稱與類型 A→Z）
function toggleFileSortKey(key) {
  const next = {
    date: FILE_SORT === "new" ? "old" : "new",
    name: FILE_SORT === "name" ? "name-desc" : "name",
    type: FILE_SORT === "type" ? "type-desc" : "type",
  }[key];
  if (next) setFileSort(next);
}

function syncFileSortButton() {
  if (!FILE_SORT_LABELS[FILE_SORT]) FILE_SORT = "new";
  const button = $("btn-file-sort");
  if (button) {
    button.textContent = FILE_SORT_LABELS[FILE_SORT];
    button.title = "點一下切換日期／名稱／類型排序；詳細模式可在清單上方切換方向（子資料夾仍排在內容前面）";
  }
  const key = FILE_SORT.startsWith("name") ? "name" : FILE_SORT.startsWith("type") ? "type" : "date";
  const descending = FILE_SORT === "new" || FILE_SORT.endsWith("-desc");
  document.querySelectorAll("#folder-sort-bar [data-sort-key]").forEach((b) => {
    const active = b.dataset.sortKey === key;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", String(active));
    b.dataset.dir = active ? (descending ? "desc" : "asc") : "";
  });
}

// 類型排序用的分組：筆記 → 錄音 → 資料包 → 檔案依副檔名（同類型再比名稱）
function explorerTypeKey(item) {
  if (item.kind === "note") return item.link ? "0 連結" : "0 筆記";
  if (item.kind === "package") return item.recording ? "1 錄音" : "2 資料包";
  const ext = String(item.name || "").split(".").pop().toLowerCase();
  return `3 ${ext || "~"}`;
}

function sortExplorerItems(items) {
  // 跟 Windows 檔案總管一樣：數字、英文開頭的排在中文前面，再依中文排序規則比
  const latin = (name) => (/^[0-9A-Za-z]/.test(String(name || "")) ? 0 : 1);
  const byName = (a, b) => latin(a.name) - latin(b.name)
    || String(a.name || "").localeCompare(String(b.name || ""), "zh-Hant", { numeric: true, sensitivity: "base" });
  const byNew = (a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")) || Number(b.id || 0) - Number(a.id || 0);
  return items.sort((a, b) => {
    // Windows 檔案總管的常見行為：資料夾先於內容，但全部仍在同一個內容區。
    const group = Number(a.kind !== "folder") - Number(b.kind !== "folder");
    if (group) return group;
    switch (FILE_SORT) {
      case "name": return byName(a, b) || byNew(a, b);
      case "name-desc": return byName(b, a) || byNew(a, b);
      case "old": return byNew(b, a);
      case "type": return explorerTypeKey(a).localeCompare(explorerTypeKey(b)) || byName(a, b);
      case "type-desc": return explorerTypeKey(b).localeCompare(explorerTypeKey(a)) || byName(a, b);
      default: return byNew(a, b);
    }
  });
}

/**
 * 資料夾排序：不分層級，一個開關同時管首頁根層跟每一層子資料夾。
 * 不做「每層各自記自己的排序」——那樣使用者切一次只影響眼前這層，別的層還是
 * 舊排序，反而搞不清楚哪層改了、哪層沒改。
 */
function setFolderSort(sort) {
  FOLDER_SORT = sort;
  localStorage.setItem("fieldlog_folder_sort", sort);
  renderFolders();
  if (CURRENT_FOLDER) renderChildFolders(CURRENT_FOLDER.id);
}

function toggleFolderSort() {
  setFolderSort(FOLDER_SORT === "time" ? "name" : "time");
}

function syncFolderSortButtons() {
  const label = FOLDER_SORT === "time" ? "🆕 新到舊" : "🔤 名稱排序";
  const title = FOLDER_SORT === "time"
    ? "資料夾目前新到舊排序（首頁與每一層子資料夾都適用），點一下改成依名稱排序"
    : "資料夾目前依名稱排序（首頁與每一層子資料夾都適用），點一下改成新到舊排序";
  for (const id of ["btn-folder-sort-home", "btn-folder-sort-inner"]) {
    const button = $(id);
    if (!button) continue;
    button.textContent = label;
    button.title = title;
  }
}

// ---------- 資料夾內頁 ----------
async function openFolder(id) {
  if (!await inspectorPrepareNavigation()) return;
  CURRENT_FOLDER = FOLDERS.find((f) => f.id === id);
  if (!CURRENT_FOLDER) return;
  // 從搜尋或右欄直接開啟深層資料夾時，左欄同步展開所有祖先並取消該工作分類收合。
  // 否則內容已切換、左欄卻仍停在別列，看起來像選錯資料夾。
  let treeCursor = CURRENT_FOLDER;
  while (treeCursor?.parent_id) {
    EXPANDED_FOLDER_IDS.add(Number(treeCursor.parent_id));
    treeCursor = FOLDERS.find((folder) => Number(folder.id) === Number(treeCursor.parent_id));
  }
  COLLAPSED_FOLDER_SECTIONS.delete(folderSectionKey(CURRENT_FOLDER));
  renderDesktopFolderTree();
  return withViewLoading(`正在載入「${CURRENT_FOLDER.name}」…`, async () => {
  $("desktop-pending")?.classList.remove("active");
  $("desktop-trash")?.classList.remove("active");
  $("view-home").style.display = "none";
  $("view-folder").style.display = "block";
  const parent = CURRENT_FOLDER.parent_id ? FOLDERS.find((f) => f.id === CURRENT_FOLDER.parent_id) : null;
  $("btn-back").textContent = parent ? `‹ ${parent.name}` : "‹ 回首頁";
  // 標題顯示完整路徑，四層架構下才看得出「現在在哪一層的哪個分支」
  renderFolderBreadcrumb(CURRENT_FOLDER);
  const activeView = matchMedia("(max-width: 719px)").matches ? "list" : INNER_FOLDER_VIEW;
  $("btn-inner-list").classList.toggle("active", activeView === "list");
  $("btn-inner-details").classList.toggle("active", activeView === "details");
  syncFileSortButton();
  syncFolderSortButtons();
  syncSubfolderButton();
  $("folder-children").innerHTML = "";
  clearFilePreview();
  // 一次帶附件回來，不要每筆有附件的記事各發一支 /entries/:id——資料夾裡
  // 記事、附件越多，原本開資料夾要打的 API 數就跟著等比例變多，越用越慢。
  const entries = await api(`/entries?folder_id=${id}&include=attachments`);
  // API 成功回來才算「使用過」；網路失敗或 id 已不存在時不能污染最近清單。
  rememberRecentFolder(id);
  // 已選取同資料夾裡的項目時保留在網址上（重新開啟同一資料夾會經過這裡）
  if (new URLSearchParams(location.search).get("folder") !== String(id)) setLocationState({ folder: id });
  const visibleAtts = (e) => (e.attachments || []).filter((a) => !a.source_pdf_id);
  // 錄音不論只有一段或多段，都維持「一筆錄音紀錄」：先錄音再分類，和先進
  // 資料夾再錄音，最後都會看到同一種結構。舊邏輯把單段錄音攤成檔案列、多段錄音
  // 包成紀錄卡，導致同一次操作只因錄音長短不同就變成兩種檔案結構。
  // 非錄音仍沿用原規則：單一附件可直接瀏覽，多附件要整筆一起顯示，避免被排序拆散。
  const isRecordingEntry = (e) => visibleAtts(e).some((a) => a.kind === "audio");
  const children = FOLDERS.filter((f) => Number(f.parent_id) === Number(id));
  const explorerItems = [
    ...children.map((f) => ({
      kind: "folder", id: f.id, name: f.name, createdAt: f.updated_at || f.created_at,
      html: childFolderHtml(f),
    })),
    ...entries.flatMap((e) => {
      const atts = visibleAtts(e);
      if (atts.length === 1 && !isRecordingEntry(e)) {
        const a = atts[0];
        return [{ kind: "file", id: a.id, name: a.filename, createdAt: a.created_at || e.created_at, html: folderFileHtml(a, e.id) }];
      }
      if (isRecordingEntry(e) || atts.length > 1) {
        return [{ kind: "package", id: e.id, name: e.title, createdAt: e.created_at, recording: isRecordingEntry(e), html: recordGroupCardHtml(e, atts) }];
      }
      return [{ kind: "note", id: e.id, name: e.title, createdAt: e.created_at, link: !!e.link_url, html: entryRowHtml(e, { explorer: true }) }];
    }),
  ];
  sortExplorerItems(explorerItems);
  $("folder-entries").className = `folder-content-list ${activeView}-view`;
  if ($("folder-sort-bar")) $("folder-sort-bar").hidden = activeView !== "details" || !explorerItems.length;
  $("folder-entries").innerHTML = explorerItems.length
    ? explorerItems.map((item) => item.html).join("")
    : `<p class="sub">這個資料夾還沒有內容。</p>`;
  bindChildFolderCards($("folder-entries"));
  bindFolderDropTargets();
  bindEntryRows($("folder-entries"));
  bindFileRows();
  bindRecordGroupCards();
  // v171 以前已存在的錄音不會經過「錄音結束／上傳完成」事件；開啟所在資料夾時
  // 補跑一次安全自動轉錄，讓舊待辦逐步清空。此呼叫不阻塞資料夾畫面。
  autoTranscribeFolderBacklog(id, entries)
    .catch((error) => console.error("既有錄音自動補轉失敗", error));
  });
}

// 多檔案記事（分段錄音等）的卡片：跟子資料夾用同一套 .child-folder-card
// 樣式，看起來就是資料夾把附件包在裡面，不是攤平成一堆檔案列（也不是借用
// note 那組會被 grid-view 的 min-height/flex-wrap 撐得歪七扭八的 entry-row 樣式）。
function recordGroupCardHtml(e, atts) {
  const kindLabel = { audio: "🎙️ 錄音", photo: "🖼️ 照片", video: "🎥 影片" };
  const counts = atts.reduce((acc, a) => { acc[a.kind] = (acc[a.kind] || 0) + 1; return acc; }, {});
  const summary = Object.entries(counts).map(([k, n]) => `${kindLabel[k] || k} ×${n}`).join("、");
  // v237：資料包不再用 📁（會跟真的子資料夾搞混），依內容給圖示
  const icon = counts.audio ? "🎙️" : counts.video ? "🎬" : counts.photo ? "🖼️" : "🗂️";
  const status = counts.audio ? recordingStatus(atts.filter((item) => item.kind === "audio")) : null;
  // 刻意不共用 .child-folder-card 這個 class 名稱：bindFolderDropTargets() 用
  // ".child-folder-card[data-id]" 當拖曳檔案的落點，抓的是真正的資料夾 id；
  // 這張卡片的 data-id 其實是記事 id，混進同一個 class 會讓拖檔案誤觸到這裡，
  // 把檔案搬去一個根本不存在的資料夾。視覺樣式另外在 CSS 裡共用選取器套用。
  //
  // 拖曳／📂 移動：跟 entryRowHtml 的 .entry-drag／.entry-move 共用同一套
  // application/x-fieldlog-entry payload 與 openMoveEntryDialog()，這樣多檔案
  // 記事（分段錄音一類）才能跟純文字筆記一樣在分類後繼續移動，不用先
  // 刪掉重建（entry 266：之前這裡只有刪除鍵，完全搬不動）。
  return `<div class="record-group-card explorer-item" data-id="${e.id}" data-recording="${counts.audio ? "1" : "0"}">
    <button class="record-group-drag" type="button" draggable="true" title="拖曳到子資料夾" aria-label="拖曳${esc(e.title || "未命名記事")}">⠿</button>
    <span class="explorer-icon">${icon}</span><strong title="${esc(e.title || "")}">${e.title ? explorerNameHtml(e.title) : "（未命名）"}</strong>
    <small class="record-group-meta"><span class="record-group-date">${esc(localDateTimeShort(e.created_at))}</span><span class="record-group-summary">｜📎${atts.length}${summary ? `｜${summary}` : ""}</span></small>
    ${status ? `<small class="recording-status recording-card-status ${status.tone}">${esc(status.label)}</small>` : ""}
    ${counts.audio
      ? `<button class="record-group-manage" type="button" data-id="${e.id}" title="錄音操作" aria-label="錄音操作">⋯</button>`
      : `<button class="record-group-rename" type="button" data-id="${e.id}" title="重新命名資料包" aria-label="重新命名這筆紀錄">✏️</button>
         <button class="record-group-move" type="button" data-id="${e.id}" title="移動到其他資料夾" aria-label="移動這筆紀錄">📂</button>
         <button class="record-group-del" type="button" data-id="${e.id}" title="刪除這筆紀錄" aria-label="刪除這筆紀錄">🗑</button>`}
  </div>`;
}

function bindRecordGroupCards() {
  prepareFileSelection($("folder-entries"));
  document.querySelectorAll(".record-group-card[data-id]").forEach((card) => {
    card.onclick = (ev) => {
      if (ev.target.closest(".record-group-del") || ev.target.closest(".record-group-move") || ev.target.closest(".record-group-rename") || ev.target.closest(".record-group-manage") || ev.target.closest(".record-group-drag")) return;
      const entryId = Number(card.dataset.id);
      if (card.dataset.recording === "1") {
        if (PREVIEW_ENABLED && matchMedia("(min-width: 1000px)").matches) {
          showRecordingPreview(entryId).catch((error) => showToast("錄音預覽失敗：" + error.message));
        } else {
          openRecordingEditor(entryId).catch((error) => showToast("開啟錄音失敗：" + error.message));
        }
        return;
      }
      if (PREVIEW_ENABLED && matchMedia("(min-width: 1000px)").matches) {
        showEntryPreview(entryId).catch((error) => showToast("資料包預覽失敗：" + error.message));
      } else {
        openEntry(entryId);
      }
    };
    card.ondragover = (event) => {
      const types = Array.from(event.dataTransfer?.types || []);
      if (!types.includes("application/x-fieldlog-entry") && !types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = types.includes("application/x-fieldlog-entry") ? "move" : "copy";
      card.classList.add("file-drop-target");
    };
    card.ondragleave = () => card.classList.remove("file-drop-target");
    card.ondrop = (event) => {
      event.preventDefault(); event.stopPropagation(); card.classList.remove("file-drop-target");
      const types = Array.from(event.dataTransfer?.types || []);
      if (!types.includes("application/x-fieldlog-entry")) {
        const files = Array.from(event.dataTransfer.files || []);
        if (files.length) uploadFiles(Number(card.dataset.id), files);
        return;
      }
      const sourceId = Number(event.dataTransfer.getData("application/x-fieldlog-entry"));
      const targetId = Number(card.dataset.id);
      if (sourceId && sourceId !== targetId) nestEntry(sourceId, targetId);
    };
    const manage = card.querySelector(".record-group-manage");
    if (manage) manage.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const entryId = Number(card.dataset.id);
      (usesDesktopRightPane() ? inspectSingleItem({ type: "entry", id: entryId }, "info") : openRecordingActions(entryId))
        .catch((error) => showToast("開啟錄音操作失敗：" + error.message));
    };
    const del = card.querySelector(".record-group-del");
    if (del) del.onclick = async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (!await inspectorGuardAction()) return;
      if (!confirm("將這筆紀錄資料包及其中全部內容移到垃圾桶？垃圾桶永久保留，可隨時還原。")) return;
      try {
        await api(`/entries/${card.dataset.id}`, { method: "DELETE" });
        showToast("已移到垃圾桶");
        await refreshFolderView();
      } catch (err) { showToast("刪除失敗：" + err.message); }
    };
    const move = card.querySelector(".record-group-move");
    if (move) move.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const title = card.querySelector("strong")?.textContent || "這筆記事";
      openMoveEntryDialog(Number(card.dataset.id), { currentFolderId: CURRENT_FOLDER?.id ?? null, title })
        .catch((err) => showToast("移動失敗：" + err.message));
    };
    const rename = card.querySelector(".record-group-rename");
    if (rename) rename.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (usesDesktopRightPane()) {
        inspectSingleItem({ type: "entry", id: Number(card.dataset.id) }, "info").catch((err) => showToast("開啟編輯失敗：" + err.message));
        return;
      }
      renameEntry(Number(card.dataset.id), card.querySelector("strong")?.textContent || "")
        .catch((err) => showToast("重新命名失敗：" + err.message));
    };
    const drag = card.querySelector(".record-group-drag");
    drag.onclick = (ev) => ev.stopPropagation();
    drag.ondragstart = (ev) => {
      ev.stopPropagation();
      ev.dataTransfer.effectAllowed = "move";
      ev.dataTransfer.setData("application/x-fieldlog-entry", String(card.dataset.id));
      ev.dataTransfer.setData("application/x-fieldlog-entry-title", card.querySelector("strong")?.textContent || "新資料夾");
      ev.dataTransfer.setData("application/x-fieldlog-entry-folder", CURRENT_FOLDER?.id != null ? String(CURRENT_FOLDER.id) : "");
      card.classList.add("dragging");
      document.body.classList.add("entry-dragging");
    };
    drag.ondragend = () => {
      card.classList.remove("dragging");
      document.body.classList.remove("entry-dragging");
    };
  });
}

// ---------- 檔案列：拖曳搬移、單檔刪除、單檔詳情 ----------

async function refreshFolderView() {
  await loadFolders();
  if (CURRENT_FOLDER) await openFolder(CURRENT_FOLDER.id);
  else await loadRecent();
}

async function renameEntry(entryId, currentTitle) {
  const next = prompt("輸入新的名稱", currentTitle || "");
  if (next === null) return;
  const title = next.trim();
  if (!title) { showToast("名稱不可空白"); return; }
  if (title === currentTitle) return;
  await api(`/entries/${entryId}`, { method: "PUT", body: JSON.stringify({ title }) });
  showToast("名稱已更新");
  await refreshFolderView();
}

function fileExtension(filename) {
  const match = String(filename || "").match(/(\.[^./\\]+)$/);
  return match ? match[1] : "";
}

async function renameAttachment(attachmentId, currentFilename, { reopenEntryId = null } = {}) {
  const ext = fileExtension(currentFilename);
  const base = ext ? currentFilename.slice(0, -ext.length) : currentFilename;
  const entered = prompt(ext ? `輸入新的檔名（${ext} 會自動保留）` : "輸入新的檔名", base || currentFilename || "");
  if (entered === null) return;
  let filename = entered.trim();
  if (!filename) { showToast("檔名不可空白"); return; }
  if (ext && !filename.toLowerCase().endsWith(ext.toLowerCase())) filename += ext;
  if (filename === currentFilename) return;
  await api(`/attachments/${attachmentId}`, { method: "PUT", body: JSON.stringify({ filename }) });
  showToast("檔名已更新");
  await refreshFolderView();
  if (reopenEntryId) await openEntry(reopenEntryId);
}

async function removeOneFile(attachmentId, filename, closeDetail) {
  if (!confirm(`確定刪除「${filename}」？只會刪除這一份檔案。`)) return;
  await api(`/attachments/${attachmentId}`, { method: "DELETE" });
  showToast("檔案已刪除");
  if (closeDetail) {
    FOCUSED_FILE = null;
    $("entry-overlay").classList.remove("open");
    unlockBodyScroll();
  }
  await refreshFolderView();
}

function bindFileRows() {
  prepareFileSelection($("folder-entries"));
  document.querySelectorAll(".folder-file-row[data-att-id]").forEach((row) => {
    row.onclick = (event) => {
      if (event.target.closest("button") || !PREVIEW_ENABLED || !matchMedia("(min-width: 1000px)").matches) return;
      event.preventDefault();
      showFilePreview(filePreviewArgsFromRow(row))
        .catch((error) => showToast("開啟檔案失敗：" + error.message));
    };
    row.ondblclick = (event) => {
      if (event.target.closest("button")) return;
      const link = row.querySelector(".folder-file-name");
      if (link?.href) window.open(link.href, "_blank", "noopener");
    };
    const manage = row.querySelector(".folder-file-manage");
    if (manage) {
      manage.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        const entryId = Number(manage.dataset.entryId);
        const attachmentId = Number(manage.dataset.attId);
        const open = PREVIEW_ENABLED && matchMedia("(min-width: 1000px)").matches
          ? showFileEditor(entryId, attachmentId)
          : openFileDetail(entryId, attachmentId);
        open.catch((error) => showToast("開啟檔案失敗：" + error.message));
      };
    }
    const deleteButton = row.querySelector(".folder-file-delete");
    if (deleteButton) {
      deleteButton.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        runFileBatch([selectionItem(row)])
          .catch((error) => showToast("刪除失敗：" + error.message));
      };
    }
    row.ondragstart = (event) => {
      row.classList.add("dragging");
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("application/x-fieldlog-attachment", JSON.stringify({
        attachmentId: Number(row.dataset.attId),
        entryId: Number(row.dataset.entryId),
        filename: row.dataset.filename || "檔案",
        sourceFolderId: CURRENT_FOLDER?.id || null,
      }));
    };
    row.ondragend = () => {
      row.classList.remove("dragging");
      document.querySelectorAll(".child-folder-card.file-drop-target")
        .forEach((card) => card.classList.remove("file-drop-target"));
    };
  });
  bindImageLinks();
}

function filePreviewArgsFromRow(row) {
  return {
    entryId: Number(row.dataset.entryId),
    attachmentId: Number(row.dataset.attId),
    filename: row.dataset.filename || "檔案",
    key: row.dataset.key || "",
    mime: row.dataset.mime || "",
    kind: row.dataset.kind || "",
  };
}

function setFolderPreviewTitle(text, editable = false) {
  const title = $("folder-preview-title");
  if (!title) return;
  title.textContent = text || "預覽";
  title.contentEditable = editable ? "true" : "false";
  title.classList.toggle("editable", editable);
  title.toggleAttribute("role", editable);
  if (editable) title.setAttribute("role", "textbox");
  title.setAttribute("aria-label", editable ? "文件名稱" : "目前項目名稱");
  title.onkeydown = editable ? (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    title.blur();
  } : null;
}

function clearFolderPreviewEditorToolbar() {
  const host = $("folder-preview-editor-toolbar");
  if (!host) return;
  host.replaceChildren();
  host.hidden = true;
  const transcribe = $("folder-preview-transcribe");
  if (transcribe) {
    transcribe.hidden = true;
    transcribe.disabled = false;
    transcribe.textContent = "📝 擷取文字";
    transcribe.onclick = null;
  }
  const modeToggle = $("file-preview-mode-toggle");
  if (modeToggle) modeToggle.hidden = true;
  for (const id of ["file-preview-mode-preview", "file-preview-mode-content", "file-preview-mode-info"]) {
    const button = $(id);
    if (!button) continue;
    button.disabled = false;
    button.setAttribute("aria-pressed", "false");
    button.onclick = null;
  }
  const manage = $("folder-preview-manage");
  if (manage) manage.hidden = false;
}

function setFilePreviewMode(active, { onPreview, onContent }) {
  const wrap = $("file-preview-mode-toggle");
  const preview = $("file-preview-mode-preview");
  const content = $("file-preview-mode-content");
  if (!wrap || !preview || !content) return;
  wrap.hidden = false;
  preview.disabled = active === "preview";
  content.disabled = active === "content";
  preview.setAttribute("aria-pressed", active === "preview" ? "true" : "false");
  content.setAttribute("aria-pressed", active === "content" ? "true" : "false");
  preview.onclick = active === "preview" ? null : onPreview;
  content.onclick = active === "content" ? null : onContent;
}

// 錄音現在與一般記事共用 Word 編輯器，因此擷取文字必須掛在這個真正會進入的
// 頂部工具列。不要再只放在舊錄音編輯器或「⋯」管理頁，否則統一編輯器的改動
// 會讓使用者入口再次失去轉錄按鈕。
function showRecordingTranscribeButton(entryId, audio) {
  const button = $("folder-preview-transcribe");
  if (!button || !audio?.length) return;
  const status = recordingStatus(audio);
  const transcribeAction = recordingTranscribeAction(status, audio);
  // 已完成的逐字稿不再把「重新轉錄」放在主工具列；需要覆蓋時到 ⋯ 的進階操作。
  // 正在自動處理時也不顯示第二顆按鈕，避免重複送出同一段錄音。
  if (transcribeAction.mode === "repeat" || transcribeAction.mode === "working") return;
  const targets = transcribeAction.targets;
  button.hidden = false;
  button.textContent = `📝 ${transcribeAction.label}`;
  button.onclick = async () => {
    if (!confirm(`${transcribeAction.label} ${targets.length} 段錄音？\n\n會使用 Cloudflare AI 額度。`)) return;
    button.disabled = true;
    try {
      for (let index = 0; index < targets.length; index++) {
        button.textContent = `轉錄中 ${index + 1}/${targets.length}`;
        await api(`/attachments/${targets[index].id}/transcribe`, { method: "POST", body: "{}" });
      }
      showToast("錄音轉錄完成");
      await refreshFolderView();
      await showEntryEditor(entryId);
    } catch (error) {
      showToast("轉錄失敗：" + error.message);
      button.disabled = false;
      button.textContent = `📝 ${transcribeAction.label}`;
    }
  };
}

function clearFilePreview(message = "單擊檔案可預覽；空白處拖曳可框選") {
  resetInspectorPane();
  const pane = $("folder-preview");
  const body = $("folder-preview-body");
  if (!pane || !body) return;
  if (typeof body._previewCleanup === "function") body._previewCleanup();
  pane.dataset.attachmentId = "";
  pane.dataset.entryId = "";
  setFolderPreviewTitle("預覽");
  clearFolderPreviewEditorToolbar();
  if ($("folder-preview-open")) {
    $("folder-preview-open").hidden = false;
    $("folder-preview-open").textContent = "開啟原檔";
    $("folder-preview-open").href = "#";
    $("folder-preview-open").onclick = (event) => event.preventDefault();
  }
  if ($("folder-preview-edit")) {
    $("folder-preview-edit").hidden = true;
    $("folder-preview-edit").onclick = null;
  }
  if ($("folder-preview-save")) {
    $("folder-preview-save").hidden = true;
    $("folder-preview-save").disabled = false;
    $("folder-preview-save").textContent = "💾 儲存";
    $("folder-preview-save").onclick = null;
  }
  if ($("folder-preview-manage")) {
    $("folder-preview-manage").disabled = true;
    $("folder-preview-manage").onclick = null;
  }
  setReaderFullscreen(false);
  body.innerHTML = `<p class="folder-preview-empty">${esc(message)}</p>`;
  document.querySelectorAll(".preview-selected").forEach((row) => row.classList.remove("preview-selected"));
}

function recordingPreviewTranscript(audioAttachments) {
  return (audioAttachments || [])
    .filter((item) => String(item.transcript || "").trim())
    .sort((a, b) => Number(a.offset_secs || 0) - Number(b.offset_secs || 0) || Number(a.id) - Number(b.id))
    .map((item) => (audioAttachments.length > 1
      ? `【${fmtSecs(item.offset_secs || 0)}｜${item.filename}】\n${String(item.transcript).trim()}`
      : String(item.transcript).trim()))
    .join("\n\n");
}

function aiNoteStatusLabel(note) {
  const labels = {
    waiting_transcription: "等待逐字稿完成",
    pending: "等待 Claude 整理",
    failed: "整理失敗，等待重試",
    completed: "AI 已整理",
    manual: "人工已修改",
  };
  return labels[note?.status] || "尚未整理";
}

// 錄音記事：AI 整理筆記一律展開（維持 v200 行為）。非錄音記事（v201 起也有這欄，
// 主要由 MCP update_ai_note 寫入）：沒內容時收合、有內容時展開——否則透過 Claude
// 寫入後打開記事看到的是收合區塊，會誤以為沒寫進去。
function aiNoteEditorHtml(note, prefix, { collapsible = false } = {}) {
  const markdown = String(note?.markdown || "");
  const source = note?.source ? `｜來源：${esc(note.source)}` : "";
  const updated = note?.updated_at ? `｜${esc(localDateTime(note.updated_at))}` : "";
  const title = `<div><strong>✨ AI 整理筆記（Markdown）</strong><small>${esc(aiNoteStatusLabel(note))}${source}${updated}</small></div>`;
  const upload = `<label class="btn small">上傳 .md<input id="${prefix}-ai-note-file" type="file" accept=".md,text/markdown,text/plain" hidden></label>`;
  const textarea = `<textarea id="${prefix}-ai-note" class="ai-summary-note-input" placeholder="可直接貼上整理後的 Markdown，或等待 Claude Agent 自動寫入。">${esc(markdown)}</textarea>`;
  if (collapsible) {
    return `<details class="ai-summary-note ai-summary-note-collapsible" data-ai-note-editor${markdown.trim() ? " open" : ""}>
    <summary class="ai-summary-note-head">${title}</summary>
    <div class="ai-summary-note-tools">${upload}</div>
    ${textarea}
  </details>`;
  }
  return `<section class="ai-summary-note" data-ai-note-editor>
    <div class="ai-summary-note-head">${title}
      ${upload}
    </div>
    ${textarea}
  </section>`;
}

function aiNotePreviewHtml(note, { collapsible = false } = {}) {
  const markdown = String(note?.markdown || "").trim();
  // 沒內容時不另外放內文段落：標題下的小字已經寫「尚未整理」，再放一次只是重複佔高度。
  const rendered = markdown
    ? `<div class="ai-summary-markdown">${window.fieldlogRichEditor?.mdToHtml?.(markdown) || `<pre>${esc(markdown)}</pre>`}</div>`
    : "";
  const title = `<div><strong>✨ AI 整理筆記</strong><small>${esc(aiNoteStatusLabel(note))}${note?.updated_at ? `｜${esc(localDateTime(note.updated_at))}` : ""}</small></div>`;
  if (collapsible) {
    return `<details class="ai-summary-note ai-summary-note-preview ai-summary-note-collapsible"${markdown ? " open" : ""}>
    <summary class="ai-summary-note-head">${title}</summary>
    ${rendered}
  </details>`;
  }
  return `<section class="ai-summary-note ai-summary-note-preview">
    <div class="ai-summary-note-head">${title}</div>
    ${rendered}
  </section>`;
}

function bindAiNoteFileInput(prefix) {
  const picker = $(`${prefix}-ai-note-file`);
  const textarea = $(`${prefix}-ai-note`);
  if (!picker || !textarea) return;
  picker.onchange = async () => {
    const file = picker.files?.[0];
    picker.value = "";
    if (!file) return;
    if (!/\.md$/i.test(file.name) && !/^(text\/markdown|text\/plain)/i.test(file.type || "")) {
      showToast("只接受 Markdown（.md）檔案");
      return;
    }
    textarea.value = await file.text();
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  };
}

function openRecordingTranscriptDialog(title, audioAttachments) {
  document.querySelector(".recording-transcript-dialog")?.remove();
  const audio = (audioAttachments || [])
    .slice()
    .sort((a, b) => Number(a.offset_secs || 0) - Number(b.offset_secs || 0) || Number(a.id) - Number(b.id));
  const transcript = recordingPreviewTranscript(audio);
  const completed = audio.filter((item) => String(item.transcript || "").trim()).length;
  const dialog = document.createElement("dialog");
  dialog.className = "recording-transcript-dialog";
  dialog.innerHTML = `<div class="recording-transcript-dialog-head">
      <div><strong>完整轉錄</strong><span>${esc(title || "錄音")}｜${completed}/${audio.length} 段已完成</span></div>
      <button class="btn small ghost recording-transcript-close" type="button" aria-label="關閉完整轉錄">✕</button>
    </div>
    <textarea class="recording-transcript-all" readonly placeholder="尚無已完成的逐字稿">${esc(transcript)}</textarea>
    ${completed < audio.length ? `<p class="recording-transcript-waiting">其餘 ${audio.length - completed} 段等待額度恢復後自動接續，完成後會依時間順序加入這裡。</p>` : ""}
    <div class="recording-transcript-dialog-actions">
      <button class="btn primary recording-transcript-copy" type="button" ${transcript ? "" : "disabled"}>一鍵複製全部文字</button>
      <button class="btn recording-transcript-done" type="button">關閉</button>
    </div>`;
  document.body.appendChild(dialog);
  const close = () => { dialog.close(); dialog.remove(); };
  dialog.querySelector(".recording-transcript-close").onclick = close;
  dialog.querySelector(".recording-transcript-done").onclick = close;
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); close(); });
  dialog.querySelector(".recording-transcript-copy").onclick = async () => {
    const textarea = dialog.querySelector(".recording-transcript-all");
    try {
      await navigator.clipboard.writeText(transcript);
    } catch {
      textarea.focus();
      textarea.select();
      document.execCommand("copy");
    }
    showToast("已複製完整轉錄");
  };
  dialog.showModal();
}

function visibleEntryFields(entry) {
  try {
    return Object.entries(JSON.parse(entry.fields_json || "{}"))
      .filter(([key]) => !key.startsWith("_") && !["litdb_id", "medtec_exhibitor_id"].includes(key));
  } catch {
    return [];
  }
}

function editorPhotoGallery(entry, photos) {
  if (!photos.length) return "";
  return `<section class="entry-editor-photo-section" aria-label="${esc(entry.title || "記事")}的照片">
    <div class="entry-editor-photo-head"><strong>照片（${photos.length} 張）</strong><span>點照片可放大與旋轉</span></div>
    <div class="entry-editor-photo-grid">${photos.map((item) => {
      const url = fileUrlForKey(item.key);
      const rotation = Number(item.rotation) || 0;
      return `<figure>
        <a class="entry-editor-photo-link" href="${url}" data-image-url="${url}" data-image-name="${esc(item.filename)}" data-image-id="${item.id}" data-image-rotation="${rotation}">
          <img class="att-thumb entry-editor-photo" data-id="${item.id}" data-rotation="${rotation}" src="${url}" loading="lazy" alt="${esc(item.filename)}" />
        </a>
        <figcaption>${esc(item.filename)}</figcaption>
      </figure>`;
    }).join("")}</div>
  </section>`;
}

async function showEntryPreview(entryId) {
  if (!usesDesktopRightPane()) return openEntry(entryId);
  return openInspector({ type: "entry", id: Number(entryId) }, "preview");
}

async function showEntryEditor(entryId) {
  if (!PREVIEW_ENABLED || !matchMedia("(min-width: 1000px)").matches) return openEntry(entryId);
  return openInspector({ type: "entry", id: Number(entryId) }, "content");
}

async function renderEntryEditor(entryId) {
  const entry = await api(`/entries/${entryId}`);
  rememberRecentEntry(entry);
  const recordingAudio = (entry.attachments || []).filter((item) => item.kind === "audio" && !item.source_pdf_id);
  let initialAiNoteMarkdown = String(entry.ai_note?.markdown || "");
  const photos = (entry.attachments || []).filter((item) => isImageAtt(item) && !item.source_pdf_id);
  const body = $("folder-preview-body");
  const fields = visibleEntryFields(entry);
  const rawFields = (() => {
    try { return JSON.parse(entry.fields_json || "{}"); } catch { return {}; }
  })();
  const isWeeklyReport = (() => {
    try { return rawFields._kind === "weekly_report"; } catch { return false; }
  })();
  const isSynced = !!(rawFields._sid || rawFields.litdb_id);
  const useRichEditor = !isWeeklyReport && !isSynced;
  const initialHtml = entry.body_format === "html"
    ? String(entry.body || "")
    : textToHtmlForEditor(entry.body || "");
  const hasWrittenContent = plainEntryBody(entry).trim().length > 0 || fields.length > 0;
  const photoGallery = editorPhotoGallery(entry, photos);
  setFolderPreviewTitle(entry.title || "記事", !isWeeklyReport);
  clearFolderPreviewEditorToolbar();
  showRecordingTranscribeButton(entryId, recordingAudio);
  body.innerHTML = `<form class="preview-editor word-note-editor" id="entry-preview-editor">
    ${photos.length && !hasWrittenContent ? photoGallery : ""}
    <main class="word-note-page">
      ${aiNoteEditorHtml(entry.ai_note, "preview-entry", { collapsible: !recordingAudio.length })}
      ${useRichEditor ? `<div id="preview-entry-rich" class="rich-editor word-rich-editor" aria-label="文件內容"></div>` : ""}
      ${isSynced ? `<div class="word-note-plain">
        <p class="sub">🔒 此記事由外部來源同步管理，保留純文字以免同步標記遺失。</p>
        <textarea id="preview-entry-body" aria-label="文件內容">${esc(entry.body || "")}</textarea>
      </div>` : ""}
      ${fields.length ? `<details class="word-note-fields" ${isWeeklyReport ? "open" : ""}>
        <summary>${isWeeklyReport ? "週報內容" : `其他欄位（${fields.length}）`}</summary>
        <div>${fields.map(([key, value], index) => `<label for="preview-entry-field-${index}">${esc(key)}</label>
          <textarea id="preview-entry-field-${index}" data-field="${esc(key)}">${esc(String(value || ""))}</textarea>`).join("")}</div>
      </details>` : ""}
    </main>
    ${photos.length && hasWrittenContent ? photoGallery : ""}
  </form>`;
  bindAiNoteFileInput("preview-entry");
  bindImageLinks(body);
  let richEditor = null;
  if (useRichEditor) {
    const editorElement = $("preview-entry-rich");
    richEditor = window.fieldlogRichEditor?.init(editorElement, injectFilePinForDisplay(initialHtml), {
      onImagePaste: (file) => insertFilesIntoRichEditor(entryId, editorElement, [file]),
      toolbarHost: $("folder-preview-editor-toolbar"),
    });
    setupRichImageDropZone(editorElement, entryId);
    if (!richEditor) {
      editorElement.innerHTML = `<p class="editor-load-error">文件編輯器載入失敗，請重新整理頁面後再試；本次不會覆寫原內容。</p>`;
    }
  }
  const restoreSavedDocument = () => showEntryEditor(entryId).catch((error) => showToast("還原失敗：" + error.message));
  $("folder-preview-open").hidden = true;
  $("folder-preview-edit").hidden = false;
  $("folder-preview-edit").textContent = "還原";
  $("folder-preview-edit").onclick = restoreSavedDocument;
  $("folder-preview-save").hidden = false;
  $("folder-preview-save").onclick = () => $("entry-preview-editor").requestSubmit();
  $("folder-preview-manage").disabled = !recordingAudio.length;
  $("folder-preview-manage").onclick = recordingAudio.length
    ? () => openRecordingActions(entryId).catch((error) => showToast("開啟錄音操作失敗：" + error.message))
    : null;
  $("entry-preview-editor").onsubmit = async (event) => {
    event.preventDefault();
    const automatic = !!event.automatic;
    const save = $("folder-preview-save");
    const title = String($("folder-preview-title")?.textContent || "").trim();
    if (!isWeeklyReport && !title) { showToast("名稱不可空白"); return false; }
    const patch = { fields: {} };
    if (!isWeeklyReport) {
      patch.title = title;
      if (useRichEditor) {
        if (!richEditor) { showToast("文件編輯器尚未載入，原內容未變更"); return false; }
        patch.body = stripFilePinForSave(window.fieldlogRichEditor?.getHtml($("preview-entry-rich")) || "");
        patch.body_format = "html";
      } else if (isSynced) {
        patch.body = $("preview-entry-body").value.trim();
        patch.body_format = "text";
      }
    }
    body.querySelectorAll("textarea[data-field]").forEach((textarea) => { patch.fields[textarea.dataset.field] = textarea.value.trim(); });
    save.disabled = true;
    save.textContent = "儲存中…";
    try {
      await api(`/entries/${entryId}`, { method: "PUT", body: JSON.stringify(patch) });
      const aiMarkdown = String($("preview-entry-ai-note")?.value ?? initialAiNoteMarkdown);
      if (aiMarkdown !== initialAiNoteMarkdown) {
        await api(`/entries/${entryId}/ai-note`, {
          method: "PUT",
          body: JSON.stringify({ markdown: aiMarkdown, source: "manual" }),
        });
        initialAiNoteMarkdown = aiMarkdown;
      }
      if (!automatic) showToast("記事已儲存");
      updateInspectorEntryTitle(entryId, title);
      return true;
    } catch (error) {
      if (!automatic) showToast("儲存失敗：" + error.message);
      return false;
    } finally {
      save.disabled = false;
      save.textContent = "儲存";
    }
  };
}

async function showRecordingPreview(entryId) {
  // 錄音也是一份 Word 文件，不再先進另一個唯讀「呈現模式」。原始音訊、照片、
  // 重轉錄與刪除集中在右上角 ⋯，正文只在這個共用編輯器出現一次。
  return usesDesktopRightPane() ? showEntryEditor(entryId) : openEntry(entryId);
}

async function renderRecordingPreview(entryId) {
  const pane = $("folder-preview");
  const body = $("folder-preview-body");
  const title = $("folder-preview-title");
  if (!pane || !body || !title) return;
  const entry = await api(`/entries/${entryId}`);
  const audio = (entry.attachments || []).filter((item) => item.kind === "audio" && !item.source_pdf_id);
  if (!audio.length) {
    // 不是錄音資料包或舊資料已缺錄音附件時才退回舊詳情，避免新介面硬猜。
    return openEntry(entryId);
  }
  document.querySelectorAll(".preview-selected").forEach((row) => row.classList.remove("preview-selected"));
  document.querySelector(`.record-group-card[data-id="${entryId}"]`)?.classList.add("preview-selected");
  pane.dataset.attachmentId = "";
  pane.dataset.entryId = String(entryId);
  setFolderPreviewTitle(entry.title || "錄音");
  clearFolderPreviewEditorToolbar();

  const totalSize = audio.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
  const knownDuration = audio.filter((item) => Number(item.duration_secs) > 0);
  const totalDuration = knownDuration.reduce((sum, item) => sum + Number(item.duration_secs), 0);
  const status = recordingStatus(audio);
  const transcript = recordingPreviewTranscript(audio);
  const note = String(entry.body || "").trim();
  body.innerHTML = `<div class="recording-preview">
    <div class="recording-preview-summary">
      <span class="recording-status ${status.tone}">${esc(status.label)}</span>
      <dl>
        <div><dt>錄音時間</dt><dd>${esc(localDateTime(entry.created_at))}</dd></div>
        <div><dt>長度</dt><dd>${knownDuration.length === audio.length ? esc(fmtSecs(totalDuration)) : "部分檔案未記錄"}</dd></div>
        <div><dt>檔案大小</dt><dd>${esc(fmtBytes(totalSize))}</dd></div>
        <div><dt>錄音段數</dt><dd>${audio.length}</dd></div>
      </dl>
    </div>
    <div class="recording-segments">${audio.map((item, index) => `<section class="recording-segment">
      <div><strong>${audio.length > 1 ? `第 ${index + 1} 段` : "錄音檔"}</strong><span>${esc(fmtBytes(item.size))}${Number(item.duration_secs) > 0 ? `｜${esc(fmtSecs(item.duration_secs))}` : ""}</span></div>
      <audio controls preload="metadata" src="${fileUrlForKey(item.key)}"></audio>
      <a class="recording-download" href="${fileUrlForKey(item.key)}" download="${esc(item.filename)}">下載 ${esc(item.filename)}</a>
    </section>`).join("")}</div>
    <section class="recording-preview-section"><div class="recording-preview-section-head"><h3>完整轉錄</h3><button class="btn small" id="recording-preview-transcript-dialog" type="button" ${transcript ? "" : "disabled"}>開啟／一鍵複製</button></div>
      ${transcript ? `<pre>${esc(transcript)}</pre>` : `<p class="folder-preview-empty compact">${esc(status.label)}</p>`}
    </section>
    ${note ? `<section class="recording-preview-section"><h3>速記</h3><pre>${esc(note)}</pre></section>` : ""}
  </div>`;

  const firstUrl = fileUrlForKey(audio[0].key);
  $("folder-preview-open").hidden = false;
  $("folder-preview-save").hidden = true;
  $("folder-preview-open").textContent = audio.length === 1 ? "下載錄音" : "下載第 1 段";
  $("folder-preview-open").href = firstUrl;
  $("folder-preview-open").setAttribute("download", audio[0].filename || "recording");
  $("folder-preview-open").onclick = null;
  $("folder-preview-edit").hidden = false;
  $("folder-preview-edit").textContent = "編輯";
  $("folder-preview-edit").onclick = () => openRecordingEditor(entryId)
    .catch((error) => showToast("開啟錄音編輯失敗：" + error.message));
  $("folder-preview-manage").disabled = false;
  $("folder-preview-manage").onclick = () => openRecordingEditor(entryId)
    .catch((error) => showToast("開啟錄音編輯失敗：" + error.message));
  $("recording-preview-transcript-dialog").onclick = () => openRecordingTranscriptDialog(entry.title, audio);
}

function parseCsvPreviewRow(line) {
  const cells = [];
  let value = "";
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '"') {
      if (quoted && line[index + 1] === '"') { value += '"'; index++; }
      else quoted = !quoted;
    } else if (char === "," && !quoted) {
      cells.push(value); value = "";
    } else value += char;
  }
  cells.push(value);
  return cells;
}

function renderDelimitedTable(text, { spreadsheet = false } = {}) {
  const source = String(text || "").trim();
  if (!source) return "";
  const blocks = spreadsheet ? source.split(/^== 工作表 (\d+) ==$/m) : ["", "資料", source];
  const sheets = [];
  for (let index = 1; index < blocks.length; index += 2) {
    const name = spreadsheet ? `工作表 ${blocks[index]}` : "資料";
    const rows = String(blocks[index + 1] || "").trim().split(/\r?\n/).filter(Boolean)
      .slice(0, 500).map((line) => (spreadsheet || line.includes("\t") ? line.split("\t") : parseCsvPreviewRow(line)).slice(0, 80));
    if (rows.length) sheets.push({ name, rows });
  }
  if (!sheets.length) return "";
  return `<div class="spreadsheet-preview">${sheets.map(({ name, rows }) => {
    const width = Math.max(...rows.map((row) => row.length));
    const normalized = rows.map((row) => [...row, ...Array(Math.max(0, width - row.length)).fill("")]);
    return `<section><h3>${esc(name)}</h3><div class="spreadsheet-scroll"><table><tbody>${normalized.map((row, rowIndex) =>
      `<tr>${row.map((cell) => `<${rowIndex === 0 ? "th" : "td"}>${esc(cell)}</${rowIndex === 0 ? "th" : "td"}>`).join("")}</tr>`
    ).join("")}</tbody></table></div>${rows.length >= 500 ? '<p class="sub">預覽只顯示前 500 列，完整內容請開啟原檔。</p>' : ""}</section>`;
  }).join("")}</div>`;
}

function isXlsxAttachment(attachment) {
  const filename = typeof attachment === "string" ? attachment : attachment?.filename;
  const mime = typeof attachment === "string" ? "" : attachment?.mime;
  return /\.xlsx$/i.test(String(filename || "")) || /spreadsheetml\.sheet/i.test(String(mime || ""));
}

function xlsxCellText(sheet, row, column) {
  const address = XLSX.utils.encode_cell({ r: row, c: column });
  const cell = sheet[address];
  if (!cell) return "";
  try { return String(XLSX.utils.format_cell(cell) ?? ""); }
  catch { return String(cell.w ?? cell.v ?? ""); }
}

function renderXlsxWorkbook(workbook, { editable = false, maxRows = 1000, maxCols = 80 } = {}) {
  if (!workbook?.SheetNames?.length) return '<p class="folder-preview-empty">這份 Excel 沒有工作表。</p>';
  const sheets = workbook.SheetNames.map((name) => {
    const sheet = workbook.Sheets[name];
    const rows = XLSX.utils.sheet_to_json(sheet, {
      header: 1, raw: false, defval: "", blankrows: true,
      range: { s: { r: 0, c: 0 }, e: { r: maxRows - 1, c: maxCols - 1 } },
    });
    const range = sheet?.["!ref"] ? XLSX.utils.decode_range(sheet["!ref"]) : null;
    const clipped = Boolean(range && (range.e.r + 1 > maxRows || range.e.c + 1 > maxCols));
    if (!rows.length) return `<section><h3>${esc(name)}</h3><p class="folder-preview-empty">空白工作表</p></section>`;
    const width = Math.max(1, ...rows.map((row) => row.length));
    const normalized = rows.map((row) => [...row, ...Array(Math.max(0, width - row.length)).fill("")]);
    return `<section><h3>${esc(name)}</h3><div class="spreadsheet-scroll"><table class="xlsx-grid"><tbody>${normalized.map((row, rowIndex) => {
      const tag = rowIndex === 0 ? "th" : "td";
      return `<tr>${row.map((value, columnIndex) => {
        const cellText = String(value ?? "");
        const attrs = editable
          ? ` data-xlsx-cell="1" data-sheet="${esc(name)}" data-row="${rowIndex}" data-col="${columnIndex}" data-original="${esc(cellText)}" contenteditable="true" spellcheck="false"`
          : "";
        return `<${tag}${attrs}>${esc(cellText)}</${tag}>`;
      }).join("")}</tr>`;
    }).join("")}</tbody></table></div>${clipped ? `<p class="sub preview-limit-note">目前顯示前 ${maxRows} 列 × ${maxCols} 欄；未顯示內容會保留。</p>` : ""}</section>`;
  });
  return `<div class="spreadsheet-preview xlsx-workbook-preview">${sheets.join("")}</div>`;
}

async function fetchXlsxWorkbook(url) {
  if (!window.XLSX?.read) throw new Error("Excel 預覽程式尚未載入，請重新整理頁面");
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(`Excel 讀取失敗（HTTP ${response.status}）`);
  return XLSX.read(await response.arrayBuffer(), { type: "array", cellStyles: true, cellFormula: true });
}

async function replaceXlsxAttachment(attachmentId, filename, bytes) {
  const response = await fetch(`/api/attachments/${attachmentId}/content`, {
    method: "PUT",
    headers: {
      "x-pin": pin(),
      "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "x-filename": encodeURIComponent(filename),
    },
    body: bytes,
  });
  if (response.status === 401) { showLogin(); throw new Error("PIN 錯誤"); }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}

function xlsxEditorSnapshot(body) {
  return JSON.stringify([...body.querySelectorAll("[data-xlsx-cell]")].map((cell) => [
    cell.dataset.sheet, cell.dataset.row, cell.dataset.col, cell.textContent.replace(/\u00a0/g, " "),
  ]));
}

async function renderXlsxEditor(entryId, attachment) {
  const body = $("folder-preview-body");
  const workbook = await fetchXlsxWorkbook(fileUrlForKey(attachment.key));
  body.innerHTML = `<div class="xlsx-editor-help">可直接修改儲存格；按右上角「儲存」回寫原始 Excel。公式請以 <code>=</code> 開頭。${renderXlsxWorkbook(workbook, { editable: true })}</div>`;
  const persist = async () => {
    const changed = [...body.querySelectorAll("[data-xlsx-cell]")].filter((cell) =>
      cell.textContent.replace(/\u00a0/g, " ") !== cell.dataset.original
    );
    if (!changed.length) return;
    for (const cellElement of changed) {
      const sheet = workbook.Sheets[cellElement.dataset.sheet];
      const address = XLSX.utils.encode_cell({ r: Number(cellElement.dataset.row), c: Number(cellElement.dataset.col) });
      const value = cellElement.textContent.replace(/\u00a0/g, " ");
      const cell = sheet[address] || {};
      delete cell.f;
      if (!value.trim()) { cell.v = ""; cell.t = "s"; }
      else if (/^=/.test(value.trim())) { cell.f = value.trim().slice(1); cell.v = 0; cell.t = "n"; }
      else if (cell.t === "n" && Number.isFinite(Number(value.trim()))) { cell.v = Number(value.trim()); cell.t = "n"; }
      else { cell.v = value; cell.t = "s"; }
      sheet[address] = cell;
      cellElement.dataset.original = value;
    }
    const bytes = XLSX.write(workbook, { bookType: "xlsx", type: "array", cellStyles: true });
    const result = await replaceXlsxAttachment(attachment.id, attachment.filename, bytes);
    attachment.key = result.key || attachment.key;
    attachment.size = result.size || bytes.byteLength;
    document.querySelectorAll(`.folder-file-row[data-att-id="${attachment.id}"]`).forEach((row) => { row.dataset.key = attachment.key; });
    showToast("Excel 已儲存");
  };
  inspectorTrack(() => xlsxEditorSnapshot(body), persist);
}

async function attachmentWithText(entryId, attachmentId, { extract = false } = {}) {
  const entry = await api(`/entries/${entryId}`);
  let attachment = (entry.attachments || []).find((item) => Number(item.id) === Number(attachmentId));
  if (!attachment) throw new Error("這份檔案已不存在");
  if (extract && !String(attachment.ocr_text || "").trim() && !attachment.ocr_at) {
    try {
      const result = await api(`/attachments/${attachmentId}/ocr`, { method: "POST", body: "{}" });
      attachment = { ...attachment, ocr_text: result.ocr_text || "", ocr_at: new Date().toISOString() };
    } catch (error) {
      attachment = { ...attachment, preview_error: error.message };
    }
  }
  return { entry, attachment };
}

async function renderPdfPreview(url, body, filename, ids = null) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`PDF 讀取失敗（HTTP ${response.status}）`);
  const pdfBytes = await response.arrayBuffer();
  const pdfBlobUrl = URL.createObjectURL(new Blob([pdfBytes], { type: "application/pdf" }));
  const fileControls = `<div class="pdf-file-controls" aria-label="PDF 檔案操作"><a class="btn small" data-pdf-download href="${pdfBlobUrl}" download="${esc(filename)}">⬇️ 下載</a><button class="btn small" type="button" data-pdf-print>🖨️ 列印</button></div>`;
  const drawingsBar = ids ? `<div class="pdf-drawings-bar"><button class="btn small" type="button" data-pdf-drawings>🖼 圖面轉高清圖片</button><span class="sub">把這份 PDF 的圖面頁轉成高解析度圖片，存進同一個資料夾（不下載到電腦、不耗 AI 額度）</span></div>` : "";
  if (!window.pdfjsLib?.getDocument) {
    body.innerHTML = `<div class="pdf-sidebar-preview"><div class="pdf-sidebar-toolbar">${fileControls}</div><p class="folder-preview-empty">PDF 預覽程式尚未載入，仍可下載或列印原始 PDF。</p></div>`;
    body.querySelector("[data-pdf-print]").onclick = () => printPdfBlobUrl(pdfBlobUrl);
    body._previewCleanup = () => {
      URL.revokeObjectURL(pdfBlobUrl);
      body._previewCleanup = null;
    };
    return;
  }
  if (!window.pdfjsLib.GlobalWorkerOptions.workerSrc) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js";
  }
  const pdf = await window.pdfjsLib.getDocument({ data: pdfBytes.slice(0) }).promise;
  body.innerHTML = `<div class="pdf-sidebar-preview">
    <div class="pdf-sidebar-toolbar">
      <div class="pdf-page-controls"><button class="btn small" type="button" data-page="-1">‹ 上一頁</button><span>第 <b data-page-label>1</b> / ${pdf.numPages} 頁</span><button class="btn small" type="button" data-page="1">下一頁 ›</button></div>
      <div class="pdf-zoom-controls" aria-label="PDF 顯示大小"><button class="btn small" type="button" data-zoom="out" title="縮小">−</button><span data-zoom-label>符合寬度</span><button class="btn small" type="button" data-zoom="in" title="放大">＋</button><button class="btn small" type="button" data-zoom="fit">符合寬度</button></div>
      ${fileControls}
    </div>
    ${drawingsBar}
    <div class="pdf-sidebar-canvas-wrap"><canvas aria-label="${esc(filename)} PDF 預覽"></canvas></div>
  </div>`;
  const canvas = body.querySelector("canvas");
  const canvasWrap = body.querySelector(".pdf-sidebar-canvas-wrap");
  const pageLabel = body.querySelector("[data-page-label]");
  const zoomLabel = body.querySelector("[data-zoom-label]");
  const pageButtons = [...body.querySelectorAll("[data-page]")];
  const zoomButtons = [...body.querySelectorAll("[data-zoom]")];
  body.querySelector("[data-pdf-print]").onclick = () => printPdfBlobUrl(pdfBlobUrl);
  let pageNo = 1;
  let zoomMode = "fit";
  let zoomScale = 1;
  let rendering = false;
  let rerenderPending = false;
  let lastFitWidth = 0;
  const render = async () => {
    if (rendering) { rerenderPending = true; return; }
    rendering = true;
    pageButtons.forEach((button) => { button.disabled = true; });
    zoomButtons.forEach((button) => { button.disabled = true; });
    try {
      const page = await pdf.getPage(pageNo);
      const base = page.getViewport({ scale: 1 });
      const available = Math.max(260, canvasWrap.clientWidth - 24);
      lastFitWidth = available;
      const fitScale = available / base.width;
      const scale = zoomMode === "fit" ? fitScale : zoomScale;
      const viewport = page.getViewport({ scale });
      const outputScale = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.ceil(viewport.width * outputScale);
      canvas.height = Math.ceil(viewport.height * outputScale);
      canvas.style.width = `${Math.ceil(viewport.width)}px`;
      canvas.style.height = `${Math.ceil(viewport.height)}px`;
      await page.render({
        canvasContext: canvas.getContext("2d"), viewport,
        transform: outputScale === 1 ? null : [outputScale, 0, 0, outputScale, 0, 0],
      }).promise;
      pageLabel.textContent = String(pageNo);
      zoomLabel.textContent = zoomMode === "fit" ? "符合寬度" : `${Math.round(scale * 100)}%`;
    } finally {
      rendering = false;
      pageButtons[0].disabled = pageNo <= 1;
      pageButtons[1].disabled = pageNo >= pdf.numPages;
      zoomButtons.forEach((button) => { button.disabled = false; });
      if (rerenderPending) { rerenderPending = false; window.requestAnimationFrame(render); }
    }
  };
  pageButtons.forEach((button) => {
    button.onclick = async () => {
      const next = pageNo + Number(button.dataset.page || 0);
      if (next < 1 || next > pdf.numPages || rendering) return;
      pageNo = next;
      await render();
    };
  });
  zoomButtons.forEach((button) => {
    button.onclick = async () => {
      const action = button.dataset.zoom;
      if (action === "fit") zoomMode = "fit";
      else {
        if (zoomMode === "fit") {
          const page = await pdf.getPage(pageNo);
          const base = page.getViewport({ scale: 1 });
          zoomScale = Math.max(0.5, Math.min(3, lastFitWidth / base.width));
        }
        zoomMode = "manual";
        zoomScale = Math.max(0.5, Math.min(3, zoomScale + (action === "in" ? 0.25 : -0.25)));
      }
      await render();
    };
  });
  const resizeObserver = new ResizeObserver(() => {
    if (zoomMode !== "fit") return;
    const available = Math.max(260, canvasWrap.clientWidth - 24);
    if (Math.abs(available - lastFitWidth) > 4) render();
  });
  resizeObserver.observe(canvasWrap);
  body._previewCleanup = () => {
    resizeObserver.disconnect();
    if (typeof pdf.destroy === "function") pdf.destroy();
    URL.revokeObjectURL(pdfBlobUrl);
    body._previewCleanup = null;
  };
  await render();
}

function printPdfBlobUrl(blobUrl, { revokeAfter = false } = {}) {
  const frame = document.createElement("iframe");
  frame.title = "PDF 列印";
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none";
  const cleanup = () => {
    frame.remove();
    if (revokeAfter) URL.revokeObjectURL(blobUrl);
  };
  frame.onload = () => {
    window.setTimeout(() => {
      try {
        frame.contentWindow.focus();
        frame.contentWindow.print();
        window.setTimeout(cleanup, 60000);
      } catch {
        cleanup();
        showToast("瀏覽器無法直接開啟列印，請先下載 PDF 再列印");
      }
    }, 250);
  };
  frame.src = blobUrl;
  document.body.append(frame);
}

async function printPdfFromUrl(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`PDF 讀取失敗（HTTP ${response.status}）`);
  const blobUrl = URL.createObjectURL(new Blob([await response.arrayBuffer()], { type: "application/pdf" }));
  printPdfBlobUrl(blobUrl, { revokeAfter: true });
}

function safeHtmlPreviewDocument(source) {
  const parsed = new DOMParser().parseFromString(String(source || ""), "text/html");
  const styles = [...parsed.querySelectorAll("style")]
    .map((node) => String(node.textContent || "")
      .replace(/@import[\s\S]*?;/gi, "")
      .replace(/url\([^)]*\)/gi, "none")
      .replace(/expression\([^)]*\)/gi, ""))
    .join("\n");
  parsed.querySelectorAll("script,iframe,frame,frameset,object,embed,form,input,button,textarea,select,link,meta,base,style,foreignObject")
    .forEach((node) => node.remove());
  parsed.querySelectorAll("*").forEach((element) => {
    [...element.attributes].forEach((attribute) => {
      const name = attribute.name.toLowerCase();
      const value = String(attribute.value || "").trim();
      if (name.startsWith("on") || ["srcset", "action", "formaction", "poster", "ping"].includes(name)) {
        element.removeAttribute(attribute.name);
      } else if (["href", "xlink:href"].includes(name)) {
        element.removeAttribute(attribute.name);
      } else if (name === "src" && !/^data:image\//i.test(value)) {
        element.removeAttribute(attribute.name);
      } else if (name === "style") {
        element.setAttribute("style", value
          .replace(/url\([^)]*\)/gi, "none")
          .replace(/expression\([^)]*\)/gi, "")
          .replace(/behavior\s*:/gi, "blocked:"));
      }
    });
  });
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:"><style>html{color:#1b1d1c;background:#fff;font:14px/1.6 system-ui,sans-serif}body{margin:0;padding:18px;overflow-wrap:anywhere}img{max-width:100%;height:auto}table{max-width:100%;border-collapse:collapse}th,td{padding:6px;border:1px solid #ddd}${styles}</style></head><body>${parsed.body.innerHTML}</body></html>`;
}

async function renderHtmlPreview(url, body, filename) {
  const { text, truncated } = await fetchTextPreview(url, 500000);
  body.innerHTML = `<div class="html-safe-preview"><p class="preview-safety-note">安全預覽：已停用腳本、表單與外部資源。${truncated ? " 僅顯示前 500,000 字。" : ""}</p></div>`;
  const frame = document.createElement("iframe");
  frame.className = "folder-preview-frame html-safe-frame";
  frame.setAttribute("sandbox", "");
  frame.title = `${filename} HTML 安全預覽`;
  frame.srcdoc = safeHtmlPreviewDocument(text);
  body.querySelector(".html-safe-preview").append(frame);
}

async function showFilePreview({ entryId, attachmentId, filename, key, mime, kind }) {
  if (!PREVIEW_ENABLED || !matchMedia("(min-width: 1000px)").matches) return;
  return openInspector({ type: "attachment", id: Number(attachmentId), entryId: Number(entryId), title: filename }, "preview");
}

// PDF 預覽工具列上的「🖼 圖面轉高清」：把圖面頁轉成大圖，存進同一筆紀錄、同一個資料夾
function bindPdfDrawingsButton(body, { entryId, attachmentId, key }) {
  const btn = body.querySelector("[data-pdf-drawings]");
  if (!btn) return;
  btn.onclick = async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    const label = btn.textContent;
    try {
      const r = await renderPdfDrawings(entryId, { id: attachmentId, key }, { onProgress: (text) => { btn.textContent = text; } });
      showToast(r.made ? `已存入 ${r.made} 張高清圖面（共 ${r.pages} 頁）` : "這份 PDF 的圖面已經都轉過了");
    } catch (err) {
      alert(`圖面轉高清圖片失敗：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  };
}

async function renderFilePreview({ entryId, attachmentId, filename, key, mime, kind }) {
  const pane = $("folder-preview");
  const body = $("folder-preview-body");
  const title = $("folder-preview-title");
  if (!pane || !body || !title) return;
  document.querySelectorAll(".preview-selected").forEach((row) => row.classList.remove("preview-selected"));
  document.querySelector(`.folder-file-row[data-att-id="${attachmentId}"]`)?.classList.add("preview-selected");
  pane.dataset.attachmentId = String(attachmentId);
  pane.dataset.entryId = String(entryId);
  setFolderPreviewTitle(filename);
  clearFolderPreviewEditorToolbar();
  setFilePreviewMode("preview", {
    onPreview: null,
    onContent: () => showFileEditor(entryId, attachmentId)
      .catch((error) => showToast("開啟檔案內容失敗：" + error.message)),
  });
  if (typeof body._previewCleanup === "function") body._previewCleanup();
  body.innerHTML = `<p class="folder-preview-empty">載入預覽中…</p>`;
  const url = fileUrlForKey(key);
  const ext = String(filename).split(".").pop().toLowerCase();
  const image = kind === "photo" || /^image\//i.test(mime) || ["jpg", "jpeg", "png", "gif", "webp", "svg", "bmp", "avif"].includes(ext);
  const audio = kind === "audio" || /^audio\//i.test(mime) || ["mp3", "m4a", "wav", "ogg", "aac", "flac", "opus"].includes(ext);
  const video = kind === "video" || /^video\//i.test(mime) || ["mp4", "webm", "mov", "m4v"].includes(ext);
  const pdf = mime === "application/pdf" || ext === "pdf";
  const html = /^text\/html/i.test(mime) || ["html", "htm"].includes(ext);
  const plain = /^text\//i.test(mime) || ["txt", "md", "csv", "json", "xml", "yaml", "yml", "ini", "cfg", "log", "sql", "js", "ts", "css", "py", "sh"].includes(ext);
  const modernOffice = ["docx", "xlsx"].includes(ext);
  if (image) body.innerHTML = `<img class="folder-preview-image" src="${url}" alt="${esc(filename)}" />`;
  else if (audio) body.innerHTML = `<audio class="folder-preview-media" controls preload="metadata" src="${url}"></audio>`;
  else if (video) body.innerHTML = `<video class="folder-preview-media" controls preload="metadata" src="${url}"></video>`;
  else if (pdf) {
    await renderPdfPreview(url, body, filename, { entryId, attachmentId, key });
    bindPdfDrawingsButton(body, { entryId, attachmentId, key });
  }
  else if (ext === "pptx" || /presentationml\.presentation/i.test(mime)) {
    const { renderPptxPreview } = await import("./pptx-preview.js?v=182");
    await renderPptxPreview(url, body, filename);
  }
  else if (ext === "docx" || /wordprocessingml\.document/i.test(mime)) {
    const { renderDocxPreview } = await import("./docx-preview.js?v=224");
    await renderDocxPreview(url, body, filename);
  }
  else if (html) await renderHtmlPreview(url, body, filename);
  else if (ext === "csv") {
    const { text, truncated } = await fetchTextPreview(url, 200000);
    body.innerHTML = renderDelimitedTable(text) || `<pre class="folder-preview-text">${esc(text)}</pre>`;
    if (truncated) body.insertAdjacentHTML("beforeend", '<p class="sub preview-limit-note">預覽只顯示前 200,000 字。</p>');
  } else if (plain) {
    const { text, truncated } = await fetchTextPreview(url, 200000);
    body.innerHTML = `<pre class="folder-preview-text">${esc(text)}${truncated ? "\n\n［預覽只顯示前 200,000 字］" : ""}</pre>`;
  } else if (ext === "xlsx") {
    const workbook = await fetchXlsxWorkbook(url);
    body.innerHTML = renderXlsxWorkbook(workbook);
  } else if (modernOffice) {
    const loaded = await attachmentWithText(entryId, attachmentId, { extract: true });
    const extracted = String(loaded.attachment.ocr_text || "").trim();
    if (ext === "xlsx") {
      body.innerHTML = renderDelimitedTable(extracted, { spreadsheet: true }) ||
        `<p class="folder-preview-empty">${esc(loaded.attachment.preview_error || "這份 Excel 沒有可顯示的儲存格內容。")}</p>`;
    } else {
      body.innerHTML = extracted
        ? `<pre class="folder-preview-text office-text-preview">${esc(extracted.slice(0, 200000))}</pre>`
        : `<p class="folder-preview-empty">${esc(loaded.attachment.preview_error || `這份 ${ext === "docx" ? "Word" : "PowerPoint"} 沒有可顯示的文字內容。`)}</p>`;
    }
  } else if (["doc", "xls", "ppt"].includes(ext)) {
    body.innerHTML = `<div class="folder-preview-empty"><strong>舊版 Office 格式無法可靠預覽</strong><p>請用 Office 另存為 .${ext}x 後重新上傳；原檔仍可下載。</p></div>`;
  } else if (["odt", "ods", "odp", "rtf"].includes(ext)) {
    body.innerHTML = `<div class="folder-preview-empty"><strong>此 OpenDocument／RTF 目前只提供原檔</strong><p>可另存為 docx、xlsx 或 pptx，以取得右欄文字或表格預覽。</p></div>`;
  } else body.innerHTML = `<p class="folder-preview-empty">此格式目前無法在側欄預覽，可開啟原檔。</p>`;
  $("folder-preview-open").hidden = false;
  $("folder-preview-save").hidden = true;
  $("folder-preview-open").href = url;
  $("folder-preview-open").removeAttribute("download");
  $("folder-preview-open").textContent = "開啟原檔";
  $("folder-preview-open").onclick = null;
  $("folder-preview-edit").hidden = true;
  $("folder-preview-edit").onclick = null;
  $("folder-preview-manage").hidden = true;
  $("folder-preview-manage").disabled = true;
  $("folder-preview-manage").onclick = null;
}

async function showFileEditor(entryId, attachmentId) {
  if (!PREVIEW_ENABLED || !matchMedia("(min-width: 1000px)").matches) return openFileDetail(entryId, attachmentId);
  return inspectSingleItem({ type: "attachment", id: Number(attachmentId), entryId: Number(entryId) }, "info");
}

async function renderFileEditor(entryId, attachmentId) {
  const body = $("folder-preview-body");
  const title = $("folder-preview-title");
  const { entry, attachment } = await attachmentWithText(entryId, attachmentId);
  const sourceAttachments = (entry.attachments || []).filter((item) => !item.source_pdf_id);
  const deepPages = (entry.attachments || [])
    .filter((item) => Number(item.source_pdf_id) === Number(attachmentId))
    .sort((left, right) => Number(left.page_no || 0) - Number(right.page_no || 0));
  const deepText = deepPages.map((item) => String(item.ocr_text || "").trim()).filter(Boolean).join("\n\n");
  const initialIndexText = String(attachment.ocr_text || "").trim() || deepText;
  const legacyNote = sourceAttachments.length === 1 ? String(entry.body || "").trim() : "";
  const note = String(attachment.note || "").trim() || legacyNote;
  const canExtract = TRANSCRIBE_ENABLED && (attachment.kind === "photo" || isPdfAtt(attachment) || isNativeDocAtt(attachment));
  const extractStatus = initialIndexText
    ? `已擷取 ${initialIndexText.length.toLocaleString()} 字${!attachment.ocr_text && deepText ? "（逐頁結果）" : ""}`
    : attachment.ocr_at === "skipped" ? "已設定略過"
      : attachment.ocr_at ? "已擷取，但未找到文字" : "尚未擷取";
  setFolderPreviewTitle(`編輯｜${attachment.filename}`);
  clearFolderPreviewEditorToolbar();
  setFilePreviewMode("content", {
    onPreview: () => showFilePreview({
      entryId,
      attachmentId,
      filename: attachment.filename,
      key: attachment.key,
      mime: attachment.mime || "",
      kind: attachment.kind || "",
    }).catch((error) => showToast("開啟預覽失敗：" + error.message)),
    onContent: null,
  });
  body.innerHTML = `<form class="preview-editor" id="file-preview-editor">
    <label for="preview-file-name">檔案名稱</label>
    <input id="preview-file-name" maxlength="240" value="${esc(attachment.filename || "")}" />
    <label for="preview-file-note">附屬記事</label>
    <textarea id="preview-file-note" placeholder="這份檔案的摘要、用途或待辦">${esc(note)}</textarea>
    <label for="preview-file-category">醫療器材分類</label>
    <select id="preview-file-category"><option value="">讀取分類中…</option></select>
    <section class="preview-processing-panel">
      <div class="preview-processing-head"><div><strong>擷取／索引文字</strong><p class="sub" id="preview-file-ocr-status">${esc(extractStatus)}</p></div>
        <div class="preview-processing-actions">
          ${canExtract ? `<button class="btn small" id="preview-file-ocr" type="button">${initialIndexText ? "重新擷取" : "擷取文字"}</button>` : ""}
          ${isPdfAtt(attachment) && TRANSCRIBE_ENABLED ? '<button class="btn small" id="preview-file-deep" type="button">逐頁深度擷取</button>' : ""}
          <button class="btn small" id="preview-file-copy" type="button">複製文字</button>
        </div>
      </div>
      <p class="sub">供搜尋與 AI 使用；可直接修正，不會改動原始檔案。</p>
      <textarea id="preview-file-index" class="preview-index-text" placeholder="尚無文字。可按「擷取文字」，或自行貼上摘要與關鍵字。">${esc(initialIndexText)}</textarea>
    </section>
    <section class="preview-management-panel">
      <strong>檔案管理</strong>
      <div class="preview-management-actions">
        <button class="btn small" id="preview-file-normalize" type="button">整理中文檔名</button>
        <button class="btn small" id="preview-file-move" type="button">移動</button>
        <button class="btn small" id="preview-file-share" type="button">唯讀分享</button>
        ${isPdfAtt(attachment) ? '<button class="btn small" id="preview-file-doodle" type="button">PDF 塗鴉</button>' : ""}
        <button class="btn small danger" id="preview-file-delete" type="button">刪除檔案</button>
      </div>
    </section>
  </form>`;
  const categorySelect = $("preview-file-category");
  try {
    const category = await api(`/attachments/${attachmentId}/category`);
    categorySelect.innerHTML = `<option value="">未分類</option>${(category.categories || []).map((name) =>
      `<option value="${esc(name)}" ${name === category.category ? "selected" : ""}>${esc(name)}</option>`).join("")}`;
  } catch (error) {
    categorySelect.innerHTML = `<option value="">分類讀取失敗</option>`;
    categorySelect.disabled = true;
  }
  const restoreSavedFile = () => showFileEditor(entryId, attachmentId)
    .catch((error) => showToast("還原失敗：" + error.message));
  $("folder-preview-open").hidden = false;
  $("folder-preview-open").href = fileUrlForKey(attachment.key);
  $("folder-preview-open").textContent = "開啟原檔";
  $("folder-preview-open").removeAttribute("download");
  $("folder-preview-edit").hidden = false;
  $("folder-preview-edit").textContent = "還原";
  $("folder-preview-edit").onclick = restoreSavedFile;
  $("folder-preview-save").hidden = false;
  $("folder-preview-save").onclick = () => $("file-preview-editor").requestSubmit();
  $("folder-preview-manage").disabled = true;
  $("folder-preview-manage").hidden = true;
  $("folder-preview-manage").onclick = null;
  $("preview-file-copy").onclick = async () => {
    const text = $("preview-file-index").value;
    if (!text.trim()) return showToast("目前沒有可複製的文字");
    try { await navigator.clipboard.writeText(text); showToast("索引文字已複製"); }
    catch { showToast("瀏覽器無法自動複製，請在文字框內全選複製"); }
  };
  if ($("preview-file-ocr")) $("preview-file-ocr").onclick = async () => {
    const button = $("preview-file-ocr");
    if (initialIndexText && !confirm("重新擷取會覆蓋目前文字框的內容，確定繼續？")) return;
    button.disabled = true;
    button.textContent = "擷取中…";
    $("preview-file-ocr-status").textContent = "AI 正在擷取文字，請稍候…";
    try {
      const result = await api(`/attachments/${attachmentId}/ocr`, { method: "POST", body: "{}" });
      const text = String(result.ocr_text || "").trim();
      $("preview-file-index").value = text;
      $("preview-file-ocr-status").textContent = text ? `已擷取 ${text.length.toLocaleString()} 字` : "已擷取，但未找到文字";
      button.textContent = "重新擷取";
      showToast(text ? "文字擷取完成，可修正後儲存" : "擷取完成，但未找到文字");
    } catch (error) {
      $("preview-file-ocr-status").textContent = `擷取失敗：${error.message}`;
      button.textContent = initialIndexText ? "重新擷取" : "擷取文字";
      showToast("擷取失敗：" + error.message);
    } finally { button.disabled = false; }
  };
  if ($("preview-file-deep")) $("preview-file-deep").onclick = () => {
    deepProcessPdf(entryId, attachment, $("preview-file-deep"), deepPages,
      () => showFileEditor(entryId, attachmentId));
  };
  $("preview-file-normalize").onclick = async () => {
    const button = $("preview-file-normalize");
    button.disabled = true;
    button.textContent = "整理中…";
    try {
      const result = await api(`/attachments/${attachmentId}/normalize-name`, { method: "POST", body: "{}" });
      showToast(result.renamed ? "已更新中文檔名" : result.incomplete_year ? "尚未確認年份，請先擷取文字" : "檔名已是目前可確認的格式");
      await refreshFolderView();
      await showFileEditor(entryId, attachmentId);
    } catch (error) {
      showToast("整理檔名失敗：" + error.message);
      button.disabled = false;
      button.textContent = "整理中文檔名";
    }
  };
  $("preview-file-move").onclick = async () => {
    const picked = await openFolderPicker({
      title: "移動檔案",
      desc: `把「${attachment.filename}」移到哪個資料夾？`,
      currentId: entry.folder_id || null,
      allowInbox: false,
    });
    if (!picked?.id) return;
    try {
      const result = await api(`/attachments/${attachmentId}/move`, { method: "POST", body: JSON.stringify({ folder_id: picked.id }) });
      showToast(result.moved ? `已移到「${FOLDERS.find((folder) => folder.id === picked.id)?.name || "資料夾"}」` : "已經在這個資料夾了");
      await refreshFolderView();
      clearFilePreview("檔案已移動，請從左側資料夾重新選取。");
    } catch (error) { showToast("移動失敗：" + error.message); }
  };
  $("preview-file-share").onclick = () => createReadOnlyShare(entryId, attachmentId)
    .catch((error) => showToast("分享失敗：" + error.message));
  if ($("preview-file-doodle")) $("preview-file-doodle").onclick = () => {
    if (typeof window.fieldlogOpenPdfEditor !== "function") return showToast("PDF 塗鴉程式還在載入，請稍後再試");
    window.fieldlogOpenPdfEditor(entryId, attachment).catch((error) => showToast("開啟塗鴉失敗：" + error.message));
  };
  $("preview-file-delete").onclick = async () => {
    if (!confirm(`確定刪除「${attachment.filename}」？只會刪除這一份檔案。`)) return;
    try {
      await api(`/attachments/${attachmentId}`, { method: "DELETE" });
      showToast("檔案已刪除");
      await refreshFolderView();
      clearFilePreview("檔案已刪除。");
    } catch (error) { showToast("刪除失敗：" + error.message); }
  };
  $("file-preview-editor").onsubmit = async (event) => {
    event.preventDefault();
    const save = $("folder-preview-save");
    const nextFilename = $("preview-file-name").value.trim();
    if (!nextFilename) return showToast("檔案名稱不可空白");
    save.disabled = true;
    save.textContent = "儲存中…";
    try {
      if (nextFilename !== attachment.filename) await api(`/attachments/${attachmentId}`, { method: "PUT", body: JSON.stringify({ filename: nextFilename }) });
      const nextNote = $("preview-file-note").value.trim();
      if (nextNote !== note) await api(`/attachments/${attachmentId}/note`, { method: "PUT", body: JSON.stringify({ note: nextNote }) });
      if (!categorySelect.disabled) await api(`/attachments/${attachmentId}/category`, { method: "PUT", body: JSON.stringify({ category: categorySelect.value }) });
      const index = $("preview-file-index");
      if (index.value.trim() !== initialIndexText) {
        await api(`/attachments/${attachmentId}`, { method: "PUT", body: JSON.stringify({ ocr_text: index.value.trim() }) });
      }
      showToast("檔案資料已儲存");
      await refreshFolderView();
      await showFileEditor(entryId, attachmentId);
    } catch (error) {
      showToast("儲存失敗：" + error.message);
      save.disabled = false;
      save.textContent = "儲存";
    }
  };
}

async function fetchTextPreview(url, maxChars) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (!response.body?.getReader) {
    const text = await response.text();
    return { text: text.slice(0, maxChars), truncated: text.length > maxChars };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let truncated = false;
  try {
    while (text.length <= maxChars) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.length > maxChars) { truncated = true; break; }
    }
    text += decoder.decode();
  } finally {
    if (truncated) await reader.cancel();
  }
  return { text: text.slice(0, maxChars), truncated };
}

const PREVIEW_WIDTH_KEY = "fieldlog_preview_width";
const PREVIEW_WIDTH_MODE_KEY = "fieldlog_preview_width_mode";
const PREVIEW_WIDTH_MIN = 280;
// 內容區原本硬保留 480px，右欄拉寬到一半就會卡住；280px 仍足夠顯示檔名，
// 同時允許分隔線繼續往左拖，把大部分空間交給預覽／編輯。
const PREVIEW_MAIN_MIN = 280;

let readerScrollPosition = null;

function setReaderFullscreen(enabled) {
  const isFullscreen = !!enabled;
  const wasFullscreen = document.body.classList.contains("reader-fullscreen");
  if (isFullscreen && !wasFullscreen) readerScrollPosition = { x: window.scrollX, y: window.scrollY };
  document.body.classList.toggle("reader-fullscreen", isFullscreen);
  if (!isFullscreen && wasFullscreen && readerScrollPosition) {
    window.scrollTo(readerScrollPosition.x, readerScrollPosition.y);
    readerScrollPosition = null;
  }
  const button = $("folder-preview-expand");
  if (!button) return;
  button.textContent = isFullscreen ? "退出放大" : "⛶";
  button.title = isFullscreen ? "退出放大（Esc）" : "最寬模式";
  button.setAttribute("aria-label", isFullscreen ? "退出放大，恢復原本頁面" : "切換右欄最寬模式");
  button.setAttribute("aria-pressed", isFullscreen ? "true" : "false");
}

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.defaultPrevented || !document.body.classList.contains("reader-fullscreen")) return;
  setReaderFullscreen(false);
});

function syncPreviewLayout() {
  const workspace = document.querySelector(".folder-workspace");
  const button = $("btn-toggle-preview");
  if (!workspace || !button) return;
  PREVIEW_ENABLED = true;
  workspace.classList.remove("preview-off");
  button.classList.toggle("active", PREVIEW_ENABLED);
  button.textContent = PREVIEW_ENABLED ? "▣ 預覽：開" : "□ 預覽：關";
  button.setAttribute("aria-pressed", PREVIEW_ENABLED ? "true" : "false");
}

function clampPreviewWidth(width) {
  const workspace = document.querySelector(".folder-workspace");
  const available = workspace?.getBoundingClientRect().width || window.innerWidth;
  const max = Math.max(PREVIEW_WIDTH_MIN, available - PREVIEW_MAIN_MIN - 8);
  return Math.min(max, Math.max(PREVIEW_WIDTH_MIN, width));
}

function setPreviewWidth(width, persist = false) {
  const clamped = clampPreviewWidth(width);
  document.documentElement.style.setProperty("--preview-width", `${clamped}px`);
  if (persist) localStorage.setItem(PREVIEW_WIDTH_KEY, String(Math.round(clamped)));
}

function setPreviewWidthMode(mode, persist = false) {
  const select = $("folder-preview-width");
  const normalized = ["40", "60", "80"].includes(String(mode)) ? String(mode) : "custom";
  if (select) select.value = normalized;
  if (persist) localStorage.setItem(PREVIEW_WIDTH_MODE_KEY, normalized);
}

function applyPreviewWidthMode(mode, persist = false) {
  const normalized = ["40", "60", "80"].includes(String(mode)) ? String(mode) : "custom";
  setPreviewWidthMode(normalized, persist);
  if (normalized === "custom") return;
  if (document.body.classList.contains("reader-fullscreen")) setReaderFullscreen(false);
  const workspace = document.querySelector(".folder-workspace");
  const available = workspace?.getBoundingClientRect().width || window.innerWidth;
  setPreviewWidth(available * (Number(normalized) / 100), persist);
}

function initPreviewLayout() {
  const handle = $("folder-preview-resize");
  const button = $("btn-toggle-preview");
  const widthSelect = $("folder-preview-width");
  if (!handle || !button || !widthSelect) return;
  const expand = $("folder-preview-expand");
  const close = $("folder-preview-close");
  if (expand) expand.onclick = () => setReaderFullscreen(!document.body.classList.contains("reader-fullscreen"));
  if (close) close.onclick = () => inspectorNavigate(() => { clearFileSelection(false); clearFilePreview(); });
  localStorage.setItem("fieldlog_preview_enabled", "1");
  button.hidden = true;
  const savedMode = localStorage.getItem(PREVIEW_WIDTH_MODE_KEY) || "custom";
  const saved = Number(localStorage.getItem(PREVIEW_WIDTH_KEY));
  if (["40", "60", "80"].includes(savedMode)) applyPreviewWidthMode(savedMode);
  else {
    setPreviewWidthMode("custom");
    if (saved) setPreviewWidth(saved);
  }
  syncPreviewLayout();
  button.onclick = null;
  widthSelect.onchange = () => applyPreviewWidthMode(widthSelect.value, true);
  handle.addEventListener("pointerdown", (event) => {
    if (!PREVIEW_ENABLED) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    handle.classList.add("dragging");
    document.body.classList.add("preview-resizing");
    const workspace = document.querySelector(".folder-workspace");
    const onMove = (moveEvent) => setPreviewWidth(workspace.getBoundingClientRect().right - moveEvent.clientX);
    const onUp = () => {
      handle.classList.remove("dragging");
      document.body.classList.remove("preview-resizing");
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      const current = parseInt(getComputedStyle(document.documentElement).getPropertyValue("--preview-width"), 10);
      if (current) {
        setPreviewWidthMode("custom", true);
        setPreviewWidth(current, true);
      }
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  });
  handle.addEventListener("keydown", (event) => {
    if (!PREVIEW_ENABLED || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    const current = parseInt(getComputedStyle(document.documentElement).getPropertyValue("--preview-width"), 10) || 400;
    setPreviewWidthMode("custom", true);
    setPreviewWidth(current + (event.key === "ArrowLeft" ? 16 : -16), true);
  });
  window.addEventListener("resize", () => {
    const mode = localStorage.getItem(PREVIEW_WIDTH_MODE_KEY) || "custom";
    if (["40", "60", "80"].includes(mode)) return applyPreviewWidthMode(mode);
    const current = parseInt(getComputedStyle(document.documentElement).getPropertyValue("--preview-width"), 10) || 400;
    setPreviewWidth(current);
  });
}

function hasAttachmentDrag(event) {
  return Array.from(event.dataTransfer?.types || []).includes("application/x-fieldlog-attachment");
}

function hasEntryDrag(event) {
  return Array.from(event.dataTransfer?.types || []).includes("application/x-fieldlog-entry");
}

function hasFolderDrag(event) {
  return Array.from(event.dataTransfer?.types || []).includes("application/x-fieldlog-folder");
}

/**
 * 子資料夾卡片當放置目標：把檔案或已分類記事拖進去就搬過去。
 *
 * entry 266：這裡原本只接檔案（application/x-fieldlog-attachment），記事
 * （筆記／多檔案記事）拖上來完全沒反應——根本原因是「子資料夾建立時間比
 * 記事晚」：記事還在待分類或上層資料夾時拖到首頁清單能移動，但一旦子資料夾
 * 是後來才在這個資料夾內頁建的，使用者只能在這裡看到它，這裡卻沒接
 * application/x-fieldlog-entry，於是卡住、只能請人手動搬。跟檔案共用同一張
 * 卡片當落點，兩種 payload 分開判斷、分開處理。
 */
function bindFolderDropTargets() {
  document.querySelectorAll(".child-folder-card[data-id]").forEach((card) => {
    card.ondragover = (event) => {
      if (!hasAttachmentDrag(event) && !hasEntryDrag(event) && !hasFolderDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      card.classList.add(hasFolderDrag(event) ? "folder-merge-target" : "file-drop-target");
    };
    card.ondragleave = () => card.classList.remove("file-drop-target", "folder-merge-target");
    card.ondrop = async (event) => {
      if (!hasAttachmentDrag(event) && !hasEntryDrag(event) && !hasFolderDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      card.classList.remove("file-drop-target", "folder-merge-target");
      const targetId = Number(card.dataset.id || 0);
      const targetName = card.querySelector("strong")?.textContent?.trim() || "子資料夾";
      if (!targetId) return;
      if (hasFolderDrag(event)) {
        const sourceId = Number(event.dataTransfer.getData("application/x-fieldlog-folder"));
        if (sourceId && sourceId !== targetId) await mergeFolderDirect(sourceId, targetId);
        return;
      }
      if (hasEntryDrag(event)) {
        const entryId = Number(event.dataTransfer.getData("application/x-fieldlog-entry"));
        const prevFolder = event.dataTransfer.getData("application/x-fieldlog-entry-folder");
        if (!entryId) return;
        await moveInboxEntry(entryId, targetId, prevFolder ? Number(prevFolder) : null);
        return;
      }
      let payload;
      try {
        payload = JSON.parse(event.dataTransfer.getData("application/x-fieldlog-attachment"));
      } catch {
        showToast("無法讀取拖曳的檔案");
        return;
      }
      if (!payload?.attachmentId) return;
      if (!confirm(`將「${payload.filename}」移入「${targetName}」？`)) return;
      try {
        await api(`/attachments/${payload.attachmentId}/move`, {
          method: "POST",
          body: JSON.stringify({ folder_id: targetId }),
        });
        showToast(`已移入「${targetName}」`);
        await refreshFolderView();
      } catch (error) {
        showToast("移動失敗：" + error.message);
      }
    };
  });
}

function setInnerFolderView(view) {
  INNER_FOLDER_VIEW = view === "details" ? "details" : "list";
  localStorage.setItem("fieldlog_inner_folder_view", INNER_FOLDER_VIEW);
  if (CURRENT_FOLDER) openFolder(CURRENT_FOLDER.id);
}

async function loadTrash() {
  const data = await api("/trash");
  const items = data.items || [];
  $("desktop-trash-count").textContent = items.length ? String(items.length) : "";
  $("trash-list").innerHTML = items.length ? items.map((item) => {
    const counts = [item.folder_count ? `${item.folder_count} 個資料夾` : "", item.entry_count ? `${item.entry_count} 筆紀錄` : "", item.attachment_count ? `${item.attachment_count} 個附件` : ""].filter(Boolean).join("｜");
    return `<div class="trash-row" data-id="${item.id}" data-type="${item.item_type}">
      <span class="trash-row-icon">${item.item_type === "folder" ? "📁" : "📦"}</span>
      <span class="trash-row-main"><strong>${esc(item.title || "（未命名）")}</strong><small>${counts || "空資料包"}｜刪除於 ${esc(localDate(item.deleted_at))}</small></span>
      <button class="btn small trash-restore" type="button">還原</button>
    </div>`;
  }).join("") : `<p class="sub">垃圾桶是空的。</p>`;
  $("trash-list").querySelectorAll(".trash-row").forEach((row) => {
    row.querySelector(".trash-restore").onclick = async () => {
      try {
        await api(`/trash/${row.dataset.id}/restore`, { method: "POST", body: "{}" });
        showToast("已還原"); await Promise.all([loadTrash(), loadFolders(), loadRecent()]);
      } catch (error) {
        if (!error.message.includes("請選擇新的還原位置")) { showToast("還原失敗：" + error.message); return; }
        const picked = await openFolderPicker({
          title: "選擇還原位置",
          desc: "原本的上層已不存在，請選一個新的位置。",
          allowInbox: true,
          rootLabel: row.dataset.type === "folder" ? "最上層" : "待分類",
        });
        if (!picked) return;
        const destination = row.dataset.type === "folder"
          ? { parent_folder_id: picked.id }
          : { folder_id: picked.id };
        try {
          await api(`/trash/${row.dataset.id}/restore`, { method: "POST", body: JSON.stringify(destination) });
          showToast("已還原到新位置"); await Promise.all([loadTrash(), loadFolders(), loadRecent()]);
        } catch (retryError) { showToast("還原失敗：" + retryError.message); }
      }
    };
  });
}

async function openTrash() {
  return withViewLoading("正在載入垃圾桶…", async () => {
  $("desktop-pending")?.classList.remove("active");
  $("desktop-trash")?.classList.add("active");
  $("trash-overlay").classList.add("open");
  await loadTrash().catch((error) => { $("trash-list").innerHTML = `<p class="sub">載入失敗：${esc(error.message)}</p>`; });
  });
}

async function openPendingFromDesktop() {
  if (!await inspectorPrepareNavigation()) return;
  return withViewLoading("正在載入待分類…", async () => {
    await Promise.all([loadFolders(), loadRecent()]);
    $("desktop-pending")?.classList.add("active");
    $("desktop-trash")?.classList.remove("active");
    CURRENT_FOLDER = null;
    setLocationState();
    renderDesktopFolderTree();
    $("view-folder").style.display = "none";
    $("view-home").style.display = "block";
    $("inbox-panel").scrollIntoView({ behavior: "smooth", block: "start" });
  });
}

async function backHome(forceHome = false) {
  if (!await inspectorPrepareNavigation()) return;
  if (!forceHome && CURRENT_FOLDER?.parent_id) return openFolder(CURRENT_FOLDER.parent_id);
  return withViewLoading("正在載入首頁…", async () => {
    await Promise.all([loadFolders(), loadRecent()]);
    CURRENT_FOLDER = null;
    setLocationState();
    renderDesktopFolderTree();
    $("view-folder").style.display = "none";
    $("view-home").style.display = "block";
  });
}

// ---------- 紀錄 ----------
async function createEntry(folderId, title) {
  const r = await api("/entries", { method: "POST", body: JSON.stringify({ folder_id: folderId, title }) });
  return r.id;
}

async function openCurrentWeeklyReport() {
  const button = $("btn-weekly-report");
  button.disabled = true;
  const original = button.innerHTML;
  button.innerHTML = "⏳<span>建立中…</span>";
  try {
    const report = await api("/weekly-reports/current", { method: "POST" });
    await loadFolders();
    CURRENT_FOLDER = FOLDERS.find((folder) => Number(folder.id) === Number(report.folder_id)) || null;
    await openEntry(report.id);
  } catch (error) {
    showToast("開啟週報失敗：" + error.message);
  } finally {
    button.disabled = false;
    button.innerHTML = original;
  }
}

// 首頁與資料夾裡的記事只能有一種編輯方式：先建立 HTML 草稿，再立刻打開
// 全系統共用的 Word 編輯器。必須先有 entry id，圖片才能上傳成這筆記事的附件，
// 不能把 base64 圖片塞進 D1，也不能繼續用沒有格式工具列的舊簡易文字框。
async function quickNote() {
  const button = $("btn-quick-note");
  if (button.disabled) return;
  button.disabled = true;
  const original = button.innerHTML;
  button.innerHTML = "⏳<span>建立中…</span>";
  try {
    const folderId = CURRENT_FOLDER ? CURRENT_FOLDER.id : await stagingFolderId();
    const created = await api("/entries", {
      method: "POST",
      body: JSON.stringify({
        folder_id: folderId,
        title: "新記事",
        body: "",
        body_format: "html",
      }),
    });
    await Promise.all([loadFolders(), loadRecent()]);
    await openEntry(Number(created.id));
  } catch (error) {
    showToast("建立記事失敗：" + error.message);
  } finally {
    button.disabled = false;
    button.innerHTML = original;
  }
}

/** 快速備忘存好之後詢問位置；不選就留在待分類。 */
async function askQuickNoteFolder(entryId) {
  const picked = await openFolderPicker({
    title: "這則備忘放哪裡？",
    desc: `選一個資料夾就移入；按取消會留在「⏳ 待分類」。`,
    currentId: STAGING_FOLDER_ID,
    allowInbox: false,
  });
  if (!picked?.id) { showToast("已存入待分類"); return; }
  try {
    await api(`/entries/${entryId}`, { method: "PUT", body: JSON.stringify({ folder_id: picked.id }) });
    showToast(`已存入「${FOLDERS.find((f) => f.id === picked.id)?.name || "資料夾"}」`);
    await Promise.all([loadFolders(), loadRecent()]);
  } catch (err) { showToast("分類失敗：" + err.message); }
}

async function createReadOnlyShare(entryId, attachmentId = null) {
  const daysRaw = prompt("分享幾天後到期？請輸入 1～30 天", "7");
  if (daysRaw === null) return;
  const expiresDays = Math.min(Math.max(Number(daysRaw) || 7, 1), 30);
  const allowAttachments = attachmentId ? true : confirm("是否包含這筆資料的附件？\n按「取消」只分享文字內容。");
  const allowDownload = allowAttachments && confirm("是否允許附件下載？\n建議按「取消」，只提供線上預覽。");
  const result = await api("/shares", {
    method: "POST",
    body: JSON.stringify({ entry_id: entryId, attachment_id: attachmentId, expires_days: expiresDays, allow_attachments: allowAttachments, allow_download: allowDownload }),
  });
  try { await navigator.clipboard.writeText(result.url); } catch { /* 非安全環境時仍用提示框顯示 */ }
  prompt(`唯讀分享已建立，${expiresDays} 天後到期。\n連結已嘗試複製；需要時可在這裡再複製：`, result.url);
}

async function openEntry(id) {
  // 從單一檔案詳情觸發的重新開啟（存檔、AI 整理完成）要停在同一份檔案上，
  // 不要跳回整筆記事——否則使用者每整理一次就被彈回上一層
  const entryId = Number(id || 0);
  if (usesDesktopRightPane()) return showEntryEditor(entryId);
  if (FOCUSED_FILE && FOCUSED_FILE.entryId === entryId) {
    return openFileDetail(FOCUSED_FILE.entryId, FOCUSED_FILE.attachmentId);
  }
  return withViewLoading("正在載入紀錄…", async () => {
  const e = await api(`/entries/${id}`);
  rememberRecentEntry(e);
  // 上傳失敗的錄音會先留在瀏覽器 IndexedDB；以前這批檔案完全不會顯示，
  // 使用者只看得到空記事，以為錄音已遺失。即使還沒進 R2，也要把待補傳狀態
  // 顯示在同一筆記事的附件區，才能清楚知道檔案目前在哪裡。
  const pendingUploads = await pendingFilesForEntry(entryId);
  // Tier 2 會把 PDF 每頁轉成圖檔供 OCR 使用；這些是處理用的衍生附件，
  // 不逐張顯示在附件清單，避免數十頁 PDF 產生大量縮圖。處理進度仍顯示在來源 PDF 上。
  const visibleAttachments = (e.attachments || []).filter((a) => !a.source_pdf_id);
  const folder = e.folder_id ? FOLDERS.find((f) => f.id === e.folder_id) : null;
  const template = templateFor(folder ? folder.type : "其他");
  const fields = JSON.parse(e.fields_json || "{}");
  const isWeeklyReport = fields._kind === "weekly_report";
  // 來源同步管理的記事（fields_json._sid／litdb_id 有值）永遠鎖在純文字：
  // sync.js 用 <!-- sync:start/end --> 這組純文字標記圈出管理區，換成富文字
  // 編輯器很容易在瀏覽器序列化時弄丟標記，下次同步會整段覆蓋掉使用者手動
  // 加的備註，所以這類記事不給升級入口。
  const isSynced = !!(fields._sid || fields.litdb_id);
  // 記事內文只有一種編輯方式：富文字。不再有「純文字 vs 富文字」兩種格式、
  // 也不用手動按「升級為富文字」——舊的純文字記事打開時就直接以富文字編輯，
  // 存檔時一併轉成 html（storedAsText 就是在標記這件事）。
  // 唯一的例外是來源同步管理的記事：它的 body 夾著 <!-- sync:start/end --> 標記，
  // 富文字存檔會把註解清掉，下次同步就會整段覆蓋掉使用者手寫的備註（見
  // src/lib/sync.js）。那類記事維持純文字編輯框。
  const bodyFormat = isSynced ? "text" : "html";
  const storedAsText = e.body_format !== "html";
  const weeklyReportSection = `<section class="weekly-report-editor">
      <div class="weekly-report-meta"><strong>${esc(fields["週次"] || "週報")}</strong><span>${esc(fields["期間"] || "")}</span></div>
      <label for="weekly-long-term">一、本部門中長期（六個月以上）規劃（課長級及以上主管－含副總）</label>
      <textarea id="weekly-long-term" class="weekly-report-textarea fixed" readonly>${esc(fields["中長期規劃"] || "")}</textarea>
      <p class="sub">固定範本，不會由 Claude 或一般存檔流程改寫。</p>
      <label for="weekly-current">二、本週工作報告</label>
      <textarea id="weekly-current" class="e-field weekly-report-textarea current" data-key="本週工作報告" placeholder="可自行填寫，或請 Claude MCP 整理後寫入。">${esc(fields["本週工作報告"] || "")}</textarea>
      <label for="weekly-next">三、下週重要工作計畫</label>
      <textarea id="weekly-next" class="e-field weekly-report-textarea" data-key="下週重要工作計畫" placeholder="保留給你自行填寫。">${esc(fields["下週重要工作計畫"] || "")}</textarea>
    </section>`;
  const bodySection = isWeeklyReport ? weeklyReportSection : bodyFormat === "html"
    ? `<div class="field-label-row"><label>內文／速記</label></div>
       <div id="e-body-rich" class="rich-editor"></div>`
    : `<div class="field-label-row">
        <label for="e-body">內文／速記</label>
        <span class="body-format-actions">
          <span class="sub" title="這筆記事的內文由外部來源同步管理，改成富文字會弄丟同步標記">🔒 來源同步管理</span>
          <button class="btn small ghost" id="e-body-expand" type="button" title="全螢幕編輯，字體大小可調">⤢ 展開編輯</button>
        </span>
      </div>
      <textarea id="e-body">${esc(e.body)}</textarea>`;
  const entryAudio = (e.attachments || []).filter((a) => a.kind === "audio" && !a.source_pdf_id);
  let initialAiNoteMarkdown = String(e.ai_note?.markdown || "");
  const mergedTranscript = (e.attachments || [])
    .filter((a) => a.kind === "audio" && (a.transcript || "").trim())
    .sort((a, b) => (a.offset_secs ?? 0) - (b.offset_secs ?? 0) || a.id - b.id)
    .map((a) => `【${fmtSecs(a.offset_secs ?? 0)}｜${a.filename}】\n${a.transcript.trim()}`)
    .join("\n\n");
  const modal = $("entry-modal");
  modal.innerHTML = `
    <div class="modal-close-float"><button class="btn small ghost" id="e-close" type="button" aria-label="關閉記事" title="關閉記事">✕</button></div>
    <div class="detail-head">
      <input id="e-title" class="title-input" value="${esc(e.title)}" placeholder="標題" />
    </div>
    <p class="sub">${esc(localDateTime(e.created_at))}｜${folder ? esc(folder.name) : "⏳ 待分類"}</p>
    ${aiNoteEditorHtml(e.ai_note, "e", { collapsible: !entryAudio.length })}
    <section class="merged-transcript ${mergedTranscript ? "" : "empty"}">
      <div><strong>📝 完整轉錄</strong><span><button class="btn small" id="e-open-transcript" type="button" ${mergedTranscript ? "" : "disabled"}>開啟</button><button class="btn small" id="e-copy-transcript" type="button" ${mergedTranscript ? "" : "disabled"}>一鍵複製</button></span></div>
      ${mergedTranscript
        ? `<details class="ai-fold"><summary>展開逐字稿全文（${mergedTranscript.length} 字，AI 轉錄）</summary><pre>${esc(mergedTranscript)}</pre></details>`
        : `<p class="sub" id="e-auto-status">新錄音會在每日免費額度內自動轉錄並合併；舊錄音請使用下方「Cloudflare AI 整理」。</p>`}
      ${mergedTranscript ? `<p class="sub" id="e-auto-status">正在檢查是否有新的安全轉錄項目…</p>` : ""}
    </section>
    <!-- 已分類的記事也要能再搬，所以這一列不只給待分類內容看。 -->
    <div class="archive-row">
      <label>位置：</label>
      <span class="archive-current" id="e-folder-path">${folder ? esc(folderPathOf(folder).join(" ／ ")) : "⏳ 待分類"}</span>
      <button class="btn small" id="e-move" type="button">📂 移動…</button>
    </div>
    ${(e.children || []).length ? `<section class="entry-children"><h3 class="section-title">內含紀錄資料包</h3>
      <div class="child-folder-list list-view">${e.children.map((child) => `<div class="record-group-card entry-child-card" draggable="true" data-id="${child.id}">
        <span>📁</span><strong>${esc(child.title || "（未命名）")}</strong>
        <small>📎${child.att_count || 0}${child.child_count ? `｜${child.child_count} 個子資料包` : ""}</small>
      </div>`).join("")}</div></section>` : ""}
    ${isWeeklyReport ? "" : template.map((k) => `<label>${esc(k)}</label><input class="e-field" data-key="${esc(k)}" value="${esc(fields[k] || "")}" />`).join("")}
    ${bodySection}
    <div class="modal-actions"><button class="btn primary" id="e-save">儲存</button><button class="btn" id="e-share" type="button">🔗 唯讀分享</button></div>
    <hr/>
    <h3 class="section-title">附件</h3>
    <div class="upload-row">
      <button class="btn small capture-btn" id="e-video">🎥 錄影</button>
      <button class="btn small capture-btn" id="e-photo">📷 拍照</button>
      <button class="btn small capture-btn" id="e-audio">🎙 錄音</button>
      <label class="btn small upload-btn">📁 上傳<input type="file" id="e-file" accept="image/*,video/*,audio/*,application/pdf,.docx,.xlsx,.pptx,.txt,.md,.csv" multiple hidden /></label>
      <button class="btn small" id="e-process" type="button" title="用 Cloudflare AI 把還沒轉文字的錄音全部轉、還沒擷取文字的照片全部擷取（已處理過的不會重跑）">🪄 Cloudflare AI 整理</button>
      <span id="e-upload-status" class="sub"></span>
    </div>
    ${pendingUploads.length ? `<div class="pending-upload-notice">
      <strong>⏳ ${pendingUploads.length} 個檔案暫存在這台電腦，尚未補傳完成</strong>
      <span class="sub">請保留目前瀏覽器資料；補傳完成前不要清除網站資料。</span>
      <button class="btn small" id="e-sync-pending" type="button">立即補傳</button>
    </div>` : ""}
    <div id="e-attachments" class="att-list">${visibleAttachments.map((a) => attHtml(a, e.attachments)).join("") || (pendingUploads.length ? `<p class="sub">伺服器上尚無附件；上方檔案仍保存在本機。</p>` : `<p class="sub">尚無附件</p>`)}</div>
    <hr/>
    <h3 class="section-title">關聯 <button class="btn small" id="e-add-relation" type="button" title="關聯到另一筆記事，例如這次實驗引用的標準、對照的廠商產品">🔗 新增關聯</button> <button class="btn small" id="e-open-graph" type="button" title="以這筆為中心，看跟它有關的記事與原因">🕸 關聯圖</button></h3>
    <div id="e-relations"><p class="sub">載入中…</p></div>
    <hr/>
    <!-- AI 處理的背景資訊（來源、AI 動過哪裡、操作履歷、原始資料列）預設收合：
         這些是「要查的時候才看」的稽核資料，攤開來會把真正在寫的內容擠到畫面外 -->
    <details class="ai-fold prov-fold">
      <summary class="section-title">🔍 這筆資料的來歷（AI 處理與操作紀錄）</summary>
      <div id="e-provenance"><p class="sub">載入中…</p></div>
    </details>
    <div class="entry-danger-zone">
      <button class="btn entry-delete" id="e-delete" type="button">🗑 刪除整筆記事</button>
      <p class="sub">整個資料包會移到垃圾桶，可隨時還原。</p>
    </div>
  `;
  bindAiNoteFileInput("e");
  $("entry-overlay").classList.add("open");
  lockBodyScroll();
  $("e-close").onclick = closeEntry;
  $("e-share").onclick = () => createReadOnlyShare(entryId).catch((error) => showToast("分享失敗：" + error.message));
  modal.querySelectorAll(".entry-child-card").forEach((card) => {
    card.onclick = () => openEntry(Number(card.dataset.id));
    card.ondragover = (event) => {
      const types = Array.from(event.dataTransfer?.types || []);
      if (!types.includes("application/x-fieldlog-entry") && !types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = types.includes("application/x-fieldlog-entry") ? "move" : "copy";
      card.classList.add("file-drop-target");
    };
    card.ondragleave = () => card.classList.remove("file-drop-target");
    card.ondrop = (event) => {
      event.preventDefault(); event.stopPropagation(); card.classList.remove("file-drop-target");
      const types = Array.from(event.dataTransfer?.types || []);
      if (!types.includes("application/x-fieldlog-entry")) {
        const files = Array.from(event.dataTransfer.files || []);
        if (files.length) uploadFiles(Number(card.dataset.id), files);
        return;
      }
      const sourceId = Number(event.dataTransfer.getData("application/x-fieldlog-entry"));
      if (sourceId && sourceId !== Number(card.dataset.id)) nestEntry(sourceId, Number(card.dataset.id));
    };
    card.ondragstart = (event) => {
      event.stopPropagation();
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("application/x-fieldlog-entry", String(card.dataset.id));
    };
  });
  $("e-copy-transcript").onclick = async () => {
    if (!mergedTranscript) return;
    await navigator.clipboard.writeText(mergedTranscript);
    showToast("已複製合併逐字稿");
  };
  $("e-open-transcript").onclick = () => openRecordingTranscriptDialog(e.title, (e.attachments || []).filter((item) => item.kind === "audio" && !item.source_pdf_id));
  $("e-delete").onclick = async () => {
    const childCount = (e.children || []).length;
    if (!confirm(`將「${e.title || "（未命名）"}」整個資料包移到垃圾桶？${childCount ? `\n\n內含的 ${childCount} 個子資料包也會一起移入。` : ""}\n垃圾桶永久保留，可隨時還原。`)) return;
    try {
      await api(`/entries/${id}`, { method: "DELETE" });
      showToast("已移到垃圾桶");
      closeEntry();
      if (CURRENT_FOLDER) openFolder(CURRENT_FOLDER.id); else { loadRecent(); loadFolders(); }
    } catch (err) { showToast("刪除失敗：" + err.message); }
  };
  if (isWeeklyReport) {
    // 週報使用三段固定表單，不載入一般富文字編輯器。
  } else if (bodyFormat === "html") {
    // 還存成純文字的舊記事：載進編輯器前先轉成 HTML 段落，使用者看到的內容
    // 不變（換行、空行都保留），存檔時才真的寫回 body_format='html'
    const initialHtml = storedAsText ? textToHtmlForEditor(e.body || "") : (e.body || "");
    window.fieldlogRichEditor?.init($("e-body-rich"), injectFilePinForDisplay(initialHtml), {
      onImagePaste: (file) => insertFilesIntoRichEditor(id, $("e-body-rich"), [file]),
    });
  } else {
    $("e-body-expand").onclick = () => {
      openEditModal({
        title: "內文／速記",
        value: $("e-body").value,
        onSave: async (text) => { $("e-body").value = text; },
      });
    };
  }
  // 移動不即時送出，跟著「儲存」一起走：正在編輯內文時被強制存檔／重整，
  // 未存的字就沒了。undefined＝這次沒改位置。
  let pendingFolderId;
  $("e-move").onclick = async () => {
    const picked = await openFolderPicker({
      title: "移動記事",
      desc: "選一個資料夾（四層都可以選），或移回待分類。按下方「儲存」才會生效。",
      currentId: pendingFolderId !== undefined ? pendingFolderId : (e.folder_id || null),
      allowInbox: true,
    });
    if (!picked) return;
    pendingFolderId = picked.id;
    const target = picked.id ? FOLDERS.find((f) => f.id === picked.id) : null;
    $("e-folder-path").textContent = target
      ? `${folderPathOf(target).join(" ／ ")}（按儲存才生效）`
      : "⏳ 待分類（按儲存才生效）";
  };
  $("e-save").onclick = async () => {
    const newFields = isWeeklyReport ? {
      _kind: "weekly_report",
      "週次": fields["週次"] || "",
      "期間": fields["期間"] || "",
      "中長期規劃": fields["中長期規劃"] || "",
    } : {};
    modal.querySelectorAll(".e-field").forEach((i) => { newFields[i.dataset.key] = i.value.trim(); });
    const bodyValue = isWeeklyReport
      ? [
          `週次：${fields["週次"] || ""}`,
          `期間：${fields["期間"] || ""}`,
          "", "一、本部門中長期（六個月以上）規劃（課長級及以上主管－含副總）", newFields["中長期規劃"] || "",
          "", "二、本週工作報告", newFields["本週工作報告"] || "",
          "", "三、下週重要工作計畫", newFields["下週重要工作計畫"] || "",
        ].join("\n").trim()
      : bodyFormat === "html"
        ? stripFilePinForSave(window.fieldlogRichEditor?.getHtml($("e-body-rich")) || "")
        : $("e-body").value.trim();
    const patch = { title: $("e-title").value.trim(), body: bodyValue, fields: newFields };
    if (isWeeklyReport) patch.body_format = "text";
    // 舊記事第一次存檔時順手把格式定下來，不用使用者自己按升級。
    // 同步管理的記事不送 body_format，維持 text（後端也有第二道防線會擋）。
    if (!isWeeklyReport && bodyFormat === "html" && storedAsText) patch.body_format = "html";
    if (pendingFolderId !== undefined) patch.folder_id = pendingFolderId;
    await api(`/entries/${id}`, { method: "PUT", body: JSON.stringify(patch) });
    const aiMarkdown = String($("e-ai-note")?.value ?? initialAiNoteMarkdown);
    if (aiMarkdown !== initialAiNoteMarkdown) {
      await api(`/entries/${id}/ai-note`, {
        method: "PUT",
        body: JSON.stringify({ markdown: aiMarkdown, source: "manual" }),
      });
      initialAiNoteMarkdown = aiMarkdown;
    }
    showToast("已儲存");
    closeEntry();
    if (CURRENT_FOLDER) openFolder(CURRENT_FOLDER.id); else { loadRecent(); loadFolders(); }
  };
  // 錄影／拍照要開全螢幕鏡頭預覽，跟詳情頁沒辦法同時顯示，關掉合理
  // （結束後 finishPhoto／onVideoSegmentStop 會自動 openEntry 帶你回來）。
  // 錄音不需要畫面、只是背景跑的浮動小工具（z-index 高於詳情頁），
  // 沒有理由把整頁關掉——按下去卻整個畫面跳走，讓人搞不清楚錄音到底
  // 有沒有接對這一筆，也是這次要修的「除了打叉不要自動關掉」。
  $("e-video").onclick = () => { closeEntry(); startVideo(id); };
  $("e-photo").onclick = () => { closeEntry(); startPhoto(id); };
  $("e-audio").onclick = () => startAudio(id);
  const fileInput = $("e-file");
  fileInput.onchange = () => {
    const files = Array.from(fileInput.files || []);
    fileInput.value = "";
    uploadFiles(id, files);
  };
  setupFileDropZone($("entry-modal"), (files) => uploadFiles(id, files));
  if (!isWeeklyReport && bodyFormat === "html") setupRichImageDropZone($("e-body-rich"), id);
  const processBtn = $("e-process");
  if (processBtn) processBtn.onclick = () => processEntryAttachments(id, processBtn);
  const syncPendingBtn = $("e-sync-pending");
  if (syncPendingBtn) syncPendingBtn.onclick = async () => {
    syncPendingBtn.disabled = true;
    syncPendingBtn.textContent = "補傳中…";
    const result = await syncPendingFiles({ entryId });
    if (result.synced) {
      showToast(`已補傳 ${result.synced} 個檔案`);
      openEntry(entryId);
      return;
    }
    showToast(result.error ? `補傳失敗：${result.error}` : "目前仍無法補傳，檔案繼續保存在本機");
    syncPendingBtn.disabled = false;
    syncPendingBtn.textContent = "立即補傳";
  };
  bindAttActions(id);
  loadRelations(id);
  // 預設收合，所以連履歷 API 都等到真的展開才打——關著的區塊沒有理由先花一趟往返
  const provFold = modal.querySelector(".prov-fold");
  if (provFold) {
    provFold.addEventListener("toggle", () => {
      if (!provFold.open || provFold.dataset.loaded) return;
      provFold.dataset.loaded = "1";
      loadProvenance(e);
    });
  }
  $("e-add-relation").onclick = () => openRelationPicker(id, () => loadRelations(id));
  $("e-open-graph").onclick = () => window.openRelationGraph?.({ type: "entry", id });
  api(`/entries/${id}/auto-transcribe`, { method: "POST", body: "{}" }).then((r) => {
    if (r.processed) {
      showToast(`已安全自動轉錄 ${r.processed} 段`);
      openEntry(id);
      return;
    }
    const status = $("e-auto-status");
    if (status && r.reason) status.textContent = r.reason;
  }).catch((err) => {
    const status = $("e-auto-status");
    if (status) status.textContent = `自動轉錄未執行：${err.message}`;
  });
  });
}

function isAudioUpload(file) {
  const mime = String(file?.type || "").toLowerCase();
  const name = String(file?.name || file?.filename || "");
  return mime.startsWith("audio/") || /\.(mp3|m4a|wav|ogg|aac|flac|opus|wma)$/i.test(name);
}

// 所有上傳入口共用同一支安全端點：只處理空白且未轉錄的音檔。
// 因此人工修改過、已完成或正在處理的逐字稿都不會被自動覆蓋。
async function autoTranscribeUploadedEntries(entryIds) {
  const ids = [...new Set((entryIds || []).map(Number).filter(Boolean))];
  if (!TRANSCRIBE_ENABLED || !navigator.onLine || !ids.length) {
    return { attempted: 0, processed: 0, failed: 0, stopped: false };
  }
  const summary = { attempted: 0, processed: 0, failed: 0, stopped: false };
  for (const entryId of ids) {
    summary.attempted++;
    try {
      const result = await api(`/entries/${entryId}/auto-transcribe`, { method: "POST", body: "{}" });
      summary.processed += Number(result.processed || 0);
      summary.failed += Array.isArray(result.failed) ? result.failed.length : 0;
      summary.stopped = summary.stopped || !!result.stopped;
      if (summary.stopped) break;
    } catch (error) {
      summary.failed++;
      console.error(`自動轉錄失敗 [entry ${entryId}]`, error);
      if (/429|budget|額度|上限|費用/i.test(error.message || "")) {
        summary.stopped = true;
        break;
      }
    }
  }
  return summary;
}

// v253 錄完／上傳完自動命名＋歸類：後端依 v247 的命名法則改名、把待分類裡的記事搬到最接近的資料夾
// （可用列表上的「復原」搬回）。這裡只負責觸發，並把結果放進首頁「最近開啟」，方便立刻找到。
// 音檔要先有逐字稿才判斷得出主題；後端回 pending 就隔幾秒再問，最多 4 次。
async function autoOrganizeCaptured(entryIds, { transcribe = false } = {}) {
  const ids = [...new Set((entryIds || []).map(Number).filter(Boolean))];
  if (!ids.length || !navigator.onLine || !TRANSCRIBE_ENABLED) return;
  if (transcribe) await autoTranscribeUploadedEntries(ids).catch(() => {});
  const movedItems = [];
  let changed = 0;
  for (const id of ids) {
    let result = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try { result = await api(`/entries/${id}/auto-organize`, { method: "POST", body: "{}" }); }
      catch (error) {
        console.error(`自動整理失敗 [entry ${id}]`, error);
        if (/429|budget|額度|上限|費用/i.test(error.message || "")) return;
        result = null;
        break;
      }
      if (!result.pending) break;
      await new Promise((resolve) => setTimeout(resolve, 8000));
    }
    if (!result || result.pending || result.skipped || !result.ok) continue;
    if (result.title_changed || result.renamed?.length || result.moved) changed++;
    if (result.moved) movedItems.push({ id, title: result.title, folder_id: result.moved.folder_id, path: result.moved.path });
  }
  if (!changed) return;
  try { await loadFolders(); } catch { /* 清單稍後會自己更新 */ }
  for (const item of movedItems) {
    rememberRecentFolder(item.folder_id);
    rememberRecentEntry({ id: item.id, title: item.title, folder_id: item.folder_id });
  }
  loadRecent?.();
  showToast(movedItems.length === 1
    ? `AI 已命名並歸類：「${movedItems[0].title}」→ ${movedItems[0].path}`
    : `AI 已自動命名${movedItems.length ? `，${movedItems.length} 筆已歸類（見「最近開啟」）` : ""}`);
}

const AUTO_TRANSCRIBE_FOLDER_IDS = new Set();

async function autoTranscribeFolderBacklog(folderId, entries) {
  folderId = Number(folderId || 0);
  if (!folderId || !TRANSCRIBE_ENABLED || !navigator.onLine || AUTO_TRANSCRIBE_FOLDER_IDS.has(folderId)) return;
  const pendingEntryIds = (entries || [])
    .filter((entry) => (entry.attachments || []).some((item) =>
      item.kind === "audio"
      && !item.source_pdf_id
      && !attachmentHasTranscript(item)
      && !String(item.transcribed_at || "").trim()))
    .map((entry) => Number(entry.id))
    .filter(Boolean);
  if (!pendingEntryIds.length) return;

  AUTO_TRANSCRIBE_FOLDER_IDS.add(folderId);
  for (const entryId of pendingEntryIds) {
    const badge = document.querySelector(`.record-group-card[data-id="${entryId}"] .recording-card-status`);
    if (!badge) continue;
    badge.className = "recording-status recording-card-status working";
    badge.textContent = "轉錄中…";
  }
  showToast(`正在自動補轉 ${pendingEntryIds.length} 筆既有錄音…`);

  try {
    const result = await autoTranscribeUploadedEntries(pendingEntryIds);
    if (Number(CURRENT_FOLDER?.id) !== folderId) return;
    if (result.processed) {
      showToast(`已自動補轉 ${result.processed} 段錄音${result.stopped ? "，其餘項目因額度保護暫停" : ""}`);
    } else if (result.failed || result.stopped) {
      showToast("既有錄音自動轉錄未完成，可稍後再試");
    }
    // 清單快照與排程可能同時變動；不論這次是否實際處理，都重新讀一次真實狀態。
    // 否則「後端剛好已完成、processed=0」時，前面暫時設的轉錄中徽章會永久殘留。
    await openFolder(folderId);
  } finally {
    AUTO_TRANSCRIBE_FOLDER_IDS.delete(folderId);
  }
}

/**
 * 把一批檔案直接上傳到目前資料夾——每個檔案自成一筆記事。
 * 重複檔（後端以 SHA-256 判定）會被略過，並把剛建的空記事收掉，
 * 不留下「有記事但沒檔案」的殘骸。
 */
async function uploadStandaloneFiles(files, folderId, { button = null, destination = "" } = {}) {
  if (!files || !files.length) return;
  if (UPLOAD_BATCH_ACTIVE) {
    showToast("已有一批檔案正在上傳，請等完成後再拖入");
    return;
  }

  const label = button?.textContent || "";
  if (button) button.disabled = true;
  UPLOAD_BATCH_ACTIVE = true;
  showUploadProgress(files.length, destination);
  let uploaded = 0;
  let duplicates = 0;
  let failed = 0;
  const audioEntryIds = [];
  const organizeIds = [];

  try {
    for (let index = 0; index < files.length; index++) {
      const file = files[index];
      if (button) button.textContent = `上傳中 ${index + 1}/${files.length}`;
      updateUploadProgress(index, files.length, file.name);
      if (file.size > 50 * 1024 * 1024) {
        failed++;
        showToast(`${file.name} 超過 50MB，已略過`);
        continue;
      }
      let entryId = 0;
      try {
        const rawName = String(file.name || "上傳檔案");
        const dotIndex = rawName.lastIndexOf(".");
        const title = dotIndex > 0 ? rawName.slice(0, dotIndex) : rawName;
        entryId = Number(await createEntry(folderId, title));
        const result = await putFile(entryId, file, file.name, null);
        if (result && result.duplicate) {
          duplicates++;
          await api(`/entries/${entryId}`, { method: "DELETE" }).catch(() => {});
        } else {
          uploaded++;
          organizeIds.push(entryId);
          if (isAudioUpload(file)) audioEntryIds.push(entryId);
        }
      } catch (error) {
        failed++;
        if (entryId) await api(`/entries/${entryId}`, { method: "DELETE" }).catch(() => {});
        console.error(`檔案上傳失敗 [${file.name}]`, error);
      }
    }
    let transcription = { attempted: 0, processed: 0, failed: 0, stopped: false };
    if (audioEntryIds.length) {
      updateUploadProgress(files.length, files.length, "音檔已上傳，正在自動轉錄…");
      transcription = await autoTranscribeUploadedEntries(audioEntryIds);
    }
    const parts = [`已加入 ${uploaded} 個檔案${destination ? `到${destination}` : ""}`];
    if (transcription.processed) parts.push(`已自動轉錄 ${transcription.processed} 段`);
    if (transcription.failed || transcription.stopped) parts.push("部分音檔等待重試");
    if (duplicates) parts.push(`略過 ${duplicates} 個重複檔`);
    if (failed) parts.push(`${failed} 個失敗`);
    showToast(parts.join("，"));
    const progressLabel = failed
      ? "上傳完成（部分失敗）"
      : (transcription.failed || transcription.stopped
        ? "上傳完成（部分音檔等待重試）"
        : (transcription.attempted ? "上傳與自動轉錄完成" : "上傳完成"));
    updateUploadProgress(files.length, files.length, progressLabel);
    await Promise.all([loadFolders(), loadRecent()]);
    if (CURRENT_FOLDER && Number(CURRENT_FOLDER.id) === Number(folderId)) await openFolder(Number(folderId));
    // v253：上傳（含轉錄）完成後自動命名＋歸類，不擋住上傳流程
    autoOrganizeCaptured(organizeIds).catch((error) => console.error('自動整理失敗', error));
  } finally {
    UPLOAD_BATCH_ACTIVE = false;
    hideUploadProgress();
    if (button) {
      button.disabled = false;
      button.textContent = label;
    }
  }
}

let UPLOAD_BATCH_ACTIVE = false;
let UPLOAD_PROGRESS_CLOSE_TIMER = 0;

function showUploadProgress(total, destination = "") {
  clearTimeout(UPLOAD_PROGRESS_CLOSE_TIMER);
  $("upload-loading-overlay")?.classList.add("open");
  $("upload-loading-overlay")?.setAttribute("aria-busy", "true");
  if ($("upload-loading-destination")) {
    $("upload-loading-destination").textContent = destination ? `存入${destination}` : "";
  }
  updateUploadProgress(0, total, "準備上傳…");
}

function updateUploadProgress(completed, total, filename) {
  const safeTotal = Math.max(1, Number(total) || 1);
  const safeCompleted = Math.min(safeTotal, Math.max(0, Number(completed) || 0));
  const percent = Math.round((safeCompleted / safeTotal) * 100);
  if ($("upload-loading-file")) $("upload-loading-file").textContent = filename || "正在上傳…";
  if ($("upload-loading-count")) $("upload-loading-count").textContent = `${safeCompleted} / ${safeTotal}（${percent}%）`;
  if ($("upload-loading-bar-fill")) $("upload-loading-bar-fill").style.width = `${percent}%`;
  $("upload-loading-bar-fill")?.closest("[role=progressbar]")?.setAttribute("aria-valuenow", String(percent));
}

function hideUploadProgress() {
  clearTimeout(UPLOAD_PROGRESS_CLOSE_TIMER);
  UPLOAD_PROGRESS_CLOSE_TIMER = setTimeout(() => {
    $("upload-loading-overlay")?.classList.remove("open");
    $("upload-loading-overlay")?.setAttribute("aria-busy", "false");
  }, 350);
}

/** 按工具列選檔是明確指定目前資料夾，維持直接放入目前位置。 */
async function uploadFilesToFolder(files) {
  if (!CURRENT_FOLDER) return;
  await uploadStandaloneFiles(files, Number(CURRENT_FOLDER.id), {
    button: $("btn-folder-upload-file"),
    destination: `「${CURRENT_FOLDER.name}」`,
  });
}

let URL_IMPORT_BUSY = false;

function openUrlImport() {
  if (!CURRENT_FOLDER) {
    showToast("請先進入要存放 PDF 的資料夾");
    return;
  }
  const overlay = $("url-import-overlay");
  $("url-import-destination").textContent = `存入「${CURRENT_FOLDER.name}」`;
  $("url-import-input").value = "";
  $("url-import-name").value = "";
  $("url-import-note").value = "";
  // v239：預設改成「完整下載」；用新的設定鍵，舊的「加入連結」偏好不沿用，之後的選擇才會記住
  let mode = "full";
  try { const saved = localStorage.getItem("fieldlog_url_import_mode_v239"); mode = ["full", "link", "pdf"].includes(saved) ? saved : "full"; } catch { mode = "full"; }
  document.querySelectorAll('input[name="url-import-mode"]').forEach((r) => { r.checked = r.value === mode; });
  syncUrlImportMode();
  $("url-import-status").textContent = "";
  $("url-import-status").classList.remove("error");
  overlay.classList.add("open");
  overlay.setAttribute("aria-hidden", "false");
  requestAnimationFrame(() => $("url-import-input").focus());
}

// v232 加入連結時，網址若其實是 PDF 就直接下載存進資料夾（不只存網址）。
// 伺服器實際讀檔判斷；不是 PDF、需要登入或連不到時回 { pdf: false } 或錯誤，一律改存成連結。
async function addLinkOrDownloadPdf({ url, title = "", note = "", folderId = null }) {
  const targetFolder = folderId || await stagingFolderId();
  if (targetFolder) {
    try {
      const pdf = await api("/import-url", { method: "POST", body: JSON.stringify({ url, name: title, folder_id: targetFolder, pdf_only: true }) });
      if (pdf.pdf) return { kind: "pdf", filename: pdf.filename, folderId: targetFolder };
    } catch (error) {
      // 相同 PDF 已在資料夾裡：不要再多存一筆連結
      if (/相同的 PDF 已存在/.test(error.message || "")) return { kind: "duplicate", message: error.message };
    }
  }
  const link = await api("/links", { method: "POST", body: JSON.stringify({ url, title, note, folder_id: folderId }) });
  return { kind: "link", ...link };
}

// v231：加入連結（書籤記事）或存成 PDF（下載內容）兩種模式，記住上次的選擇
function urlImportMode() {
  const value = document.querySelector('input[name="url-import-mode"]:checked')?.value;
  return ["full", "link", "pdf"].includes(value) ? value : "full";
}

function syncUrlImportMode() {
  const mode = urlImportMode();
  $("url-import-form").dataset.mode = mode;
  $("url-import-confirm").textContent = mode === "link" ? "加入連結" : mode === "full" ? "開始下載" : "開始匯入";
  $("url-import-name").placeholder = mode === "pdf" ? "系統會從 PDF 或網頁標題自動命名" : mode === "full" ? "不填就用網頁標題" : "不填就用網站名稱";
  $("url-import-hint").textContent = mode === "full"
    ? "把網頁的文字、圖片、可直接下載的影片，加上整頁 PDF，全部存進這個資料夾的同一筆紀錄。網址若是單張圖片或影片檔（對圖片按右鍵「複製圖片網址」），會直接以原始大小存進資料夾。YouTube、Facebook 等內嵌影片沒有公開檔案，只會留下連結；需要登入的網頁請改用 MyWiki Clip 擴充功能。通常要 1～2 分鐘。"
    : mode === "pdf"
    ? "PDF 會直接下載；其他公開網頁會轉成 PDF。需要登入的網頁請改用 MyWiki Clip 擴充功能。檔案上限 50MB。"
    : "只存網址（像書籤），點了會開新分頁。勾「加到常用」會出現在首頁「常用網頁」。網址如果是 PDF，會直接下載存進這個資料夾。";
}

function closeUrlImport() {
  if (URL_IMPORT_BUSY) return;
  const overlay = $("url-import-overlay");
  overlay.classList.remove("open");
  overlay.setAttribute("aria-hidden", "true");
}

async function submitUrlImport(event) {
  event?.preventDefault();
  if (URL_IMPORT_BUSY) return;
  if (!CURRENT_FOLDER) {
    closeUrlImport();
    showToast("請先進入要存放 PDF 的資料夾");
    return;
  }
  const url = $("url-import-input").value.trim();
  const name = $("url-import-name").value.trim();
  if (!url) {
    $("url-import-input").focus();
    return;
  }

  const folderId = Number(CURRENT_FOLDER.id);
  const mode = urlImportMode();
  try { localStorage.setItem("fieldlog_url_import_mode_v239", mode); } catch { /* 存不了就算了 */ }
  if (mode === "link") {
    $("url-import-confirm").disabled = true;
    $("url-import-status").classList.remove("error");
    $("url-import-status").textContent = "檢查網址中…";
    try {
      const result = await addLinkOrDownloadPdf({
        url, title: name, note: $("url-import-note").value.trim(), folderId,
      });
      if (result.kind === "duplicate") throw new Error(result.message);
      closeUrlImport();
      if (result.kind === "pdf") showToast(`這是 PDF，已直接下載存入：${result.filename}`);
      else showToast(`已加入連結：${result.title}`);
      if (CURRENT_FOLDER && Number(CURRENT_FOLDER.id) === folderId) await openFolder(folderId);
    } catch (error) {
      $("url-import-status").classList.add("error");
      $("url-import-status").textContent = error.message;
    } finally {
      $("url-import-confirm").disabled = false;
    }
    return;
  }
  const confirmButton = $("url-import-confirm");
  const cancelButton = $("url-import-cancel");
  const modal = $("url-import-form");
  const status = $("url-import-status");
  URL_IMPORT_BUSY = true;
  confirmButton.disabled = true;
  cancelButton.disabled = true;
  confirmButton.textContent = "匯入中…";
  modal.setAttribute("aria-busy", "true");
  status.classList.remove("error");
  status.textContent = mode === "full"
    ? "正在下載網頁文字、圖片與影片，可能需要 1～2 分鐘，請先不要關閉這個視窗…"
    : "正在判斷網址內容；若是網頁，轉成 PDF 可能需要約一分鐘…";

  try {
    const result = await api(mode === "full" ? "/import-url/full" : "/import-url", {
      method: "POST",
      body: JSON.stringify({ url, name, folder_id: folderId }),
    });
    if (mode === "full" && result.saved?.source_pdf && Number(result.saved.max_image_width || 0) < 800) {
      // 網頁只給小圖、但有 PDF 原檔：留在這個視窗把圖面頁轉成高清圖片，進度與錯誤都看得到
      confirmButton.textContent = "轉高清圖片中…";
      try {
        const r = await renderPdfDrawings(result.entry_id, result.saved.source_pdf, { onProgress: (text) => { status.textContent = `已下載網頁內容；${text}`; } });
        result.drawings = r;
      } catch (err) {
        result.drawingsError = err.message;
      }
    }
    URL_IMPORT_BUSY = false;
    closeUrlImport();
    if (mode === "full") {
      const s = result.saved || {};
      const parts = [`${s.images || 0} 張圖片`, `${s.videos || 0} 支影片`, s.source_pdfs ? `${s.source_pdfs} 份 PDF 原檔` : "", s.pdf ? "整頁 PDF" : ""].filter(Boolean).join("、");
      const notes = [(result.embeds || []).length ? `${result.embeds.length} 個內嵌影片只留連結` : "", (result.failures || []).length ? `${result.failures.length} 項下載失敗` : ""].filter(Boolean).join("；");
      showToast(`已下載「${result.title}」：${parts}${notes ? `（${notes}）` : ""}`);
      if (result.drawings?.made) showToast(`已自動存入 ${result.drawings.made} 張高清圖面（共 ${result.drawings.pages} 頁）`);
      if (result.drawingsError) alert(`網頁內容已存好，但圖面轉高清圖片失敗：${result.drawingsError}\n\n可以打開該筆紀錄，在 PDF 附件旁按「🖼 圖面轉高清圖片」重試。`);
    } else {
      showToast(result.format === "pdf"
        ? `已下載 PDF：${result.filename}`
        : `已將公開網頁轉成 PDF：${result.filename}`);
    }
    await Promise.all([loadFolders(), loadRecent()]);
    if (CURRENT_FOLDER && Number(CURRENT_FOLDER.id) === folderId) await openFolder(folderId);
  } catch (error) {
    status.classList.add("error");
    status.textContent = error.message;
    showToast(`網址匯入失敗：${error.message}`);
  } finally {
    URL_IMPORT_BUSY = false;
    confirmButton.disabled = false;
    cancelButton.disabled = false;
    modal.removeAttribute("aria-busy");
    syncUrlImportMode();
  }
}

/** 首頁相簿與檔案沒有指定正式資料夾，所以都先放待分類，但按鈕必須分開。 */
async function uploadFilesFromHome(files, buttonId) {
  const folderId = await stagingFolderId();
  await uploadStandaloneFiles(files, folderId, {
    button: $(buttonId),
    destination: "「待分類」",
  });
}

/** 外部檔案放在資料夾頁就直接歸入目前資料夾；首頁放下才進待分類。 */
async function uploadDroppedFilesToCurrentLocation(files) {
  if (CURRENT_FOLDER) {
    await uploadStandaloneFiles(files, Number(CURRENT_FOLDER.id), {
      destination: `「${CURRENT_FOLDER.name}」`,
    });
    return;
  }
  const folderId = await stagingFolderId();
  await uploadStandaloneFiles(files, folderId, { destination: "「待分類」" });
}

// ---------- 管理分類 ----------
// 分類清單存在資料庫（categories 表），這個畫面就是它的維護介面：
// 新增、改名、刪除都在這裡做完，不用改程式碼也不用重新部署。
let FILE_CATEGORY_REFRESH = null; // 檔案詳情頁開著時，改完分類要順手刷新那邊的下拉

function categoryManagerRows(kind) {
  const list = CATEGORIES[kind] || [];
  if (!list.length) return `<p class="sub">目前沒有分類，用下面的欄位新增第一個。</p>`;
  const groups = kind === "device"
    ? [{ level: 0, label: "醫材分類" }]
    : [
      { level: 0, label: "通用（每一層都可以選）" },
      { level: 1, label: `第 1 層：${LEVEL_HINTS[1]}` },
      { level: 2, label: `第 2 層：${LEVEL_HINTS[2]}` },
      { level: 3, label: `第 3 層：${LEVEL_HINTS[3]}` },
      { level: 4, label: `第 4 層：${LEVEL_HINTS[4]}` },
    ];
  return groups.map((group) => {
    const items = list.filter((item) => item.level === group.level);
    if (!items.length) return "";
    return `<div class="cat-group">
      <h4>${esc(group.label)}</h4>
      ${items.map((item) => `
        <div class="cat-row" data-id="${item.id}">
          <span class="cat-icon">${esc(item.icon || "🗂️")}</span>
          <span class="cat-name">${esc(item.name)}${item.note ? `<small>${esc(item.note)}</small>` : ""}</span>
          <button class="btn small ghost cat-rename" type="button" data-id="${item.id}" data-name="${esc(item.name)}">改名</button>
          <button class="btn small ghost cat-delete" type="button" data-id="${item.id}" data-name="${esc(item.name)}">刪除</button>
        </div>`).join("")}
    </div>`;
  }).join("");
}

async function renderCategoryManager(kind) {
  return withViewLoading("正在載入分類…", async () => {
  await loadCategories();
  const body = $("category-manager-body");
  if (!body) return;
  const levelPicker = kind === "device" ? "" : `
    <label for="cat-new-level">放在哪一層</label>
    <select id="cat-new-level">
      <option value="0">通用（每一層都可以選）</option>
      <option value="1">第 1 層：${esc(LEVEL_HINTS[1])}</option>
      <option value="2">第 2 層：${esc(LEVEL_HINTS[2])}</option>
      <option value="3">第 3 層：${esc(LEVEL_HINTS[3])}</option>
      <option value="4">第 4 層：${esc(LEVEL_HINTS[4])}</option>
    </select>`;
  body.innerHTML = `
    <div class="cat-tabs">
      <button class="btn small ${kind === "folder_type" ? "primary" : ""}" type="button" data-kind="folder_type">📁 資料夾分類</button>
      <button class="btn small ${kind === "device" ? "primary" : ""}" type="button" data-kind="device">🏷 醫材分類</button>
    </div>
    <div class="cat-list">${categoryManagerRows(kind)}</div>
    <div class="cat-add">
      <h4>新增分類</h4>
      <label for="cat-new-name">分類名稱</label>
      <input id="cat-new-name" maxlength="60" placeholder="${kind === "device" ? "例如：導引導管" : "例如：抗菌導管產品線"}" />
      <label for="cat-new-icon">圖示（選填，一個表情符號）</label>
      <input id="cat-new-icon" maxlength="4" placeholder="🗂️" />
      <label for="cat-new-note">說明（選填）</label>
      <input id="cat-new-note" maxlength="120" placeholder="這個分類放什麼" />
      ${levelPicker}
      <button class="btn primary" id="cat-add-submit" type="button">＋ 新增</button>
    </div>
    <p class="sub">刪除分類只會拿掉「選項」，已經套用在資料夾或檔案上的分類文字會留著，不會被清空。改名則會同步更新既有資料。</p>
  `;

  body.querySelectorAll(".cat-tabs button").forEach((button) => {
    button.onclick = () => renderCategoryManager(button.dataset.kind);
  });

  body.querySelectorAll(".cat-rename").forEach((button) => {
    button.onclick = async () => {
      const next = prompt(`把「${button.dataset.name}」改成什麼名稱？`, button.dataset.name);
      if (next === null) return;
      const name = next.trim();
      if (!name || name === button.dataset.name) return;
      try {
        const result = await api(`/categories/${button.dataset.id}`, {
          method: "PUT",
          body: JSON.stringify({ name }),
        });
        showToast(result.renamed ? `已改名，同步更新 ${result.renamed} 筆既有資料` : "已改名");
        await renderCategoryManager(kind);
        await afterCategoryChange();
      } catch (error) {
        showToast("改名失敗：" + error.message);
      }
    };
  });

  body.querySelectorAll(".cat-delete").forEach((button) => {
    button.onclick = async () => {
      if (!confirm(`刪除分類「${button.dataset.name}」？\n\n只會拿掉這個選項，已經用這個分類的資料夾／檔案不會被改動。`)) return;
      try {
        const result = await api(`/categories/${button.dataset.id}`, { method: "DELETE" });
        showToast(result.still_used
          ? `已刪除選項；仍有 ${result.still_used} ${result.still_used_label}沿用這個分類名稱`
          : "分類已刪除");
        await renderCategoryManager(kind);
        await afterCategoryChange();
      } catch (error) {
        showToast("刪除失敗：" + error.message);
      }
    };
  });

  $("cat-add-submit").onclick = async () => {
    const name = $("cat-new-name").value.trim();
    if (!name) { showToast("請先填分類名稱"); return; }
    try {
      await api("/categories", {
        method: "POST",
        body: JSON.stringify({
          kind,
          name,
          icon: $("cat-new-icon").value.trim() || "🗂️",
          note: $("cat-new-note").value.trim(),
          level: kind === "device" ? 0 : Number($("cat-new-level")?.value || 0),
        }),
      });
      showToast(`已新增分類「${name}」`);
      await renderCategoryManager(kind);
      await afterCategoryChange();
    } catch (error) {
      showToast("新增失敗：" + error.message);
    }
  };
  });
}

// 分類改完之後，把正在顯示分類的地方一起更新，不用重新整理頁面
async function afterCategoryChange() {
  if (typeof FILE_CATEGORY_REFRESH === "function") await FILE_CATEGORY_REFRESH();
  if (CURRENT_FOLDER) renderChildFolders(CURRENT_FOLDER.id);
  else renderFolders();
}

function openCategoryManager(kind = "folder_type") {
  $("category-manager-overlay").classList.add("open");
  renderCategoryManager(kind);
}

function closeCategoryManager() {
  $("category-manager-overlay").classList.remove("open");
}

function debounce(fn, ms) {
  let timer;
  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
}

// 關聯：這筆記事跟另一筆記事的關係（例：實驗引用標準、專利對照廠商產品）。
// 雙向都查得到——本記事是起點時箭頭朝右，是別人關聯過來的終點時箭頭朝左。
// ---------- 「這筆資料的來歷」面板 ----------
//
// 為什麼不是直接把 D1 的資料列倒出來：raw row 有一半是雜訊（key 是 R2 內部
// 路徑、content_hash 是 64 字 hex），看了不會更懂這筆資料。真正要回答的是
// 四個具體問題——這筆哪來的、誰改過、AI 動過哪裡、還跟外部來源同步嗎。
// 所以先用人看得懂的話講這四件事，真的想看原始欄位再展開最底下那一段。
//
// history 表從第一版就在寫，但一直沒有任何地方讀得到（等於白記）。這個面板
// 是它第一個讀取端——對專利／法規場景要的證據鏈來說，「誰在何時做了什麼」
// 是最基本的一環。

// 同步機制與匯入器寫在 fields_json 裡的內部欄位（前面加 _ 或是舊版識別碼）
const PROVENANCE_FIELD_LABELS = {
  _sid: "同步識別碼",
  _source_key: "來源代號",
  _content_hash: "內容指紋",
  _orphaned: "來源已移除",
  litdb_id: "舊版 litdb 識別碼",
  medtec_exhibitor_id: "Medtec 展商 id",
};

// 三態時間戳（transcribed_at／ocr_at／analysis_at）翻成人看得懂的狀態
function stateLabel(value) {
  if (!value) return { text: "尚未處理", cls: "prov-pending" };
  if (value === "skipped") return { text: "已判定不需處理", cls: "prov-skip" };
  if (value === "processing") return { text: "處理中", cls: "prov-pending" };
  if (value === "failed" || value === "auto_failed") return { text: "處理失敗", cls: "prov-warn" };
  return { text: `已完成 ${value}`, cls: "prov-ok" };
}

function provenanceOrigin(fields, history) {
  const sid = fields._sid || fields.litdb_id;
  if (sid) {
    const source = fields._source_key || String(sid).split(":")[0];
    return {
      title: `外部知識庫自動同步（來源：${source}）`,
      detail: "這筆的內容由每日排程從外部公開資料同步進來。同步只會改寫內文裡"
        + "「同步區」那一段，你自己在同步區之外加的註記不會被覆蓋。",
      warn: fields._orphaned
        ? "⚠ 這筆的原始資料已經從外部來源移除，之後不會再更新。記事本身保留，要不要刪由你決定。"
        : "",
    };
  }
  if (fields.medtec_exhibitor_id) {
    return { title: "從 Medtec 參展系統匯入", detail: "一次性匯入，之後不會自動更新。", warn: "" };
  }
  if (history.some((h) => (h.detail || "").includes("透過 MCP"))) {
    return { title: "透過 claude.ai／MCP 新增", detail: "在對話裡建立的，不是在 App 現場採集的。", warn: "" };
  }
  return { title: "在 App 裡建立", detail: "現場採集或手動新增。", warn: "" };
}

// raw 檢視用：超長的文字欄位只留開頭，否則一份 ISO 標準的 OCR 全文會把
// 整個面板撐爆。截斷一律明講長度，不靜默砍掉
function clipForRaw(row) {
  const LONG_KEYS = ["body", "transcript", "ocr_text", "analysis_json", "fields_json"];
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === "attachments") continue;
    if (LONG_KEYS.includes(k) && typeof v === "string" && v.length > 400) {
      out[k] = `${v.slice(0, 400)}…（共 ${v.length} 字，此處僅顯示開頭）`;
    } else {
      out[k] = v;
    }
  }
  return out;
}

async function loadProvenance(entry) {
  const box = $("e-provenance");
  if (!box) return; // modal 可能已經關閉（切換太快）

  let history = [];
  let historyError = "";
  try {
    history = (await api(`/entries/${entry.id}/history`)).history || [];
  } catch (err) {
    historyError = err.message;
  }

  let fields = {};
  try { fields = JSON.parse(entry.fields_json || "{}"); } catch { /* 壞 JSON 當空 */ }
  const internal = Object.entries(fields).filter(([k]) => PROVENANCE_FIELD_LABELS[k] !== undefined);
  const origin = provenanceOrigin(fields, history);
  const atts = entry.attachments || [];

  const rows = [];
  rows.push(`<div class="prov-line"><span class="prov-key">來源</span><span>${esc(origin.title)}</span></div>`);
  rows.push(`<p class="sub prov-detail">${esc(origin.detail)}</p>`);
  if (origin.warn) rows.push(`<p class="prov-orphan">${esc(origin.warn)}</p>`);

  rows.push(`<div class="prov-line"><span class="prov-key">資料庫編號</span><span>entry ${entry.id}${entry.folder_id ? `／folder ${entry.folder_id}` : "（待分類）"}</span></div>`);
  rows.push(`<div class="prov-line"><span class="prov-key">建立</span><span>${esc(entry.created_at ? localDateTime(entry.created_at) : "—")}</span></div>`);
  rows.push(`<div class="prov-line"><span class="prov-key">最後更新</span><span>${esc(entry.updated_at ? localDateTime(entry.updated_at) : "未曾更新")}</span></div>`);

  for (const [k, v] of internal) {
    const shown = k === "_content_hash" ? `${String(v).slice(0, 12)}…` : String(v);
    rows.push(`<div class="prov-line"><span class="prov-key">${esc(PROVENANCE_FIELD_LABELS[k])}</span><span class="prov-mono">${esc(shown)}</span></div>`);
  }

  // AI 動過哪些地方——人工內容與 AI 產出必須分得清楚
  const aiRows = [];
  if (entry.analysis_at || entry.analysis_json) {
    const st = stateLabel(entry.analysis_at);
    aiRows.push(`<div class="prov-line"><span class="prov-key">深度解析</span><span class="${st.cls}">${esc(st.text)}${entry.analysis_model ? `｜模型 ${esc(entry.analysis_model)}` : ""}</span></div>`);
  }
  for (const a of atts) {
    const parts = [];
    if (a.kind === "audio" || a.transcript || a.transcribed_at) {
      const st = stateLabel(a.transcribed_at);
      parts.push(`轉文字：<span class="${st.cls}">${esc(st.text)}</span>`);
    }
    if (a.kind !== "audio" || a.ocr_text || a.ocr_at) {
      const st = stateLabel(a.ocr_at);
      parts.push(`擷取文字：<span class="${st.cls}">${esc(st.text)}</span>`);
    }
    if (a.analysis_at) {
      const st = stateLabel(a.analysis_at);
      parts.push(`深度解析：<span class="${st.cls}">${esc(st.text)}</span>`);
    }
    if (parts.length) {
      aiRows.push(`<div class="prov-line"><span class="prov-key">${esc(a.filename)}</span><span>${parts.join("｜")}</span></div>`);
    }
  }
  // AI 做過什麼、操作履歷各自再收一層：這兩段的長度跟附件數、操作次數成正比，
  // 一筆跑過深度處理的記事可以長到幾十行，攤開來就把「來源是什麼」這個真正
  // 常看的一行擠到看不見。摘要那一行先講結論，要細節再點開。
  const aiBlock = aiRows.length
    ? `<details class="ai-fold"><summary class="prov-sub">AI 對這筆做過什麼（${aiRows.length} 項）</summary>${aiRows.join("")}
       <p class="sub prov-detail">「已判定不需處理」代表跑過但沒有可擷取的內容（例如照片裡沒有文字），不是漏掉——所以不會被重複扣費。</p></details>`
    : `<h4 class="prov-sub">AI 對這筆做過什麼</h4><p class="sub">還沒有任何 AI 處理紀錄。</p>`;

  const historyBlock = historyError
    ? `<h4 class="prov-sub">操作履歷</h4><p class="sub">載入失敗：${esc(historyError)}</p>`
    : history.length
      ? `<details class="ai-fold"><summary class="prov-sub">操作履歷（${history.length} 筆，新到舊，只增不刪）</summary>
         <ul class="prov-history">${history.map((h) =>
           `<li><span class="prov-mono">${esc(localDateTime(h.created_at))}</span> <strong>${esc(h.action)}</strong>${h.detail ? `：${esc(h.detail)}` : ""}</li>`
         ).join("")}</ul></details>`
      : `<h4 class="prov-sub">操作履歷</h4><p class="sub">沒有履歷紀錄（這筆可能建立於履歷功能之前）。</p>`;

  const rawBlock = `
    <details class="prov-raw">
      <summary>原始資料列（Cloudflare D1 實際存的欄位）</summary>
      <p class="sub">超長的文字欄位只顯示開頭並標示總長度，避免整份 OCR 全文塞爆畫面。</p>
      <pre>entries：
${esc(JSON.stringify(clipForRaw(entry), null, 2))}</pre>
      ${atts.length ? `<pre>attachments（${atts.length} 筆）：
${esc(JSON.stringify(atts.map(clipForRaw), null, 2))}</pre>` : ""}
    </details>`;

  box.innerHTML = `<div class="prov-box">${rows.join("")}${aiBlock}${historyBlock}${rawBlock}</div>`;
}

async function loadRelations(entryId) {
  const box = $("e-relations");
  if (!box) return; // modal 可能已經關閉（切換太快）
  try {
    const rels = await api(`/relations?entry_id=${entryId}`);
    if (!rels.length) { box.innerHTML = `<p class="sub">尚無關聯</p>`; return; }
    box.innerHTML = rels.map((r) => {
      const otherId = r.is_from ? r.to_entry_id : r.from_entry_id;
      const arrow = r.is_from ? "→" : "←";
      const where = r.other_folder_name ? `${esc(r.other_folder_type)}｜${esc(r.other_folder_name)}` : "待分類";
      return `<div class="relation-row" data-id="${r.id}">
        <span class="relation-arrow">${arrow}</span>
        <span class="relation-type">${esc(r.relation_type)}</span>
        <a href="#" class="relation-link" data-open="${otherId}">${esc(r.other_title || "（未命名）")}</a>
        <span class="sub">${where}</span>
        ${r.note ? `<span class="sub">「${esc(r.note)}」</span>` : ""}
        <button class="btn small ghost relation-del" data-id="${r.id}" type="button" title="刪除這個關聯">✕</button>
      </div>`;
    }).join("");
    box.querySelectorAll(".relation-link").forEach((el) => {
      el.onclick = (ev) => { ev.preventDefault(); openEntry(Number(el.dataset.open)); };
    });
    box.querySelectorAll(".relation-del").forEach((el) => {
      el.onclick = async () => {
        if (!confirm("確定刪除這個關聯？")) return;
        try {
          await api(`/relations/${el.dataset.id}`, { method: "DELETE" });
          loadRelations(entryId);
        } catch (err) { showToast("刪除關聯失敗：" + err.message); }
      };
    });
  } catch (err) {
    box.innerHTML = `<p class="sub">關聯載入失敗：${esc(err.message)}</p>`;
  }
}

let RELATION_PICKED = null;

function openRelationPicker(fromEntryId, onDone) {
  RELATION_PICKED = null;
  const overlay = $("relation-picker-overlay");
  const input = $("relation-search-input");
  const results = $("relation-search-results");
  const picked = $("relation-picked");
  const typeInput = $("relation-type-input");
  const confirmBtn = $("relation-picker-confirm");
  input.value = "";
  results.innerHTML = "";
  picked.style.display = "none";
  typeInput.value = "";
  $("relation-note-input").value = "";
  confirmBtn.disabled = true;
  overlay.classList.add("open");
  input.focus();

  const runSearch = debounce(async () => {
    const q = input.value.trim();
    if (!q || (RELATION_PICKED && q === RELATION_PICKED.title)) { results.innerHTML = ""; return; }
    try {
      const rows = await api(`/entries/search?q=${encodeURIComponent(q)}&exclude_id=${fromEntryId}`);
      results.innerHTML = rows.length
        ? rows.map((r) => `<div class="relation-result" data-id="${r.id}" data-title="${esc(r.title || "（未命名）")}">
            <strong>${esc(r.title || "（未命名）")}</strong>
            <span class="sub">${r.folder_name ? `${esc(r.folder_type)}｜${esc(r.folder_name)}` : "待分類"}</span>
          </div>`).join("")
        : `<p class="sub">沒有符合的記事</p>`;
      results.querySelectorAll(".relation-result").forEach((el) => {
        el.onclick = () => {
          RELATION_PICKED = { id: Number(el.dataset.id), title: el.dataset.title };
          $("relation-picked-title").textContent = RELATION_PICKED.title;
          picked.style.display = "";
          results.innerHTML = "";
          input.value = RELATION_PICKED.title;
          confirmBtn.disabled = !typeInput.value.trim();
        };
      });
    } catch (err) {
      results.innerHTML = `<p class="sub">搜尋失敗：${esc(err.message)}</p>`;
    }
  }, 300);
  input.oninput = runSearch;
  typeInput.oninput = () => { confirmBtn.disabled = !RELATION_PICKED || !typeInput.value.trim(); };

  const close = () => { overlay.classList.remove("open"); input.oninput = null; typeInput.oninput = null; };
  $("relation-picker-cancel").onclick = close;
  confirmBtn.onclick = async () => {
    if (!RELATION_PICKED || !typeInput.value.trim()) return;
    confirmBtn.disabled = true;
    try {
      await api("/relations", {
        method: "POST",
        body: JSON.stringify({
          from_entry_id: fromEntryId,
          to_entry_id: RELATION_PICKED.id,
          relation_type: typeInput.value.trim(),
          note: $("relation-note-input").value.trim(),
        }),
      });
      showToast("已新增關聯");
      close();
      onDone();
    } catch (err) {
      showToast("新增關聯失敗：" + err.message);
      confirmBtn.disabled = false;
    }
  };
}

// 🪄 一鍵整理：這筆紀錄還沒轉文字的錄音全部轉、還沒擷取文字的照片全部擷取。
// 先錄音後照片——照片的【對話關聯】需要逐字稿先就位。失敗跳過，可個別重試。
async function processEntryAttachments(id, btn) {
  if (!TRANSCRIBE_ENABLED) { showToast("尚未啟用 AI 功能"); return; }
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    const e = await api(`/entries/${id}`);
    // 「處理過但結果是空的」（transcribed_at/ocr_at 有時間戳）不算待整理，不重跑
    const audioTodo = (e.attachments || []).filter((a) => a.kind === "audio" && !a.transcript && !a.transcribed_at);
    const photoTodo = (e.attachments || []).filter((a) => (a.kind === "photo" || isPdfAtt(a) || isNativeDocAtt(a)) && !a.ocr_text && !a.ocr_at);
    const total = audioTodo.length + photoTodo.length;
    if (!total) { showToast("沒有需要整理的附件，都處理過了"); return; }
    let done = 0;
    let failed = 0;
    const errCounts = new Map(); // 各種失敗原因各出現幾次，跑完常駐顯示（toast 幾秒就消失，來不及看）
    let quotaHit = false; // Cloudflare AI 每日額度用完（4006）就立刻停，不再逐筆撞牆
    const queue = [
      ...audioTodo.map((a) => ({ a, ep: "transcribe" })),
      ...photoTodo.map((a) => ({ a, ep: "ocr" })),
    ];
    let gotText = 0;
    let gotEmpty = 0;
    const processedIds = [];
    for (const { a, ep } of queue) {
      btn.textContent = `🪄 ${++done}/${total}`;
      try {
        const res = await api(`/attachments/${a.id}/${ep}`, { method: "POST", body: "{}" });
        const resultText = (res.text ?? res.ocr_text ?? "").trim();
        if (resultText) gotText++; else gotEmpty++;
        processedIds.push(String(a.id));
      } catch (err) {
        failed++;
        errCounts.set(err.message, (errCounts.get(err.message) || 0) + 1);
        console.error(`整理失敗 [${a.filename}]`, err);
        if (/4006|neuron/i.test(err.message)) { quotaHit = true; break; }
      }
    }
    const errSummary = [...errCounts.entries()].map(([m, c]) => `${m}（×${c}）`).join("；");
    const okSummary = `有內容 ${gotText} 筆・無內容 ${gotEmpty} 筆`;
    await openEntry(id); // 先重新渲染，再把摘要寫進狀態欄（否則會被重繪洗掉）
    // 這次剛整理的附件標綠邊條＋自動展開結果，一眼看到新結果
    for (const pid of processedIds) {
      const item = document.querySelector(`.att-item[data-id="${pid}"]`);
      if (!item) continue;
      item.classList.add("just-processed");
      item.querySelectorAll("details.att-ai").forEach((d) => { d.open = true; });
    }
    const statusEl = $("e-upload-status");
    if (quotaHit) {
      showToast(`⛔ Cloudflare AI 每日免費額度已用完，已停止整理`);
      if (statusEl) statusEl.textContent = `⛔ 額度用完（台北早上 8 點重置後再按一次續跑）`;
    } else if (failed) {
      showToast(`整理完成，${failed} 筆失敗（原因見按鈕旁）`);
      if (statusEl) statusEl.textContent = `⚠️ ${failed} 筆失敗：${errSummary}${processedIds.length ? `｜成功 ${processedIds.length} 筆（${okSummary}），結果標綠在下方 ↓` : ""}`;
    } else {
      showToast(`整理完成：${total} 筆`);
      if (statusEl) statusEl.textContent = `✓ 本次整理 ${total} 筆：${okSummary}，結果標綠在下方 ↓`;
    }
  } catch (err) {
    showToast("整理失敗：" + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "🪄 Cloudflare AI 整理";
  }
}

// 🔬 Tier 2 深度處理：手動指定單一 PDF 才會跑，絕不背景全庫批次（見 DATA-MODEL.md）。
// Cloudflare Worker 沒有 PDF 渲染能力，這步只能在瀏覽器端用 pdf.js 把每一頁畫成圖片，
// 再把每張頁面圖丟進既有的照片 OCR 流程——向量圖表跟排版化的技術參數文字都變成看得見
// 的像素，Llama Vision 抄得到，也自動進搜尋索引，不用另外蓋一套 Tier 2 儲存/搜尋機制。
// v243 PDF 圖面轉高清圖片：專利網頁上的圖常只有 300 像素寬的小圖，PDF 原檔裡才是完整圖面。
// 在瀏覽器用 pdf.js 把「圖面頁」畫成大圖（寬約 2400px），直接上傳到同一筆紀錄的同一個資料夾，
// 不經過電腦下載、也不呼叫 AI（不耗額度）。圖面頁＝文字少於 300 字的頁面；掃描檔沒有文字層時就全部頁面。
async function renderPdfDrawings(entryId, pdfAtt, { onProgress = () => {}, maxPages = 40 } = {}) {
  if (!window.pdfjsLib?.getDocument) throw new Error("PDF 渲染程式庫還沒載入，請稍後再試");
  if (!pdfjsLib.GlobalWorkerOptions.workerSrc) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js";
  }
  onProgress("下載 PDF…");
  const fileRes = await fetch(fileUrlForKey(pdfAtt.key));
  if (!fileRes.ok) throw new Error(`讀取 PDF 失敗（HTTP ${fileRes.status}）`);
  const pdf = await pdfjsLib.getDocument({ data: await fileRes.arrayBuffer() }).promise;
  const entry = await api(`/entries/${entryId}`);
  const existing = new Set((entry.attachments || []).map((a) => a.filename));
  // 先找圖面頁：文字項目很少的頁面
  const sparse = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const text = await page.getTextContent();
    // 用字數判斷（pdf.js 會把同一行的字合併成少數幾個項目，項目數不準）：文字頁通常上千字，圖面頁只有幾個標號
    if (text.items.reduce((n, item) => n + String(item.str || "").length, 0) < 300) sparse.push(p);
  }
  const pages = (sparse.length ? sparse : Array.from({ length: pdf.numPages }, (_, i) => i + 1)).slice(0, maxPages);
  let made = 0;
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    const name = `圖面-p${String(p).padStart(2, "0")}.png`;
    if (existing.has(name)) continue;
    onProgress(`轉高清圖片 ${i + 1}/${pages.length}…`);
    const page = await pdf.getPage(p);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(4, Math.max(2, 2400 / base.width));
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("畫布輸出失敗");
    const uploaded = await putFile(entryId, blob, name, null, {});
    if (!uploaded?.duplicate) made++;
  }
  return { made, pages: pages.length, total: pdf.numPages };
}

async function deepProcessPdf(entryId, pdfAtt, btn, existingPages = [], onComplete = null) {
  if (!window.pdfjsLib) { showToast("PDF 渲染程式庫載入失敗，請檢查網路連線後重新整理頁面再試"); return; }
  if (btn.disabled) return;
  btn.disabled = true;
  const label = btn.textContent;
  const finish = async () => {
    if (typeof onComplete === "function") await onComplete();
    else await openEntry(entryId);
  };
  try {
    if (!pdfjsLib.GlobalWorkerOptions.workerSrc) {
      pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js";
    }
    btn.textContent = "下載 PDF…";
    const fileRes = await fetch(fileUrlForKey(pdfAtt.key));
    if (!fileRes.ok) throw new Error(`下載 PDF 失敗（HTTP ${fileRes.status}）`);
    const pdf = await pdfjsLib.getDocument({ data: await fileRes.arrayBuffer() }).promise;
    const total = pdf.numPages;
    // 記下這份 PDF「實際」有幾頁（pdf.js 讀出來的真數字），用來跟目錄推算的
    // 頁數比對、抓節錄版——即使這次沒有新頁面要處理也要記，不然永遠沒機會存到
    if (Number(pdfAtt.total_pages) !== total) {
      await api(`/attachments/${pdfAtt.id}`, { method: "PUT", body: JSON.stringify({ total_pages: total }) }).catch(() => {});
      pdfAtt.total_pages = total;
    }
    const completedPageNos = new Set(existingPages.filter((a) => a.ocr_at).map((a) => Number(a.page_no)));
    const pendingCount = Math.max(0, total - completedPageNos.size);
    if (!pendingCount) {
      showToast(`深度處理已完成：${total} 頁都已有結果，不會重複扣額度`);
      await finish(); // total_pages 可能剛補上，重繪才會秀出節錄版偵測結果
      return;
    }
    if (total > 40 && !confirm(`這份 PDF 有 ${total} 頁，已有 ${completedPageNos.size} 頁完成，尚有 ${pendingCount} 頁。接續處理只會執行未完成頁面，確定繼續嗎？`)) {
      return;
    }
    // 同一頁若因舊版重跑而有重複附件，優先取已有 OCR 狀態的那一筆。
    const existingByPage = new Map();
    for (const a of existingPages) {
      const pageNo = Number(a.page_no);
      const current = existingByPage.get(pageNo);
      if (!current || (!current.ocr_at && a.ocr_at)) existingByPage.set(pageNo, a);
    }
    let done = 0, skipped = 0, failed = 0;
    const baseName = pdfAtt.filename.replace(/\.pdf$/i, "");
    for (let p = 1; p <= total; p++) {
      try {
        const existing = existingByPage.get(p);
        if (existing?.ocr_at) { skipped++; continue; }
        let attachmentId = existing?.id;
        if (!attachmentId) {
          btn.textContent = `渲染第 ${p}/${total} 頁…`;
          const page = await pdf.getPage(p);
          const viewport = page.getViewport({ scale: 2 }); // scale 2：解析度足夠給 OCR 辨識文字
          const canvas = document.createElement("canvas");
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
          const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
          if (!blob) throw new Error("畫布輸出失敗");
          const uploaded = await putFile(entryId, blob, `${baseName}-p${p}.png`, null, { sourcePdfId: pdfAtt.id, pageNo: p });
          attachmentId = uploaded.id;
        }
        btn.textContent = `辨識第 ${p}/${total} 頁…`;
        await api(`/attachments/${attachmentId}/ocr`, { method: "POST", body: "{}" });
        done++;
      } catch (err) {
        failed++;
        console.error(`Tier 2 第 ${p} 頁失敗`, err);
        if (/4006|429|neuron|budget|額度|上限/i.test(err.message || "")) {
          showToast("⛔ AI 額度或預算保護已啟動，接續處理已停止（完成頁面已保留）");
          break;
        }
      }
    }
    showToast(`接續處理完成：新完成 ${done} 頁、跳過 ${skipped} 頁${failed ? `、失敗 ${failed} 頁` : ""}`);
    await finish();
  } catch (err) {
    showToast("深度處理失敗：" + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

// 詳情頁開啟時鎖住底層頁面捲動（iOS Safari 光 overflow:hidden 不夠，
// 要用 position:fixed 才真的鎖得住），關閉時還原原本的捲動位置
function lockBodyScroll() {
  if (document.body.classList.contains("modal-open")) return; // 重複開啟（整理後刷新）時別把捲動位置蓋成 0
  document.body.dataset.scrollY = String(window.scrollY);
  document.body.style.top = `-${window.scrollY}px`;
  document.body.classList.add("modal-open");
}
function unlockBodyScroll() {
  document.body.classList.remove("modal-open");
  document.body.style.top = "";
  window.scrollTo(0, Number(document.body.dataset.scrollY || 0));
}

// ---------- 站內圖片檢視器 ----------
// 照片原本是 <a target="_blank"> 開原始圖片 URL。在 PWA（display:standalone）裡
// 那會變成一個沒有瀏覽器介面的畫面：沒有返回、沒有關閉，只能強制關掉 App。
// 改成在覆蓋層裡看，關閉鈕永遠在。

// 開圖片時如果底層已經有其他 modal 開著（例如檔案詳情），關圖片時就不能解鎖
// 底層捲動——那個 modal 還開著。記住是不是由圖片檢視器自己鎖的。
let IMAGE_VIEWER_LOCKED_SCROLL = false;

function openImageViewer(url, filename, attachmentId, rotation) {
  const overlay = $("image-viewer-overlay");
  const img = $("image-viewer-img");
  img.src = url;
  img.alt = filename || "照片";
  img.dataset.id = attachmentId || "";
  img.dataset.rotation = Number(rotation) || 0;
  $("image-viewer-name").textContent = filename || "";
  $("image-viewer-open").href = url;
  const rotateBtn = $("image-viewer-rotate");
  if (rotateBtn) rotateBtn.hidden = !attachmentId;
  overlay.classList.add("open");
  if (!document.body.classList.contains("modal-open")) {
    lockBodyScroll();
    IMAGE_VIEWER_LOCKED_SCROLL = true;
  }
}

function closeImageViewer() {
  const overlay = $("image-viewer-overlay");
  if (!overlay.classList.contains("open")) return;
  overlay.classList.remove("open");
  $("image-viewer-img").src = ""; // 放掉大圖記憶體
  if (IMAGE_VIEWER_LOCKED_SCROLL) {
    unlockBodyScroll();
    IMAGE_VIEWER_LOCKED_SCROLL = false;
  }
}

// 旋轉只改 attachments.rotation 這個顯示用中繼資料，R2 原始檔完全不動
// （raw data 只增不刪）。轉完同時更新縮圖列裡同一張照片，不用整頁重新整理。
async function rotateCurrentImage() {
  const img = $("image-viewer-img");
  const id = Number(img.dataset.id || 0);
  if (!id) return;
  const btn = $("image-viewer-rotate");
  if (btn) btn.disabled = true;
  try {
    const result = await api(`/attachments/${id}/rotate`, { method: "POST", body: "{}" });
    img.dataset.rotation = result.rotation;
    document.querySelectorAll(`.att-thumb[data-id="${id}"]`).forEach((thumb) => {
      thumb.dataset.rotation = result.rotation;
    });
    document.querySelectorAll(`a[data-image-id="${id}"]`).forEach((link) => {
      link.dataset.imageRotation = result.rotation;
    });
  } catch (error) {
    showToast("旋轉失敗：" + error.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function isImageAtt(a) {
  return a.kind === "photo" || /^image\//i.test(a.mime || "");
}

// 把「連到圖片的連結」改成開站內檢視器。保留 href 讓長按／另開分頁仍然可用，
// 只是攔掉一般點擊。
function bindImageLinks(root = document) {
  root.querySelectorAll("a[data-image-url]").forEach((link) => {
    link.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      const row = link.closest(".folder-file-row[data-att-id]");
      if (row && PREVIEW_ENABLED && matchMedia("(min-width: 1000px)").matches) {
        showFilePreview(filePreviewArgsFromRow(row))
          .catch((error) => showToast("開啟檔案失敗：" + error.message));
        return;
      }
      openImageViewer(link.dataset.imageUrl, link.dataset.imageName || "", link.dataset.imageId, link.dataset.imageRotation);
    };
  });
}

function closeEntry() {
  FOCUSED_FILE = null;
  // 檔案詳情關掉之後，它註冊的分類刷新函式就失效了（指向已被替換掉的 DOM），
  // 這裡清掉，避免之後從首頁改分類時去刷新一個已經不存在的下拉
  FILE_CATEGORY_REFRESH = null;
  $("entry-overlay").classList.remove("open");
  unlockBodyScroll();
}

function plainEntryBody(entry) {
  const value = String(entry?.body || "");
  if (entry?.body_format !== "html") return value;
  const holder = document.createElement("div");
  holder.innerHTML = value;
  return holder.textContent || "";
}

function hasLegacyRecordingFields(entry) {
  let fields = {};
  try { fields = JSON.parse(entry?.fields_json || "{}"); } catch { return true; }
  return Object.entries(fields)
    .some(([key, value]) => !key.startsWith("_") && String(value || "").trim());
}

async function openRecordingEditor(entryId) {
  entryId = Number(entryId || 0);
  if (!entryId) return;
  return usesDesktopRightPane() ? showEntryEditor(entryId) : openEntry(entryId);
}

async function loadRecordingEditor(entryId) {
  return openRecordingEditor(entryId);
}

async function openRecordingManager(entryId) {
  // 舊呼叫點的相容別名。不可再把右欄換成第二套「錄音管理編輯器」；⋯ 只開
  // 操作選單，關掉後底下仍是同一份 Word 文件。
  return openRecordingActions(entryId);
}

async function renderRecordingManager(entryId, entry, audio) {
  if ($("entry-overlay")?.classList.contains("open")) closeEntry();
  const photos = (entry.attachments || []).filter((item) => item.kind === "photo" && !item.source_pdf_id);
  const body = $("folder-preview-body");
  setFolderPreviewTitle(`管理｜${entry.title || "錄音"}`);
  clearFolderPreviewEditorToolbar();
  body.innerHTML = `<div class="recording-editor preview-editor">
    <section class="preview-management-panel recording-editor-management">
      <strong>原始錄音（${audio.length} 段）</strong>
      <p class="sub">正文統一在 Word 文件編輯；此處只管理原始資料與重新整理。</p>
      <div class="recording-editor-audio">${audio.map((item, index) => `<section>
        <div class="recording-editor-segment-head"><strong>${audio.length > 1 ? `第 ${index + 1} 段` : "錄音"}</strong><span>${esc(item.filename)}｜${esc(fmtBytes(item.size))}${Number(item.duration_secs) > 0 ? `｜${esc(fmtSecs(item.duration_secs))}` : ""}</span></div>
        <audio controls preload="metadata" src="${fileUrlForKey(item.key)}"></audio>
        <div><a class="recording-download" href="${fileUrlForKey(item.key)}" download="${esc(item.filename)}">下載原始錄音</a>
        <button class="btn small danger recording-manager-audio-delete" type="button" data-audio-id="${item.id}" data-filename="${esc(item.filename)}">刪除此段</button></div>
      </section>`).join("")}</div>
    </section>
    ${photos.length ? `<section class="preview-management-panel"><strong>原始照片（${photos.length} 張）</strong>
      <div class="recording-editor-photos">${photos.map((item) => `<a href="${fileUrlForKey(item.key)}" download="${esc(item.filename)}"><img src="${fileUrlForKey(item.key)}" alt="${esc(item.filename)}"><span>${esc(item.filename)}｜${esc(fmtSecs(item.offset_secs || 0))}</span></a>`).join("")}</div>
    </section>` : ""}
    <section class="preview-management-panel"><strong>資料包操作</strong><div class="preview-management-actions">
      <button class="btn small" id="recording-manager-compose" type="button">依時間軸整理圖文</button>
      <button class="btn small" id="recording-manager-transcribe" type="button">重新轉錄全部</button>
      <button class="btn small" id="recording-manager-move" type="button">移動資料包</button>
      <button class="btn small danger" id="recording-manager-delete" type="button">刪除資料包</button>
    </div></section>
  </div>`;
  $("folder-preview-open").hidden = true;
  $("folder-preview-save").hidden = true;
  $("folder-preview-edit").hidden = false;
  $("folder-preview-edit").textContent = "返回文件";
  $("folder-preview-edit").onclick = () => showEntryEditor(entryId).catch((error) => showToast("返回文件失敗：" + error.message));
  $("folder-preview-manage").disabled = true;
  $("folder-preview-manage").onclick = null;

  $("recording-manager-compose").onclick = async () => {
    const button = $("recording-manager-compose");
    button.disabled = true;
    try {
      const result = await api(`/entries/${entryId}/compose-timeline`, { method: "POST", body: "{}" });
      if (result.updated) showToast("已依錄音時間軸整理圖文");
      else if (result.reason === "manual_body") showToast("文件已有人工修改，已保留原文，沒有覆蓋");
      else showToast("目前沒有可整理的逐字稿或照片");
      await showEntryEditor(entryId);
    } catch (error) { showToast("整理圖文失敗：" + error.message); button.disabled = false; }
  };
  $("recording-manager-transcribe").onclick = async () => {
    if (!confirm(`重新轉錄 ${audio.length} 段錄音？\n\n會使用 Cloudflare AI 額度；人工修改過的 Word 文件不會被覆蓋。`)) return;
    const button = $("recording-manager-transcribe");
    button.disabled = true;
    try {
      for (let index = 0; index < audio.length; index++) {
        button.textContent = `轉錄中 ${index + 1}/${audio.length}`;
        await api(`/attachments/${audio[index].id}/transcribe`, { method: "POST", body: "{}" });
      }
      showToast("錄音已重新轉錄並整理");
      await refreshFolderView();
      await showEntryEditor(entryId);
    } catch (error) { showToast("重新轉錄失敗：" + error.message); button.disabled = false; button.textContent = "重新轉錄全部"; }
  };
  $("recording-manager-move").onclick = async () => {
    const picked = await openFolderPicker({ title: "移動錄音資料包", desc: `把「${entry.title || "錄音"}」連同音訊、逐字稿及照片一起移到哪裡？`, currentId: entry.folder_id || null, allowInbox: true });
    if (!picked) return;
    try {
      if (picked.id === null) await api(`/entries/${entryId}`, { method: "PUT", body: JSON.stringify({ folder_id: null }) });
      else await moveInboxEntry(entryId, picked.id, entry.folder_id || null);
      showToast("錄音資料包已移動"); await refreshFolderView(); clearFilePreview("錄音資料包已移動，請重新選取。");
    } catch (error) { showToast("移動失敗：" + error.message); }
  };
  $("recording-manager-delete").onclick = async () => {
    if (!confirm(`將「${entry.title || "錄音"}」整個資料包移到垃圾桶？\n\n音訊、逐字稿與照片會一起移入，可隨時還原。`)) return;
    try { await api(`/entries/${entryId}`, { method: "DELETE" }); showToast("錄音資料包已移到垃圾桶"); await refreshFolderView(); clearFilePreview("錄音資料包已移到垃圾桶。"); }
    catch (error) { showToast("刪除失敗：" + error.message); }
  };
  body.querySelectorAll(".recording-manager-audio-delete").forEach((button) => {
    button.onclick = async () => {
      if (!confirm(`確定刪除「${button.dataset.filename || "這段錄音"}」？此操作無法復原。`)) return;
      button.disabled = true;
      try { await api(`/attachments/${button.dataset.audioId}`, { method: "DELETE" }); showToast("已刪除錄音段"); await refreshFolderView(); await openRecordingManager(entryId); }
      catch (error) { showToast("刪除錄音失敗：" + error.message); button.disabled = false; }
    };
  });
}

async function renderRecordingEditor(entryId, entry, audio) {
  if ($("entry-overlay")?.classList.contains("open")) closeEntry();
  const body = $("folder-preview-body");
  setFolderPreviewTitle(`編輯｜${entry.title || "錄音"}`);
  clearFolderPreviewEditorToolbar();
  body.innerHTML = `<form class="recording-editor preview-editor" id="recording-preview-editor">
      <label for="recording-edit-title">名稱</label>
      <input id="recording-edit-title" maxlength="160" value="${esc(entry.title || "")}" />
      <section class="recording-editor-combined">
        <div><strong>完整轉錄</strong><span>${audio.filter((item) => String(item.transcript || "").trim()).length}/${audio.length} 段已完成</span></div>
        <button class="btn small" id="recording-edit-full-transcript" type="button" ${recordingPreviewTranscript(audio) ? "" : "disabled"}>開啟／一鍵複製</button>
      </section>
      <details class="recording-edit-fold">
        <summary>✏️ 速記</summary>
        <div class="recording-edit-fold-body"><textarea id="recording-edit-note" placeholder="會議重點、待辦或錄音備註">${esc(plainEntryBody(entry))}</textarea></div>
      </details>
      <details class="recording-edit-fold">
        <summary>🎙️ 錄音（${audio.length} 段）</summary>
        <div class="recording-edit-fold-body recording-editor-audio">${audio.map((item, index) => `<section>
          <div class="recording-editor-segment-head"><strong>${audio.length > 1 ? `第 ${index + 1} 段` : "錄音"}</strong><span>${esc(item.filename)}｜${esc(fmtBytes(item.size))}${Number(item.duration_secs) > 0 ? `｜${esc(fmtSecs(item.duration_secs))}` : ""}</span></div>
          <audio controls preload="metadata" src="${fileUrlForKey(item.key)}"></audio>
          <button class="btn small danger recording-audio-delete" type="button" data-audio-id="${item.id}" data-filename="${esc(item.filename)}">刪除這段錄音</button>
        </section>`).join("")}</div>
      </details>
      <details class="recording-edit-fold">
        <summary>📝 逐字稿（${audio.length} 段）</summary>
        <div class="recording-edit-fold-body recording-editor-transcripts">${audio.map((item, index) => `<section>
          <div class="recording-editor-segment-head"><strong>${audio.length > 1 ? `第 ${index + 1} 段` : "逐字稿"}</strong><span>${esc(item.filename)}</span></div>
          <textarea class="recording-transcript-input" data-audio-id="${item.id}" placeholder="尚無逐字稿">${esc(item.transcript || "")}</textarea>
        </section>`).join("")}</div>
      </details>
      <section class="preview-management-panel recording-editor-management">
        <strong>錄音資料包管理</strong>
        <p class="sub">音訊、逐字稿與照片仍保留在同一資料包。</p>
        <div class="preview-management-actions">
          <button class="btn small" id="recording-edit-transcribe" type="button">重新轉錄全部</button>
          <button class="btn small" id="recording-edit-move" type="button">移動資料包</button>
          <button class="btn small danger" id="recording-edit-delete" type="button">刪除資料包</button>
        </div>
        <div class="recording-editor-downloads">${audio.map((item, index) => `<a href="${fileUrlForKey(item.key)}" download="${esc(item.filename)}">下載${audio.length > 1 ? `第 ${index + 1} 段` : "錄音"}｜${esc(item.filename)}</a>`).join("")}</div>
      </section>
    </form>`;
  const returnToPreview = () => showRecordingPreview(entryId).catch((error) => showToast("預覽失敗：" + error.message));
  $("folder-preview-open").hidden = false;
  $("folder-preview-open").textContent = audio.length === 1 ? "下載錄音" : "下載第 1 段";
  $("folder-preview-open").href = fileUrlForKey(audio[0].key);
  $("folder-preview-open").setAttribute("download", audio[0].filename || "recording");
  $("folder-preview-edit").hidden = false;
  $("folder-preview-edit").textContent = "取消";
  $("folder-preview-edit").onclick = returnToPreview;
  $("folder-preview-save").hidden = false;
  $("folder-preview-save").onclick = () => $("recording-preview-editor").requestSubmit();
  $("folder-preview-manage").disabled = true;
  $("folder-preview-manage").onclick = null;
  $("recording-edit-full-transcript").onclick = () => openRecordingTranscriptDialog(entry.title, audio);
  body.querySelectorAll(".recording-audio-delete").forEach((button) => {
    button.onclick = async () => {
      const filename = button.dataset.filename || "這段錄音";
      if (!confirm(`確定刪除「${filename}」？\n\n只刪除這一段音訊及其逐字稿；同一資料包的速記、照片和其他錄音不受影響。此操作無法復原。`)) return;
      button.disabled = true;
      button.textContent = "刪除中…";
      try {
        await api(`/attachments/${button.dataset.audioId}`, { method: "DELETE" });
        showToast(`已刪除「${filename}」`);
        await refreshFolderView();
        const fresh = await api(`/entries/${entryId}`);
        const remainingAudio = (fresh.attachments || []).filter((item) => item.kind === "audio" && !item.source_pdf_id);
        if (remainingAudio.length) await renderRecordingEditor(entryId, fresh, remainingAudio);
        else clearFilePreview("錄音檔已全部刪除；資料包中的速記或其他附件仍保留。");
      } catch (error) {
        showToast("刪除錄音失敗：" + error.message);
        button.disabled = false;
        button.textContent = "刪除這段錄音";
      }
    };
  });
  $("recording-edit-transcribe").onclick = async () => {
    if (!confirm(`重新轉錄 ${audio.length} 段錄音？\n\n目前逐字稿會被覆蓋，並使用 Cloudflare AI 額度。`)) return;
    const button = $("recording-edit-transcribe");
    button.disabled = true;
    try {
      for (let index = 0; index < audio.length; index++) {
        button.textContent = `轉錄中 ${index + 1}/${audio.length}`;
        await api(`/attachments/${audio[index].id}/transcribe`, { method: "POST", body: "{}" });
      }
      showToast("錄音已重新轉錄");
      await refreshFolderView();
      await openRecordingEditor(entryId);
    } catch (error) {
      showToast("重新轉錄失敗：" + error.message);
      button.disabled = false;
      button.textContent = "重新轉錄全部";
    }
  };
  $("recording-edit-move").onclick = async () => {
    const picked = await openFolderPicker({
      title: "移動錄音資料包",
      desc: `把「${entry.title || "錄音"}」連同音訊、逐字稿及照片一起移到哪裡？`,
      currentId: entry.folder_id || null,
      allowInbox: true,
    });
    if (!picked) return;
    try {
      if (picked.id === null) {
        await api(`/entries/${entryId}`, { method: "PUT", body: JSON.stringify({ folder_id: null }) });
        showToast("錄音資料包已移回待分類");
      } else {
        await moveInboxEntry(entryId, picked.id, entry.folder_id || null);
      }
      await refreshFolderView();
      clearFilePreview("錄音資料包已移動，請從左側資料夾重新選取。");
    } catch (error) { showToast("移動失敗：" + error.message); }
  };
  $("recording-edit-delete").onclick = async () => {
    if (!confirm(`將「${entry.title || "錄音"}」整個資料包移到垃圾桶？\n\n音訊、逐字稿與照片會一起移入，可隨時還原。`)) return;
    try {
      await api(`/entries/${entryId}`, { method: "DELETE" });
      showToast("錄音資料包已移到垃圾桶");
      await refreshFolderView();
      clearFilePreview("錄音資料包已移到垃圾桶。");
    } catch (error) { showToast("刪除失敗：" + error.message); }
  };
  $("recording-preview-editor").onsubmit = async (event) => {
    event.preventDefault();
    const button = $("folder-preview-save");
    const title = $("recording-edit-title").value.trim();
    if (!title) { showToast("名稱不可空白"); return; }
    button.disabled = true;
    button.textContent = "儲存中…";
    try {
      await api(`/entries/${entryId}`, {
        method: "PUT",
        body: JSON.stringify({ title, body: $("recording-edit-note").value.trim(), body_format: "text" }),
      });
      for (const textarea of body.querySelectorAll(".recording-transcript-input")) {
        await api(`/attachments/${textarea.dataset.audioId}`, {
          method: "PUT",
          body: JSON.stringify({ transcript: textarea.value.trim() }),
        });
      }
      showToast("錄音名稱、速記與逐字稿已儲存");
      await refreshFolderView();
      if (PREVIEW_ENABLED && matchMedia("(min-width: 1000px)").matches) await showRecordingPreview(entryId);
    } catch (error) {
      showToast("錄音儲存失敗：" + error.message);
      button.disabled = false;
      button.textContent = "儲存";
    }
  };
}

async function openRecordingActions(entryId) {
  entryId = Number(entryId || 0);
  if (!entryId) return;
  FOCUSED_FILE = null;
  const entry = await api(`/entries/${entryId}`);
  const audio = (entry.attachments || []).filter((item) => item.kind === "audio" && !item.source_pdf_id);
  if (!audio.length) return openEntry(entryId);
  const status = recordingStatus(audio);
  const transcribeAction = recordingTranscribeAction(status, audio);
  const transcribeButton = `<button class="recording-action" id="recording-action-transcribe" type="button" ${transcribeAction.disabled ? "disabled" : ""}><span>📝</span><strong>${esc(transcribeAction.label)}</strong><small>${esc(transcribeAction.description)}</small></button>`;
  const transcribeControl = transcribeAction.mode === "repeat"
    ? `<details class="recording-advanced-actions"><summary>進階操作</summary><p class="sub">逐字稿已完成，通常不需要再次轉錄。</p>${transcribeButton}</details>`
    : transcribeButton;
  const legacy = hasLegacyRecordingFields(entry);
  const modal = $("entry-modal");
  modal.innerHTML = `
    <div class="modal-close-float"><button class="btn small ghost" id="recording-actions-close" type="button" aria-label="關閉錄音操作">✕</button></div>
    <div class="detail-head"><div><h2 style="margin:0;overflow-wrap:anywhere">${esc(entry.title || "錄音")}</h2><p class="recording-status-summary">錄音資料包｜${audio.length} 段 <span class="recording-status ${status.tone}">${esc(status.label)}</span>${status.detail ? `<span class="recording-status-detail">${esc(status.detail)}</span>` : ""}</p></div></div>
    <div class="recording-action-list">
      <button class="recording-action" id="recording-action-edit" type="button"><span>✏️</span><strong>返回文件編輯</strong><small>使用同一個 Word 編輯器</small></button>
      ${transcribeControl}
      <button class="recording-action" id="recording-action-compose" type="button"><span>🧩</span><strong>依時間軸整理圖文</strong><small>已有人工修改的文件不會被覆蓋</small></button>
      <button class="recording-action" id="recording-action-move" type="button"><span>📂</span><strong>移動</strong><small>音訊、逐字稿及照片一起移動</small></button>
      <section class="recording-download-list"><h3>⬇️ 原始錄音</h3>${audio.map((item, index) => `<div class="recording-action-audio-row">
        <a href="${fileUrlForKey(item.key)}" download="${esc(item.filename)}">${audio.length > 1 ? `第 ${index + 1} 段｜` : ""}${esc(item.filename)} <small>${esc(fmtBytes(item.size))}</small></a>
        <button class="btn small danger recording-action-audio-delete" type="button" data-audio-id="${item.id}" data-filename="${esc(item.filename)}">刪除此段</button>
      </div>`).join("")}</section>
      <button class="recording-action danger" id="recording-action-delete" type="button"><span>🗑️</span><strong>刪除</strong><small>整個資料包移到垃圾桶，可隨時還原</small></button>
    </div>
    ${legacy ? `<details class="recording-legacy-fallback"><summary>舊資料相容工具</summary><p class="sub">只有這筆帶有舊欄位，因此保留舊版資料框供核對。</p><button class="btn small" id="recording-open-legacy" type="button">開啟舊版資料框</button></details>` : ""}`;
  $("entry-overlay").classList.add("open");
  lockBodyScroll();
  $("recording-actions-close").onclick = closeEntry;
  $("recording-action-edit").onclick = () => {
    closeEntry();
    openRecordingEditor(entryId).catch((error) => showToast("開啟編輯失敗：" + error.message));
  };
  $("recording-action-compose").onclick = async () => {
    const button = $("recording-action-compose");
    button.disabled = true;
    try {
      const result = await api(`/entries/${entryId}/compose-timeline`, { method: "POST", body: "{}" });
      if (result.updated) showToast("已依錄音時間軸整理圖文");
      else if (result.reason === "manual_body") showToast("文件已有人工修改，已保留原文");
      else showToast("目前沒有可整理的逐字稿或照片");
      closeEntry();
      await refreshFolderView();
      await openRecordingEditor(entryId);
    } catch (error) {
      showToast("整理圖文失敗：" + error.message);
      button.disabled = false;
    }
  };
  $("recording-action-move").onclick = async () => {
    closeEntry();
    await openMoveEntryDialog(entryId, { currentFolderId: entry.folder_id || null, title: entry.title || "錄音" });
  };
  $("recording-action-transcribe").onclick = async () => {
    if (transcribeAction.disabled) return;
    const targets = transcribeAction.targets;
    const overwriteWarning = transcribeAction.mode === "repeat"
      ? "\n\n目前逐字稿會被覆蓋，並使用 Cloudflare AI 額度。"
      : "\n\n會使用 Cloudflare AI 額度。";
    if (!confirm(`${transcribeAction.label} ${targets.length} 段錄音？${overwriteWarning}`)) return;
    const button = $("recording-action-transcribe");
    button.disabled = true;
    button.querySelector("strong").textContent = "轉錄中…";
    try {
      for (let index = 0; index < targets.length; index++) {
        button.querySelector("small").textContent = `正在處理第 ${index + 1} / ${targets.length} 段`;
        await api(`/attachments/${targets[index].id}/transcribe`, { method: "POST", body: "{}" });
      }
      showToast(transcribeAction.mode === "repeat" ? "錄音已重新轉錄" : "錄音轉錄完成");
      closeEntry();
      await refreshFolderView();
      if (PREVIEW_ENABLED && matchMedia("(min-width: 1000px)").matches) await showRecordingPreview(entryId);
    } catch (error) {
      showToast("轉錄失敗：" + error.message);
      button.disabled = false;
      button.querySelector("strong").textContent = transcribeAction.label;
      button.querySelector("small").textContent = transcribeAction.description;
    }
  };
  modal.querySelectorAll(".recording-action-audio-delete").forEach((button) => {
    button.onclick = async () => {
      if (!confirm(`確定刪除「${button.dataset.filename || "這段錄音"}」？此操作無法復原。`)) return;
      button.disabled = true;
      try {
        await api(`/attachments/${button.dataset.audioId}`, { method: "DELETE" });
        showToast("已刪除錄音段");
        closeEntry();
        await refreshFolderView();
        const fresh = await api(`/entries/${entryId}`);
        const remaining = (fresh.attachments || []).filter((item) => item.kind === "audio" && !item.source_pdf_id);
        if (remaining.length) await openRecordingActions(entryId);
        else await openRecordingEditor(entryId);
      } catch (error) {
        showToast("刪除錄音失敗：" + error.message);
        button.disabled = false;
      }
    };
  });
  $("recording-action-delete").onclick = async () => {
    if (!confirm(`將「${entry.title || "錄音"}」整個資料包移到垃圾桶？\n\n音訊、逐字稿與照片會一起移入，可隨時還原。`)) return;
    try {
      await api(`/entries/${entryId}`, { method: "DELETE" });
      showToast("錄音資料包已移到垃圾桶");
      closeEntry();
      await refreshFolderView();
    } catch (error) { showToast("刪除失敗：" + error.message); }
  };
  if (legacy) $("recording-open-legacy").onclick = () => {
    closeEntry();
    openEntry(entryId).catch((error) => showToast("舊資料框開啟失敗：" + error.message));
  };
}

/**
 * 單一檔案的詳情頁。
 *
 * 為什麼不直接用記事詳情：使用者在資料夾裡看到的是「一份一份的檔案」，
 * 而一筆記事可能掛好幾份檔案。點某一份檔案應該只看到那一份的東西
 * （它自己的附屬記事、它自己的醫材分類、只刪它自己），不是整筆記事。
 */
async function openFileDetail(entryId, attachmentId) {
  entryId = Number(entryId || 0);
  attachmentId = Number(attachmentId || 0);
  if (!entryId || !attachmentId) return;
  if (usesDesktopRightPane()) return showFileEditor(entryId, attachmentId);
  return withViewLoading("正在載入檔案…", async () => {
  FOCUSED_FILE = { entryId, attachmentId };

  const entry = await api(`/entries/${entryId}`);
  const sourceAttachments = (entry.attachments || []).filter((item) => !item.source_pdf_id);
  const attachment = sourceAttachments.find((item) => Number(item.id) === attachmentId);
  if (!attachment) {
    closeEntry();
    showToast("這份檔案已不存在");
    await refreshFolderView();
    return;
  }

  // 舊資料相容：以前單一檔案的記事寫在 entries.body，現在改存在 attachments.note。
  // 只有一份檔案時才把舊的 body 當成這份檔案的記事顯示，避免多檔案時張冠李戴。
  const legacyNote = sourceAttachments.length === 1 ? String(entry.body || "").trim() : "";
  const noteValue = String(attachment.note || "").trim() || legacyNote;
  const fileUrl = fileUrlForKey(attachment.key);
  const canDoodle = isPdfAtt(attachment) && typeof window.fieldlogOpenPdfEditor === "function";
  const originalName = attachment.original_filename && attachment.original_filename !== attachment.filename
    ? `<p class="sub">原始檔名：${esc(attachment.original_filename)}</p>` : "";

  const modal = $("entry-modal");
  modal.innerHTML = `
    <div class="modal-close-float"><button class="btn small ghost" id="file-detail-close" type="button" aria-label="關閉檔案" title="關閉檔案">✕</button></div>
    <div class="detail-head"><h2 style="margin:0;overflow-wrap:anywhere">${esc(attachment.filename)}</h2></div>
    <div class="file-primary-actions">
      ${isImageAtt(attachment)
        ? `<a id="file-read-action" href="${fileUrl}" data-image-url="${fileUrl}" data-image-name="${esc(attachment.filename)}">📖 閱讀</a>`
        : `<a id="file-read-action" href="${fileUrl}" target="_blank" rel="noopener" data-drag-file="${esc(attachment.filename)}" data-drag-mime="${esc(attachment.mime || "")}">📖 閱讀</a>`}
      <button id="file-doodle-action" type="button" ${canDoodle ? "" : 'class="disabled" disabled'}>✍️ 塗鴉</button>
      ${isPdfAtt(attachment) ? `<a id="file-download-action" href="${fileUrl}" download="${esc(attachment.filename)}" data-drag-file="${esc(attachment.filename)}" data-drag-mime="${esc(attachment.mime || "")}" title="點一下下載；Chrome／Edge 可直接拖到桌面">⬇️ 下載</a><button id="file-print-action" type="button">🖨️ 列印</button>` : ""}
      <button id="file-move-action" type="button">📂 移動</button>
      <button id="file-category-action" type="button">🏷 分類</button>
      <button id="file-note-action" type="button">📝 Note</button>
      <button id="file-rename-action" type="button">✏️ 重新命名</button>
      <button id="file-share-action" type="button">🔗 分享</button>
    </div>
    <div class="file-category-panel" id="file-category-panel">
      <strong>醫療器材分類</strong>
      <div class="file-category-row">
        <select id="file-device-category"><option value="">讀取分類中…</option></select>
        <button class="btn primary" id="file-category-save" type="button">儲存分類</button>
      </div>
      <p class="file-category-current" id="file-category-current">讀取分類中…</p>
      <p class="sub"><button class="btn small ghost" id="file-category-manage" type="button">⚙️ 管理分類（新增／刪除選項）</button></p>
    </div>
    <p class="sub">${esc(localDateTime(attachment.created_at || entry.created_at))}${CURRENT_FOLDER ? `｜${esc(CURRENT_FOLDER.name)}` : ""}</p>
    ${originalName}
    <div class="file-note-box">
      <label for="file-note">Note 文字（只屬於這一份檔案）</label>
      <textarea id="file-note" placeholder="只屬於這一份檔案的記事">${esc(noteValue)}</textarea>
    </div>
    <div class="file-detail-actions">
      <button class="btn primary" id="file-note-save" type="button">儲存 Note</button>
      <button class="btn small" id="file-normalize-name" type="button">🏷 整理中文檔名</button>
      <span id="e-upload-status" class="sub"></span>
    </div>
    <h3 class="section-title">檔案處理</h3>
    <div id="e-attachments" class="att-list">${attHtml(attachment, entry.attachments || [])}</div>
    <div class="file-detail-danger">
      <button class="btn entry-delete" id="file-delete" type="button">🗑 刪除這份檔案</button>
      <p class="sub">只刪除目前檔案，不刪除其他附件。</p>
    </div>
  `;

  $("entry-overlay").classList.add("open");
  lockBodyScroll();
  $("file-detail-close").onclick = closeEntry;
  $("file-rename-action").onclick = () => renameAttachment(attachmentId, attachment.filename)
    .then(() => FOCUSED_FILE && openFileDetail(entryId, attachmentId))
    .catch((error) => showToast("重新命名失敗：" + error.message));
  $("file-share-action").onclick = () => createReadOnlyShare(entryId, attachmentId).catch((error) => showToast("分享失敗：" + error.message));
  bindAttActions(entryId);
  bindImageLinks(modal);
  setupFileDropZone(modal, (files) => uploadFiles(entryId, files));

  const panel = $("file-category-panel");
  const select = $("file-device-category");
  const current = $("file-category-current");

  $("file-note-action").onclick = () => {
    const textarea = $("file-note");
    textarea.scrollIntoView({ behavior: "smooth", block: "center" });
    textarea.focus();
  };
  $("file-category-action").onclick = () => {
    panel.classList.toggle("open");
    if (panel.classList.contains("open")) select.focus();
  };
  if (canDoodle) {
    $("file-doodle-action").onclick = () => {
      window.fieldlogOpenPdfEditor(entryId, attachment)
        .catch((error) => showToast("開啟塗鴉失敗：" + error.message));
    };
  }
  if ($("file-print-action")) $("file-print-action").onclick = () => {
    printPdfFromUrl(fileUrl).catch((error) => showToast("列印失敗：" + error.message));
  };
  $("file-category-manage").onclick = () => openCategoryManager("device");
  // 拖曳只搬得到「目前資料夾底下的子資料夾」，跨分支、往上一層、從第 4 層搬回
  // 第 1 層都做不到；這顆按鈕走同一支 /attachments/:id/move，但目標可以是任何
  // 一層的任何一個資料夾。
  $("file-move-action").onclick = async () => {
    const picked = await openFolderPicker({
      title: "移動檔案",
      desc: `把「${attachment.filename}」移到哪個資料夾？四層裡的任何一個都可以，已分類的也能再搬。`,
      currentId: entry.folder_id || null,
      allowInbox: false, // 單一檔案的搬移端點只收資料夾；要回待分類請移動整筆記事
    });
    if (!picked?.id) return;
    const target = FOLDERS.find((f) => f.id === picked.id);
    try {
      const result = await api(`/attachments/${attachmentId}/move`, {
        method: "POST",
        body: JSON.stringify({ folder_id: picked.id }),
      });
      showToast(result.moved ? `已移到「${target?.name || "資料夾"}」` : "已經在這個資料夾了");
      FOCUSED_FILE = null;
      closeEntry();
      await refreshFolderView();
    } catch (error) {
      showToast("移動失敗：" + error.message);
    }
  };

  async function renderCategoryOptions() {
    try {
      const result = await api(`/attachments/${attachmentId}/category`);
      select.innerHTML = `<option value="">未分類</option>${(result.categories || [])
        .map((name) => `<option value="${esc(name)}" ${name === result.category ? "selected" : ""}>${esc(name)}</option>`)
        .join("")}`;
      // 分類選項被刪掉、但這份檔案還套著舊分類名稱時，仍要看得到目前的值
      if (result.category && !(result.categories || []).includes(result.category)) {
        select.insertAdjacentHTML("beforeend",
          `<option value="${esc(result.category)}" selected>${esc(result.category)}（已不在分類清單）</option>`);
      }
      current.textContent = `目前分類：${result.category || "未分類"}`;
    } catch (error) {
      current.textContent = "讀取分類失敗：" + error.message;
    }
  }
  renderCategoryOptions();
  FILE_CATEGORY_REFRESH = renderCategoryOptions;

  $("file-category-save").onclick = async () => {
    const button = $("file-category-save");
    button.disabled = true;
    try {
      const result = await api(`/attachments/${attachmentId}/category`, {
        method: "PUT",
        body: JSON.stringify({ category: select.value }),
      });
      current.textContent = `目前分類：${result.category || "未分類"}`;
      showToast("醫療器材分類已儲存");
    } catch (error) {
      showToast("分類儲存失敗：" + error.message);
    } finally {
      button.disabled = false;
    }
  };

  $("file-note-save").onclick = async () => {
    const button = $("file-note-save");
    button.disabled = true;
    try {
      await api(`/attachments/${attachmentId}/note`, {
        method: "PUT",
        body: JSON.stringify({ note: $("file-note").value.trim() }),
      });
      showToast("附屬記事已儲存");
    } catch (error) {
      showToast("記事儲存失敗：" + error.message);
    } finally {
      button.disabled = false;
    }
  };

  $("file-normalize-name").onclick = async () => {
    const button = $("file-normalize-name");
    button.disabled = true;
    button.textContent = "整理中…";
    try {
      const result = await api(`/attachments/${attachmentId}/normalize-name`, { method: "POST", body: "{}" });
      showToast(result.renamed
        ? "已更新中文檔名"
        : result.incomplete_year
          ? "尚未確認年份，請先擷取文字或深度處理"
          : "檔名已是目前可確認的格式");
      await refreshFolderView();
      await openFileDetail(entryId, attachmentId);
    } catch (error) {
      showToast("整理檔名失敗：" + error.message);
      button.disabled = false;
      button.textContent = "🏷 整理中文檔名";
    }
  };

  $("file-delete").onclick = () => {
    removeOneFile(attachmentId, attachment.filename, true)
      .catch((error) => showToast("刪除失敗：" + error.message));
  };
  });
}

function attHtml(a, siblings) {
  const url = fileUrlForKey(a.key);
  const originalName = a.original_filename && a.original_filename !== a.filename
    ? `<div class="att-original">原始名稱：${esc(a.original_filename)}</div>` : "";
  const docIcon = (a.filename || "").toLowerCase();
  const fileIcon = isPdfAtt(a) ? "📕"
    : docIcon.endsWith(".docx") ? "📘" : docIcon.endsWith(".xlsx") ? "📊" : docIcon.endsWith(".pptx") ? "📙"
      : isNativeDocAtt(a) ? "📄" : "📎";
  let preview = `<a href="${url}" target="_blank" rel="noopener" data-drag-file="${esc(a.filename)}" data-drag-mime="${esc(a.mime || "")}">${fileIcon} ${esc(a.filename)}</a>`;
  // 照片點縮圖開站內檢視器（不是 target=_blank——在 PWA 裡那會跳到沒有關閉鈕的畫面）
  if (isImageAtt(a)) {
    const rotation = Number(a.rotation) || 0;
    preview = `<a class="att-photo-link" href="${url}" data-image-url="${url}" data-image-name="${esc(a.filename)}" data-image-id="${a.id}" data-image-rotation="${rotation}"><img class="att-thumb" data-id="${a.id}" data-rotation="${rotation}" src="${url}" loading="lazy" alt="${esc(a.filename)}" /></a>`;
  }
  if (a.kind === "audio") preview = `<audio controls preload="none" src="${url}" style="width:100%;"></audio>`;
  const offset = a.offset_secs !== null && a.offset_secs !== undefined ? `<span class="att-offset">📸 錄音 ${fmtSecs(a.offset_secs)}</span>` : "";
  // AI 整理區塊預設收合，只露一行狀態（附件一多頁面才不會被文字撐爆），點狀態展開全文與操作
  const aiFold = (summary, body) =>
    `<details class="att-ai"><summary>${summary}</summary><div class="att-ai-body">${body}</div></details>`;
  const transcribeBit = a.kind === "audio" && TRANSCRIBE_ENABLED
    ? (a.transcript
      ? aiFold(`📝 已整理｜${esc(clipText(a.transcript, 40))}`,
          `<p class="att-transcript">📝 ${esc(a.transcript)} <a href="#" class="att-transcribe skip-link" data-id="${a.id}" title="重新跑 AI 辨識並覆蓋現有文字（會花額度）——結果亂掉時用">重抄</a></p>`)
      : a.transcribed_at === "skipped"
        ? aiFold(`🚫 不整理`, `<p class="att-transcript skipped">已設為不整理 <a href="#" class="att-transcribe" data-id="${a.id}">還是要辨識</a></p>`)
        : a.transcribed_at === "auto_failed"
          ? aiFold(`⚠️ 自動轉錄失敗`, `<p class="att-transcript">系統不會自動重試，以免重複計費。<a href="#" class="att-transcribe" data-id="${a.id}">手動重試</a></p>`)
          : a.transcribed_at === "processing"
            ? aiFold(`⏳ 自動轉錄中`, `<p class="att-transcript">正在安全轉錄，請稍後重新開啟記事。</p>`)
        : a.transcribed_at
          ? aiFold(`📝 已整理（無語音內容）`, `<p class="att-transcript">辨識過，沒有語音內容 <a href="#" class="att-transcribe" data-id="${a.id}">重新辨識</a></p>`)
          : aiFold(`⏳ 未整理`, `<a href="#" class="att-transcribe" data-id="${a.id}">轉文字</a> <a href="#" class="att-skip skip-link" data-id="${a.id}" data-field="skip_transcribe" title="標成不整理：不呼叫 AI、不佔待整理數，之後可反悔">略過</a>`))
    : "";
  const ocrBit = (a.kind === "photo" || isPdfAtt(a) || isNativeDocAtt(a)) && TRANSCRIBE_ENABLED
    ? (a.ocr_text
      ? aiFold(`🔍 已整理｜${esc(clipText(a.ocr_text, 40))}`,
          `<p class="att-transcript">🔍 ${esc(clipText(a.ocr_text, 600))} <a href="#" class="att-ocr-edit" data-id="${a.id}">編輯</a> <a href="#" class="att-ocr skip-link" data-id="${a.id}" title="重新跑 AI 擷取並覆蓋現有文字（會花額度）——結果亂掉時用">重抄</a></p>`)
      : a.ocr_at === "skipped"
        ? aiFold(`🚫 不整理`, `<p class="att-transcript skipped">已設為不整理 <a href="#" class="att-ocr" data-id="${a.id}">還是要擷取</a></p>`)
        : a.ocr_at
          ? aiFold(`🔍 已整理（沒有文字內容）`, `<p class="att-transcript">擷取過，沒有文字內容 <a href="#" class="att-ocr" data-id="${a.id}">重新擷取</a></p>`)
          : aiFold(`⏳ 未整理`, `<a href="#" class="att-ocr" data-id="${a.id}">🔍 擷取文字</a> <a href="#" class="att-skip skip-link" data-id="${a.id}" data-field="skip_ocr" title="標成不整理：不呼叫 AI、不佔待整理數，之後可反悔">略過</a>`))
    : "";
  // Tier 2 深度處理：只給 PDF，手動觸發，絕不自動全庫跑（見 DATA-MODEL.md）
  const tier2Pages = (siblings || []).filter((x) => x.source_pdf_id === a.id);
  const tier2Count = tier2Pages.length;
  const tier2Done = new Set(tier2Pages.filter((x) => x.ocr_at).map((x) => Number(x.page_no))).size;
  // 節錄版偵測：實際頁數優先用 total_pages（pdf.js 讀到的真數字），還沒跑過深度
  // 處理、拿不到真數字時，退回用「已建立的深度頁面數」頂著用
  const actualPages = a.total_pages || tier2Count || null;
  const tocText = tier2Pages
    .slice().sort((x, y) => Number(x.page_no) - Number(y.page_no))
    .slice(0, 5)
    .map((x) => x.ocr_text || "")
    .join("\n");
  const expectedPages = deriveExpectedPages(tocText);
  const previewDomain = matchPreviewDomain(a.source_url);
  const tier2Warnings = [];
  if (expectedPages && actualPages && expectedPages > actualPages) {
    tier2Warnings.push(`⚠️ 依目錄推算原始文件應有 ${expectedPages} 頁，這份只有 ${actualPages} 頁，可能是節錄版`);
  }
  if (previewDomain) {
    tier2Warnings.push(`⚠️ 來源網址含「${esc(previewDomain)}」，這類預覽站常只提供節錄頁數，建議人工確認`);
  }
  const tier2Warn = tier2Warnings.length ? `<p class="tier2-warn">${tier2Warnings.join("；")}</p>` : "";
  const tier2Core = tier2Count
    ? `<p class="att-tier2">🔬 深度頁面：${tier2Done} 頁完成／${tier2Count} 頁已建立 <a href="#" class="att-tier2-btn" data-id="${a.id}">檢查並接續</a></p>`
    : `<p class="att-tier2"><a href="#" class="att-tier2-btn" data-id="${a.id}" title="把這份 PDF 逐頁轉成圖片並跑 AI 辨識，補齊一般擷取抓不到的圖形化排版/圖表內容。手動觸發、只處理這一份，較耗時間與額度">🔬 深度處理（逐頁轉圖辨識）</a></p>`;
  const drawingsBit = isPdfAtt(a) ? `<p class="att-tier2"><a href="#" class="att-pdf-drawings" data-id="${a.id}" title="把這份 PDF 的圖面頁轉成高解析度圖片，存在同一個資料夾（不耗 AI 額度）">🖼 圖面轉高清圖片</a></p>` : "";
  const tier2Bit = !isPdfAtt(a) ? "" : `${drawingsBit}${TRANSCRIBE_ENABLED ? `${tier2Core}${tier2Warn}` : ""}`;
  // PDF 塗鴉：實作在 pdf-editor.js（獨立載入，因為要動態抓 pdf-lib）。
  // 那支檔案載入後會掛上 window.fieldlogOpenPdfEditor；還沒載入完就先不顯示這個入口。
  const doodleBit = isPdfAtt(a) ? `<a href="#" class="att-pdf-doodle" data-id="${a.id}">✍️ 塗鴉</a>` : "";
  return `<div class="att-item" data-id="${a.id}" data-ocr="${esc(a.ocr_text || "")}">
    <div class="att-meta">${esc(localDateTimeShort(a.created_at))} ${offset}
      ${doodleBit}<a href="#" class="att-rename" data-id="${a.id}" data-filename="${esc(a.filename)}">重新命名</a>
      <a href="#" class="att-delete" data-id="${a.id}">刪除</a>
    </div>
    ${preview}${originalName}${ocrBit}${transcribeBit}${tier2Bit}
  </div>`;
}

function bindAttActions(entryId) {
  document.querySelectorAll(".att-rename").forEach((el) => {
    el.onclick = (ev) => {
      ev.preventDefault();
      renameAttachment(Number(el.dataset.id), el.dataset.filename || "檔案", { reopenEntryId: entryId })
        .catch((error) => showToast("重新命名失敗：" + error.message));
    };
  });
  document.querySelectorAll(".att-transcribe").forEach((el) => {
    el.onclick = async (ev) => {
      ev.preventDefault();
      el.textContent = "轉錄中…";
      try {
        await api(`/attachments/${el.dataset.id}/transcribe`, { method: "POST", body: "{}" });
        openEntry(entryId);
      } catch (e) { el.textContent = "失敗，點我重試"; showToast(e.message); }
    };
  });
  document.querySelectorAll(".att-delete").forEach((el) => {
    el.onclick = async (ev) => {
      ev.preventDefault();
      if (!confirm("確定刪除這個附件？刪除後無法復原。")) return;
      try {
        await api(`/attachments/${el.dataset.id}`, { method: "DELETE" });
        openEntry(entryId);
      } catch (e) { showToast("刪除失敗：" + e.message); }
    };
  });
  document.querySelectorAll(".att-ocr").forEach((el) => {
    el.onclick = async (ev) => {
      ev.preventDefault();
      el.textContent = "擷取中…（約 10–20 秒）";
      try {
        await api(`/attachments/${el.dataset.id}/ocr`, { method: "POST", body: "{}" });
        openEntry(entryId);
      } catch (e) { el.textContent = "🔍 擷取失敗，點我重試"; showToast(e.message); }
    };
  });
  document.querySelectorAll(".att-ocr-edit").forEach((el) => {
    el.onclick = (ev) => {
      ev.preventDefault();
      const current = el.closest(".att-item").dataset.ocr || "";
      openEditModal({
        title: "修改擷取文字（AI 抄錯的地方直接改成正確內容）",
        value: current,
        onSave: async (text) => {
          await api(`/attachments/${el.dataset.id}`, { method: "PUT", body: JSON.stringify({ ocr_text: text }) });
          openEntry(entryId);
        },
      });
    };
  });
  // 「略過」＝標成不整理（不呼叫 AI），待整理數與批次都會跳過；可從「還是要辨識/擷取」反悔
  document.querySelectorAll(".att-skip").forEach((el) => {
    el.onclick = async (ev) => {
      ev.preventDefault();
      try {
        await api(`/attachments/${el.dataset.id}`, { method: "PUT", body: JSON.stringify({ [el.dataset.field]: true }) });
        openEntry(entryId);
      } catch (e) { showToast("設定失敗：" + e.message); }
    };
  });
  bindImageLinks();
  // PDF 塗鴉：開啟 pdf-editor.js 提供的編輯器
  document.querySelectorAll(".att-pdf-doodle").forEach((el) => {
    el.onclick = async (ev) => {
      ev.preventDefault();
      if (typeof window.fieldlogOpenPdfEditor !== "function") {
        showToast("PDF 塗鴉程式還在載入，請稍後再試");
        return;
      }
      try {
        const entry = await api(`/entries/${entryId}`);
        const attachment = (entry.attachments || []).find((item) => String(item.id) === el.dataset.id);
        if (!attachment) throw new Error("找不到 PDF 附件");
        await window.fieldlogOpenPdfEditor(entryId, attachment);
      } catch (e) { showToast("開啟塗鴉失敗：" + e.message); }
    };
  });
  document.querySelectorAll(".att-pdf-drawings").forEach((el) => {
    el.onclick = async (ev) => {
      ev.preventDefault();
      if (el.dataset.busy) return;
      el.dataset.busy = "1";
      const label = el.textContent;
      try {
        const e = await api(`/entries/${entryId}`);
        const pdfAtt = (e.attachments || []).find((x) => String(x.id) === el.dataset.id);
        if (!pdfAtt) throw new Error("找不到 PDF 附件");
        const r = await renderPdfDrawings(entryId, pdfAtt, { onProgress: (text) => { el.textContent = text; } });
        showToast(r.made ? `已存入 ${r.made} 張高清圖面（共 ${r.pages} 頁）` : "這份 PDF 的圖面已經都轉過了");
        await openEntry(entryId);
      } catch (err) { showToast("轉換失敗：" + err.message); }
      finally { delete el.dataset.busy; el.textContent = label; }
    };
  });
  // Tier 2 深度處理：手動觸發，一次只處理使用者點的這一份 PDF
  document.querySelectorAll(".att-tier2-btn").forEach((el) => {
    el.onclick = async (ev) => {
      ev.preventDefault();
      const e = await api(`/entries/${entryId}`);
      const pdfAtt = (e.attachments || []).find((x) => String(x.id) === el.dataset.id);
      if (!pdfAtt) return;
      const existingPages = (e.attachments || []).filter((x) => x.source_pdf_id === pdfAtt.id);
      deepProcessPdf(entryId, pdfAtt, el, existingPages);
    };
  });
}

// ---------- 富文字記事內文（entries.body_format = 'html'）的圖片網址處理 ----------
// 存進資料庫的 HTML 絕對不能帶 ?pin=——那是跟 x-pin header 同一份、擁有完整 API
// 權限的主 PIN，燒進永久保存的內容比分享一次性檔案連結更嚴重。畫面上要顯示時
// 才動態補上，存檔前一定要剝掉。這裡假設檔案網址永遠是 `/api/file/{key}` 後面
// 最多接一個 `?pin=...`（app.js 全部檔案連結都是這個形狀，見 attHtml 等處）。
function injectFilePinForDisplay(html) {
  return html;
}
function stripFilePinForSave(html) {
  if (!html) return html;
  return html.replace(/(<img\b[^>]*\bsrc="\/api\/file\/[^"?]+)\?pin=[^"]*(")/gi, "$1$2");
}

// 把純文字 body 轉成安全轉義過的 HTML，換行變段落。用在兩個地方：載入還存成
// body_format='text' 的舊記事到富文字編輯器、以及合併記事時接上純文字來源。
// 跟 fieldlog/src/lib/richtext.js 的 textToHtml() 邏輯一致（那支是給後端 import
// 的 ES module，app.js 是一般 <script> 沒有 import，所以這裡另外寫一份同邏輯）。
function textToHtmlForEditor(text) {
  const escaped = String(text || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const paragraphs = escaped.split(/\n{2,}/).map((block) => block.trim()).filter(Boolean);
  if (!paragraphs.length) return "";
  return paragraphs.map((block) => `<p>${block.replace(/\n/g, "<br>")}</p>`).join("");
}

// ---------- 上傳（含離線佇列保底）----------
async function putFile(entryId, blob, filename, offsetSecs, meta) {
  const headers = {
    "content-type": blob.type || "application/octet-stream",
    "x-pin": pin(),
    "x-entry-id": String(entryId),
    "x-filename": encodeURIComponent(filename),
  };
  if (offsetSecs !== null && offsetSecs !== undefined) headers["x-offset-secs"] = String(offsetSecs);
  if (meta?.durationSecs) headers["x-duration-secs"] = String(Math.round(meta.durationSecs));
  // Tier 2 深度處理：PDF 逐頁 render 成圖片時，帶回來源 PDF id 與頁碼
  if (meta && meta.sourcePdfId !== undefined && meta.sourcePdfId !== null) headers["x-source-pdf-id"] = String(meta.sourcePdfId);
  if (meta && meta.pageNo !== undefined && meta.pageNo !== null) headers["x-page-no"] = String(meta.pageNo);
  if (meta && meta.sourceUrl) headers["x-source-url"] = encodeURIComponent(meta.sourceUrl);
  const res = await fetch("/api/upload", { method: "POST", headers, body: blob });
  const responseBody = await res.json().catch(() => ({}));
  if (res.status === 409 && responseBody.duplicate) {
    return { ...responseBody, duplicate: true };
  }
  if (!res.ok) {
    throw new Error(responseBody.error || `HTTP ${res.status}`);
  }
  return responseBody;
}

// 標準文件常是從網路下載，之後可能發現只是節錄／預覽版（見 deriveExpectedPages
// 與 PREVIEW_SOURCE_DOMAINS）。上傳時順手問一句來源網址，選填、不擋流程，之後
// 才有辦法自動標「這可能是預覽站抓下來的」，不用靠人記住每份文件的來歷。
function isDocLikeFile(f) {
  return /\.(pdf|docx?|xlsx?|pptx?)$/i.test(f.name || "");
}

// 從桌面拖檔案／照片進來直接上傳，不用先點「上傳」再選檔。用
// dataTransfer.types 判斷是不是真的在拖 OS 檔案，避免跟站內自己的拖曳
// （拖記事去合併、拖檔案去搬資料夾…那些用的是自訂 MIME type）互相干擾。
function setupFileDropZone(el, onFiles) {
  if (!el) return;
  const isFileDrag = (ev) => Array.from(ev.dataTransfer?.types || []).includes("Files");
  el.ondragover = (ev) => {
    if (!isFileDrag(ev)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = "copy";
    el.classList.add("file-drag-over");
  };
  el.ondragleave = (ev) => {
    if (ev.target === el) el.classList.remove("file-drag-over");
  };
  el.ondrop = (ev) => {
    if (!isFileDrag(ev)) return;
    ev.preventDefault();
    ev.stopPropagation();
    el.classList.remove("file-drag-over");
    const files = Array.from(ev.dataTransfer.files || []);
    if (files.length) onFiles(files);
  };
}

// 資料夾頁的檔案拖放要在捕獲階段接住：內層的檔案列、子資料夾卡片
// 也有自己的站內拖曳事件，若等冒泡階段才處理，作業系統檔案可能被內層
// 元件吃掉，導致「拖進去卻沒有檔案」。只給 view-home/view-folder 使用，
// 不套到記事編輯器，避免圖片拖入編輯框時被外層附件流程攔截。
function setupFolderFileDropZone(el, onFiles) {
  if (!el) return;
  const isFileDrag = (ev) => Array.from(ev.dataTransfer?.types || []).includes("Files");
  el.addEventListener("dragover", (ev) => {
    if (!isFileDrag(ev)) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.dataTransfer.dropEffect = "copy";
    el.classList.add("file-drag-over");
  }, true);
  el.addEventListener("dragleave", (ev) => {
    if (ev.target === el || !el.contains(ev.relatedTarget)) el.classList.remove("file-drag-over");
  }, true);
  el.addEventListener("drop", (ev) => {
    if (!isFileDrag(ev)) return;
    ev.preventDefault();
    ev.stopPropagation();
    el.classList.remove("file-drag-over");
    const files = Array.from(ev.dataTransfer.files || []);
    if (files.length) onFiles(files);
  }, true);
}

// v242 在資料夾頁按 Ctrl+V：剪貼簿裡的圖片／檔案直接存進目前資料夾，不經過電腦下載。
// 用法：在網頁上對圖片按右鍵「複製圖片」→ 回 MyWiki 資料夾頁按 Ctrl+V。
// 正在輸入文字（輸入框、編輯器）時不攔截，讓一般貼上照常運作。
function setupFolderPaste() {
  document.addEventListener("paste", (ev) => {
    if (!CURRENT_FOLDER || $("view-folder")?.style.display === "none") return;
    const target = ev.target;
    if (target?.closest?.("input, textarea, select, [contenteditable=''], [contenteditable='true'], .ql-editor")) return;
    if (document.querySelector(".overlay.open")) return;
    const items = Array.from(ev.clipboardData?.items || []).filter((item) => item.kind === "file");
    if (!items.length) return;
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const files = items.map((item, index) => {
      const blob = item.getAsFile();
      if (!blob) return null;
      const ext = (blob.type.split("/")[1] || "png").replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "") || "png";
      // 瀏覽器複製圖片時檔名一律是 image.png；改成有時間的名稱才不會互相撞名
      const generic = !blob.name || /^image\.\w+$/i.test(blob.name);
      return generic ? new File([blob], `貼上圖片-${stamp}${items.length > 1 ? `-${index + 1}` : ""}.${ext}`, { type: blob.type }) : blob;
    }).filter(Boolean);
    if (!files.length) return;
    ev.preventDefault();
    uploadStandaloneFiles(files, Number(CURRENT_FOLDER.id), { destination: `「${CURRENT_FOLDER.name}」` })
      .catch((error) => showToast("貼上失敗：" + error.message));
  });
}

async function uploadFiles(entryId, files) {
  if (!files || !files.length) return;
  const status = $("e-upload-status");
  const sourceUrl = files.some(isDocLikeFile)
    ? (prompt("這份文件的來源網址（選填，例如標準官網的下載頁；之後可用來提醒可能是節錄版）：") || "").trim()
    : "";
  let done = 0;
  let duplicates = 0;
  let uploadedAudio = false;
  for (const f of files) {
    if (f.size > 50 * 1024 * 1024) { showToast(`${f.name} 超過 50MB，略過`); continue; }
    if (status) status.textContent = `上傳中…（${done + 1}/${files.length}）`;
    const meta = sourceUrl && isDocLikeFile(f) ? { sourceUrl } : null;
    try {
      const uploaded = await putFile(entryId, f, f.name, null, meta);
      if (uploaded.duplicate) duplicates++;
      else {
        done++;
        if (isAudioUpload(f)) uploadedAudio = true;
      }
    }
    catch { await queueFile(entryId, f, f.name, null); done++; }
  }
  let transcription = { attempted: 0, processed: 0, failed: 0, stopped: false };
  if (uploadedAudio) {
    if (status) status.textContent = "音檔已上傳，正在自動轉錄…";
    transcription = await autoTranscribeUploadedEntries([entryId]);
  }
  if (status) status.textContent = "";
  const transcriptionNote = transcription.processed
    ? `，已自動轉錄 ${transcription.processed} 段`
    : (transcription.failed || transcription.stopped ? "，部分音檔等待重試" : "");
  showToast(`已上傳 ${done} 個檔案${duplicates ? `，略過 ${duplicates} 個重複檔案` : ""}${transcriptionNote}`);
  openEntry(entryId);
}

// 富文字記事的編輯框：拖圖片進來直接插進游標位置（跟 Word 一樣），不是只掛在
// 附件清單下面；非圖片檔（PDF、錄音…）維持原本「附件」流程，走 uploadFiles
// 既有的整批上傳＋略過重複＋離線佇列，這裡不重複實作一次。
function setupRichImageDropZone(el, entryId) {
  if (!el) return;
  const isFileDrag = (ev) => Array.from(ev.dataTransfer?.types || []).includes("Files");
  el.ondragover = (ev) => {
    if (!isFileDrag(ev)) return;
    ev.preventDefault();
    ev.stopPropagation(); // 蓋掉外層 entry-modal 的拖放區，避免同一次拖放被處理兩次
    ev.dataTransfer.dropEffect = "copy";
  };
  el.ondrop = (ev) => {
    if (!isFileDrag(ev)) return;
    ev.preventDefault();
    ev.stopPropagation();
    const files = Array.from(ev.dataTransfer.files || []);
    if (files.length) insertFilesIntoRichEditor(entryId, el, files);
  };
}

async function insertFilesIntoRichEditor(entryId, editorEl, files) {
  const images = files.filter((f) => (f.type || "").startsWith("image/"));
  const others = files.filter((f) => !(f.type || "").startsWith("image/"));
  for (const f of images) {
    if (f.size > 50 * 1024 * 1024) { showToast(`${f.name} 超過 50MB，已略過`); continue; }
    try {
      const uploaded = await putFile(entryId, f, f.name, null);
      if (uploaded.duplicate) { showToast(`${f.name} 是重複檔案，已略過`); continue; }
      const url = fileUrlForKey(uploaded.key);
      window.fieldlogRichEditor?.insertImage(editorEl, url, uploaded.id);
      await refreshEntryAttachmentsPanel(entryId);
    } catch (err) { showToast(`${f.name} 上傳失敗：${err.message}`); }
  }
  // 非圖片走既有附件上傳流程；uploadFiles 結尾會整個重開記事，不能跟上面
  // 插圖流程共用同一輪迴圈（插圖故意不整個重開，才不會把正在打的字沖掉）
  if (others.length) uploadFiles(entryId, others);
}

// 插圖後只重畫附件清單那一小塊（沿用附件卡片跟按鈕綁定邏輯），不整個重開
// 記事——重開會把 Quill 編輯框裡還沒存檔的內容整個蓋掉
async function refreshEntryAttachmentsPanel(entryId) {
  const panel = $("e-attachments");
  if (!panel) return;
  const fresh = await api(`/entries/${entryId}`);
  const visible = (fresh.attachments || []).filter((a) => !a.source_pdf_id);
  panel.innerHTML = visible.map((a) => attHtml(a, fresh.attachments)).join("") || `<p class="sub">尚無附件</p>`;
  bindAttActions(entryId);
}

// 離線佇列：IndexedDB 先存後傳（沿用 Medtec 驗證過的模式）
const FILE_DB = "fieldlog_pending";
function openFileDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(FILE_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("pending", { keyPath: "tmp_id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function queueFile(entryId, blob, filename, offsetSecs, meta = null) {
  const db = await openFileDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction("pending", "readwrite");
    tx.objectStore("pending").put({
      tmp_id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      entry_id: entryId, filename, offset_secs: offsetSecs, blob,
      // durationSecs 是自動轉錄的安全估算依據；舊版在離線補傳時把它丟掉，
      // 導致音檔雖然補傳成功，仍永遠不會進入自動轉錄候選。
      meta: meta || null,
    });
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}
async function pendingFilesForEntry(entryId) {
  let db;
  try { db = await openFileDB(); } catch { return []; }
  return new Promise((resolve) => {
    const req = db.transaction("pending", "readonly").objectStore("pending").getAll();
    req.onsuccess = () => resolve((req.result || []).filter((f) => Number(f.entry_id) === Number(entryId)));
    req.onerror = () => resolve([]);
  });
}

async function syncPendingFiles({ entryId = null } = {}) {
  if (!navigator.onLine) return { synced: 0, pending: 0, error: "目前沒有網路" };
  let db;
  try { db = await openFileDB(); } catch (err) { return { synced: 0, pending: 0, error: err.message }; }
  const all = await new Promise((resolve) => {
    const req = db.transaction("pending", "readonly").objectStore("pending").getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => resolve([]);
  });
  const targets = entryId === null ? all : all.filter((f) => Number(f.entry_id) === Number(entryId));
  let synced = 0;
  let lastError = "";
  const audioEntryIds = new Set();
  for (const f of targets) {
    try {
      await putFile(f.entry_id, f.blob, f.filename, f.offset_secs, f.meta || null);
      await new Promise((resolve) => {
        const tx = db.transaction("pending", "readwrite");
        tx.objectStore("pending").delete(f.tmp_id);
        tx.oncomplete = resolve;
        tx.onerror = resolve;
      });
      synced++;
      if (isAudioUpload({ name: f.filename, type: f.blob?.type })) audioEntryIds.add(Number(f.entry_id));
    } catch (err) {
      lastError = err.message || "上傳失敗";
      break;
    }
  }
  const transcription = await autoTranscribeUploadedEntries([...audioEntryIds]);
  if (synced) {
    const note = transcription.processed
      ? `，已自動轉錄 ${transcription.processed} 段`
      : (transcription.failed || transcription.stopped ? "，部分音檔等待重試" : "");
    showToast(`已補傳 ${synced} 個離線檔案${note}`);
  }
  return { synced, pending: Math.max(0, targets.length - synced), error: lastError, transcription };
}

// ---------- 現場採集：錄影／拍照／錄音是三個獨立入口，不互相綁定 ----------
// 各自獨立的理由：按「拍照」不該順便開始錄音；按「錄音」也不該
// 順便打開鏡頭全螢幕——只有按「錄影」才是真的要錄影。
// 拍照永遠要看得到即時畫面才拍（不做隱藏鏡頭盲拍那套）。
const SEG_MINUTES = 10;
// 跟錄影分段用同一個單位（10 分鐘），不要各自寫一個數字之後兜不起來
const AUDIO_LIVE_SEG_SECONDS = SEG_MINUTES * 60;
// 定期要求 MediaRecorder 交出資料。這不會切斷音檔；所有 chunk 最後仍會合成同一段。
// 好處是切到背景前後都能持續看到 dataavailable，並降低瀏覽器突然凍結頁面時，
// 尚未交給 JavaScript 的錄音資料量。timeslice 不是背景錄音保證，真正的中斷仍由
// MediaStreamTrack mute/ended 與回前台重取麥克風處理。
const AUDIO_DATA_SLICE_MS = 5000;
// 換下一段錄音時，新的一段提前這麼多毫秒先開始收音，跟舊的一段重疊一下再收尾舊的
// （見 rotateAudioSegment）——比起先收尾舊的、才開始收新的，重疊比空隙安全：
// 頂多兩段音檔開頭/結尾多重複這一小段，不會真的漏錄。
const AUDIO_SEG_OVERLAP_MS = 800;
// ===== 2026-08-18 架構重寫：錄音改走 Web Audio 中繼 =====
//
// 四個版本（v118–v121）修背景錄音全部失敗，把失敗現象放在一起看，指向同一件事：
// 這類機器（Windows Chrome）上的麥克風音軌會變成「殭屍」——readyState=live、
// muted=false、recorder 照樣吐資料，但樣本內容是數位零。所有靠「狀態旗標」的
// 偵測（v118 的資料探測、v121 的 stillAlive）都會被它騙過；而唯一有效的恢復
// （重新 getUserMedia）在舊架構下必須重建 MediaRecorder，每重建一次就剁一段、
// 掉幾秒音訊（實測 214 秒被剁成 6 段、只錄到 107 秒）。
//
// 新架構把「換麥克風」跟「錄音檔」脫鉤：
//
//   麥克風 stream ──▶ MediaStreamSource ──┬─▶ AnalyserNode（量測真實音量）
//     （死了就換這個，換幾次都免費）        └─▶ MediaStreamDestination ──▶ MediaRecorder
//                                             （這條 stream 永遠不換 → 檔案永遠連續）
//
// - MediaRecorder 錄的是 AudioContext 的 destination stream，從錄音開始到結束
//   都是同一條，不因任何麥克風事故換段。分段只剩正常的 10 分鐘輪替。
// - 偵測不再看旗標，看 AnalyserNode 量到的實際樣本：真實麥克風連安靜房間都有
//   底噪，持續「精確全零」＝音軌死了，自動換上新的 getUserMedia 訊號源。
// - 換源是無縫的（先接新的、再拔舊的），換錯了也零成本——所以可以大膽換。
// - 無訊號期間檔案裡是等長的靜音：時間軸保持連續，事後聽得出「這裡斷過多久」，
//   並寫警示進記事。若作業系統整段拒絕給音訊（背景鎖麥），網頁端無解，但至少
//   誠實呈現，不再假裝有錄。
const AUDIO_CONSTRAINTS = {
  audio: {
    // 回音消除／降噪／自動增益是「通話」用的處理管線：會吃掉環境語音，且在
    // Windows 上走 communications 裝置路徑，更容易被其他 App（Teams/Line 等）
    // 的搶佔弄壞。現場錄音要的是原始收音，Whisper 對原始音訊的辨識也更穩。
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  },
};
// 這個音量以上視為「有訊號」。真實麥克風的底噪 peak 通常 >0.001；殭屍音軌給的
// 是精確的 0。門檻抓低一點，安靜房間不會誤判。
const AUDIO_SIGNAL_FLOOR = 1e-4;
// 連續全零多久才判定音軌死亡。太短會在硬體靜音鍵、拔插裝置的瞬間誤觸發；
// 反正換源免費，5 秒是「確定不是巧合」跟「少漏錄」的折衷。
const AUDIO_DEAD_SIGNAL_MS = 5000;
// 兩次換源之間的最短間隔：麥克風被硬體靜音（實體 mute 鍵）時換源救不回來，
// 節流避免無意義地反覆要裝置。
const AUDIO_MIN_SWAP_INTERVAL_MS = 15000;
// 錄音浮動列的音量指示更新頻率（僅前景時跑）
const AUDIO_METER_TICK_MS = 150;
// 換源時重取 getUserMedia 的重試次數／退避基數，吃掉「裝置剛釋放、系統還沒
// 反應過來」這類瞬時失敗
const AUDIO_RECOVERY_ATTEMPTS = 3;
const AUDIO_RECOVERY_RETRY_MS = 600;
// 剛取得的新音軌可能短暫 muted、幾百毫秒後才送 unmute，給它這段喚醒時間
const AUDIO_MUTE_GRACE_MS = 3000;
// 驗收一條候選音軌要量多久才敢說「這條是靜音」。量到訊號會立刻提早結束。
const AUDIO_PROBE_MS = 900;
// 2026-08-19：分貝計（純 AnalyserNode 讀值）錄音正常，但 fieldlog 錄出來的檔案
// 仍是整段 Thank you——代表訊號監測看到的「圖上有沒有訊號」跟「MediaRecorder
// 真的編碼進檔案的東西」是兩回事，之前的訊號偵測完全沒有涵蓋到編碼這一段。
// opus／AAC 對純靜音的壓縮率極高，真人講話的位元組率跟靜音差好幾倍，所以拿
// 「這一段實際編碼出來的檔案大小」當作跟訊號偵測互補、獨立的第二判準：這個
// 數字量的是真正寫進檔案的東西，不是圖上的即時讀值，兩者可能不同步失敗。
const AUDIO_SILENT_BYTES_PER_SEC = 400;

function segOffset(session) { return Math.floor((Date.now() - session.startedAt) / 1000); }

/**
 * 待分類系統容器的 id（沒有就請後端建一個）。它不計入四層資料夾樹。
 */
async function stagingFolderId() {
  // 快取的 id 要先確認系統容器還在，避免拿舊 id 建出孤兒記事。
  if (STAGING_FOLDER_ID && FOLDERS.some((f) => Number(f.id) === Number(STAGING_FOLDER_ID))) return STAGING_FOLDER_ID;
  STAGING_FOLDER_ID = null;
  try {
    const result = await api("/staging", { method: "POST", body: "{}" });
    STAGING_FOLDER_ID = Number(result.id);
    FOLDERS = await api("/folders");
    return STAGING_FOLDER_ID;
  } catch {
    return null; // 建不出來就退回 folder_id=null，採集本身不能被分類卡住
  }
}

async function ensureEntryForCapture(entryId, titlePrefix) {
  if (entryId) return { entryId, folderId: CURRENT_FOLDER ? CURRENT_FOLDER.id : null, title: "" };
  // 沒指定 entryId 時，若已有進行中的錄音／錄影，併入同一次採集——例如
  // 錄音中誤按主畫面較顯眼的「📷 拍照」，而不是浮動列裡的小相機鈕
  const active = AUDIO || VIDEO;
  if (active) return { entryId: active.entryId, folderId: active.folderId, title: active.title || "" };
  // 在資料夾裡採集＝當下就選好位置；從首頁採集則先進待分類。
  const folderId = CURRENT_FOLDER ? CURRENT_FOLDER.id : await stagingFolderId();
  const d = new Date();
  const title = `${titlePrefix} ${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const newId = await createEntry(folderId, title);
  return { entryId: newId, folderId, title };
}

// 採集中「記一句」：走後端的原子附加端點（POST /entries/:id/notes）。
// 刻意不用「讀出 body → 前端串接 → 整段寫回」——連續記好幾句時，只要有一次
// 請求交錯，後寫回的那次就會拿舊 body 蓋掉前一句。後端用一句 SQL 完成附加。
async function addTimedNote(session) {
  if (!session) return;
  const text = prompt("記一句（會標上目前的時間點）：");
  if (!text || !text.trim()) return;
  const line = `[${fmtSecs(segOffset(session))}] ${text.trim()}`;
  try {
    await api(`/entries/${session.entryId}/notes`, { method: "POST", body: JSON.stringify({ line }) });
    showToast("已記錄");
  } catch (err) { showToast("記錄失敗：" + err.message); }
}

// ---- 資料夾／專案歸屬 chip：video/photo 兩個全螢幕模式共用同一套邏輯 ----
function folderChipLabel(folderId) {
  const folder = folderId ? FOLDERS.find((f) => f.id === folderId) : null;
  if (!folder) return "⏳ 待分類（點我分類）";
  if (folder.role === "staging") return "⏳ 待分類（點我分類）";
  return `📂 ${folder.name}`;
}

async function createFolderInline() {
  const details = await askFolderDetails({ title: "拍攝到新資料夾", desc: "建立後會自動選取這個資料夾" });
  if (!details) return undefined;
  const r = await api("/folders", { method: "POST", body: JSON.stringify(details) });
  FOLDERS = await api("/folders");
  return r.id;
}

function setupFolderChip(chipId, pickerId, getSession) {
  const chip = $(chipId);
  const picker = $(pickerId);
  chip.onclick = () => {
    if (picker.style.display === "block") { picker.style.display = "none"; return; }
    // 四層架構下用一串沒縮排的平清單根本分不出「同名的是哪一個分支」，
    // 這裡跟搬移用的選擇器一樣列成樹狀並縮排
    picker.innerHTML = [
      `<div class="cfp-item cfp-staging" data-staging="1">⏳ 待分類（之後再移動）</div>`,
      ...folderTreeOrdered()
        .filter(({ folder }) => folder.role !== "staging")
        .map(({ folder, depth }) =>
          `<div class="cfp-item" data-id="${folder.id}" style="padding-left:${12 + depth * 16}px">${depth ? "📁" : "📂"} ${esc(folder.name)}</div>`),
      `<div class="cfp-item cfp-new" data-new="1">＋ 新資料夾</div>`,
    ].join("");
    picker.querySelectorAll(".cfp-item").forEach((el) => {
      el.onclick = async () => {
        picker.style.display = "none";
        const session = getSession();
        if (!session) return;
        let folderId = el.dataset.id ? Number(el.dataset.id) : null;
        if (el.dataset.staging) folderId = await stagingFolderId();
        if (el.dataset.new) {
          const created = await createFolderInline();
          if (created === undefined) return;
          folderId = created;
        }
        try {
          await api(`/entries/${session.entryId}`, { method: "PUT", body: JSON.stringify({ folder_id: folderId }) });
          session.folderId = folderId;
          chip.textContent = folderChipLabel(folderId);
        } catch (err) { showToast("分類失敗：" + err.message); }
      };
    });
    picker.style.display = "block";
  };
}

// ================= 🎥 錄影（開鏡頭，錄音+錄影全螢幕） =================
let VIDEO = null;

function startVideoSegRecorder() {
  const audioTrack = new MediaStream(VIDEO.stream.getAudioTracks());
  const mimeType = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg"]
    .find((m) => MediaRecorder.isTypeSupported(m)) || "";
  const recorder = mimeType ? new MediaRecorder(audioTrack, { mimeType }) : new MediaRecorder(audioTrack);
  const chunks = [];
  recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  recorder.onstop = () => onVideoSegmentStop(recorder, chunks);
  VIDEO.recorder = recorder;
  VIDEO.segStartMs = Date.now();
  recorder.start();
}

async function startVideo(entryId) {
  if (VIDEO) return;
  if (!navigator.mediaDevices || !window.MediaRecorder) { showToast("這個瀏覽器不支援錄影"); return; }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: true,
    });
  } catch (err) { showToast("無法開啟相機或麥克風：" + err.message); return; }
  let ref;
  try { ref = await ensureEntryForCapture(entryId, "錄影"); }
  catch (err) { stream.getTracks().forEach((t) => t.stop()); showToast("無法建立紀錄：" + err.message); return; }
  $("capture-video").srcObject = stream;
  VIDEO = { stream, recorder: null, startedAt: Date.now(), segIndex: 1, segStartMs: Date.now(), photos: 0, entryId: ref.entryId, folderId: ref.folderId, ending: false, autoStopped: false, timerId: 0 };
  startVideoSegRecorder();
  $("capture-count").textContent = "";
  $("capture-timer").textContent = "00:00";
  $("capture-folder-chip").textContent = folderChipLabel(VIDEO.folderId);
  $("capture-overlay").style.display = "flex";
  VIDEO.timerId = setInterval(() => {
    if (!VIDEO || VIDEO.ending) return;
    $("capture-timer").textContent = fmtSecs(segOffset(VIDEO));
    if (VIDEO.recorder.state === "recording" && Date.now() - VIDEO.segStartMs >= SEG_MINUTES * 60 * 1000) {
      VIDEO.recorder.stop();
    }
  }, 1000);
}

async function videoSnap() {
  if (!VIDEO) return;
  const video = $("capture-video");
  if (!video.videoWidth) { showToast("相機還沒就緒"); return; }
  const offset = segOffset(VIDEO);
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext("2d").drawImage(video, 0, 0);
  const flash = $("capture-flash");
  flash.classList.add("on");
  setTimeout(() => flash.classList.remove("on"), 160);
  VIDEO.photos++;
  $("capture-count").textContent = `📷 ${VIDEO.photos}`;
  const { entryId } = VIDEO;
  const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.88));
  const filename = `照片-${fmtSecs(offset).replace(":", "")}.jpg`;
  try { await putFile(entryId, blob, filename, offset); }
  catch { await queueFile(entryId, blob, filename, offset); showToast("網路不穩，照片先存手機"); }
}

function stopVideo() {
  if (!VIDEO) return;
  VIDEO.ending = true;
  if (VIDEO.recorder && VIDEO.recorder.state !== "inactive") VIDEO.recorder.stop();
}

async function onVideoSegmentStop(recorder, chunks) {
  if (!VIDEO) return;
  const { stream, entryId, photos, timerId, ending, autoStopped, segIndex, segStartMs, startedAt, folderId } = VIDEO;
  const segStartOffset = Math.floor((segStartMs - startedAt) / 1000);
  const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
  const ext = (blob.type.split("/")[1] || "webm").split(";")[0];
  const filename = `錄影音軌-段${segIndex}.${ext}`;

  if (ending) {
    clearInterval(timerId);
    stream.getTracks().forEach((t) => t.stop());
    $("capture-video").srcObject = null;
    $("capture-folder-picker").style.display = "none";
    $("capture-overlay").style.display = "none";
    VIDEO = null;
    if (blob.size) {
      showToast(autoStopped ? "偵測到切換 App，已自動結束並存檔" : "錄影中的錄音上傳中…");
      try { await putFile(entryId, blob, filename, segStartOffset); }
      catch { await queueFile(entryId, blob, filename, segStartOffset); }
    }
    showToast(`錄影完成：錄音 ${segIndex} 段＋照片 ${photos} 張`);
    if (CURRENT_FOLDER && folderId === CURRENT_FOLDER.id) openFolder(CURRENT_FOLDER.id);
    else { loadRecent(); loadFolders(); }
    openEntry(entryId);
  } else {
    VIDEO.segIndex++;
    startVideoSegRecorder();
    if (blob.size) {
      putFile(entryId, blob, filename, segStartOffset)
        .catch(() => queueFile(entryId, blob, filename, segStartOffset));
    }
  }
}

// ================= 📷 拍照（單獨鏡頭，不錄音） =================
let PHOTO = null;

async function startPhoto(entryId) {
  if (PHOTO) return;
  if (!navigator.mediaDevices) { showToast("這個瀏覽器不支援拍照"); return; }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
  } catch (err) { showToast("無法開啟相機：" + err.message); return; }
  let ref;
  try { ref = await ensureEntryForCapture(entryId, "拍照"); }
  catch (err) { stream.getTracks().forEach((t) => t.stop()); showToast("無法建立紀錄：" + err.message); return; }
  $("photo-video").srcObject = stream;
  PHOTO = { stream, startedAt: Date.now(), photos: 0, entryId: ref.entryId, folderId: ref.folderId };
  $("photo-count").textContent = "";
  $("photo-folder-chip").textContent = folderChipLabel(PHOTO.folderId);
  $("photo-overlay").style.display = "flex";
}

async function photoSnap() {
  if (!PHOTO) return;
  const video = $("photo-video");
  if (!video.videoWidth) { showToast("相機還沒就緒"); return; }
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext("2d").drawImage(video, 0, 0);
  const flash = $("photo-flash");
  flash.classList.add("on");
  setTimeout(() => flash.classList.remove("on"), 160);
  PHOTO.photos++;
  $("photo-count").textContent = `📷 ${PHOTO.photos}`;
  const { entryId } = PHOTO;
  // 若這筆紀事剛好是進行中的錄音／錄影，offset 要照它的時間軸算，跟
  // audioPhotoSnap／videoSnap 的既有作法一致，逐字稿才能對得上這張照片
  const session = (AUDIO && AUDIO.entryId === entryId) ? AUDIO
    : (VIDEO && VIDEO.entryId === entryId) ? VIDEO : null;
  const offset = session ? segOffset(session) : null;
  const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.88));
  const filename = `照片-${Date.now()}.jpg`;
  // 每張各自立即上傳，不等待網路完成；取景器保持開啟，使用者可繼續拍下一張。
  putFile(entryId, blob, filename, offset)
    .catch(async () => { await queueFile(entryId, blob, filename, offset); showToast("網路不穩，照片先存手機"); });
}

function finishPhoto() {
  if (!PHOTO) return;
  const { stream, entryId, photos, folderId } = PHOTO;
  stream.getTracks().forEach((t) => t.stop());
  $("photo-video").srcObject = null;
  $("photo-folder-picker").style.display = "none";
  $("photo-overlay").style.display = "none";
  PHOTO = null;
  if (photos) showToast(`已拍 ${photos} 張`);
  if (CURRENT_FOLDER && folderId === CURRENT_FOLDER.id) openFolder(CURRENT_FOLDER.id);
  else { loadRecent(); loadFolders(); }
  if (photos) openEntry(entryId);
}

// ================= 🎙 錄音（不開鏡頭；浮動控制列，拍照時才臨時開鏡頭預覽） =================
let AUDIO = null;
let AUDIO_STARTING = false;
let AUDIO_TARGET_ENTRY = null;
let AUDIO_SELECTED_MIC = null;
let MIC_TEST_CANCEL = null;
let MIC_TEST_URL = null;

// v176：音軌在真正接上消費端後才檢查，不把「尚未啟動錄音器」當成裝置故障。
async function probeMicReadiness(stream) {
  let recorder = null;
  let recorderError = null;
  try {
    recorder = new MediaRecorder(stream);
    recorder.onerror = (event) => { recorderError = event.error || new Error("試錄失敗"); };
    recorder.start();
    const usable = await waitForTrackUsable(stream, AUDIO_MUTE_GRACE_MS);
    const peak = await probeStreamPeak(stream);
    const live = stream.getAudioTracks().some((track) => track.readyState === "live");
    return { usable: live && !recorderError && (usable || peak > AUDIO_SIGNAL_FLOOR), peak };
  } catch {
    return { usable: false, peak: null };
  } finally {
    if (recorder && recorder.state !== "inactive") {
      try { recorder.stop(); } catch {}
    }
  }
}

function setAudioPanel(state, message = "") {
  const panel = $("audio-badge");
  if (!panel) return;
  panel.dataset.state = state;
  panel.style.display = "flex";
  const active = ["recording", "waiting", "saving", "naming"].includes(state);
  const hasControls = ["recording", "waiting"].includes(state);
  const titles = { connecting: "正在連接麥克風", recording: "錄音中", waiting: "錄音中斷／等待收音", naming: "錄音已暫停", saving: "正在儲存錄音", failed: "未開始錄音", testing: "麥克風試錄中" };
  $("audio-panel-title").textContent = titles[state] || "準備錄音";
  $("audio-record-actions").hidden = !hasControls;
  $("audio-recovery").hidden = !["failed", "testing"].includes(state);
  $("audio-panel-close").hidden = !["failed", "testing"].includes(state);
  $("audio-stop-btn").disabled = state === "saving";
  $("audio-test-btn").disabled = state === "testing";
  $("audio-retry-btn").disabled = state === "testing";
  $("audio-mic-select").disabled = state === "testing";
  if (!active) {
    $("audio-timer").textContent = "00:00";
    $("audio-signal").textContent = state === "testing" ? "請說話，3 秒後可以播放" : "尚未開始計時";
    $("audio-live-transcript").hidden = true;
  }
  if (state === "recording") $("audio-signal").textContent = "正在確認收音…";
  setAudioStatus(message, state === "failed");
}

function setAudioPanelMinimized(minimized) {
  const panel = $("audio-badge");
  const button = $("audio-minimize-btn");
  if (!panel || !button) return;
  panel.classList.toggle("is-minimized", minimized);
  button.textContent = minimized ? "▣" : "—";
  button.title = minimized ? "展開" : "縮小";
  button.setAttribute("aria-label", minimized ? "展開錄音控制" : "縮小錄音控制");
  button.setAttribute("aria-expanded", minimized ? "false" : "true");
}

function toggleAudioPanelMinimized() {
  if (!AUDIO || AUDIO.ending) return;
  setAudioPanelMinimized(!$("audio-badge").classList.contains("is-minimized"));
}

function refreshAudioPanel() {
  if (!AUDIO) return;
  const peak = readMicPeak();
  const waiting = AUDIO.recorder?.state !== "recording" || AUDIO.__signalSuspended ||
    AUDIO.stream.getAudioTracks().every((track) => track.readyState === "ended" || track.muted) ||
    (AUDIO.deadSince && Date.now() - AUDIO.deadSince > 2500);
  const state = AUDIO.ending ? "saving" : (waiting ? "waiting" : "recording");
  const panel = $("audio-badge");
  if (panel.dataset.state !== state) setAudioPanel(state, $("audio-status").textContent);
  $("audio-signal").textContent = AUDIO.ending ? "正在完成存檔" : waiting ? "⚠ 目前未收到聲音，請勿當作正常錄音" :
    peak === null ? "音量暫時無法量測，請留意收音" : peak > AUDIO_SIGNAL_FLOOR ? "● 正在收到聲音" : "目前安靜，請對麥克風說話";
}

async function loadMicChoices() {
  const select = $("audio-mic-select");
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    select.replaceChildren(new Option("瀏覽器預設麥克風", ""));
    devices.filter((d) => d.kind === "audioinput" && d.deviceId).forEach((d, i) => {
      select.add(new Option(d.label || `麥克風 ${i + 1}`, d.deviceId));
    });
    select.value = AUDIO_SELECTED_MIC || "";
    if (!select.value) AUDIO_SELECTED_MIC = null;
  } catch { /* 權限不足時仍保留預設裝置選項 */ }
}

function clearMicTestPlayback() {
  const player = $("audio-test-playback");
  player.pause();
  player.removeAttribute("src");
  player.load();
  player.hidden = true;
  if (MIC_TEST_URL) URL.revokeObjectURL(MIC_TEST_URL);
  MIC_TEST_URL = null;
}

function closeAudioPanel() {
  if (AUDIO) return; // 正式錄音中不可把狀態提示藏掉
  MIC_TEST_CANCEL?.();
  clearMicTestPlayback();
  $("audio-badge").style.display = "none";
}

// 直接錄瀏覽器交出的原始 stream，不以 muted／音量前置檢查擋住診斷短錄。
// 短錄只保留在本頁，不建立記事、不上傳、不送轉錄。
async function testSelectedMic() {
  if (AUDIO || AUDIO_STARTING) return;
  AUDIO_STARTING = true;
  clearMicTestPlayback();
  setAudioPanel("testing", "短錄中，請說一句話。完成後請按播放確認是否有聲音。");
  let stream = null;
  let recorder = null;
  let cancelled = false;
  let finishSample = null;
  MIC_TEST_CANCEL = () => {
    cancelled = true;
    finishSample?.(new Error("試錄已取消"));
    stopStream(stream);
  };
  try {
    stream = await openMicStream(AUDIO_SELECTED_MIC, true);
    if (cancelled) return;
    const blob = await new Promise((resolve, reject) => {
      const chunks = [];
      let settled = false;
      let stopTimer = 0;
      let watchdog = 0;
      finishSample = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(stopTimer);
        clearTimeout(watchdog);
        if (recorder) {
          recorder.onstop = null;
          recorder.onerror = null;
          if (recorder.state !== "inactive") { try { recorder.stop(); } catch {} }
        }
        if (error) reject(error);
        else resolve(new Blob(chunks, { type: recorder.mimeType || "audio/webm" }));
      };
      try {
        recorder = new MediaRecorder(stream);
        recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
        recorder.onerror = (event) => finishSample(event.error || new Error("瀏覽器試錄失敗"));
        recorder.onstop = () => finishSample();
        recorder.start();
        stopTimer = setTimeout(() => {
          try { if (recorder.state !== "inactive") recorder.stop(); }
          catch (error) { finishSample(error); }
        }, 3000);
        watchdog = setTimeout(() => finishSample(new Error("瀏覽器未交出試錄檔案")), 5000);
      } catch (error) { finishSample(error); }
    });
    if (cancelled) return;
    if (!blob.size) throw new Error("試錄未產生音檔，請換一個麥克風再試");
    MIC_TEST_URL = URL.createObjectURL(blob);
    const player = $("audio-test-playback");
    player.src = MIC_TEST_URL;
    player.hidden = false;
    setAudioPanel("failed", "試錄完成，尚未開始正式錄音。請按播放確認：有聲音後可按「重新開始錄音」；沒有聲音請換一個麥克風。");
  } catch (err) {
    if (!cancelled) setAudioPanel("failed", "短錄失敗：" + (err.message || err.name));
  } finally {
    stopStream(stream);
    MIC_TEST_CANCEL = null;
    AUDIO_STARTING = false;
    if (!cancelled) loadMicChoices();
  }
}

function setAudioStatus(text = "", interrupted = false) {
  const el = $("audio-status");
  el.textContent = text;
  el.hidden = !text;
  el.classList.toggle("interrupted", interrupted);
}

function resetAudioLiveTranscript() {
  const el = $("audio-live-transcript");
  el.innerHTML = "";
  el.hidden = true;
}

function appendAudioLiveTranscripts(items = []) {
  if (!AUDIO || !items.length) return;
  AUDIO.liveLines.push(...items.filter((item) => (item.text || "").trim()));
  AUDIO.liveLines = AUDIO.liveLines.slice(-6); // 浮動列只留最近六段，完整內容仍存於記事
  const el = $("audio-live-transcript");
  el.innerHTML = `<strong>即時逐字稿</strong>${AUDIO.liveLines.map((item) =>
    `<p><time>${fmtSecs(Number(item.offsetSecs || 0))}</time>${esc(item.text)}</p>`
  ).join("")}`;
  el.hidden = !AUDIO.liveLines.length;
  el.scrollTop = el.scrollHeight;
}

function startAudioSegRecorder() {
  // WebM/Opus 可以安全合併 MediaRecorder 每次 dataavailable 交出的區塊。
  // MP4 放在最後：fMP4 區塊直接拼成 Blob 時，Chrome 播放器可能只把第一個
  // 5 秒 fragment 當成完整長度，但 Whisper 仍能解出後續內容。
  const mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/ogg", "audio/mp4"]
    .find((m) => MediaRecorder.isTypeSupported(m)) || "";
  // 2026-08-19：改回直接錄麥克風原始 stream（audioRecordStream() = AUDIO.stream）
  // ——跟錄影一律直接錄 track、不經過 AudioContext 是同一招。原本讓 recorder
  // 錄 Web Audio 的 destination stream 是為了讓換源不用重建 recorder，但使用者
  // 用同一台機器測「錄影有聲音、錄音沒聲音」，兩者差異就只有這層收音圖中繼
  // ——這是目前唯一有實測證據支持的假說，換源因此改回「開新段」（見
  // attemptMicSwap 的 overlap 技巧，不是重建整個 recorder，不會掉音訊）。
  const recStream = audioRecordStream();
  const recorder = mimeType ? new MediaRecorder(recStream, { mimeType }) : new MediaRecorder(recStream);
  const chunks = [];
  // 把這一段的中繼資料快照進閉包，不在 onstop 時才去讀 AUDIO——這樣「背景被系統中斷
  // 的舊 recorder」與「前台回復時接續的新 recorder」不會互相搶 segIndex/offset。
  const seg = { index: AUDIO.segIndex, startOffset: Math.floor((Date.now() - AUDIO.startedAt) / 1000), entryId: AUDIO.entryId, startedAt: Date.now() };
  recorder.ondataavailable = (e) => {
    if (e.data.size) chunks.push(e.data);
  };
  recorder.onerror = () => {
    if (!AUDIO || AUDIO.recorder !== recorder || AUDIO.ending) return;
    AUDIO.recorderFailed = true;
    if (!document.hidden) resumeAudioOnForeground();
  };
  recorder.onstop = () => onAudioSegmentStop(recorder, chunks, seg);
  AUDIO.recorder = recorder;
  AUDIO.segStartMs = Date.now();
  // MP4/fMP4 不以 timeslice 切成多個 fragment 後再直接串接；那會讓瀏覽器
  // duration 只剩第一個約 5 秒的片段。WebM/Opus 維持五秒交付資料的防遺失機制。
  if (/^audio\/mp4(?:;|$)/i.test(recorder.mimeType || mimeType)) recorder.start();
  else recorder.start(AUDIO_DATA_SLICE_MS);
  return recorder;
}

// 音軌的 mute/ended 事件只當「線索」，不當「判決」：mute 常是一瞬間，真死了
// 訊號監測（checkMicSignal 的全零判定）自然會量到。這裡只把死亡計時提前起跑，
// 並排一次稍後的複查，讓背景→前景之間的死亡也能盡快被接住。
function watchAudioStream(stream) {
  for (const track of stream.getAudioTracks()) {
    const onTrouble = () => {
      if (!AUDIO || AUDIO.stream !== stream || AUDIO.ending) return;
      AUDIO.deadSince ||= Date.now();
      clearTimeout(AUDIO.recheckTimer);
      AUDIO.recheckTimer = setTimeout(() => {
        if (AUDIO && !AUDIO.ending) checkMicSignal();
      }, AUDIO_DEAD_SIGNAL_MS + 200);
    };
    track.addEventListener("mute", onTrouble);
    track.addEventListener("ended", onTrouble);
  }
}

// 等音軌真的可用（live 且非 muted）。已經可用就立刻回 true；全部 ended 立刻
// 回 false；否則監聽 unmute／ended，最多等 timeoutMs。
// （這個等待在 8/16 版就存在過，用意是對的；我 8/18 為了拔掉別的問題把它一起
// 刪掉，是矯枉過正——沒有它，一次瞬間的 muted 就會被當成錄音報廢。）
function waitForTrackUsable(stream, timeoutMs) {
  const tracks = stream?.getAudioTracks?.() || [];
  if (!tracks.length) return Promise.resolve(false);
  if (tracks.some((t) => t.readyState === "live" && !t.muted)) return Promise.resolve(true);
  if (tracks.every((t) => t.readyState === "ended")) return Promise.resolve(false);
  return new Promise((resolve) => {
    let timerId = 0;
    let settled = false;
    const finish = (usable) => {
      if (settled) return;
      settled = true;
      clearTimeout(timerId);
      for (const t of tracks) {
        t.removeEventListener("unmute", check);
        t.removeEventListener("ended", check);
      }
      resolve(usable);
    };
    const check = () => {
      if (tracks.some((t) => t.readyState === "live" && !t.muted)) finish(true);
      else if (tracks.every((t) => t.readyState === "ended")) finish(false);
    };
    for (const t of tracks) {
      t.addEventListener("unmute", check);
      t.addEventListener("ended", check);
    }
    timerId = setTimeout(() => finish(false), timeoutMs);
  });
}

// 換下一段：同一個麥克風 stream 可以同時被兩個 MediaRecorder 消費，不會互相
// 干擾——先讓新的一段開始收音，過 AUDIO_SEG_OVERLAP_MS 才收尾舊的那個
// recorder，兩段音檔會有一小段重疊，但中間不會出現真正收不到音的空隙。
// （舊寫法是「先 stop 舊的，onstop 觸發後才 start 新的」，中間有個小空隙。）
function rotateAudioSegment() {
  const oldRecorder = AUDIO.recorder;
  AUDIO.segIndex++;
  startAudioSegRecorder();
  setTimeout(() => {
    try { if (oldRecorder.state !== "inactive") oldRecorder.stop(); } catch {}
  }, AUDIO_SEG_OVERLAP_MS);
}

async function startAudio(entryId) {
  if (AUDIO || AUDIO_STARTING) return;
  if (!navigator.mediaDevices || !window.MediaRecorder) { showToast("這個瀏覽器不支援錄音"); return; }
  // 開錄前先驗聲：真實麥克風連安靜房間都有底噪，量到精確全零就是收不到聲音。
  // 寧可在這裡花一秒鐘擋下來，也不要錄完 40 分鐘才發現整段是空的。
  let mic;
  AUDIO_STARTING = true;
  AUDIO_TARGET_ENTRY = entryId;
  if (MIC_TEST_URL) clearMicTestPlayback();
  setAudioPanel("connecting", "請對麥克風說話，正在檢查收音…");
  try {
    try { mic = await acquireLiveMic(null, { deviceId: AUDIO_SELECTED_MIC }); }
    catch (err) { setAudioPanel("failed", audioStartErrorMessage(err)); loadMicChoices(); return; }
    if (mic.silent && !confirm(
      "⚠️ 麥克風目前收不到任何聲音（音量是 0）。\n\n" +
      "目前測試的收音裝置未測得聲音。常見原因：Windows 音效設定裡麥克風被靜音、筆電實體靜音鍵、或被其他程式（Teams／Line／Zoom）佔用。\n\n" +
      "按「確定」仍要開始錄音（很可能整段都是空的）；建議按「取消」先處理好麥克風再錄。"
    )) { stopStream(mic.stream); setAudioPanel("failed", "未開始錄音：目前未測得聲音。請選擇麥克風並短錄播放確認。"); loadMicChoices(); return; }
    const stream = mic.stream;
    let ref;
    try { ref = await ensureEntryForCapture(entryId, "錄音"); }
    catch (err) { stopStream(stream); setAudioPanel("failed", "無法建立紀錄：" + err.message); return; }
    AUDIO = { stream, micDeviceId: mic.deviceId, recorder: null, startedAt: Date.now(), segIndex: 1, segStartMs: Date.now(), photos: 0, entryId: ref.entryId, folderId: ref.folderId, title: ref.title || "", ending: false, autoStopped: false, timerId: 0, backgroundAt: 0, backgroundSecs: 0, interrupted: false, resuming: false, recorderFailed: false, recheckTimer: 0, audioCtx: null, analyser: null, micSource: null, deadSince: 0, lastSignalAt: Date.now(), lastSwapAt: 0, swapping: false, meterTimer: 0, diagPeakMax: 0, diagWarnedThisDeath: false, liveLines: [], liveTranscriptionStopped: false, silentSegStreak: 0, uploadedSegments: 0, pendingSegments: 0, emptySegments: 0 };
    initAudioGraph();
    watchAudioStream(stream);
    startAudioSegRecorder();
    startAudioMeter();
    setAudioPanel("recording");
    resetAudioLiveTranscript();
    $("audio-timer").textContent = "00:00";
    $("audio-badge").style.display = "flex";
    AUDIO.timerId = setInterval(() => {
      if (!AUDIO || AUDIO.ending) return;
      $("audio-timer").textContent = fmtSecs(segOffset(AUDIO));
      checkMicSignal();
      refreshAudioPanel();
      if (AUDIO.recorder.state === "recording" && Date.now() - AUDIO.segStartMs >= AUDIO_LIVE_SEG_SECONDS * 1000) {
        rotateAudioSegment();
      }
    }, 1000);
  } catch (err) {
    // 啟動中任何步驟失敗都釋放裝置，下一次點擊才能重新開始。
    const session = AUDIO;
    if (session) {
      session.ending = true;
      clearInterval(session.timerId);
      clearInterval(session.meterTimer);
      clearTimeout(session.recheckTimer);
      if (session.recorder?.state === "recording") {
        session.recorder.onstop = null;
        try { session.recorder.stop(); } catch {}
      }
      try { session.micSource?.disconnect(); } catch {}
      try { session.audioCtx?.close()?.catch(() => {}); } catch {}
      AUDIO = null;
    }
    stopStream(mic?.stream);
    setAudioPanel("failed", "錄音啟動失敗：" + (err.message || err.name));
  } finally {
    AUDIO_STARTING = false;
  }
}

function audioStartErrorMessage(err) {
  if (err.name === "MicNotReadyError") return "未開始錄音：瀏覽器已提供麥克風音軌，但收音檢查未通過。請在下方選擇麥克風，再按「短錄 3 秒」播放確認。";
  if (err.name === "NotAllowedError" || err.name === "SecurityError") return "麥克風存取被拒絕，請檢查網站與系統的麥克風權限。";
  if (err.name === "NotFoundError") return "找不到麥克風，請確認裝置已連接。";
  if (err.name === "NotReadableError") return "麥克風無法讀取，可能被其他程式佔用或裝置異常。";
  return "無法開啟麥克風：" + (err.message || err.name || "未知錯誤");
}

function stopAudio() {
  if (!AUDIO) return;
  AUDIO.ending = true;
  setAudioPanel("saving", "正在儲存錄音，請稍候…");
  if (AUDIO.recorder && AUDIO.recorder.state !== "inactive") {
    AUDIO.recorder.stop(); // → onstop 走 ending 收尾路徑（會上傳最後一段）
  } else {
    finalizeAudioStop(); // recorder 已被系統停掉（背景中斷）：沒有新段可傳，直接收尾
  }
}

async function renameActiveAudio(message = "輸入錄音檔名（留空或取消會保留原名稱）") {
  if (!AUDIO) return false;
  const session = AUDIO;
  const entered = prompt(message, session.title || "");
  if (entered === null || !entered.trim()) return false;
  const title = entered.trim();
  if (title === session.title) return false;
  try {
    await api(`/entries/${session.entryId}`, { method: "PUT", body: JSON.stringify({ title }) });
    if (AUDIO === session) session.title = title;
    showToast("錄音檔名已更新");
    return true;
  } catch (err) {
    showToast("檔名更新失敗，錄音仍會保存：" + err.message);
    return false;
  }
}

// 手動停止時先暫停收音，再詢問檔名；留空或取消不阻擋存檔。
async function requestAudioStop() {
  if (!AUDIO || AUDIO.ending) return;
  const session = AUDIO;
  session.ending = true;
  if (session.recorder?.state === "recording" && typeof session.recorder.pause === "function") {
    try { session.recorder.pause(); } catch {}
  }
  setAudioPanel("naming", "可修改檔名；留空或取消會直接保存原名稱。");
  await renameActiveAudio("錄音已暫停。請修改檔名（留空或取消會保留原名稱）");
  if (AUDIO !== session) return;
  setAudioPanel("saving", "正在儲存錄音，請稍候…");
  if (session.recorder && session.recorder.state !== "inactive") {
    session.recorder.stop();
  } else {
    finalizeAudioStop();
  }
}

// 收尾：關麥克風、藏浮動列、跳完成提示、重開紀錄。stopAudio 與 onstop 收尾路徑共用
function finalizeAudioStop() {
  if (!AUDIO) return;
  const { stream, timerId, recheckTimer, meterTimer, micSource, audioCtx, photos, entryId, segIndex, diagPeakMax, uploadedSegments, pendingSegments, emptySegments } = AUDIO;
  clearInterval(timerId);
  clearInterval(meterTimer);
  clearTimeout(recheckTimer);
  if (stream) stream.getTracks().forEach((t) => t.stop());
  try { micSource?.disconnect(); } catch {}
  try { audioCtx?.close(); } catch {}
  $("audio-badge").style.display = "none";
  setAudioStatus();
  resetAudioLiveTranscript();
  AUDIO = null;
  const diagBit = diagPeakMax !== undefined
    ? (diagPeakMax > AUDIO_SIGNAL_FLOOR
        ? ""
        : "　⚠️ 全程量到的最高音量是 0，這段錄音可能整個是靜音，建議先播放確認再離開")
    : "";
  const savedBit = uploadedSegments ? `已上傳 ${uploadedSegments} 段` : "尚無已上傳音檔";
  const pendingBit = pendingSegments ? `，${pendingSegments} 段暫存在本機待補傳` : "";
  const emptyBit = emptySegments ? `，${emptySegments} 段未產生音檔` : "";
  showToast(`錄音結束：${savedBit}${pendingBit}${emptyBit}${photos ? `＋照片 ${photos} 張` : ""}${diagBit}`);
  openEntry(entryId);
  // v253：錄完自動轉錄收尾 → 命名＋歸類（待分類裡的才會搬；在資料夾內錄的只改名）
  if (uploadedSegments) autoOrganizeCaptured([entryId], { transcribe: true }).catch((error) => console.error('自動整理失敗', error));
}

async function onAudioSegmentStop(recorder, chunks, seg) {
  const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
  const ext = (blob.type.split("/")[1] || "webm").split(";")[0];
  const filename = `錄音-段${seg.index}.${ext}`;
  const durationSecs = Math.max(1, Math.ceil((Date.now() - seg.startedAt) / 1000));

  // 這一段實際編碼出來的位元組率——量的是真的寫進檔案的東西，跟訊號監測（圖上
  // 即時讀值）是兩條獨立的判準，兩者可能不同步失敗（分貝計正常≠錄音檔有聲音）。
  // 2026-08-19：錄音已改回直接錄麥克風原始 stream（不再有收音圖可以「切換」），
  // 這裡純粹留診斷記錄，讓「訊號表顯示有音量但檔案其實是空的」這種情況第一次
  // 變成看得到、可驗證的——如果切換架構後這個警告還會出現，代表問題不在收音
  // 中繼，要往 MediaRecorder 編碼器或更底層查。
  if (AUDIO && AUDIO.recorder === recorder && blob.size / durationSecs < AUDIO_SILENT_BYTES_PER_SEC) {
    AUDIO.silentSegStreak = (AUDIO.silentSegStreak || 0) + 1;
    const bps = Math.round(blob.size / durationSecs);
    noteAudioInterruption(seg.entryId,
      `🔬 診斷：第 ${seg.index} 段編碼後只有約 ${bps} bytes/秒（正常人聲通常有數千 bytes/秒），這段錄音檔可能是靜音，即使當時訊號表顯示有音量。`);
  } else if (AUDIO && AUDIO.recorder === recorder) {
    AUDIO.silentSegStreak = 0;
  }

  const uploadSeg = async () => {
    if (!blob.size) {
      if (AUDIO) AUDIO.emptySegments = (AUDIO.emptySegments || 0) + 1;
      await noteAudioInterruption(seg.entryId, `⛔ 第 ${seg.index} 段未產生錄音檔（0 bytes），無法播放或轉錄。`);
      return;
    }
    try {
      await putFile(seg.entryId, blob, filename, seg.startOffset, { durationSecs });
      if (AUDIO) AUDIO.uploadedSegments = (AUDIO.uploadedSegments || 0) + 1;
    }
    catch {
      await queueFile(seg.entryId, blob, filename, seg.startOffset, { durationSecs });
      if (AUDIO) AUDIO.pendingSegments = (AUDIO.pendingSegments || 0) + 1;
      return;
    }
    // 錄音仍持續時才做準即時轉錄；最後一段由記事頁的既有安全流程接手。
    if (AUDIO && !AUDIO.ending && AUDIO.entryId === seg.entryId && !AUDIO.liveTranscriptionStopped && navigator.onLine) {
      try {
        const result = await api(`/entries/${seg.entryId}/auto-transcribe`, { method: "POST", body: "{}" });
        appendAudioLiveTranscripts(result.transcripts || []);
        if (result.stopped) {
          AUDIO.liveTranscriptionStopped = true;
          setAudioStatus(`即時轉錄已停止：${result.reason || "額度保護已啟動"}`, true);
        }
      } catch (err) {
        // 音檔已成功保存；轉錄失敗絕不把同一音檔再排入上傳佇列，避免重複附件。
        if (AUDIO && /429|budget|額度|上限|費用/i.test(err.message || "")) AUDIO.liveTranscriptionStopped = true;
        if (AUDIO) setAudioStatus(`即時轉錄暫停：${err.message}`, true);
      }
    }
  };

  // AUDIO 已整個結束（stopAudio 收尾時把 AUDIO 設成 null）：這是最後一段，只上傳
  if (!AUDIO) { await uploadSeg(); return; }

  // 只有「仍是當前 recorder」的 onstop 才負責收尾或接續下一段——避免背景中被系統
  // 停掉的舊 recorder，其延遲觸發的 onstop 跟前台回復時已接續的新 recorder 重複啟動
  const isCurrent = AUDIO.recorder === recorder;

  if (AUDIO.ending && isCurrent) {
    if (blob.size) showToast(AUDIO.autoStopped ? "頁面關閉，已自動存檔" : "錄音上傳中…");
    await uploadSeg();
    finalizeAudioStop();
    return;
  }

  // 一般段落輪替，或背景中被系統停掉：仍是當前 recorder 才接續下一段
  if (isCurrent && !AUDIO.ending && !document.hidden && !AUDIO.resuming) {
    AUDIO.segIndex++;
    startAudioSegRecorder();
  }
  await uploadSeg();
}

// 中斷這件事要留在記事裡，不能只靠浮動列上一閃而過的提示——事後回顧記事
// 才是真正會發現「怎麼接不上」的時候，那時浮動列早就不在了。寫失敗（離線／
// 網路不穩）就算了，不影響錄音本身，安靜略過即可。
async function noteAudioInterruption(entryId, line) {
  try { await api(`/entries/${entryId}/notes`, { method: "POST", body: JSON.stringify({ line }) }); }
  catch {}
}

// ---------- 取得「真的收得到聲音」的麥克風 ----------
//
// 2026-08-19：v122／v123 把換源做到無縫了，實測卻仍然整段靜音，而診斷埋點顯示
// 「換源後立即量測 peak 依然是 0」。原因在這裡：舊的換源是重新
// getUserMedia(AUDIO_CONSTRAINTS)——沒有指定 deviceId，拿回來的永遠是同一個
// 系統預設裝置。Windows 的預設／communications 裝置被別的程式（Teams／Line／
// Zoom）搶佔或驅動卡住之後就會固定吐數位零，再要一百次也還是那條殭屍。
// 所以換源必須換到「不同的實體裝置」，而且每一條候選都要先量過真的有樣本
// 才敢採用——「拿得到 track 物件」從來就不等於「收得到聲音」。

function stopStream(stream) {
  try { stream?.getTracks().forEach((t) => t.stop()); } catch {}
}

function micDeviceIdOf(stream) {
  try { return stream?.getAudioTracks()[0]?.getSettings?.().deviceId || null; } catch { return null; }
}

function openMicStream(deviceId, simple = true) {
  const audio = simple ? {} : AUDIO_CONSTRAINTS.audio;
  const constraints = deviceId
    ? { audio: { ...audio, deviceId: { exact: deviceId } } }
    : (simple ? { audio: true } : AUDIO_CONSTRAINTS);
  return navigator.mediaDevices.getUserMedia(constraints);
}

// 量一條 stream 真正送出的樣本峰值（0–1）。用完就關，與主收音圖無關。
// null＝量不出來（瀏覽器不支援等），此時一律當作「無從判斷」，不擋錄音。
async function probeStreamPeak(stream, ms = AUDIO_PROBE_MS) {
  let ctx = null;
  try {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    await Promise.race([ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 800))]);
    if (ctx.state !== "running") return null;
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    src.connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    let peak = 0;
    const until = Date.now() + ms;
    while (Date.now() < until) {
      analyser.getFloatTimeDomainData(buf);
      for (let i = 0; i < buf.length; i++) {
        const v = Math.abs(buf[i]);
        if (v > peak) peak = v;
      }
      if (peak > AUDIO_SIGNAL_FLOOR) break; // 已證明活著，不必等滿
      await new Promise((r) => setTimeout(r, 50));
    }
    try { src.disconnect(); } catch {}
    return peak;
  } catch {
    return null;
  } finally {
    try { await ctx?.close(); } catch {}
  }
}

async function listMicDeviceIds() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === "audioinput" && d.deviceId).map((d) => d.deviceId);
  } catch { return []; }
}

/**
 * 取一條量得到聲音的麥克風 stream。
 * 回傳 { stream, deviceId, peak, silent }；silent=true 代表這台機器上每一個收音
 * 裝置都試過、全部是靜音（此時仍回傳一條 stream，由呼叫端決定要不要照錄）。
 * 一條都開不起來時，把最後一個錯誤丟出去，讓呼叫端能顯示真正的原因（權限被拒等）。
 */
async function acquireLiveMic(avoidDeviceId, { singlePass = false, deviceId: selectedDeviceId = null } = {}) {
  const ids = (await listMicDeviceIds()).filter((id) => id !== "communications");
  // 實體裝置優先；"default" 會跟著 Windows 預設／通訊裝置跑，放後面；
  // 剛判定死掉的那一條排到最後（真的沒別的選擇時才回頭用它）。
  const order = [...new Set([
    ...(!avoidDeviceId ? [null] : []), // 開錄先尊重瀏覽器選定的裝置；恢復時才避開故障來源
    ...ids.filter((id) => id !== "default" && id !== avoidDeviceId),
    ...ids.filter((id) => id === "default" && id !== avoidDeviceId),
    ...(avoidDeviceId ? [avoidDeviceId] : []),
  ])];
  if (!order.length) order.push(null); // 還沒授權、拿不到裝置清單：只能要系統預設
  const candidates = selectedDeviceId ? [selectedDeviceId] : (singlePass ? order.slice(0, 1) : order);
  let fallback = null;
  let lastErr = null;
  for (const deviceId of candidates) {
    let stream = null;
    try { stream = await openMicStream(deviceId); }
    catch (err) { lastErr = err; continue; }
    let readiness = await probeMicReadiness(stream);
    if (!readiness.usable) {
      stopStream(stream);
      // 已取得權限但音軌未就緒：釋放後以瀏覽器預設處理參數重試一次。
      // 背景恢復的 singlePass 不增加重試，以免長時間卡在背景。
      if (!singlePass) {
        try { stream = await openMicStream(deviceId, true); }
        catch (err) { lastErr = err; continue; }
      }
      if (!singlePass) readiness = await probeMicReadiness(stream);
      if (singlePass || !readiness.usable) {
        stopStream(stream);
        lastErr = new Error("麥克風音軌喚醒逾時");
        lastErr.name = "MicNotReadyError";
        continue;
      }
    }
    const peak = readiness.peak;
    if (peak === null || peak > AUDIO_SIGNAL_FLOOR) {
      stopStream(fallback?.stream);
      return { stream, deviceId: micDeviceIdOf(stream), peak, silent: false };
    }
    if (fallback) stopStream(stream);
    else fallback = { stream, deviceId: micDeviceIdOf(stream), peak, silent: true };
  }
  if (fallback) return fallback;
  throw lastErr || new Error("找不到可用的收音裝置");
}

// ---------- Web Audio 收音圖：建立／量測／換源 ----------

// 建立 AudioContext 收音圖。建不起來（極舊瀏覽器）就退回直接錄麥克風 stream，
// 此時沒有訊號監測，行為等同舊版。
// 2026-08-19：AudioContext 只用來做即時音量監測（analyser），不再建立
// destination node、不再參與錄音編碼路徑。錄影功能一直是直接把麥克風原始
// track 塞進 MediaRecorder、完全不經過 Web Audio，而且錄影錄得到聲音；音訊
// 這邊之前錄的是收音圖的 destination stream，同一台機器上使用者實測「錄影
// 有聲音、錄音沒聲音」——這是目前唯一有實測證據支持的假說，所以把兩者的
// 錄製路徑拉齊：analyser 純讀值監測，MediaRecorder 錄的是 AUDIO.stream 本身。
function initAudioGraph() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    ctx.resume().catch(() => {});
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    const src = ctx.createMediaStreamSource(AUDIO.stream);
    src.connect(analyser);
    AUDIO.audioCtx = ctx;
    AUDIO.analyser = analyser;
    AUDIO.micSource = src;
    // iOS 切背景會 suspend context；回前景時 resume（也掛在 resumeAudioOnForeground）
    ctx.onstatechange = () => {
      if (AUDIO && !AUDIO.ending && ctx.state !== "running" && !document.hidden) ctx.resume().catch(() => {});
    };
  } catch {
    AUDIO.audioCtx = null; AUDIO.analyser = null; AUDIO.micSource = null;
  }
}

// MediaRecorder 要錄的 stream：一律是麥克風原始 stream，跟錄影同一招。
function audioRecordStream() {
  return AUDIO.stream;
}

// 這一瞬間的音量峰值（0–1）。null＝沒有收音圖可量
function readMicPeak() {
  if (!AUDIO || !AUDIO.analyser || AUDIO.audioCtx?.state !== "running") return null;
  const buf = new Float32Array(AUDIO.analyser.fftSize);
  AUDIO.analyser.getFloatTimeDomainData(buf);
  let peak = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = Math.abs(buf[i]);
    if (v > peak) peak = v;
  }
  return peak;
}

// 訊號記帳：任何一次取樣（1 秒監測或 150ms 音量表）看到訊號就清掉死亡計時。
// 單一瞬時取樣窗（約 43ms）可能剛好落在語句之間的無聲片刻讀到零——Chromium
// 假音訊裝置實測就抓到過——所以「活著」由任一取樣證明，「死亡」要所有取樣
// 連續全零撐滿 AUDIO_DEAD_SIGNAL_MS 才成立。真殭屍永遠全零，逃不掉。
function noteMicPeak(peak) {
  if (!AUDIO || peak === null) return;
  if (peak > AUDIO_SIGNAL_FLOOR) {
    AUDIO.deadSince = 0;
    AUDIO.diagWarnedThisDeath = false;
    AUDIO.lastSignalAt = Date.now();
  } else {
    AUDIO.deadSince ||= Date.now();
  }
}

// 浮動列的紅點跟著實際音量跳動；持續無訊號時轉灰——使用者一眼就看得出
// 「現在真的有在收音嗎」，不用等事後轉文字才發現錄到空的。
function startAudioMeter() {
  const dot = document.querySelector("#audio-badge .audio-badge-dot");
  if (!dot || !AUDIO.analyser) return;
  AUDIO.meterTimer = setInterval(() => {
    if (!AUDIO || AUDIO.ending || document.hidden) return;
    const peak = readMicPeak();
    if (peak === null) return;
    noteMicPeak(peak);
    const dead = AUDIO.deadSince && Date.now() - AUDIO.deadSince > 2500;
    dot.classList.toggle("no-signal", !!dead);
    if (!dead) dot.style.transform = `scale(${1 + Math.min(1, peak * 14) * 0.9})`;
  }, AUDIO_METER_TICK_MS);
}

// 量實際訊號判斷麥克風死活。全零持續超過 AUDIO_DEAD_SIGNAL_MS → 換訊號源。
// 這是整個偵測的唯一判準：不看 muted、不看 recorder.state、不看資料塊大小
// ——那些旗標在殭屍音軌上全部會說謊（v118–v121 的教訓）。
//
// 2026-08-18（三）新增診斷紀錄：v122 上線後使用者實測「不再被剁段，但整段
// 播放沒聲音」。查歷史錄音發現這不是這次架構重寫造成的——8/14 版（已知良好
// 基準）同一場 3.5 小時的錄音，前 131 分鐘逐字稿正常，但一次背景中斷接續後，
// 後面 70 分鐘全部是 Whisper 對靜音的幻覺輸出（"Thank you" 反覆）。代表換上
// 全新的 getUserMedia 音軌，在某些情況下依然量不到真實訊號——比較像作業系統
// 層級把瀏覽器的錄音整個靜音掉，不是任何換源策略能在網頁端繞過的。
// 在下一次真的猜對之前，先讓程式老實記下它量到的數字，不要再靠盲猜。
function checkMicSignal() {
  if (!AUDIO || AUDIO.ending) return;
  const peak = readMicPeak();
  if (peak === null) return; // 沒有收音圖（退回模式）：無從量測
  noteMicPeak(peak);
  AUDIO.diagPeakMax = Math.max(AUDIO.diagPeakMax || 0, peak);
  if (!AUDIO.deadSince) return;
  const deadMs = Date.now() - AUDIO.deadSince;
  if (deadMs >= AUDIO_DEAD_SIGNAL_MS) {
    attemptMicSwap();
  } else if (deadMs >= 1000 && !AUDIO.diagWarnedThisDeath) {
    // 死亡計時進行中就先留一筆記錄，換源萬一「假裝成功」（新音軌其實也是
    // 靜音），至少事後能對照這裡的時間點，不用整段錄完才發現整個是空的。
    AUDIO.diagWarnedThisDeath = true;
    const at = fmtSecs(Math.max(0, Math.floor((AUDIO.deadSince - AUDIO.startedAt) / 1000)));
    noteAudioInterruption(AUDIO.entryId, `🔬 診斷：約 ${at} 起偵測到麥克風無訊號（peak=0），持續中。`);
  }
}

// 換訊號源：重新 getUserMedia，先把新源接上收音圖、再拔舊的。
// recorder 全程不動——不換段、檔案時間軸連續，換失敗也只是維持現狀稍後再試，
// 不存在「錄音報廢」這種結局（除非 recorder 本身死掉，那是另一條路）。
async function attemptMicSwap() {
  if (!AUDIO || AUDIO.ending || AUDIO.swapping || !AUDIO.audioCtx) return;
  if (Date.now() - AUDIO.lastSwapAt < AUDIO_MIN_SWAP_INTERVAL_MS) return;
  AUDIO.swapping = true;
  AUDIO.lastSwapAt = Date.now();
  const deadFrom = AUDIO.deadSince || Date.now();
  const deadDeviceId = AUDIO.micDeviceId;
  const oldStream = AUDIO.stream;
  const oldSource = AUDIO.micSource;
  try {
    let picked = null;
    let lastErr = null;
    // 背景分頁只試一次（getUserMedia 在背景可能被擋），回前景時會立刻再檢查
    const attempts = document.hidden ? 1 : AUDIO_RECOVERY_ATTEMPTS;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        // 避開剛死掉的那一個裝置：換回同一條殭屍是 v118–v123 一路失敗的主因
        picked = await acquireLiveMic(AUDIO.micDeviceId, { singlePass: document.hidden });
        if (!picked.silent) break; // 量到真訊號才算換成功
        // 全部裝置都是靜音：先留著這條當備案，退避後再試一輪
        if (attempt < attempts) { stopStream(picked.stream); picked = null; }
      } catch (err) {
        lastErr = err;
      }
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, AUDIO_RECOVERY_RETRY_MS * attempt));
      }
    }
    const fresh = picked?.stream || null;
    if (!AUDIO || AUDIO.ending) {
      stopStream(fresh);
      return;
    }
    if (!fresh) {
      // 換不到就維持現狀：舊源說不定會自己活過來，訊號監測也會在節流過後再試。
      // 絕不因此停止錄音。
      if (!document.hidden) {
        const reason = [lastErr?.name, lastErr?.message].filter(Boolean).join("：") || "未知錯誤";
        setAudioStatus(`⚠️ 麥克風無訊號且暫時換不到新的（${reason}），持續嘗試中`, true);
      }
      return;
    }
    let src;
    try {
      src = AUDIO.audioCtx.createMediaStreamSource(fresh);
      src.connect(AUDIO.analyser);
    } catch (err) {
      // 極少數情況（取樣率不合等）接不上監測用的收音圖：放掉新 stream 維持現狀
      stopStream(fresh);
      return;
    }
    // recorder 現在直接錄麥克風原始 stream，換源就不能再「悄悄接上同一顆
    // recorder」——用跟 rotateAudioSegment 一樣的重疊技巧開新段：先在新
    // stream 上開始收音，過 AUDIO_SEG_OVERLAP_MS 才收尾舊 recorder、拔舊
    // stream，中間有一小段重疊，不會出現真正收不到音的空隙。
    const oldRecorder = AUDIO.recorder;
    AUDIO.stream = fresh;
    AUDIO.micDeviceId = picked.deviceId;
    AUDIO.micSource = src;
    AUDIO.deadSince = 0;
    AUDIO.lastSignalAt = Date.now();
    watchAudioStream(fresh);
    AUDIO.segIndex++;
    startAudioSegRecorder();
    setTimeout(() => {
      try { oldSource?.disconnect(); } catch {}
      try { if (oldRecorder.state !== "inactive") oldRecorder.stop(); } catch {}
      stopStream(oldStream);
    }, AUDIO_SEG_OVERLAP_MS);
    const fromS = fmtSecs(Math.max(0, Math.floor((deadFrom - AUDIO.startedAt) / 1000)));
    const changedDevice = picked.deviceId && picked.deviceId !== deadDeviceId;
    // 換源不再是「重要一次同一個預設裝置」，而是逐一驗收過實體裝置的結果，
    // 所以這裡如實記下換到哪一類裝置、量到多少，事後才有得對照。
    const verdict = picked.silent
      ? `（⚠️ 這台電腦上每個收音裝置都試過，量到的仍是 peak=0——不是換裝置能解決的，比較可能是系統層級把麥克風靜音或被其他程式佔用）`
      : `（新來源實測 peak=${(picked.peak ?? 0).toFixed(4)}，確認收得到聲音）`;
    setAudioStatus(
      picked.silent
        ? `⚠️ 麥克風無訊號（約 ${fromS} 起），所有收音裝置都是靜音；錄音檔仍持續但可能是空的`
        : `⚠️ 麥克風曾無訊號（約 ${fromS} 起），已${changedDevice ? "改用另一個收音裝置" : "重新取得收音來源"}；錄音檔連續未中斷`,
      true);
    noteAudioInterruption(AUDIO.entryId,
      `⚠️ 錄音在約 ${fromS} 偵測到麥克風無訊號（可能遭系統靜音或裝置切換），已自動${changedDevice ? "改用另一個收音裝置" : "重新取得收音來源"}。無訊號期間在錄音檔中為等長靜音，檔案時間軸連續。${verdict}`);
  } finally {
    if (AUDIO) AUDIO.swapping = false;
  }
}

// 回到前台：喚醒 AudioContext、立刻量一次訊號。麥克風的事交給訊號監測與換源，
// 這裡只需要處理「recorder 本身被系統停掉」——收音圖不受影響，直接在同一條
// destination stream 上開新的一段接續，連 getUserMedia 都不用。
async function resumeAudioOnForeground() {
  if (!AUDIO || AUDIO.ending) return;
  const backgroundStartedAt = AUDIO.backgroundAt;
  const backgroundSecs = backgroundStartedAt ? Math.max(1, Math.round((Date.now() - backgroundStartedAt) / 1000)) : 0;
  AUDIO.backgroundAt = 0;
  AUDIO.backgroundSecs += backgroundSecs;
  if (AUDIO.audioCtx && AUDIO.audioCtx.state !== "running") AUDIO.audioCtx.resume().catch(() => {});
  if (AUDIO.recorder?.state !== "recording" || AUDIO.recorderFailed) {
    const at = fmtSecs(Math.max(0, Math.floor(((backgroundStartedAt || Date.now()) - AUDIO.startedAt) / 1000)));
    AUDIO.interrupted = true;
    AUDIO.recorderFailed = false;
    AUDIO.segIndex++;
    startAudioSegRecorder();
    setAudioStatus(`⚠️ 錄音器曾中斷（背景 ${fmtSecs(backgroundSecs)}），已從第 ${AUDIO.segIndex} 段接續`, true);
    noteAudioInterruption(AUDIO.entryId,
      `⚠️ 錄音器在約 ${at} 曾被系統中止（App／分頁切到背景），已自動開新的一段接續。`);
  } else if (backgroundSecs) {
    setAudioStatus(`✓ 背景 ${fmtSecs(backgroundSecs)}；錄音持續中`, false);
  }
  checkMicSignal();
}

// 錄音中臨時拍照：另外開一個鏡頭串流，看得到畫面才拍，拍完立刻關閉鏡頭
// （錄音本身走另一條 stream，鏡頭開關不會中斷錄音）
let AUDIO_PHOTO_STREAM = null;
let AUDIO_PHOTO_HIDE_TIMER = 0;

function isIOSMobile() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

async function openAudioPhotoPopup() {
  if (!AUDIO || AUDIO_PHOTO_STREAM) return;
  try {
    AUDIO_PHOTO_STREAM = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
  } catch (err) { showToast("無法開啟相機：" + err.message); return; }
  $("audio-photo-video").srcObject = AUDIO_PHOTO_STREAM;
  $("audio-photo-count").textContent = AUDIO.photos ? `📷 ${AUDIO.photos}` : "";
  $("audio-photo-popup").style.display = "flex";
  // v227 錄音面板（z-index 95）比相機畫面（80）高，會蓋住快門；相機開著時縮成上方一條
  document.body.classList.add("audio-camera-open");
}

function closeAudioPhotoPopup() {
  clearTimeout(AUDIO_PHOTO_HIDE_TIMER);
  AUDIO_PHOTO_HIDE_TIMER = 0;
  if (AUDIO_PHOTO_STREAM) AUDIO_PHOTO_STREAM.getTracks().forEach((t) => t.stop());
  AUDIO_PHOTO_STREAM = null;
  $("audio-photo-video").srcObject = null;
  $("audio-photo-popup").style.display = "none";
  document.body.classList.remove("audio-camera-open");
}

async function audioPhotoSnap() {
  if (!AUDIO || !AUDIO_PHOTO_STREAM) return;
  const video = $("audio-photo-video");
  if (!video.videoWidth) { showToast("相機還沒就緒"); return; }
  const offset = segOffset(AUDIO);
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext("2d").drawImage(video, 0, 0);
  AUDIO.photos++;
  $("audio-photo-count").textContent = `📷 ${AUDIO.photos}`;
  const { entryId } = AUDIO;
  const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.88));
  const filename = `照片-${fmtSecs(offset).replace(":", "")}.jpg`;
  showToast(`第 ${AUDIO.photos} 張已拍攝，鏡頭保持開啟`);
  // 不等待上傳完成才允許下一張：每張各自立即上傳，網路不穩則各自進離線佇列。
  putFile(entryId, blob, filename, offset)
    .catch(async () => { await queueFile(entryId, blob, filename, offset); showToast("網路不穩，照片先存手機"); });
}

// 切到別的分頁/App（頁面隱藏）：錄影要用鏡頭，維持自動結束存檔。
// iOS 無法可靠背景錄音，因此也立即收尾保存；其他平台才採最佳努力續錄。
function onPageHidden() {
  if (VIDEO) { VIDEO.autoStopped = true; stopVideo(); }
  if (AUDIO && !AUDIO.ending) {
    // iOS/Safari 切到別的 App 會暫停網頁麥克風，無法做成可靠的背景錄音。
    // 與其回來後讓使用者誤以為中間有錄到，不如立刻正常收尾保存。
    if (isIOSMobile()) {
      AUDIO.autoStopped = true;
      setAudioStatus("iPhone 不支援可靠背景錄音，已結束並保存");
      stopAudio();
    } else {
      AUDIO.backgroundAt ||= Date.now();
      setAudioStatus("背景錄音嘗試中；請勿鎖屏或關閉 MyWiki");
      // 先要求瀏覽器交出目前資料，降低稍後遭系統暫停時遺失整段的風險。
      try { if (AUDIO.recorder?.state === "recording") AUDIO.recorder.requestData(); } catch {}
    }
  }
  // iOS 拍照過程偶爾短暫送出 hidden；延遲確認仍在背景才關鏡頭，避免拍一張
  // 就被誤判成切換 App。真的切走仍會在 1.5 秒後釋放鏡頭。
  if (AUDIO_PHOTO_STREAM) {
    clearTimeout(AUDIO_PHOTO_HIDE_TIMER);
    AUDIO_PHOTO_HIDE_TIMER = setTimeout(() => {
      if (document.hidden && AUDIO_PHOTO_STREAM) closeAudioPhotoPopup();
    }, 1500);
  }
}

function stopAnyActiveCapture() {
  if (VIDEO) { VIDEO.autoStopped = true; stopVideo(); }
  if (AUDIO) { AUDIO.autoStopped = true; stopAudio(); }
  if (AUDIO_PHOTO_STREAM) closeAudioPhotoPopup();
}

// pagehide 不是可靠的「真正關頁」訊號：手機切換 App、分頁凍結或記憶體回收前
// 都可能送出，而且 persisted 在各瀏覽器生命週期中並不一致。這裡只切出目前資料，
// 交由 onPageHidden 依平台處理：iOS 正常收尾，其他平台才嘗試背景續錄。
function onPageHide(event) {
  onPageHidden();
}

// 真正用同一個頁籤離開 Mywiki 時，網頁不可能在文件被銷毀後繼續使用麥克風。
// 用瀏覽器原生確認保護使用者：要查別頁請開新頁籤；若仍選擇離開，就正常收尾。
function guardRecordingNavigation(event) {
  if (!AUDIO || AUDIO.ending) return;
  try { if (AUDIO.recorder?.state === "recording") AUDIO.recorder.requestData(); } catch {}
  event.preventDefault();
  event.returnValue = "";
}

// ---------- 匯出 ----------
function exportFolder() {
  if (!CURRENT_FOLDER) return;
  window.open(`/api/export/folder/${CURRENT_FOLDER.id}`, "_blank", "noopener");
}

// ---------- init ----------
function init() {
  initInspector();
  initFileSelection();
  // 沒接住的檔案拖放，瀏覽器預設行為是直接開啟該檔案、整頁跳走——不管拖去哪
  // 都先擋掉這個預設行為，實際上傳邏輯交給各自的 setupFileDropZone。
  window.addEventListener("dragover", (ev) => {
    if (Array.from(ev.dataTransfer?.types || []).includes("Files")) ev.preventDefault();
  });
  window.addEventListener("drop", (ev) => {
    if (Array.from(ev.dataTransfer?.types || []).includes("Files")) ev.preventDefault();
  });
  // 離線錄音補傳不能只依賴「重新登入／重開頁面」。網路恢復時主動重試，
  // 同時保留記事內的待補傳提示，讓使用者在成功前知道檔案仍在本機。
  window.addEventListener("online", () => { syncPendingFiles(); });
  $("btn-login").onclick = doLogin;
  $("btn-passkey-login").onclick = passkeyLogin;
  $("btn-passkey-enable").onclick = enablePasskey;
  $("login-pin").addEventListener("keydown", (e) => { if (e.key === "Enter") doLogin(); });
  $("btn-video").onclick = () => startVideo(null);
  $("btn-photo").onclick = () => startPhoto(null);
  $("btn-audio").onclick = () => startAudio(null);
  $("btn-quick-note").onclick = quickNote;
  $("btn-weekly-report").onclick = openCurrentWeeklyReport;
  const homeAlbumInput = $("home-album-input");
  $("btn-home-album").onclick = () => homeAlbumInput.click();
  homeAlbumInput.onchange = () => {
    const files = Array.from(homeAlbumInput.files || []);
    homeAlbumInput.value = "";
    if (files.length) uploadFilesFromHome(files, "btn-home-album");
  };
  const homeFileInput = $("home-file-input");
  $("btn-home-file").onclick = () => homeFileInput.click();
  homeFileInput.onchange = () => {
    const files = Array.from(homeFileInput.files || []);
    homeFileInput.value = "";
    if (files.length) uploadFilesFromHome(files, "btn-home-file");
  };
  $("btn-new-folder").onclick = newFolder;
  $("btn-new-subfolder").onclick = newSubfolder;
  $("btn-manage-categories").onclick = () => openCategoryManager("folder_type");
  $("category-manager-close").onclick = closeCategoryManager;
  $("category-manager-overlay").addEventListener("click", (e) => {
    if (e.target === $("category-manager-overlay")) closeCategoryManager();
  });
  // 資料夾工具列與資料夾頁拖放都代表已指定目前資料夾；首頁拖放才進待分類。
  // 每個檔案自成一筆記事（標題＝去掉副檔名的檔名）
  const folderUploadInput = $("folder-upload-file-input");
  $("btn-folder-upload-file").onclick = () => {
    if (!CURRENT_FOLDER) { showToast("請先進入要存放檔案的資料夾"); return; }
    folderUploadInput.click();
  };
  folderUploadInput.onchange = () => {
    const files = Array.from(folderUploadInput.files || []);
    folderUploadInput.value = "";
    uploadFilesToFolder(files);
  };
  $("btn-folder-import-url").onclick = openUrlImport;
  document.querySelectorAll('input[name="url-import-mode"]').forEach((r) => { r.onchange = syncUrlImportMode; });
  $("url-import-form").addEventListener("submit", submitUrlImport);
  $("url-import-cancel").onclick = closeUrlImport;
  $("url-import-overlay").addEventListener("click", (event) => {
    if (event.target === $("url-import-overlay")) closeUrlImport();
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && $("url-import-overlay").classList.contains("open")) closeUrlImport();
  });
  setupFolderFileDropZone($("view-home"), uploadDroppedFilesToCurrentLocation);
  setupFolderFileDropZone($("view-folder"), uploadDroppedFilesToCurrentLocation);
  setupFileDropZone($("desktop-explorer-nav"), uploadDroppedFilesToCurrentLocation);
  initDesktopSidebarCollapse();
  initDesktopSidebarResize();
  initPreviewLayout();
  if ($("btn-inbox-sticky")) $("btn-inbox-sticky").onclick = () => setInboxView("sticky");
  initHomeLayout();
  initHomeWidgets();
  initFolderSuggestions();
  setupFolderPaste();
  initTranscribeGlossary();
  $("btn-inbox-grid").onclick = () => setInboxView("grid");
  $("btn-inbox-list").onclick = () => setInboxView("list");
  $("btn-inner-list").onclick = () => setInnerFolderView("list");
  $("btn-inner-details").onclick = () => setInnerFolderView("details");
  $("desktop-pending").onclick = openPendingFromDesktop;
  // v266 已經在首頁時再按「MyWiki」＝切換資料夾／關鍵字模式（keyword-directory.js）；不在首頁就回首頁
  $("desktop-home-link").onclick = () => {
    const atHome = $("view-home").style.display !== "none" && $("view-folder").style.display === "none";
    if (atHome && typeof window.toggleKeywordMode === "function") { window.toggleKeywordMode(); window.scrollTo?.({ top: 0 }); return; }
    return backHome(true);
  };
  $("desktop-new-folder").onclick = newFolder;
  $("desktop-trash").onclick = openTrash;
  $("btn-deleted-items").onclick = openTrash;
  // 桌機左欄的垃圾桶本身就是固定可見的目標，不必再把資料夾拖到畫面底部的
  // 浮動垃圾區。實際刪除仍交給 deleteFolder()，保留確認與垃圾桶還原機制。
  $("desktop-trash").ondragover = (event) => {
    if (!Array.from(event.dataTransfer?.types || []).includes("application/x-fieldlog-folder")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    $("desktop-trash").classList.add("trash-drop-target");
  };
  $("desktop-trash").ondragleave = () => $("desktop-trash").classList.remove("trash-drop-target");
  $("desktop-trash").ondrop = (event) => {
    if (!Array.from(event.dataTransfer?.types || []).includes("application/x-fieldlog-folder")) return;
    event.preventDefault();
    event.stopPropagation();
    $("desktop-trash").classList.remove("trash-drop-target");
    const sourceId = Number(event.dataTransfer.getData("application/x-fieldlog-folder"));
    if (sourceId) deleteFolder(sourceId);
  };
  const closeTrash = () => { $("trash-overlay").classList.remove("open"); $("desktop-trash").classList.remove("active"); };
  $("trash-close").onclick = closeTrash;
  $("trash-overlay").addEventListener("click", (event) => { if (event.target === $("trash-overlay")) closeTrash(); });
  // 2026-12-11：不可完全刪除——垃圾桶不再提供清空與永久刪除
  $("btn-file-sort").onclick = cycleFileSort;
  document.querySelectorAll("#folder-sort-bar [data-sort-key]").forEach((b) => { b.onclick = () => toggleFileSortKey(b.dataset.sortKey); });
  $("btn-folder-sort-home").onclick = toggleFolderSort;
  $("btn-folder-sort-inner").onclick = toggleFolderSort;
  syncFolderSortButtons();
  $("merge-folder-cancel").onclick = closeMergeFolderDialog;
  $("merge-folder-confirm").onclick = () => {
    const targetId = Number($("merge-folder-target").value);
    if (MERGE_SOURCE_ID && targetId) mergeFolder(MERGE_SOURCE_ID, targetId);
  };
  $("merge-folder-overlay").addEventListener("click", (e) => { if (e.target === $("merge-folder-overlay")) closeMergeFolderDialog(); });
  $("folder-picker-cancel").onclick = () => closeFolderPicker(null);
  $("folder-picker-close").onclick = () => closeFolderPicker(null);
  $("folder-picker-overlay").addEventListener("click", (e) => { if (e.target === $("folder-picker-overlay")) closeFolderPicker(null); });
  $("merge-entry-cancel").onclick = closeMergeEntryDialog;
  $("merge-entry-confirm").onclick = () => {
    const targetId = Number($("merge-entry-target").value);
    if (MERGE_ENTRY_SOURCE_ID && targetId) mergeEntry(MERGE_ENTRY_SOURCE_ID, targetId);
  };
  $("merge-entry-overlay").addEventListener("click", (e) => { if (e.target === $("merge-entry-overlay")) closeMergeEntryDialog(); });
  $("create-folder-cancel").onclick = () => closeCreateFolderDialog(null);
  $("create-folder-overlay").addEventListener("click", (e) => { if (e.target === $("create-folder-overlay")) closeCreateFolderDialog(null); });
  $("create-folder-form").onsubmit = (e) => {
    e.preventDefault();
    const name = $("create-folder-name").value.trim();
    const type = document.querySelector('input[name="folder-type"]:checked')?.value || "其他";
    const categoryRow = $("create-folder-category-row");
    const category = $("create-folder-category").value;
    if (!name) { $("create-folder-name").focus(); return; }
    closeCreateFolderDialog({ name, type, ...(!categoryRow.hidden ? { category } : {}) });
  };
  const trash = $("folder-trash-zone");
  trash.ondragover = (ev) => { ev.preventDefault(); trash.classList.add("active"); ev.dataTransfer.dropEffect = "move"; };
  trash.ondragleave = () => trash.classList.remove("active");
  trash.ondrop = (ev) => {
    ev.preventDefault();
    trash.classList.remove("active");
    const sourceId = Number(ev.dataTransfer.getData("application/x-fieldlog-folder"));
    if (sourceId) deleteFolder(sourceId);
  };
  const newFolderZone = $("entry-new-folder-zone");
  newFolderZone.ondragover = (ev) => {
    if (!ev.dataTransfer.types.includes("application/x-fieldlog-entry")) return;
    ev.preventDefault();
    newFolderZone.classList.add("active");
    ev.dataTransfer.dropEffect = "move";
  };
  newFolderZone.ondragleave = () => newFolderZone.classList.remove("active");
  newFolderZone.ondrop = (ev) => {
    ev.preventDefault();
    newFolderZone.classList.remove("active");
    document.body.classList.remove("entry-dragging");
    const entryId = Number(ev.dataTransfer.getData("application/x-fieldlog-entry"));
    const title = ev.dataTransfer.getData("application/x-fieldlog-entry-title") || "新資料夾";
    if (entryId) createFolderAndMoveEntry(entryId, title).catch((err) => showToast("建立並移動失敗：" + err.message));
  };
  $("btn-usage-refresh").onclick = loadUsage;
  $("btn-back").onclick = backHome;
  $("btn-rename-current").onclick = () => { if (CURRENT_FOLDER) renameFolder(CURRENT_FOLDER.id); };
  $("btn-new-subfolder").onclick = newSubfolder;
  $("btn-video-f").onclick = () => startVideo(null);
  $("btn-photo-f").onclick = () => startPhoto(null);
  $("btn-audio-f").onclick = () => startAudio(null);
  $("btn-folder-entry").onclick = async () => {
    const id = await createEntry(CURRENT_FOLDER.id, "");
    openFolder(CURRENT_FOLDER.id);
    openEntry(id);
  };
  $("btn-folder-export").onclick = exportFolder;
  // v254 實體關聯圖：從資料夾打開，顯示這個資料夾的擷取進度
  $("btn-folder-kg").onclick = () => { if (CURRENT_FOLDER) window.openEntityGraph?.({ folderId: CURRENT_FOLDER.id, folderName: CURRENT_FOLDER.name }); };

  // 🎥 錄影
  $("capture-snap").onclick = videoSnap;
  $("capture-stop").onclick = stopVideo;
  $("capture-note").onclick = () => addTimedNote(VIDEO);
  setupFolderChip("capture-folder-chip", "capture-folder-picker", () => VIDEO);

  // 📷 拍照
  $("photo-snap").onclick = photoSnap;
  $("photo-done").onclick = finishPhoto;
  setupFolderChip("photo-folder-chip", "photo-folder-picker", () => PHOTO);

  // 🎙 錄音
  // 錄音沒有全螢幕畫面、也就沒有錄影／拍照那顆資料夾 chip，改在浮動列上給一顆：
  // 錄音中也能選擇資料夾，而且開選擇器不會中斷錄音。
  $("audio-folder-btn").onclick = async () => {
    if (!AUDIO) return;
    const picked = await openFolderPicker({
      title: "這段錄音移到哪裡？",
      desc: "現在選好，之後就不用回頭找。錄音不會中斷。",
      currentId: AUDIO.folderId ?? null,
      allowInbox: true,
    });
    if (!picked || !AUDIO) return;
    try {
      await api(`/entries/${AUDIO.entryId}`, { method: "PUT", body: JSON.stringify({ folder_id: picked.id }) });
      AUDIO.folderId = picked.id;
      showToast(`已歸到「${folderChipLabel(picked.id)}」`);
    } catch (err) { showToast("分類失敗：" + err.message); }
  };
  $("audio-photo-btn").onclick = openAudioPhotoPopup;
  $("audio-note-btn").onclick = () => addTimedNote(AUDIO);
  $("audio-rename-btn").onclick = () => renameActiveAudio();
  $("audio-minimize-btn").onclick = toggleAudioPanelMinimized;
  $("audio-stop-btn").onclick = requestAudioStop;
  $("audio-retry-btn").onclick = () => startAudio(AUDIO_TARGET_ENTRY);
  $("audio-test-btn").onclick = testSelectedMic;
  $("audio-panel-close").onclick = closeAudioPanel;
  $("audio-mic-select").onchange = () => { AUDIO_SELECTED_MIC = $("audio-mic-select").value || null; clearMicTestPlayback(); };
  $("audio-photo-cancel").onclick = closeAudioPhotoPopup;
  $("audio-photo-snap").onclick = audioPhotoSnap;

  // 記事詳情裡有可編輯的內文／欄位，點暗色背景就關掉太容易在選字、拖曳
  // textarea 捲軸時手滑關掉整頁、白打的東西沒存到——只留右上角 ✕ 這條路。
  $("image-viewer-close").onclick = closeImageViewer;
  // 點圖片以外的暗色區域也關掉（手機上比瞄準右上角的 ✕ 好按）
  $("image-viewer-overlay").addEventListener("click", (e) => {
    if (e.target.id !== "image-viewer-img") closeImageViewer();
  });
  // ↗ 原圖是真的要另開分頁看原始檔，別被上面那個關閉行為吃掉
  $("image-viewer-open").addEventListener("click", (e) => e.stopPropagation());
  // 🔄 旋轉同理，別被暗色區域的關閉行為吃掉
  $("image-viewer-rotate").addEventListener("click", (e) => { e.stopPropagation(); rotateCurrentImage(); });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeImageViewer();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) onPageHidden();     // 背景：iOS 收尾；其他平台嘗試續錄
    else {
      clearTimeout(AUDIO_PHOTO_HIDE_TIMER);
      AUDIO_PHOTO_HIDE_TIMER = 0;
      resumeAudioOnForeground();             // 回前台：非 iOS 錄音若被系統中斷則接續
    }
  });
  // frozen/bfcache 回復不一定再送一次 visibilitychange，pageshow/resume 也要接。
  window.addEventListener("pageshow", resumeAudioOnForeground);
  document.addEventListener("resume", resumeAudioOnForeground);
  document.addEventListener("freeze", onPageHidden);
  window.addEventListener("beforeunload", guardRecordingNavigation);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("online", syncPendingFiles);
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js?v=island-links").then((registration) => registration.update()).catch(() => {});

  showBootProgress("檢查登入狀態…");
  setBootProgress(8, "連線到 MyWiki…");
  const startBoot = () => {
    setBootProgress(12, "讀取資料夾…");
    return api("/folders").then((folders) => boot(folders))
      .catch(() => { hideBootProgress(); showLogin(); });
  };
  migrateLegacyPinToSession().finally(startBoot);
}

init();

