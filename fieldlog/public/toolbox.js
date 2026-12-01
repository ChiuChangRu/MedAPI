/* v259 工具箱：側欄最上面的「工具箱」按鈕（手機從首頁「打開工具箱」）打開視窗，
 * 裡面的卡片是連結（同站頁面或 claude.ai 頁面），點了就前往，這裡不處理資料。 */
(function () {
  const $ = (id) => document.getElementById(id);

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
  }
  function init() {
    $("desktop-toolbox")?.addEventListener("click", open);
    $("toolbox-open-home")?.addEventListener("click", open);
    $("toolbox-close")?.addEventListener("click", close);
    // 點視窗外的暗處關閉
    $("toolbox-overlay")?.addEventListener("click", (ev) => { if (ev.target === ev.currentTarget) close(); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
  window.openToolbox = open;
  window.closeToolbox = close;
})();
