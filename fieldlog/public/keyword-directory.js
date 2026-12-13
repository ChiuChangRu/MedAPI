/* v264 關鍵字目錄（計畫書第十一節，2026-12-12 Jeremy 確認）。
 * 手機：首頁「Wiki 檔案」切換「資料夾｜關鍵字」。
 * 電腦（v266）：首頁有兩種模式。關鍵字模式＝首頁只放大大的文字雲（預設）；資料夾模式＝原本的首頁。
 *   在首頁再按左上角「MyWiki」就切換（v267 拿掉左側欄「關鍵字目錄」按鈕，Jeremy 2026-12-13）。
 * - 關鍵字：最近 30 天前 160 個的文字雲（v266 由 80 加倍、面積加倍），字越大＝詞典管理員排名越前；
 *   顏色＝五種型別；最近 7 天的大熱門會動；開發／改善案件一定列入。
 * - 點一個詞：以它為中心的局部關係圖。左邊源頭（上位詞）、右邊子代（依型別分泳道，「階段」依時間排）、
 *   下方旁系（共同出現最多的前 5 個）與掛這個詞的記事（v268 Roam 式：依資料夾分組可收合、關鍵字篩選、AI彙整收在原記事下）。點子代或旁系就換它當中心，可一直往下。
 * 資料來自 /api/keywords/cloud 與 /api/keywords/:id/graph。
 * 需要 app.js 的全域：api、esc、showToast、openEntry。
 */
