import assert from "node:assert/strict";
import "../shared/pdf-location.js";
import { hasPdfMagic, fetchPdfBytes } from "../shared/pdf-fetch.js";
import { extractStructuredBlocks } from "../shared/pdf-text.js";
import { detectPdfTab, openPdfReader } from "../background/pdf.js";

const loc = globalThis.TFPdfLocation;

// 1. URL 判定とリーダー URL 組み立て
for (const url of [
  "https://example.org/paper.pdf",
  "https://example.org/DOCS/REPORT.PDF?token=abc#page=4",
  "https://arxiv.org/pdf/2611.34147",
  "https://arxiv.org/pdf/2611.34147v1",
  "https://openreview.net/pdf?id=abc123",
  "file:///Users/test/Desktop/paper.pdf",
]) {
  assert.equal(loc.looksLikePdfUrl(url), true, `should recognize PDF URL: ${url}`);
}
for (const url of [
  "https://arxiv.org/abs/2611.34147",
  "https://example.org/index.html",
  "https://user:pass@example.org/paper.pdf",
  "javascript:alert(1)",
  "chrome://extensions/",
  "file:///Users/test/notes.txt",
  "",
]) {
  assert.equal(loc.looksLikePdfUrl(url), false, `should reject non-PDF URL: ${url}`);
}
assert.equal(loc.initialPageFromUrl("https://example.org/a.pdf#page=7"), 7);
assert.equal(loc.initialPageFromUrl("https://example.org/a.pdf#view=FitH&page=12&zoom=100"), 12);
assert.equal(loc.initialPageFromUrl("https://example.org/a.pdf#section=1"), 1);
assert.equal(loc.displayTitleFromUrl("https://arxiv.org/pdf/2611.34147"), "arXiv:2611.34147");
assert.equal(loc.displayTitleFromUrl("https://example.org/path/My%20Paper.pdf"), "My Paper.pdf");

const READER_BASE = "chrome-extension://testid/pdf/reader.html";
const readerHref = loc.readerUrlFor(READER_BASE, "https://arxiv.org/pdf/2611.34147#page=3", { mode: "bilingual", auto: true });
const parsedReader = loc.parseReaderUrl(readerHref, READER_BASE);
assert.equal(parsedReader.src, "https://arxiv.org/pdf/2611.34147#page=3");
assert.equal(parsedReader.key, "https://arxiv.org/pdf/2611.34147");
assert.equal(parsedReader.mode, "bilingual");
assert.equal(parsedReader.auto, true);
assert.equal(loc.parseReaderUrl(`${READER_BASE}?src=javascript:alert(1)`, READER_BASE).src, null);
console.log("✓ PDF URL detection, page fragments and reader URL parsing validate inputs strictly");

// 2. PDF バイナリ取得・マジックバイト検証・サイズ制限・キャンセル
const SAMPLE_PDF = new TextEncoder().encode("%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n");
assert.equal(hasPdfMagic(SAMPLE_PDF), true);
assert.equal(hasPdfMagic(new TextEncoder().encode("   %PDF-1.7\n")), true);
assert.equal(hasPdfMagic(new TextEncoder().encode("<html>Sign in</html>")), false);
assert.equal(hasPdfMagic(new Uint8Array(0)), false);

const calls = [];
const fetched = await fetchPdfBytes("https://example.org/paper.pdf#page=2", {
  fetchImpl: async (url, opts) => {
    calls.push({ url, opts });
    return new Response(SAMPLE_PDF, { headers: { "content-type": "application/pdf" } });
  },
});
assert.equal(calls[0].url, "https://example.org/paper.pdf");
assert.equal(calls[0].opts.credentials, "include");
assert.equal(calls[0].opts.cache, "no-store");
assert.equal(fetched.filename, "paper.pdf");
assert.equal(hasPdfMagic(fetched.bytes), true);

