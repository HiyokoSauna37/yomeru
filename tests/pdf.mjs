// 実 Chromium + PDF.js で PDF 検出・見開き表示・翻訳・対訳・部分翻訳・選択解説・ローカルファイル読込を検証。
import assert from "node:assert/strict";
import http from "node:http";
import { writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startServer, stats } from "./mock_server.mjs";
import { launch } from "./harness.mjs";

const watchdog = setTimeout(() => { console.error("PDF E2E timed out"); process.exit(3); }, 180000);
watchdog.unref();

// 有効な 2 ページ PDF 1.4 バイナリを生成する（Helvetica / Helvetica-Bold 使用）。
function buildTestPdf() {
  const esc = (s) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const page1Stream = [
    "BT /F2 18 Tf 72 720 Td (" + esc("Context Compaction Study") + ") Tj ET",
    "BT /F1 11 Tf 72 680 Td (" + esc("Modern language agents rely on compac-") + ") Tj ET",
    "BT /F1 11 Tf 72 664 Td (" + esc("tion to keep context windows clean.") + ") Tj ET",
    "BT /F1 11 Tf 72 636 Td (" + esc("Long prompts can trigger context rot over time.") + ") Tj ET",
  ].join("\n");
  const page2Stream = [
    "BT /F2 14 Tf 72 720 Td (" + esc("2 Experimental Results") + ") Tj ET",
    "BT /F1 11 Tf 72 690 Td (" + esc("Our benchmark confirms steady accuracy across pages.") + ") Tj ET",
    "BT /F1 11 Tf 72 662 Td (" + esc("Observation masking complements selective summarization.") + ") Tj ET",
  ].join("\n");

  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 7 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 8 0 R >>\nendobj\n",
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    "6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n",
    `7 0 obj\n<< /Length ${Buffer.byteLength(page1Stream, "utf8")} >>\nstream\n${page1Stream}\nendstream\nendobj\n`,
    `8 0 obj\n<< /Length ${Buffer.byteLength(page2Stream, "utf8")} >>\nstream\n${page2Stream}\nendstream\nendobj\n`,
  ];

  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "utf8"));
    body += obj;
  }
  const xrefOffset = Buffer.byteLength(body, "utf8");
  body += `xref\n0 ${objects.length + 1}\n`;
  body += "0000000000 65535 f \n";
  for (let i = 1; i < offsets.length; i++) {
    body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, "utf8");
}

// 中身を直接書いた 1 ページの PDF。F1 は等幅で、1 文字の幅は文字サイズの 0.6 倍。
function rawPdf({ page = "/MediaBox[0 0 612 792]", content, objects = "" }) {
  return Buffer.from(`%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R${page}/Contents 4 0 R/Resources<</Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Courier>>>>/XObject<</I 5 0 R>>>>>>endobj
4 0 obj<</Length ${content.length}>>stream
${content}
endstream endobj
${objects}
trailer<</Root 1 0 R>>`);
}

const pdfBytes = buildTestPdf();
const pdfServer = http.createServer((req, res) => {
  if (req.url === "/paper.pdf" || req.url === "/download?id=42") {
    res.writeHead(200, { "content-type": "application/pdf", "content-length": String(pdfBytes.length) });
    res.end(pdfBytes);
    return;
  }
  res.writeHead(404);
  res.end("not found");
});
await new Promise((resolve) => pdfServer.listen(0, "127.0.0.1", resolve));
const pdfPort = pdfServer.address().port;
const pdfUrl = `http://127.0.0.1:${pdfPort}/paper.pdf`;
const localPdfPath = join(tmpdir(), `yomeru-test-${Date.now()}.pdf`);
writeFileSync(localPdfPath, pdfBytes);

const { server, port } = await startServer();
const h = await launch({ prefix: "tf-pdf-", viewport: { width: 1280, height: 860 } });

