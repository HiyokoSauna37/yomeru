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

  await readerPage.locator('#layoutSeg button[data-mode="text"]').click();
  assert.equal(await readerPage.locator("#splitView").evaluate((el) => el.classList.contains("text-only")), true);
  await readerPage.locator('#layoutSeg button[data-mode="split"]').click();
  assert.equal(await readerPage.locator("#splitView").evaluate((el) => el.classList.contains("text-only")), false);

  await readerPage.locator("#restoreBtn").click();
  await readerPage.waitForFunction(() => document.querySelectorAll(".tf-trans-block").length === 0);
  assert.equal((await readerPage.locator('.text-page[data-page="1"] .page-body').innerText()).includes("【"), false);

  // Page 2 だけ単ページ翻訳
  await readerPage.locator('#modeSeg button[data-mode="replace"]').click();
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
} finally {
  await h.close();
  await new Promise((resolve) => pdfServer.close(resolve));
  await new Promise((resolve) => server.close(resolve));
  try { unlinkSync(localPdfPath); } catch { /* ignore */ }
  clearTimeout(watchdog);
}