await assert.rejects(fetchPdfBytes("javascript:alert(1)"), /対応していない/);
await assert.rejects(fetchPdfBytes("https://example.org/a.pdf", { fetchImpl: async () => new Response("no", { status: 403 }) }), /ログイン状態や閲覧権限/);
await assert.rejects(fetchPdfBytes("https://example.org/a.pdf", { fetchImpl: async () => new Response("no", { status: 404 }) }), /404/);
await assert.rejects(fetchPdfBytes("https://example.org/a.pdf", { fetchImpl: async () => new Response("<html>Login</html>", { headers: { "content-type": "text/html" } }) }), /Web ページ/);
await assert.rejects(fetchPdfBytes("https://example.org/a.pdf", { fetchImpl: async () => new Response("not pdf", { headers: { "content-type": "application/octet-stream" } }) }), /有効な PDF/);
await assert.rejects(fetchPdfBytes("https://example.org/a.pdf", {
  maxBytes: 100,
  fetchImpl: async () => new Response(SAMPLE_PDF, { headers: { "content-length": "200" } }),
}), /大きすぎます/);
await assert.rejects(fetchPdfBytes("https://example.org/a.pdf", {
  maxBytes: 10,
  fetchImpl: async () => new Response(SAMPLE_PDF),
}), /大きすぎます/);
await assert.rejects(fetchPdfBytes("file:///Users/test/a.pdf", {
  fetchImpl: async () => { throw new TypeError("Failed to fetch"); },
}), /ファイルの URL へのアクセスを許可する/);

const abortCtrl = new AbortController();
const pendingFetch = fetchPdfBytes("https://example.org/slow.pdf", {
  signal: abortCtrl.signal,
  fetchImpl: async (_url, { signal }) => new Promise((_res, rej) => {
    signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
  }),
});
abortCtrl.abort();
await assert.rejects(pendingFetch, /cancelled/);
console.log("✓ PDF binary fetch verifies magic bytes, enforces byte limits, handles file:// errors and honors cancellation");

// 3. 2段組・見出し・ハイフン結合・箇条書き・回転スタンプ除外のテキスト構造化
const item = (str, x, y, size = 10, width = str.length * size * 0.5, fontName = "F1") => ({
  str, width, height: size, fontName, transform: [size, 0, 0, size, x, y],
});
const twoColContent = {
  styles: { F1: { fontFamily: "serif" }, FBold: { fontFamily: "Times-Bold" } },
  items: [
    // arXiv 左余白の90度回転スタンプ（除外されるべき）
    { str: "arXiv:2611.34147v1 [cs.CL]", width: 10, height: 10, fontName: "F1", transform: [0, 10, -10, 0, 18, 200] },
    // 全幅タイトル（中央をまたぐ）
    item("Context Compaction for", 150, 740, 18, 280, "FBold"),
    item("Long-Horizon Agents", 170, 718, 18, 240, "FBold"),
    // 左カラム本文（ハイフネーションあり）
    item("1 Introduction", 50, 660, 12, 110, "FBold"),
    item("Modern agents rely on compac-", 50, 640, 10, 210),
    item("tion to stay within limits.", 50, 626, 10, 185),
    item("Long windows often suffer", 50, 602, 10, 210),
    item("from severe context rot.", 50, 588, 10, 180),
    // 右カラム本文（左カラムと同じ Y 帯）
    item("2 Experiments", 330, 660, 12, 110, "FBold"),
    item("We evaluate across suites.", 330, 640, 10, 200),
    item("• Better recall under budget", 340, 616, 10, 200),
    item("• Lower token overhead", 340, 602, 10, 190),
    item("Conclusion follows here.", 330, 588, 10, 190),
    // 下端ページ番号（除外されるべき）
    item("1", 295, 24, 9, 8),
  ],
};
const blocks = extractStructuredBlocks(twoColContent, { width: 600, height: 800 });
assert.equal(blocks[0].kind, "heading");
assert.equal(blocks[0].text, "Context Compaction for Long-Horizon Agents");
assert.equal(blocks[1].kind, "heading");
assert.equal(blocks[1].text, "1 Introduction");
assert.equal(blocks[2].kind, "paragraph");
assert.equal(blocks[2].text, "Modern agents rely on compaction to stay within limits.");
assert.equal(blocks[3].kind, "paragraph");
assert.equal(blocks[3].text, "Long windows often suffer from severe context rot.");
assert.equal(blocks[4].kind, "heading");
assert.equal(blocks[4].text, "2 Experiments");
assert.equal(blocks[5].kind, "paragraph");
assert.equal(blocks[5].text, "We evaluate across suites.");
assert.equal(blocks[6].kind, "list-item");
assert.equal(blocks[6].text, "• Better recall under budget");
assert.equal(blocks[7].kind, "list-item");
assert.equal(blocks[7].text, "• Lower token overhead");
assert.ok(blocks.every((b) => !b.text.includes("arXiv:2611") && b.text !== "1"));

