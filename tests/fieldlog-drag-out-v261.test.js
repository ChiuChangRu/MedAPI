/**
 * v261 單一檔案可從 MyWiki 拖到桌面／其他程式（Chrome、Edge 的 DownloadURL）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";

const read = (p) => readFile(new URL(p, import.meta.url), "utf8");

async function loadHelpers() {
  const src = await read("../fieldlog/public/file-selection.js");
  const start = src.indexOf("function fileDownloadUrl");
  const end = src.indexOf("function dragOutFileLink");
  const ctx = { URL, location: { origin: "https://mywiki.example" } };
  vm.runInNewContext(src.slice(start, end) + "\nthis.fileDownloadUrl = fileDownloadUrl; this.setDragOutFile = setDragOutFile;", ctx);
  return ctx;
}

function fakeTransfer() {
  const data = {};
  return { data, setData: (k, v) => { data[k] = v; } };
}

test("DownloadURL：MIME:檔名:絕對網址，中文 key 逐段編碼", async () => {
  const { fileDownloadUrl, setDragOutFile } = await loadHelpers();
  const url = fileDownloadUrl("entries/12/報告 v2.pdf");
  assert.equal(url, "https://mywiki.example/api/file/entries/12/%E5%A0%B1%E5%91%8A%20v2.pdf");
  const dt = fakeTransfer();
  assert.equal(setDragOutFile(dt, { url, filename: "報告 v2.pdf", mime: "application/pdf" }), true);
  assert.equal(dt.data.DownloadURL, `application/pdf:報告 v2.pdf:${url}`);
});

test("檔名裡的冒號等不合法字元換成底線；MIME 缺漏或帶參數時改用副檔名判斷", async () => {
  const { setDragOutFile } = await loadHelpers();
  const dt = fakeTransfer();
  setDragOutFile(dt, { url: "https://mywiki.example/api/file/a.pdf", filename: "會議: 12/08?.pdf", mime: "" });
  assert.equal(dt.data.DownloadURL, "application/pdf:會議_ 12_08_.pdf:https://mywiki.example/api/file/a.pdf");
  setDragOutFile(dt, { url: "https://mywiki.example/api/file/a.txt", filename: "a.txt", mime: "text/plain; charset=utf-8" });
  assert.match(dt.data.DownloadURL, /^application\/octet-stream:a\.txt:/);
});

test("只在單一附件時加 DownloadURL，並允許 copy；詳情頁的檔案連結也標記可拖出", async () => {
  const [sel, app] = await Promise.all([read("../fieldlog/public/file-selection.js"), read("../fieldlog/public/app.js")]);
  assert.match(sel, /items\.length === 1 && items\[0\]\.type === "attachment"[\s\S]{0,200}setDragOutFile[\s\S]{0,200}effectAllowed = "copyMove"/);
  assert.match(sel, /a\[data-drag-file\]/);
  assert.equal((app.match(/data-drag-file="/g) || []).length, 3, "記事附件連結、檔案詳情的閱讀與下載");
});
