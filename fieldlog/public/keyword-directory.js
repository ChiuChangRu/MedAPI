/* v264 關鍵字目錄（計畫書第十一節，2026-12-12 Jeremy 確認）。
 * 手機：首頁「Wiki 檔案」切換「資料夾｜關鍵字」。電腦：首頁不顯示「Wiki 檔案」（改用左側欄資料夾樹），
 *   所以左側欄另有「關鍵字目錄」按鈕，用大視窗打開同一個畫面（v265）。
 * - 關鍵字：最近 30 天的文字雲，字越大＝詞典管理員排名越前；顏色＝五種型別。
 * - 點一個詞：以它為中心的局部關係圖。左邊源頭（上位詞）、右邊子代（依型別分泳道，「階段」依時間排）、
 *   下方旁系（共同出現最多的前 5 個）與掛這個詞的記事。點子代或旁系就換它當中心，可一直往下。
 * 資料來自 /api/keywords/cloud 與 /api/keywords/:id/graph。
 * 需要 app.js 的全域：api、esc、showToast、openEntry。
 */
(function () {
  const MODE_KEY = "fieldlog.dirMode";
  const KIND_COLORS = { 品項: "#1d4ed8", 階段: "#0f766e", 事務: "#b45309", 文件: "#6d28d9", 主題: "#475569" };
  const state = { mode: "folders", cloud: null, trail: [], graph: null, loading: false, overlay: false };

  function $(id) { return document.getElementById(id); }
  /** 目前畫在哪裡：電腦版大視窗開著就畫在視窗裡，否則畫在首頁的「Wiki 檔案」區 */
  function host() { return state.overlay ? $("kwd-overlay-body") : $("keyword-directory"); }
  const inHost = (sel) => host()?.querySelector(sel);
  const color = (kind) => KIND_COLORS[kind] || KIND_COLORS.主題;

  function setMode(mode) {
    state.mode = mode === "keywords" ? "keywords" : "folders";
    try { localStorage.setItem(MODE_KEY, state.mode); } catch { /* 無痕模式 */ }
    const kw = state.mode === "keywords";
    $("btn-dir-folders")?.classList.toggle("on", !kw);
    $("btn-dir-keywords")?.classList.toggle("on", kw);
    $("btn-dir-folders")?.setAttribute("aria-pressed", String(!kw));
    $("btn-dir-keywords")?.setAttribute("aria-pressed", String(kw));
    for (const id of ["folder-list", "btn-folder-sort-home", "btn-manage-categories", "btn-new-folder"]) {
      const el = $(id);
      if (el) el.hidden = kw;
    }
    const box = $("keyword-directory");
    if (box) box.hidden = !kw;
    if (kw) {
      if (state.trail.length) showGraph(state.trail[state.trail.length - 1], { push: false });
      else showCloud();
    }
  }

  // ---------------------------------------------------------------- 文字雲

  /** 排名第一放中間，其餘左右交錯往外放，看起來像文字雲而不是清單 */
  function centerOut(words) {
    const out = [];
    words.forEach((w, i) => { if (i % 2) out.unshift(w); else out.push(w); });
    return out;
  }

  async function showCloud(force = false) {
    const box = host();
    if (!box) return;
    state.trail = [];
    state.graph = null;
    if (!state.cloud || force) {
      box.innerHTML = `<p class="sub kwd-loading">讀取關鍵字排名…</p>`;
      try { state.cloud = (await api("/keywords/cloud")).words || []; }
      catch (err) { box.innerHTML = `<p class="sub">讀不到關鍵字：${esc(err.message)}</p>`; return; }
    }
    const words = state.cloud;
    if (!words.length) {
      box.innerHTML = `<p class="sub">最近 30 天還沒有記事掛上關鍵字。</p>`;
      return;
    }
    const max = Math.max(...words.map((w) => w.count));
    const size = (n) => Math.round(13 + 30 * Math.sqrt(n / max));
    const head = `
      <div class="kwd-head">
        <span class="kwd-title">最近 30 天</span>
        <span class="kwd-legend">${Object.entries(KIND_COLORS).map(([k, c]) => `<span><i style="background:${c}"></i>${esc(k)}</span>`).join("")}</span>
      </div>`;
    // 現成函式庫 wordcloud2.js（MIT，CDN 載入）；載不到或瀏覽器不支援時退回下面的簡易版
    if (window.WordCloud?.isSupported) {
      box.innerHTML = `${head}<canvas class="kwd-canvas" aria-label="關鍵字文字雲，點字展開關係圖"></canvas>
        <p class="sub kwd-hint">點一個字，展開它的源頭、子代與旁系。</p>`;
      const canvas = inHost(".kwd-canvas");
      const width = Math.max(280, box.clientWidth || 600);
      const height = Math.round(Math.min(460, Math.max(260, width * 0.55)));
      const ratio = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = width * ratio; canvas.height = height * ratio;
      canvas.style.width = width + "px"; canvas.style.height = height + "px";
      window.WordCloud(canvas, {
        list: words.map((w) => [w.name, size(w.count) * ratio, w.id, w.kind]),
        weightFactor: 1, gridSize: Math.round(6 * ratio), rotateRatio: 0, shrinkToFit: true, shuffle: false,
        fontFamily: "system-ui, -apple-system, 'Noto Sans TC', 'PingFang TC', 'Microsoft JhengHei', sans-serif",
        fontWeight: 600, backgroundColor: "transparent",
        color: (word, weight, fontSize, distance, theta, extra) => color(extra?.[1]),
        click: (item) => { if (item?.[2]) showGraph(Number(item[2])); },
      });
      return;
    }
    box.innerHTML = `${head}
      <div class="kwd-cloud" role="list">
        ${centerOut(words).map((w) => `<button type="button" class="kwd-word" role="listitem" data-kw="${w.id}"
            style="font-size:${size(w.count)}px;color:${color(w.kind)}" title="${esc(w.name)}｜${esc(w.kind)}｜${w.count} 筆｜第 ${w.rank} 名">${esc(w.name)}</button>`).join("")}
      </div>`;
    box.querySelectorAll("[data-kw]").forEach((btn) => { btn.onclick = () => showGraph(Number(btn.dataset.kw)); });
  }

  // ---------------------------------------------------------------- 局部關係圖

  function nodeHtml(n, role) {
    const more = n.has_children ? `<span class="kwd-more" aria-hidden="true">›</span>` : "";
    const meta = role === "related" ? `共同 ${n.weight} 筆` : `${n.count} 筆`;
    return `<button type="button" class="kwd-node kwd-n-${role}" data-kw="${n.id}" style="--kc:${color(n.kind)}">
      <span class="kwd-node-name">${esc(n.name)}</span><small>${esc(meta)}</small>${more}</button>`;
  }

  function dateOf(stamp) {
    const t = Date.parse(String(stamp || "").replace(" ", "T"));
    if (!Number.isFinite(t)) return "";
    return new Date(t).toLocaleDateString("zh-TW", { timeZone: "Asia/Taipei" });
  }

  async function showGraph(id, { push = true } = {}) {
    const box = host();
    if (!box || state.loading) return;
    state.loading = true;
    try {
      const g = await api(`/keywords/${Number(id)}/graph`);
      state.graph = g;
      if (push && state.trail[state.trail.length - 1] !== g.center.id) state.trail.push(g.center.id);
      renderGraph(g);
    } catch (err) {
      if (typeof showToast === "function") showToast("讀不到關係圖：" + err.message);
    } finally { state.loading = false; }
  }

  function renderGraph(g) {
    const box = host();
    const crumbs = state.trail.map((id, i) => {
      const name = i === state.trail.length - 1 ? g.center.name : (state.names?.get(id) || `#${id}`);
      return `<button type="button" class="kwd-crumb" data-trail="${i}">${esc(name)}</button>`;
    });
    state.names = state.names || new Map();
    state.names.set(g.center.id, g.center.name);
    const lanes = g.children.map((lane) => `
      <div class="kwd-lane" style="--kc:${color(lane.kind)}">
        <div class="kwd-lane-head">${esc(lane.kind)}${lane.kind === "階段" ? " <small>依時間</small>" : ""}</div>
        ${lane.items.map((n) => nodeHtml(n, "child")).join("")}
      </div>`).join("");
    box.innerHTML = `
      <div class="kwd-head">
        <button type="button" class="btn small kwd-back-cloud">← 文字雲</button>
        <nav class="kwd-trail" aria-label="展開路徑">${crumbs.join('<span aria-hidden="true">›</span>')}</nav>
      </div>
      <div class="kwd-graph">
        <svg class="kwd-wires" aria-hidden="true"></svg>
        <div class="kwd-col kwd-col-parents">
          <div class="kwd-col-head">源頭</div>
          ${g.parents.length ? g.parents.map((n) => nodeHtml(n, "parent")).join("") : `<p class="sub">（最上層）</p>`}
        </div>
        <div class="kwd-col kwd-col-center">
          <div class="kwd-center" style="--kc:${color(g.center.kind)}">
            <strong>${esc(g.center.name)}</strong>
            <small>${esc(g.center.kind)}｜${g.center.count} 筆</small>
          </div>
          <div class="kwd-related">
            <div class="kwd-col-head">旁系（共同出現前 5）</div>
            ${g.related.length ? g.related.map((n) => nodeHtml(n, "related")).join("") : `<p class="sub">還沒有共同出現的關鍵字</p>`}
          </div>
        </div>
        <div class="kwd-col kwd-col-children">
          <div class="kwd-col-head">子代</div>
          ${lanes || `<p class="sub">（沒有下一層）</p>`}
        </div>
      </div>
      <div class="kwd-entries">
        <div class="kwd-col-head">掛「${esc(g.center.name)}」的記事（${g.center.count} 筆，列最近 ${g.entries.length} 筆）</div>
        <ul>${g.entries.map((e) => `<li><button type="button" class="kwd-entry" data-entry="${e.id}">${e.primary ? "★ " : ""}${esc(e.title || "（未命名）")}</button>
          <small>${esc(dateOf(e.created_at))}${e.folder_name ? `｜${esc(e.folder_name)}` : ""}</small></li>`).join("")}</ul>
      </div>`;
    inHost(".kwd-back-cloud").onclick = () => showCloud();
    box.querySelectorAll(".kwd-graph [data-kw]").forEach((btn) => { btn.onclick = () => showGraph(Number(btn.dataset.kw)); });
    box.querySelectorAll("[data-trail]").forEach((btn) => {
      btn.onclick = () => {
        const i = Number(btn.dataset.trail);
        const id = state.trail[i];
        state.trail = state.trail.slice(0, i + 1);
        showGraph(id, { push: false });
      };
    });
    box.querySelectorAll("[data-entry]").forEach((btn) => {
      btn.onclick = () => {
        if (state.overlay) closeOverlay(); // 記事頁開在大視窗底下會被擋住
        if (typeof openEntry === "function") openEntry(Number(btn.dataset.entry));
      };
    });
    requestAnimationFrame(drawWires);
  }

  /** 源頭→中心→子代、中心→旁系的連線（窄螢幕是上下排，不畫線） */
  function drawWires() {
    const graph = inHost(".kwd-graph");
    const svg = graph?.querySelector(".kwd-wires");
    const center = graph?.querySelector(".kwd-center");
    if (!graph || !svg || !center) return;
    const base = graph.getBoundingClientRect();
    svg.setAttribute("width", String(base.width));
    svg.setAttribute("height", String(base.height));
    if (getComputedStyle(graph).gridTemplateColumns.split(" ").length < 3) { svg.innerHTML = ""; return; }
    const box = (el) => { const r = el.getBoundingClientRect(); return { l: r.left - base.left, r: r.right - base.left, y: r.top - base.top + r.height / 2 }; };
    const c = box(center);
    const curve = (x1, y1, x2, y2, col) => {
      const mx = (x1 + x2) / 2;
      return `<path d="M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}" stroke="${col}" />`;
    };
    const paths = [];
    graph.querySelectorAll(".kwd-n-parent").forEach((el) => { const p = box(el); paths.push(curve(p.r, p.y, c.l, c.y, "#94a3b8")); });
    graph.querySelectorAll(".kwd-n-child").forEach((el) => { const p = box(el); paths.push(curve(c.r, c.y, p.l, p.y, getComputedStyle(el).getPropertyValue("--kc") || "#94a3b8")); });
    svg.innerHTML = paths.join("");
  }

  // ---------------------------------------------------------------- 電腦版大視窗

  function openOverlay(id) {
    const ov = $("kwd-overlay");
    if (!ov) return;
    ov.hidden = false;
    state.overlay = true;
    document.body.classList.add("kwd-overlay-open");
    if (id) { state.trail = []; showGraph(Number(id)); }
    else if (state.trail.length) showGraph(state.trail[state.trail.length - 1], { push: false });
    else showCloud();
    $("kwd-overlay-close")?.focus();
  }

  function closeOverlay() {
    const ov = $("kwd-overlay");
    if (!ov || ov.hidden) return;
    ov.hidden = true;
    state.overlay = false;
    document.body.classList.remove("kwd-overlay-open");
    $("desktop-keywords")?.focus();
  }

  function init() {
    $("desktop-keywords")?.addEventListener("click", () => openOverlay());
    $("kwd-overlay-close")?.addEventListener("click", closeOverlay);
    $("kwd-overlay")?.addEventListener("click", (ev) => { if (ev.target === ev.currentTarget) closeOverlay(); });
    document.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && state.overlay) closeOverlay(); });
    window.addEventListener("resize", () => { if ((state.mode === "keywords" || state.overlay) && state.graph) drawWires(); });
    if (!$("keyword-directory")) return;
    $("btn-dir-folders").onclick = () => setMode("folders");
    $("btn-dir-keywords").onclick = () => setMode("keywords");
    let saved = "folders";
    try { saved = localStorage.getItem(MODE_KEY) || "folders"; } catch { /* 無痕模式 */ }
    setMode(saved);
  }

  window.openKeywordDirectory = (id) => {
    // 電腦版首頁沒有「Wiki 檔案」區：用大視窗
    if (window.matchMedia?.("(min-width: 720px)").matches && $("kwd-overlay")) { openOverlay(id); return; }
    setMode("keywords");
    if (id) showGraph(Number(id));
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