// 日本語1段組では CJK 間に不要な半角スペースを挟まない
const jpBlocks = extractStructuredBlocks({
  items: [
    item("日本語の", 50, 700, 11, 44),
    item("論文です。", 95, 700, 11, 55),
    item("次の行も続きます。", 50, 684, 11, 99),
  ],
  styles: {},
}, { width: 600, height: 800 });
assert.equal(jpBlocks.length, 1);
assert.equal(jpBlocks[0].text, "日本語の論文です。次の行も続きます。");

// 段の間が文字サイズの 1.5 倍しかない 2 段組でも、左右の行をつなげない。全幅の要約の下に、本文が少しだけある 1 ページ目を模す。
const narrow = (name, row, x) => item(`${name} line ${row} of the running text goes`.padEnd(37, "x"), x, 900 - row * 13, 10, 222);
const abstractRows = Array.from({ length: 24 }, (_, i) =>
  item(`Abstract row ${i} spans the whole width of the page above both short columns`, 72, 770 - i * 13, 10, 459));
const narrowBlocks = extractStructuredBlocks({
  items: [
    ...abstractRows,
    item("and it ends here.", 72, 770 - 24 * 13, 10, 90),
    ...Array.from({ length: 8 }, (_, i) => [narrow("Left", 38 + i, 72), narrow("Right", 38 + i, 309)]).flat(),
  ],
  styles: {},
}, { width: 612, height: 792 });
const rows = [38, 39, 40, 41, 42, 43, 44, 45];
assert.equal([...narrowBlocks.map((b) => b.text).join(" ").matchAll(/(Left|Right) line (\d+)/g)].map((m) => m[1] + m[2]).join(" "),
  [...rows.map((row) => `Left${row}`), ...rows.map((row) => `Right${row}`)].join(" "));
assert.ok(narrowBlocks.some((b) => /Abstract row 23 .* and it ends here\.$/.test(b.text)), "the short last line stays in the full-width paragraph");

// 中央の近くに隙間があるだけの行は、左右に分けない: 2 段組のページの題名と著者、数字の表、項目名と値の一覧、1 行ずつの対応表。
const read = (items) => extractStructuredBlocks({ items, styles: {} }, { width: 612, height: 792 }).map((b) => b.text).join(" ");
const grid = (count, cells, top = 700) => Array.from({ length: count }, (_, row) => cells(row, top - row * 14)).flat();
const columns = rows.flatMap((row) => [narrow("Left", row, 72), narrow("Right", row, 318)]);
assert.match(read([item("対話履歴の要約", 178, 740, 16, 112), item("長期課題への応用", 306, 740, 16, 128),
  item("山田太郎", 250, 710, 12, 48), item("鈴木花子", 314, 710, 12, 48), ...columns]),
/^対話履歴の要約 長期課題への応用 山田太郎 鈴木花子 Left line 38 .* Left line 45 .* Right line 38 /);
const numbers = Array.from({ length: 12 }, (_, row) => Array.from({ length: 12 }, (_, column) => `${row + 10}.${column}`));
assert.equal(read(grid(12, (row, y) => numbers[row].map((number, column) => item(number, 72 + column * 39, y, 10, 22)))), numbers.flat().join(" "));
const pairs = (left, right, count) => Array.from({ length: count }, (_, row) => `${left} ${row}: ${right} ${row}`).join(" ");
assert.equal(read(grid(12, (row, y) => [item(`Label ${row}:`, 258 - row * 5, y, 10, 40 + row * 5), item(`value ${row}`, 310, y, 10, 40)])), pairs("Label", "value", 12));
assert.ok(read([...abstractRows, ...grid(6, (row, y) => [item(`A problem that the agent runs into ${row}:`, 72, y, 10, 190),
  item(`and the remedy that the user can apply ${row}`, 330, y, 10, 210)], 440)]).endsWith(pairs("A problem that the agent runs into", "and the remedy that the user can apply", 6)));
