/**
 * v259 側欄最上面放「藥品櫃／儀器設備／工具箱」，開發的工具集中到工具箱；刪除首頁「常用網頁」。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const read = (p) => readFile(new URL(p, import.meta.url), "utf8");

test("側欄：藥品櫃、儀器設備、工具箱在最上面（待分類與資料夾樹之前），底部不再有 MyLab 區塊", async () => {
  const html = await read("../fieldlog/public/index.html");
  const nav = html.match(/<aside class="desktop-explorer-nav"[\s\S]*?<\/aside>/)[0];
  const order = ["desktop-lab-reagents", "desktop-lab-instruments", "desktop-toolbox", "desktop-pending", "desktop-folder-tree"].map((id) => nav.indexOf(`id="${id}"`));
  assert.ok(order.every((i) => i >= 0), "五個元素都在");
  assert.deepEqual([...order].sort((a, b) => a - b), order, "順序：藥品櫃 → 儀器設備 → 工具箱 → 待分類 → 資料夾樹");
  assert.equal((nav.match(/desktop-mylab-link/g) || []).length, 3, "只有這三個，沒有留下舊的底部那份");
  assert.ok(nav.indexOf('class="desktop-nav-spacer"') > nav.indexOf('id="desktop-folder-tree"'), "彈性空白留在下面");
  assert.doesNotMatch(nav, /desktop-side-heading/, "不再有 MyLab 小標題");
});

test("工具箱視窗：開發的工具都在裡面（同站頁面與 claude.ai 頁面），外部連結開新分頁", async () => {
  const html = await read("../fieldlog/public/index.html");
  const box = html.match(/id="toolbox-overlay"[\s\S]*?<!-- v250 MyLab／藥品櫃 -->/)[0];
  for (const name of ["巡廠整理", "MedTec 2026", "DMAIC", "品質統計工作台", "Leapspace", "PM 工具", "加速老化計算器", "專案管理"]) {
    assert.ok(box.includes(`<strong>${name}</strong>`), `工具箱缺少「${name}」`);
  }
  for (const href of ["patrol.html", "pm.html", "aging.html"]) assert.match(box, new RegExp(`href="${href.replace(".", "\\.")}"`));
  for (const id of ["3jLxswUNecKJTLez6QCFSh", "Lbp5njXW5xKBCsQBMD2txw"]) {
    assert.match(box, new RegExp(`href="https://claude\\.ai/artifact/${id}" target="_blank" rel="noopener"`));
  }
  assert.equal((html.match(/href="patrol\.html"/g) || []).length, 1, "每個工具只出現一份，不重複");
  assert.equal((html.match(/artifact\/Lbp5njXW5xKBCsQBMD2txw/g) || []).length, 1);
  assert.match(html, /id="toolbox-open-home"/, "手機沒有側欄，要從首頁進");
});

test("首頁「常用網頁」整個拿掉：區塊、程式、排版清單、星號按鈕、網址匯入的「加到常用」都不在了", async () => {
  const [html, app, worker] = await Promise.all([read("../fieldlog/public/index.html"), read("../fieldlog/public/app.js"), read("../fieldlog/src/worker.js")]);
  for (const id of ["links-panel", "links-list", "links-manage", "links-form", "link-add", "url-import-star"]) assert.doesNotMatch(html, new RegExp(`id="${id}"`), id);
  assert.doesNotMatch(app, /loadLinksWidget|renderLinks|LINKS_MANAGING|data-star|url-import-star|"links-panel"/);
  assert.doesNotMatch(worker, /"links-panel"/);
  assert.match(worker, /"\/links"|path === "\/links"/, "後端連結 API 與已存的資料保留，只拿掉首頁的入口");
  assert.match(html, /id="transcribe-glossary"/, "同一區塊裡的「錄音轉文字專業詞彙」要留著");
});

test("工具箱程式：側欄與首頁按鈕都會打開，Esc／關閉／點外面關閉；腳本順序與版本一致", async () => {
  const [js, html, worker, app, sw] = await Promise.all(["../fieldlog/public/toolbox.js", "../fieldlog/public/index.html", "../fieldlog/src/worker.js", "../fieldlog/public/app.js", "../fieldlog/public/sw.js"].map(read));
  assert.match(js, /\$\("desktop-toolbox"\)\?\.addEventListener\("click", open\)/);
  assert.match(js, /\$\("toolbox-open-home"\)\?\.addEventListener\("click", open\)/);
  assert.match(js, /ev\.key === "Escape"/);
  assert.match(js, /ev\.target === ev\.currentTarget/);
  assert.match(html, /<script src="lab-export\.js\?v=\d+"><\/script>\s*<script src="lab\.js/, "匯出模組仍在 lab.js 之前");
  assert.match(html, /<script src="toolbox\.js\?v=\d+"><\/script>/);
  const version = worker.match(/const UI_VERSION = "(\d+)";/)[1];
  assert.ok(Number(version) >= 259);
  assert.match(app, new RegExp(`const APP_VERSION = "${version}";`));
  assert.match(sw, new RegExp(`fieldlog-v${version}-`));
  assert.match(sw, /"toolbox\.js\?v=\d+"/);
  assert.equal((html.match(/\?v=\d+/g) || []).filter((v) => v !== `?v=${version}`).length, 0, "index.html 的 ?v= 全部一致");
});
