# AI 自動歸檔／分類規則（初版 v0.1，2026-12-02）

> 狀態：**草稿，待使用者確認後才生效**。
> 標示：無標記＝已由程式碼或資料表驗證的事實（出處見括號）；句尾 `*`＝推論或新提案，尚未實作也未驗證。
> 風格指南：MyWiki 查無「AI協作風格指南」（資料夾 74 現有 5 筆，皆非該指南），本文件未套用。

## 1. 範圍

| 項目 | 定義 |
|---|---|
| 歸檔 | 把「⏳ 待分類」容器（`role='staging'`）裡的根記事，搬到**既有**資料夾（`fieldlog/src/lib/autofile.js` `runHybridAutofile`） |
| 分類 | 資料夾的 `category`（project／qa_reg／literature／training／admin／misc）與 `type`；附件的 `device_category` |
| 不在範圍 | 建立、刪除、改名資料夾；改寫記事或附件內容；調整第一層架構 |

## 2. 現行機制（事實）

判定順序（`decideHybridFiling`，autofile.js:104）：

1. **人工規則**命中 → 直接自動搬（信心 0.99）。來源：`autofile_hints` 中 `status='active'` 的關鍵字（命中 +4 分），或內文直接出現資料夾名稱（+2 分）；最高分需唯一，平手不判。
2. **向量＋AI 一致**（Vectorize 相似記事所在資料夾 = AI 選的資料夾）：
   - 向量分數 ≥ 0.72 且與第二名差距 ≥ 0.06 → 自動搬。
   - 否則只留「建議」（`pending`）。
3. **AI 單獨有答案** → 只建議（信心 0.6），不搬。
4. **只有向量**且 ≥ 0.55 → 只建議，不搬。
5. 以上皆無 → `unresolved`，留在待分類。

安全邊界：

- 目的地白名單 = 未刪除、無 `role`、`category <> 'misc'` 的既有資料夾；AI 回傳不在白名單的 ID 一律作廢。
- 只處理待分類中、內容版本戳記（`updated_at` + 附件最新處理時間）有變的記事；戳記沒變不重算。
- 每次最多 25 筆（`AUTOFILING_DAILY_LIMIT`）；每筆獨立失敗，不中斷整批。
- 每次搬移留下 `filing_suggestions`（含 `previous_folder_id`，可逐筆復原）與 history。
- 排程：每天台北 02:00（`fieldlog/wrangler.jsonc:67`），使用 Cloudflare Workers AI（BGE-M3 向量、gemma-4-26b-a4b-it 決策），**不消耗 Claude 用量**。

## 3. 新增規則（提案，待確認）

### 3.1 什麼可以自動搬

| # | 規則 |
|---|---|
| R1 | 只有「人類原始記事」可自動搬；AI 產生的記事（標題含【AI彙整】、【每日情報】、「轉文字｜」、「索引｜」、「專案記憶｜」、「AI 深度解析」）一律不自動搬，只建議。* |
| R2 | 自動搬的最低依據：人工規則，或「向量＋AI 一致且過門檻」。AI 單獨判斷永遠只能建議（沿用現行）。 |
| R3 | 內容（標題＋內文＋附件文字）不足 30 字，或附件尚未轉文字，不自動搬，留待分類。* |
| R4 | 內容含個資（人名＋電話／Email／身分證字號）者不自動搬。* |
| R5 | 資料夾名稱命中要求至少 3 個字，且不得為通用詞（如「會議」「其他」「報告」）；通用詞只能當加分，不能單獨觸發自動搬。* |

### 3.2 什麼不可以做

- 不建立、刪除、改名、移動資料夾。
- 不改記事標題、內文、附件。
- 不碰 `category='misc'`、有 `role` 的系統資料夾，以及 AI 筆記資料夾（folder 118）、GPT/Claude 討論（folder 116）、folder 108。*（此清單沿用現有排程慣例，需使用者確認是否適用歸檔）
- 不把 AI 筆記當作分類依據。

### 3.3 規則詞表（`autofile_hints`）維護

- 只有使用者核准的詞才設 `active`；AI 提議的詞一律 `suggested`，不生效（沿用現行）。
- 詞長 ≥ 3 字；同一詞只能對應一個資料夾。*
- 每當使用者把自動搬的記事改回別的資料夾（`autofile_corrections`），檢討是否要新增或停用某個詞。

## 4. 檢討指標（每週一次）*

| 指標 | 來源 | 初始目標（待使用者定） |
|---|---|---|
| 自動搬後被人工改回／復原比例 | `filing_suggestions.status` in (`undone`, `overridden`, `rejected`) ÷ `auto_applied` | < 5%* |
| 建議被接受比例 | `accepted`＋`confirmed` ÷ `pending` | 無目標，只觀察 |
| 待分類滯留天數 | staging 內最舊記事的 `created_at` | < 14 天* |
| `unresolved` 比例 | `filing_suggestions.status='unresolved'` | 無目標，只觀察 |
| 規則詞誤判 | 依 `reason` 含「命中已確認規則」且被改回者 | 0 |

## 5. 已知風險（讀程式碼得到，尚未用實際資料驗證）

1. **資料夾名稱直接命中就自動搬**：`exactRuleMatch` 只要內文出現某資料夾名稱（≥ 2 字）且分數唯一最高，`decideHybridFiling` 就視為人工規則、信心 0.99、直接搬（autofile.js:74、105）。名稱短或通用的資料夾，可能因內文順口提到而被誤搬。（對應 R5）
2. **內文取前 8000 字**（autofile.js:182），長文件的主題若在後段會被截掉。*
3. **向量比對以「相似記事所在的資料夾」為依據**：若舊資料本身放錯，會把錯誤擴散。*
4. **`filing_suggestions` 每筆只保留最新判定**：歷次判定變化查不到，不利事後檢討。*

## 6. 生效流程

1. 使用者確認 §3 各規則（逐條同意／修改／刪除）。
2. 同意的規則才改程式或寫入 `autofile_hints`，並補測試（`tests/fieldlog-hybrid-autofile-v142.test.js` 為既有測試檔）。
3. 由 `filing-rules-reviewer`（`.claude/agents/filing-rules-reviewer.md`）對照程式碼與本文件檢討，結果交使用者決定，不自動修改規則。
