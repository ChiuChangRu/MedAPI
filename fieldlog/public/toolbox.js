/* v259 工具箱：側欄最上面的「工具箱」按鈕（手機從首頁「打開工具箱」）打開視窗，
 * 裡面的卡片是連結（同站頁面或 claude.ai 頁面），點了就前往，這裡不處理資料。
 * v260 可自訂：按「管理」可新增、刪除連結，「還原預設」回到內建清單。
 * 自訂清單只存在這個瀏覽器的 localStorage（key: fieldlog_toolbox_v1），不寫進後端。
 * 內建清單 = index.html 裡的卡片（保留原本圖示）＋下面 EXTRA_DEFAULTS。 */
(function () {
  const $ = (id) => document.getElementById(id);
  const KEY = "fieldlog_toolbox_v1";
  // 分類顯示順序；沒有項目的分類不顯示。自訂新增可選這些分類。
  const CATS = ["專案管理", "品質與統計", "文獻與法規", "檢體針與試驗", "現場與商情", "其他"];
  // 內建卡片（index.html）依網址歸類；沒列到的歸「其他」
  const CAT_BY_URL = {
    "pm.html": "專案管理",
    "https://claude.ai/artifact/Lbp5njXW5xKBCsQBMD2txw": "專案管理",
    "https://claude.ai/artifact/3jLxswUNecKJTLez6QCFSh": "品質與統計",
    "https://chiuchangru.github.io/DMAIC/": "品質與統計",
    "https://www.sciencedirect.com/leapspace": "文獻與法規",
    "aging.html": "檢體針與試驗",
    "patrol.html": "現場與商情",
    "https://medtec-2026.gogoyankee.workers.dev/": "現場與商情",
  };
  const EXTRA_DEFAULTS = [
    { cat: "品質與統計", title: "PDCA品質輔助系統", url: "https://chiuchangru.github.io/DMAIC_02/medqs/", note: "GitHub 版，可貼自己的 API key" },
    { cat: "品質與統計", title: "統計觀念圖解", url: "https://chiuchangru.github.io/DMAIC_02/medqs/learn.html", note: "學習園地" },
    { cat: "文獻與法規", title: "LitDB", url: "https://chiuchangru.github.io/litdb/", note: "文獻、專利知識庫" },
    { cat: "文獻與法規", title: "策略地圖 Wiki", url: "wiki.html", note: "披膜技術條目" },
    { cat: "文獻與法規", title: "FDA 510(k) Explorer", url: "https://chiuchangru.github.io/510K/", note: "依器材類型查功能性測試項目" },
    { cat: "文獻與法規", title: "ClinicalTrials 查詢", url: "https://chiuchangru.github.io/CT/", note: "醫材臨床試驗" },
    { cat: "檢體針與試驗", title: "檢體針機構動畫總覽", url: "https://claude.ai/artifact/51WF43AbAtQppq5cHhjDgG", note: "需登入 claude.ai" },
    { cat: "檢體針與試驗", title: "SBN 半自動檢體針 3D", url: "https://claude.ai/artifact/3HzaUz2tp1LdMwrY5DJxuv", note: "3D 機構模擬，需 PIN 與登入 claude.ai" },
    { cat: "檢體針與試驗", title: "活檢針專利機構 3D 拆解", url: "https://claude.ai/artifact/HA81Vg1eDqUL8Hm9DMuWtV", note: "專利互動模擬（示意），需登入 claude.ai" },
    { cat: "檢體針與試驗", title: "3D 機構模擬器操作圖", url: "https://claude.ai/artifact/1HLs5ioBtBrhMFnyP6bGWs", note: "teardown 一頁操作圖，需登入 claude.ai" },
    { cat: "檢體針與試驗", title: "代表型號選定工具", url: "https://claude.ai/artifact/3bXXF83BoiJuKpfpJxHAb1", note: "需登入 claude.ai" },
    { cat: "檢體針與試驗", title: "檢體針聲響測試", url: "https://chiuchangru.github.io/DMAIC_02/", note: "噪音量測" },
    { cat: "檢體針與試驗", title: "HD導管流量壓力記錄表", url: "https://claude.ai/artifact/HXMNSL6nMCq9kdAq5ZVjb7", note: "需登入 claude.ai" },
    { cat: "現場與商情", title: "醫材商情島", url: "https://chiuchangru.github.io/Medtec/island.html", note: "台灣醫療器材商情查詢" },
    { cat: "其他", title: "隨身記 AI 助理", url: "https://claude.ai/artifact/SK7EmNhL7HNJyQz8VfQhWn", note: "需登入 claude.ai" },
  ];

  let ITEMS = [];          // 目前顯示的清單 [{id,title,url,note}]
  let MANAGING = false;
  const ICONS = new Map(); // url -> 內建 svg（來自 index.html 的卡片，信任的靜態內容）

  function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
  function newId() { return "t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

  // 只收 http(s) 與同站的相對頁面；擋掉 javascript: 之類
  function cleanUrl(raw) {
    const v = String(raw || "").trim();
    if (!v) return "";
    if (/^https?:\/\//i.test(v)) { try { return new URL(v).href; } catch { return ""; } }
    if (/^[\w./-]+\.html?(\?[^\s#]*)?(#\S*)?$/i.test(v) && !v.startsWith("//")) return v;
    return "";
  }
  const isExternal = (url) => /^https?:\/\//i.test(url);

  function readBuiltIn() {
    const list = [];
    document.querySelectorAll("#toolbox-overlay .toolbox-list > a.toolbar-link-card").forEach((a) => {
      const url = a.getAttribute("href") || "";
      const svg = a.querySelector(".toolbar-link-icon")?.innerHTML || "";
      if (svg) ICONS.set(url, svg);
      list.push({
        id: "d:" + url,
        title: a.querySelector("strong")?.textContent.trim() || url,
        url,
        note: a.querySelector("small")?.textContent.trim() || "",
        cat: CAT_BY_URL[url] || "其他",
      });
    });
    const have = new Set(list.map((x) => x.url));
    for (const e of EXTRA_DEFAULTS) if (!have.has(e.url)) list.push({ id: "d:" + e.url, ...e });
    return list;
  }

  function load(builtIn) {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return builtIn.map((x) => ({ ...x }));
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return builtIn.map((x) => ({ ...x }));
      const out = [];
      for (const x of arr) {
        const url = cleanUrl(x?.url);
        if (!url) continue;
        out.push({ id: String(x.id || newId()), title: String(x.title || url).slice(0, 40), url, note: String(x.note || "").slice(0, 60), cat: String(x.cat || "其他").slice(0, 20) });
      }
      return out;
    } catch { return builtIn.map((x) => ({ ...x })); }
  }
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(ITEMS)); return true; }
    catch { toast("存不下去：瀏覽器不允許儲存，這次的修改重新整理後會消失"); return false; }
  }
  function toast(msg) { if (typeof window.showToast === "function") window.showToast(msg); else console.warn(msg); }

  function render() {
    const wrap = document.querySelector("#toolbox-overlay .toolbox-list");
    if (!wrap) return;
    if (!ITEMS.length) {
      wrap.innerHTML = `<p class="sub toolbox-empty">工具箱是空的。按「管理」新增連結，或按「還原預設」。</p>`;
      return;
    }
    const card = (it) => {
      const ext = isExternal(it.url);
      const icon = ICONS.get(it.url) || `<span class="toolbox-mark">${esc((it.title || "?").slice(0, 1))}</span>`;
      return `<div class="toolbox-item${MANAGING ? " managing" : ""}">
        <a class="toolbar-link-card" href="${esc(it.url)}"${ext ? ' target="_blank" rel="noopener"' : ""} title="${esc(it.url)}">
          <span class="toolbar-link-icon" aria-hidden="true">${icon}</span>
          <span class="toolbar-link-text"><strong>${esc(it.title)}</strong>${it.note ? `<small>${esc(it.note)}</small>` : ""}</span>
        </a>
        ${MANAGING ? `<button type="button" class="btn small toolbox-del" data-del="${esc(it.id)}" aria-label="刪除 ${esc(it.title)}" title="從工具箱刪除">✕</button>` : ""}
      </div>`;
    };
    const order = [...CATS, ...new Set(ITEMS.map((x) => x.cat).filter((c) => !CATS.includes(c)))];
    wrap.innerHTML = order.map((cat) => {
      const list = ITEMS.filter((x) => (x.cat || "其他") === cat);
      if (!list.length) return "";
      return `<section class="toolbox-group"><h3 class="toolbox-cat">${esc(cat)}<span>${list.length}</span></h3><div class="toolbox-grid">${list.map(card).join("")}</div></section>`;
    }).join("");
  }

  function setManaging(on) {
    MANAGING = on;
    const b = $("toolbox-manage");
    if (b) { b.setAttribute("aria-pressed", String(on)); b.textContent = on ? "完成" : "管理"; }
    const f = $("toolbox-form");
    if (f) f.hidden = !on;
    render();
  }

  function setSideActive(on) {
    const b = $("desktop-toolbox");
    if (b) b.classList.toggle("active", on);
  }
  function onKey(ev) { if (ev.key === "Escape") close(); }
  function open() {
    const overlay = $("toolbox-overlay");
    if (!overlay) return;
    overlay.classList.add("open");
    overlay.setAttribute("aria-hidden", "false");
    document.addEventListener("keydown", onKey);
    setSideActive(true);
    overlay.querySelector("a")?.focus({ preventScroll: true });
  }
  function close() {
    const overlay = $("toolbox-overlay");
    if (!overlay) return;
    overlay.classList.remove("open");
    overlay.setAttribute("aria-hidden", "true");
    document.removeEventListener("keydown", onKey);
    setSideActive(false);
    if (MANAGING) setManaging(false);
  }
  function init() {
    const builtIn = readBuiltIn();
    ITEMS = load(builtIn);
    const sel = $("toolbox-cat");
    if (sel) sel.innerHTML = CATS.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
    render();
    $("desktop-toolbox")?.addEventListener("click", open);
    $("toolbox-open-home")?.addEventListener("click", open);
    $("toolbox-close")?.addEventListener("click", close);
    // 點視窗外的暗處關閉
    $("toolbox-overlay")?.addEventListener("click", (ev) => { if (ev.target === ev.currentTarget) close(); });
    $("toolbox-manage")?.addEventListener("click", () => setManaging(!MANAGING));
    document.querySelector("#toolbox-overlay .toolbox-list")?.addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-del]");
      if (!b) return;
      const it = ITEMS.find((x) => x.id === b.dataset.del);
      if (!it || !window.confirm(`從工具箱刪除「${it.title}」？\n（只影響這個瀏覽器；可用「還原預設」找回內建項目）`)) return;
      ITEMS = ITEMS.filter((x) => x.id !== it.id);
      save(); render();
    });
    $("toolbox-add")?.addEventListener("click", () => {
      const url = cleanUrl($("toolbox-url").value);
      if (!url) { toast("網址需為 http(s):// 開頭，或同站頁面（例如 pm.html）"); return; }
      if (ITEMS.some((x) => x.url === url)) { toast("這個網址已經在工具箱裡了"); return; }
      let title = $("toolbox-name").value.trim();
      if (!title) { try { title = new URL(url, location.href).hostname.replace(/^www\./, "") || url; } catch { title = url; } }
      ITEMS.push({ id: newId(), title: title.slice(0, 40), url, note: $("toolbox-note").value.trim().slice(0, 60), cat: $("toolbox-cat")?.value || "其他" });
      if (save()) toast("已加入工具箱");
      $("toolbox-name").value = ""; $("toolbox-url").value = ""; $("toolbox-note").value = "";
      render();
    });
    $("toolbox-reset")?.addEventListener("click", () => {
      if (!window.confirm("還原成內建清單？你新增的連結會被清掉，刪掉的內建項目會回來。")) return;
      try { localStorage.removeItem(KEY); } catch { /* 清不掉就算了 */ }
      ITEMS = builtIn.map((x) => ({ ...x }));
      render();
      toast("已還原預設");
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
  window.openToolbox = open;
  window.closeToolbox = close;
})();