// 参考文献は 2 行目から字下げする。段の間が狭くても、字下げのない行を左の段につなげない。
const references = (name, x) => grid(16, (row, y) => [item(`${name}${row} and the other authors of this work`, row % 4 ? x + 10 : x, y, 10, row % 4 ? 212 : 222)]);
assert.deepEqual(read([...references("L", 72), ...references("R", 311)]).match(/[LR]\d+/g),
  ["L", "R"].flatMap((side) => Array.from({ length: 16 }, (_, row) => side + row)));
console.log("✓ PDF text structuring reconstructs 2-column reading order, headings, de-hyphenation, lists and CJK lines");

// 4. background/pdf.js のタブ検出・認可・重複タブ再利用
const originalChrome = globalThis.chrome;
let openTabs = [];
let createdTabs = [];
let updatedTabs = [];
let sentMessages = [];
globalThis.chrome = {
  runtime: { getURL: (p = "") => `chrome-extension://testid/${p}` },
  tabs: {
    get: async (id) => openTabs.find((t) => t.id === id) || null,
    query: async () => openTabs,
    create: async (opts) => { const t = { id: 100 + createdTabs.length, ...opts }; createdTabs.push(t); openTabs.push(t); return t; },
    update: async (id, opts) => { updatedTabs.push({ id, opts }); return { id, ...opts }; },
    sendMessage: async (id, msg) => {
      sentMessages.push({ id, msg });
      if (id === 2 && msg.type === "tf:state") return { ok: true, isPdf: true };
      return { ok: true, isPdf: false };
    },
  },
  windows: { update: async () => ({}) },
};
try {
  openTabs = [
    { id: 1, index: 0, windowId: 1, url: "https://arxiv.org/pdf/2611.34147" },
    { id: 2, index: 1, windowId: 1, url: "https://example.org/download?id=99" },
    { id: 3, index: 2, windowId: 1, url: "https://example.org/article" },
    { id: 4, index: 3, windowId: 1, url: `${READER_BASE}?src=${encodeURIComponent("https://example.org/a.pdf")}` },
  ];
  assert.equal((await detectPdfTab(1)).isPdf, true);
  assert.equal((await detectPdfTab(2, { ensureContent: async () => true })).isPdf, true);
  assert.equal((await detectPdfTab(3, { ensureContent: async () => true })).isPdf, false);
  assert.equal((await detectPdfTab(4)).isReader, true);

  // 外部ページから別 URL やローカルファイルを開かせようとする攻撃を拒否
  const evilSender = { url: "https://evil.test/", frameId: 0, tab: { id: 9, url: "https://evil.test/" } };
  assert.equal((await openPdfReader({ url: "file:///etc/passwd" }, evilSender)).ok, false);
  assert.equal((await openPdfReader({ url: "" }, evilSender)).ok, false);
  const subFrameSender = { url: "https://arxiv.org/pdf/2611.34147", frameId: 1, tab: { id: 1, url: "https://arxiv.org/pdf/2611.34147" } };
  assert.equal((await openPdfReader({ url: "https://arxiv.org/pdf/2611.34147" }, subFrameSender)).ok, false);

  // 拡張ページからの起動 → 新規タブ作成、2回目は既存リーダータブを再利用
  const extSender = { url: "chrome-extension://testid/popup/popup.html" };
  const r1 = await openPdfReader({ url: "https://arxiv.org/pdf/2611.34147", mode: "bilingual", auto: true, tabId: 1 }, extSender);
  assert.equal(r1.ok, true);
  assert.equal(r1.reused, false);
  assert.equal(createdTabs[0].index, 1);

  const r2 = await openPdfReader({ url: "https://arxiv.org/pdf/2611.34147#page=4", mode: "replace", auto: true }, extSender);
  assert.equal(r2.ok, true);
  assert.equal(r2.reused, true);
  assert.equal(r2.tabId, r1.tabId);
  assert.equal(updatedTabs.at(-1).id, r1.tabId);
  assert.equal(sentMessages.at(-1).msg.type, "tf:translate");
  console.log("✓ PDF tab detection, sender boundary checks and reader tab reuse work as expected");
} finally {
  globalThis.chrome = originalChrome;
}