try {
  await h.setSettings({
    schema: 2,
    apiKey: "test-key",
    apiBase: `http://127.0.0.1:${port}`,
    model: "claude-opus-5-5",
    effort: "low",
    targetLang: "日本語",
    displayMode: "replace",
    cacheEnabled: false,
    skipNav: true,
    autoHosts: [],
    concurrency: 2,
    batchChars: 2500,
    usdJpy: 150,
    explanationEnabled: true,
  });

  // 1. PDF タブを開き、ポップアップから PDF 検出 & 見開きリーダー起動（自動翻訳）
  const pdfTabPage = await h.ctx.newPage();
  await pdfTabPage.goto(pdfUrl);
  const pdfTabId = await h.tabIdOf(pdfTabPage);

  const popup = await h.ctx.newPage();
  await popup.goto(`chrome-extension://${h.extId}/popup/popup.html?tab=${pdfTabId}`);
  await popup.locator("#main").waitFor({ state: "visible" });
  assert.equal(await popup.locator("#mainHeading").innerText(), "PDF を見開きで読む。");
  assert.equal(await popup.locator("#translate").innerText(), "PDF を見開きで翻訳");

  stats.requests.length = 0;
  const readerPagePromise = h.ctx.waitForEvent("page", (p) => p.url().includes("/pdf/reader.html"));
  await popup.locator("#translate").click();
  const readerPage = await readerPagePromise;
  await readerPage.waitForLoadState("domcontentloaded");

  // 2. 見開きリーダーで PDF Canvas 描画 + 全 2 ページの抽出・翻訳が完了すること
  await readerPage.waitForFunction(() => {
    const status = document.getElementById("statusText")?.textContent || "";
    return status.includes("翻訳済み");
  }, null, { timeout: 30000 });

  assert.equal(await readerPage.locator(".pdf-page-card").count(), 2);
  assert.equal(await readerPage.locator(".text-page").count(), 2);

  // 左ペインの 1 ページ目 Canvas に実際にインク（非白ピクセル）が描画されているか確認
  await readerPage.waitForFunction(() => {
    const c = document.querySelector('.pdf-page-card[data-page="1"] canvas');
    if (!c || !c.width || !c.height) return false;
    const data = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    for (let i = 0; i < data.length; i += 16) {
      if (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245) return true;
    }
    return false;
  }, null, { timeout: 15000 });

  const page1Text = await readerPage.locator('.text-page[data-page="1"] .page-body').innerText();
  const page2Text = await readerPage.locator('.text-page[data-page="2"] .page-body').innerText();
  assert.match(page1Text, /【Context Compaction Study】/);
  assert.match(page1Text, /compaction to keep context windows clean\./);
  assert.match(page2Text, /【2 Experimental Results】/);
  console.log("✓ popup detects PDF tab, opens split reader, renders PDF canvas and translates extracted pages");

  // 3. 対訳モード切替・テキスト単体レイアウト・原文に戻す・1ページ単位翻訳
  await readerPage.locator('#modeSeg button[data-mode="bilingual"]').click();
  await readerPage.waitForFunction(() => document.querySelectorAll(".tf-trans-block").length >= 4, null, { timeout: 15000 });
  const bilingualText = await readerPage.locator('.text-page[data-page="1"] .page-body').innerText();
  assert.match(bilingualText, /Context Compaction Study/);
  assert.match(bilingualText, /【Context Compaction Study】/);

  const pressed = (group) => readerPage.locator(`#${group} [aria-pressed="true"]`).getAttribute("data-mode");
  await readerPage.locator('#layoutSeg button[data-mode="text"]').click();
  assert.equal(await readerPage.locator("#splitView").evaluate((el) => el.classList.contains("text-only")), true);
  assert.equal(await pressed("layoutSeg"), "text");
  await readerPage.locator('#layoutSeg button[data-mode="split"]').click();
  assert.equal(await readerPage.locator("#splitView").evaluate((el) => el.classList.contains("text-only")), false);

  await readerPage.locator("#restoreBtn").click();
  await readerPage.waitForFunction(() => document.querySelectorAll(".tf-trans-block").length === 0);
  assert.equal((await readerPage.locator('.text-page[data-page="1"] .page-body').innerText()).includes("【"), false);

  // Page 2 だけ単ページ翻訳
  await readerPage.locator('#modeSeg button[data-mode="replace"]').click();
  await readerPage.locator('#modeSeg button[data-mode="replace"][aria-pressed="true"]').waitFor();
  await readerPage.locator('.text-page[data-page="2"] .page-actions button').click();
  await readerPage.waitForFunction(() => {
    const p2 = document.querySelector('.text-page[data-page="2"] .page-body')?.textContent || "";
    return p2.includes("【");
  }, null, { timeout: 15000 });
  assert.equal((await readerPage.locator('.text-page[data-page="1"] .page-body').innerText()).includes("【"), false);
  assert.match(await readerPage.locator('.text-page[data-page="2"] .page-body').innerText(), /【2 Experimental Results】/);
  console.log("✓ bilingual toggle, layout switch, restore and single-page translation work in the PDF reader");

  // 4. 選択範囲の解説パネルが PDF リーダー上で動くこと
  await readerPage.evaluate(() => {
    const p = document.querySelector('.text-page[data-page="1"] .page-body p');
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    p.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 700, clientY: 300 }));
  });
  await readerPage.waitForFunction(() => {
    const root = document.getElementById("tf-host")?.shadowRoot;
    return !!root && !root.querySelector(".explainbtn")?.hidden;
  }, null, { timeout: 5000 });
  await readerPage.evaluate(() => {
    document.getElementById("tf-host").shadowRoot.querySelector(".explainbtn").click();
  });
  await readerPage.waitForFunction(() => {
    const root = document.getElementById("tf-host")?.shadowRoot;
    return !!root && /解説/.test(root.querySelector(".panel .pb")?.textContent || "");
  }, null, { timeout: 15000 });
  console.log("✓ text selection inside the PDF reader triggers Yomeru contextual explanation");

  // 5. 同じ PDF を再度開いたときは重複タブを作らず既存リーダータブを再利用すること
  const popup2 = await h.ctx.newPage();
  await popup2.goto(`chrome-extension://${h.extId}/popup/popup.html?tab=${pdfTabId}`);
  await popup2.locator("#openPdfOnly").waitFor({ state: "visible" });
  await popup2.locator("#openPdfOnly").click();
  await new Promise((r) => setTimeout(r, 400));
  const readerTabs = h.ctx.pages().filter((p) => p.url().includes("/pdf/reader.html"));
  assert.equal(readerTabs.length, 1);
  if (!popup2.isClosed()) await popup2.close();
  console.log("✓ reopening the same PDF reuses the existing reader tab");

  // 5b. .pdf 拡張子のない URL（Content-Type: application/pdf）でも PDF タブとして検出できること
  const noExtTab = await h.ctx.newPage();
  await noExtTab.goto(`http://127.0.0.1:${pdfPort}/download?id=42`);
  const noExtTabId = await h.tabIdOf(noExtTab);
  const popup3 = await h.ctx.newPage();
  await popup3.goto(`chrome-extension://${h.extId}/popup/popup.html?tab=${noExtTabId}`);
  await popup3.locator("#main").waitFor({ state: "visible" });
  assert.equal(await popup3.locator("#mainHeading").innerText(), "PDF を見開きで読む。");
  await popup3.close();
  await noExtTab.close();
  console.log("✓ PDF tabs without a .pdf extension are detected via Content-Type / embed");

  // 6. 空のリーダーからローカル PDF ファイルを開いて表示・翻訳できること
  const localReader = await h.ctx.newPage();
  await localReader.goto(`chrome-extension://${h.extId}/pdf/reader.html`);
  await localReader.locator("#emptyState").waitFor({ state: "visible" });
  await localReader.locator("#fileInput").setInputFiles(localPdfPath);
  await localReader.locator("#splitView").waitFor({ state: "visible", timeout: 15000 });
  assert.equal(await localReader.locator(".text-page").count(), 2);
  await localReader.locator("#translateAll").click();
  await localReader.waitForFunction(() => (document.getElementById("statusText")?.textContent || "").includes("翻訳済み"), null, { timeout: 30000 });
  assert.match(await localReader.locator('.text-page[data-page="1"] .page-body').innerText(), /【Context Compaction Study】/);
  console.log("✓ local PDF files can be opened directly in the reader and translated");

  // 7. 切り抜きや回転の指定があるページも、見た目どおりの順に読む
  const openLocal = async (name, buffer) => {
    await localReader.locator("#fileInput").setInputFiles({ name, mimeType: "application/pdf", buffer });
    await localReader.waitForFunction((title) => document.getElementById("docTitle").textContent === title && document.querySelector(".text-page"), name, { timeout: 15000 });
  };
  const rows = Array.from({ length: 12 }, (_, i) => i + 10);
  const line = (name, row, matrix) => `BT /F1 10 Tf ${matrix} Tm (${`${name} line ${row} of the running text goes`.padEnd(37, "x")}) Tj ET`;
  // 左端の 60pt を切り抜いた 2 段組。段の間は 15pt しかない。
  const cropped = rows.map((row) => `${line("Left", row, `1 0 0 1 132 ${900 - row * 13}`)}\n${line("Right", row, `1 0 0 1 369 ${900 - row * 13}`)}`).join("\n");
  // 右に 90 度回して表示するページ。文字は、表示したときに正立するよう回して書かれている。
  const rotated = rows.map((row) => line("Left", row, `0 1 -1 0 ${row * 13} 72`)).join("\n");
  // 回転の指定が誤っていて、本文が横倒しで表示されるページ。
  const sideways = rows.map((row) => line("Left", row, `1 0 0 1 72 ${900 - row * 13}`)).join("\n");
  for (const [name, buffer, sides] of [
    ["cropped.pdf", rawPdf({ page: "/MediaBox[0 0 700 792]/CropBox[60 0 672 792]", content: cropped }), ["Left", "Right"]],
    ["rotated.pdf", rawPdf({ page: "/MediaBox[0 0 612 792]/Rotate 90", content: rotated }), ["Left"]],
    ["sideways.pdf", rawPdf({ page: "/MediaBox[0 0 612 792]/Rotate 90", content: sideways }), ["Left"]],
  ]) {
    await openLocal(name, buffer);
    const text = await localReader.locator(".page-body").textContent();
    assert.deepEqual([...text.matchAll(/(Left|Right) line (\d+)/g)].map((m) => m[1] + m[2]), sides.flatMap((side) => rows.map((row) => side + row)), name);
  }
  console.log("✓ cropped and rotated pages are read in the order they are displayed");

  // 8. スキャンした書類に多い FAX・JPEG 2000 の画像も、白紙にならない（8×8 の黒い画像 1 枚だけのページ）
  for (const [name, attributes, data] of [
    ["fax.pdf", "/BitsPerComponent 1/Filter[/ASCIIHexDecode/CCITTFaxDecode]/DecodeParms[null<</K -1/Columns 8/Rows 8>>]", "26A2FFFE002002>"],
    ["jpeg2000.pdf", "/BitsPerComponent 8/Filter[/ASCIIHexDecode/JPXDecode]",
      "FF4FFF510029000000000008000000080000000000000000000000080000000800000000000000000001070101FF52000C00000001000504040000FF5C002322771E76EA76EA76BC6F006F006EE2674C674C676450035003504557D257D25761FF64001100014B616B6164752D76352E322E31FF90000A0000000000190001FF93DFD80C0738428080808080FFD9>"],
  ]) {
    await openLocal(name, rawPdf({ page: "/MediaBox[0 0 100 100]", content: "q 100 0 0 100 0 0 cm /I Do Q",
      objects: `5 0 obj<</Type/XObject/Subtype/Image/Width 8/Height 8/ColorSpace/DeviceGray${attributes}/Length ${data.length}>>stream\n${data}\nendstream endobj` }));
    await localReader.locator(".pdf-page-placeholder").waitFor({ state: "detached", timeout: 15000 });
    assert.equal(await localReader.locator(".pdf-page-card canvas").evaluate((c) => c.getContext("2d").getImageData(c.width / 2, c.height / 2, 1, 1).data[0]), 0, name);
  }
  console.log("✓ fax and JPEG 2000 scans are drawn");

  // 9. 読み込みや翻訳の途中でも、別の PDF に切り替えられる
  const count = 200;
  const long = Buffer.from(["%PDF-1.4", "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj",
    `2 0 obj<</Type/Pages/Count ${count}/Kids[${Array.from({ length: count }, (_, i) => `${i + 5} 0 R`).join(" ")}]>>endobj`,
    "3 0 obj<</Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Courier>>>>>>endobj",
    `4 0 obj<</Length 60>>stream\n${"BT /F1 10 Tf 72 700 Td (A page of the long document) Tj ET".padEnd(60)}\nendstream endobj`,
    ...Array.from({ length: count }, (_, i) => `${i + 5} 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources 3 0 R/Contents 4 0 R>>endobj`),
    "trailer<</Root 1 0 R>>"].join("\n"));
  await localReader.locator("#fileInput").setInputFiles({ name: "long.pdf", mimeType: "application/pdf", buffer: long });
  await localReader.waitForFunction(() => document.getElementById("docTitle").textContent === "long.pdf");
  assert.equal(await localReader.locator("#statusText").innerText(), "PDF を読み込み中…");
  await openLocal("paper.pdf", pdfBytes);
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(await localReader.locator("#docTitle").innerText(), "paper.pdf");
  assert.equal(await localReader.locator(".text-page").count(), 2);
  await localReader.locator("#translateAll").click();
  await openLocal("one.pdf", rawPdf({ content: line("Only", 1, "1 0 0 1 72 700") }));
  assert.equal(await localReader.locator("#statusText").innerText(), "未翻訳 · 1ページ");
  await localReader.locator("#translateAll").click();
  await localReader.waitForFunction(() => /^【Only line 1/.test(document.querySelector(".page-body").textContent), null, { timeout: 15000 });
  console.log("✓ another PDF can be opened while one is still loading or being translated");

  // 10. 上下に並ぶ狭い画面では、境界を上下に動かす。横に並べたときの比率は変えない
  const pane = localReader.locator("#pdfPane");
  const divider = localReader.locator("#divider");
  const wide = await pane.boundingBox();
  await localReader.setViewportSize({ width: 800, height: 860 });
  const before = await pane.boundingBox();
  const grip = await divider.boundingBox();
  await localReader.mouse.move(grip.x + 300, grip.y + 3);
  await localReader.mouse.down();
  await localReader.mouse.move(grip.x + 100, grip.y + 103, { steps: 4 });
  await localReader.mouse.up();
  assert.ok(Math.abs((await pane.boundingBox()).height - before.height - 100) < 5, "the divider follows the pointer vertically");
  await divider.press("ArrowUp");
  assert.ok((await pane.boundingBox()).height < before.height + 90, "ArrowUp makes the upper pane smaller");
  await localReader.setViewportSize({ width: 1280, height: 860 });
  assert.equal((await pane.boundingBox()).width, wide.width);
  await divider.press("ArrowRight");
  assert.ok((await pane.boundingBox()).width > wide.width, "ArrowRight widens the left pane");
  console.log("✓ the divider resizes the panes vertically when they are stacked and horizontally side by side");

  // 11. テキストだけの表示で別の PDF を開いても、見開きに戻すと 1 ページ目から始まる
  await openLocal("long.pdf", long);
  const pdfScroll = localReader.locator("#pdfScroll");
  await pdfScroll.evaluate((el) => { el.scrollTop = 3000; });
  await localReader.locator('#layoutSeg button[data-mode="text"]').click();
  await openLocal("paper.pdf", pdfBytes);
  await localReader.locator('#layoutSeg button[data-mode="split"]').click();
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(await pdfScroll.evaluate((el) => el.scrollTop), 0);
  console.log("✓ a PDF opened in the text layout starts on its first page in the split view, too");
} finally {
  await h.close();
  await new Promise((resolve) => pdfServer.close(resolve));
  await new Promise((resolve) => server.close(resolve));
  try { unlinkSync(localPdfPath); } catch { /* ignore */ }
  clearTimeout(watchdog);
}