(function () {
  // v266 預設改成關鍵字（Jeremy 2026-12-12）；換新的 key，舊版存下的「資料夾」不沿用
  const MODE_KEY = "fieldlog.dirMode.v266";
  const DESKTOP = "(min-width: 720px)";
  // v269 同型別同顏色，五色拉開色相（藍／綠／橘／桃紅／灰），小字也分得出來
  const KIND_COLORS = { 品項: "#1d4ed8", 階段: "#15803d", 事務: "#ea580c", 文件: "#c026d3", 主題: "#64748b" };
  const state = { mode: "keywords", cloud: null, trail: [], graph: null, loading: false, drawnWidth: 0 };

  function $(id) { return document.getElementById(id); }
  function host() { return $("keyword-directory"); }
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
    // 電腦版：body 標記關鍵字模式，CSS 把首頁其他區塊收起來、只留文字雲（home.css v266）
    document.body.classList.toggle("kwd-home-mode", kw);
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
    const max = Math.max(1, ...words.map((w) => w.count));
    // 案件就算最近 30 天沒記事也要看得到：最小 15px
    // v269 大小差距收斂（最大約最小的 3.3 倍），大字不會把旁邊的字擠成小點
    const size = (n, isCase = false) => Math.max(isCase ? 15 : 0, Math.round(13 + 30 * Math.sqrt(n / max)));
    const hotCount = words.filter((w) => w.hot).length;
    const head = `
      <div class="kwd-head">
        <span class="kwd-title">最近 30 天</span>
        ${hotCount ? `<span class="kwd-hot-note"><i class="kwd-hot-dot"></i>會動的＝最近 7 天大熱門</span>` : ""}
        <span class="kwd-legend">${Object.entries(KIND_COLORS).map(([k, c]) => `<span style="color:${c}"><i style="background:${c}"></i>${esc(k)} ${words.filter((w) => w.kind === k).length}</span>`).join("")}</span>
      </div>`;
    const tip = (w) => `${w.name}｜${w.kind}｜30 天 ${w.count} 筆${w.rank ? `｜第 ${w.rank} 名` : ""}${w.week ? `｜7 天 ${w.week} 筆` : ""}${w.case ? "｜案件" : ""}`;
    const byId = new Map(words.map((w) => [Number(w.id), w]));
    // 現成函式庫 wordcloud2.js（MIT，CDN 載入），用 HTML 模式（每個字是一個 span，熱門字才能加動畫）；
    // 載不到或瀏覽器不支援時退回下面的簡易版
    if (window.WordCloud?.isSupported) {
      box.innerHTML = `${head}<div class="kwd-cloud-area" role="list" aria-label="關鍵字文字雲，點字展開關係圖"></div>
        <p class="sub kwd-hint">點一個字，展開它的源頭、子代與旁系。</p>`;
      const area = inHost(".kwd-cloud-area");
      const width = Math.max(280, box.clientWidth || 600);
      // v266 面積加倍：高度是 v264 的兩倍
      const height = Math.round(Math.min(920, Math.max(520, width * 1.1)));
      state.drawnWidth = box.clientWidth;
      // v269 字與字之間拉開、整片約佔空白的 85%（Jeremy 2026-12-13）：
      // 實際排字的範圍＝框的 92%×92%（≈85% 面積，四周留白，字也不會被切掉）；
      // 每個字左右各補一個全形空白、格子加大，字與字之間有空隙；
      // 先用估計的字級畫一次，量整片字的外框佔範圍幾成（目標 9 成以上），不到就放大字級重畫，最多 4 次。
      const inner = { w: Math.round(width * 0.92), h: Math.round(height * 0.92) };
      area.style.width = inner.w + "px";
      area.style.height = inner.h + "px";
      area.style.margin = `${Math.round(height * 0.04)}px auto`;
      const gap = Math.round(10 + width / 110);
      const FILL = 0.9;
      let scale = Math.min(2.2, Math.max(1, Math.sqrt((width * height) / (700 * 460))));
      area.onclick = (ev) => {
        const id = String(ev.target?.className || "").match(/kwd-id-(\d+)/)?.[1];
        if (id) showGraph(Number(id));
      };
      const finish = () => {
        area.querySelectorAll(".kwd-cw").forEach((span, i) => {
          const id = Number(String(span.className).match(/kwd-id-(\d+)/)?.[1]);
          const w = byId.get(id);
          if (!w) return;
          span.title = tip(w);
          span.setAttribute("role", "listitem");
          if (w.hot) span.style.animationDelay = `${-(i % 7) * 0.37}s`; // 熱門字的動畫節奏錯開
        });
      };
      const draw = (pass) => {
        area.addEventListener("wordcloudstop", () => {
          const spans = [...area.querySelectorAll(".kwd-cw")];
          const base = area.getBoundingClientRect();
          let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
          for (const sp of spans) {
            const q = sp.getBoundingClientRect();
            l = Math.min(l, q.left); t = Math.min(t, q.top); r = Math.max(r, q.right); b = Math.max(b, q.bottom);
          }
          const fill = spans.length ? (Math.min(r, base.right) - Math.max(l, base.left)) * (Math.min(b, base.bottom) - Math.max(t, base.top)) / (base.width * base.height) : FILL;
          const missing = spans.length < words.length; // 放不下的字被丟掉：字太大
          if (pass < 3 && (missing || fill < FILL - 0.05)) {
            scale = Math.min(4, Math.max(0.4, scale * (missing ? 0.85 : Math.sqrt(FILL / Math.max(fill, 0.1)))));
            draw(pass + 1);
          } else finish();
        }, { once: true });
        window.WordCloud(area, {
          list: words.map((w) => [`\u3000${w.name}\u3000`, Math.max(11, Math.round(size(w.count, w.case) * scale)), w.id]),
          weightFactor: 1, gridSize: gap, rotateRatio: 0, shrinkToFit: true, shuffle: false,
          minSize: 12, // 縮到比 12px 小就不畫（算「放不下」），改成整體縮小字級重畫，不會出現看不清的小點
          shape: "square", ellipticity: Math.min(1, inner.h / inner.w), // 方形鋪滿範圍，不只擠在中間一圈
          fontFamily: "system-ui, -apple-system, 'Noto Sans TC', 'PingFang TC', 'Microsoft JhengHei', sans-serif",
          fontWeight: 600, backgroundColor: "transparent",
          color: (word, weight, fontSize, distance, theta, extra) => color(byId.get(Number(extra?.[0]))?.kind),
          classes: (word, weight, fontSize, extra) => {
            const w = byId.get(Number(extra?.[0]));
            return `kwd-cw kwd-id-${Number(extra?.[0])}${w?.hot ? " kwd-hot" : ""}${w?.case ? " kwd-case" : ""}`;
          },
        });
      };
      draw(0);
      return;
    }
    box.innerHTML = `${head}
      <div class="kwd-cloud" role="list">
        ${centerOut(words).map((w) => `<button type="button" class="kwd-word${w.hot ? " kwd-hot" : ""}" role="listitem" data-kw="${w.id}"
            style="font-size:${size(w.count, w.case)}px;color:${color(w.kind)}" title="${esc(tip(w))}">${esc(w.name)}</button>`).join("")}
      </div>`;
    state.drawnWidth = box.clientWidth;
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
      <div class="kwd-refs"></div>`;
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
    state.refFilter = new Set();
    renderRefs(g);
    requestAnimationFrame(drawWires);
  }

  // ---------------------------------------------------------------- v268 記事清單（Roam 式 Linked References）

  /**
   * 掛這個詞的記事：依所在資料夾分組（★ 直接在這個詞的資料夾那組放最前面），每組可收合；
   * 上方是共同出現的關鍵字篩選鈕（可複選，要全部符合）；【AI彙整】收在原記事底下。
   */
  function renderRefs(g) {
    const wrap = inHost(".kwd-refs");
    if (!wrap) return;
    const sel = state.refFilter || new Set();
    const list = g.entries.filter((e) => [...sel].every((k) => e.kw.includes(k)));
    const byId = new Map(list.map((e) => [e.id, e]));
    const children = new Map(); // 原記事 id → 它的 AI彙整
    const tops = [];
    for (const e of list) {
      if (e.source_id && byId.has(e.source_id)) {
        if (!children.has(e.source_id)) children.set(e.source_id, []);
        children.get(e.source_id).push(e);
      } else tops.push(e);
    }
    const groups = new Map();
    for (const e of tops) {
      const key = e.primary ? "primary" : `f${e.folder_id ?? "none"}`;
      if (!groups.has(key)) groups.set(key, { key, name: e.folder_name || "（沒有資料夾）", primary: !!e.primary, items: [] });
      groups.get(key).items.push(e);
    }
    const ordered = [...groups.values()].sort((a, b) => (b.primary - a.primary) || (b.items.length - a.items.length) || a.name.localeCompare(b.name));
    const countOf = (gr) => gr.items.reduce((n, e) => n + 1 + (children.get(e.id)?.length || 0), 0);
    const ai = (t) => String(t || "").replace(/^\s*【AI彙整】\s*/, "");
    const isAi = (e) => /^\s*【AI彙整】/.test(e.title || "");
    const item = (e) => {
      const subs = (children.get(e.id) || []).map((c) => `<li class="kwd-ref-sub"><button type="button" class="kwd-entry" data-entry="${c.id}"><span class="kwd-ai-badge">AI彙整</span>${esc(ai(c.title))}</button>
          <small>${esc(dateOf(c.created_at))}</small></li>`).join("");
      return `<li><button type="button" class="kwd-entry" data-entry="${e.id}">${isAi(e) ? '<span class="kwd-ai-badge">AI彙整</span>' : ""}${esc(isAi(e) ? ai(e.title) : (e.title || "（未命名）"))}</button>
        <small>${esc(dateOf(e.created_at))}</small>${subs ? `<ul class="kwd-ref-subs">${subs}</ul>` : ""}</li>`;
    };
    const openAll = sel.size > 0 || ordered.length <= 4;
    const filters = (g.ref_filters || []).map((f) => `<button type="button" class="kwd-ref-chip${sel.has(f.id) ? " on" : ""}" data-ref-kw="${f.id}" style="--kc:${color(f.kind)}" aria-pressed="${sel.has(f.id)}">${esc(f.name)} <small>${f.count}</small></button>`).join("");
    const shown = list.length;
    const total = g.entry_total ?? g.entries.length;
    wrap.innerHTML = `
      <div class="kwd-refs-head">
        <strong>掛「${esc(g.center.name)}」的記事</strong>
        <span class="sub">${sel.size ? `篩選後 ${shown} 筆／` : ""}共 ${total} 筆${g.entries.length < total ? `（列最近 ${g.entries.length} 筆）` : ""}，依所在資料夾分組</span>
        <span class="kwd-refs-tools"><button type="button" class="btn small" data-refs-toggle="open">全部展開</button><button type="button" class="btn small" data-refs-toggle="close">全部收合</button></span>
      </div>
      ${filters ? `<div class="kwd-ref-filters"><span class="sub">篩選</span>${filters}${sel.size ? '<button type="button" class="btn small" data-ref-clear>清除</button>' : ""}</div>` : ""}
      ${ordered.length ? ordered.map((gr) => `
        <details class="kwd-ref-group${gr.primary ? " primary" : ""}"${gr.primary || openAll ? " open" : ""}>
          <summary>${gr.primary ? `★ 直接在「${esc(gr.name)}」` : `📁 ${esc(gr.name)}`}<small>${countOf(gr)} 筆</small></summary>
          <ul>${gr.items.map(item).join("")}</ul>
        </details>`).join("") : `<p class="sub">沒有同時掛這些關鍵字的記事。</p>`}`;
    wrap.querySelectorAll("[data-ref-kw]").forEach((btn) => {
      btn.onclick = () => {
        const k = Number(btn.dataset.refKw);
        if (sel.has(k)) sel.delete(k); else sel.add(k);
        state.refFilter = sel;
        renderRefs(g);
      };
    });
    const clear = wrap.querySelector("[data-ref-clear]");
    if (clear) clear.onclick = () => { state.refFilter = new Set(); renderRefs(g); };
    wrap.querySelectorAll("[data-refs-toggle]").forEach((btn) => {
      btn.onclick = () => wrap.querySelectorAll("details.kwd-ref-group").forEach((d) => { d.open = btn.dataset.refsToggle === "open"; });
    });
    wrap.querySelectorAll("[data-entry]").forEach((btn) => {
      btn.onclick = () => { if (typeof openEntry === "function") openEntry(Number(btn.dataset.entry)); };
    });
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

  // ---------------------------------------------------------------- 電腦版首頁模式

  /** 首頁從隱藏變成顯示、或視窗寬度改變時，文字雲照新寬度重畫（隱藏時畫的寬度不對） */
  function watchWidth() {
    const box = host();
    if (!box || typeof ResizeObserver !== "function") return;
    let timer = 0;
    new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (state.mode !== "keywords" || !box.clientWidth) return;
        if (state.graph) { drawWires(); return; }
        if (state.cloud && Math.abs(box.clientWidth - state.drawnWidth) > 40) showCloud();
      }, 150);
    }).observe(box);
  }

  /** 回首頁（從資料夾或記事頁）：app.js 的 backHome */
  async function goHome() {
    if ($("view-home")?.style.display === "none" && typeof backHome === "function") await backHome(true);
  }

  function init() {
    if (!$("keyword-directory")) return;
    $("btn-dir-folders").onclick = () => setMode("folders");
    $("btn-dir-keywords").onclick = () => setMode("keywords");
    window.addEventListener("resize", () => { if (state.mode === "keywords" && state.graph) drawWires(); });
    let saved = "keywords";
    try { saved = localStorage.getItem(MODE_KEY) || "keywords"; } catch { /* 無痕模式 */ }
    setMode(saved);
    watchWidth();
  }

  /** v266 首頁再按一次左上角「MyWiki」：資料夾／關鍵字模式切換 */
  window.toggleKeywordMode = () => setMode(state.mode === "keywords" ? "folders" : "keywords");
  window.openKeywordDirectory = async (id) => {
    await goHome();
    setMode("keywords");
    if (id) { state.trail = []; showGraph(Number(id)); }
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
