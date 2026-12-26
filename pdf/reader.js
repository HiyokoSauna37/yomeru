// Yomeru 見開き PDF リーダー: PDF.js による遅延 Canvas 描画・構造化テキスト抽出・翻訳・選択解説。
import * as pdfjsLib from "../vendor/pdfjs/pdf.min.mjs";
import { MODELS, LANG_PRESETS, fmtUsd, fmtJpy } from "../shared/models.js";
import { $, bg, fillSelect, segmented } from "../shared/ui.js";
import { fetchPdfBytes, hasPdfMagic, PDF_MAX_BYTES } from "../shared/pdf-fetch.js";
import { extractStructuredBlocks } from "../shared/pdf-text.js";

const KEEPALIVE_MS = 20000;
const RETRY_LIMIT = 40;
const ZOOM_STEPS = [0.75, 0.9, 1.0, 1.25, 1.5, 1.75, 2.0];

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("vendor/pdfjs/pdf.worker.min.mjs");

const { TFSeg: Seg, TFPage: Page, TFUi: Ui, TFSelection: Selection, TFPdfLocation: PdfLocation } = globalThis;

const state = {
  status: "idle", // idle | loading | running | translated
  mode: "replace",
  layout: "split", // split | text
  progress: { done: 0, total: 0 },
  error: null,
  sync: true,
  zoomMode: "fit", // fit | manual
  zoomScale: 1.0,
  currentPage: 1,
  numPages: 0,
  sourceUrl: "",
  title: "Yomeru PDF リーダー",
};

const usage = { input: 0, output: 0, costUsd: 0, cached: 0, requests: 0, model: null };
let settings = null;
let ui = null;
let pdfDoc = null;
let loadingTask = null;
let loadAbort = null;
let activeJob = null;
let pageObserver = null;
let leftActiveObserver = null;
let rightActiveObserver = null;
let syncLockUntil = 0;
let resizeTimer = null;
let pageMeta = []; // [{ num, width, height, card, canvas, renderedScale, renderTask, textSection, body, pageBtn, pageState, translated }]

const pageController = Page.create({
  getMode: () => state.mode,
  mutate: (fn) => fn(),
});

const errorMessage = (e) => String((e && e.message) || e);
const newSessionId = () => (crypto.randomUUID && crypto.randomUUID()) || String(Date.now());
const readerContext = () => ({ title: state.title, url: state.sourceUrl || location.href });

function send(msg) {
  return bg(msg).then((r) => r || { ok: false, error: "応答なし" });
}

async function loadSettings() {
  const r = await send({ type: "getSettings" });
  if (!r.ok) throw new Error(r.error || "設定を取得できません");
  settings = r.settings;
  return settings;
}

async function saveSetting(partial) {
  const r = await send({ type: "saveSettings", partial });
  if (!r.ok) throw new Error(r.error || "設定を保存できません");
  settings = r.settings;
  return settings;
}

async function requestTranslation(segments, sessionId, nocache = false) {
  try {
    return await send({ type: "translate", sessionId, nocache, context: readerContext(), segments });
  } catch (e) {
    return { ok: false, error: errorMessage(e) };
  }
}

function costText(usd) {
  const rate = settings?.usdJpy || 150;
  return `${fmtUsd(usd)} ≈ ${fmtJpy(usd, rate)}`;
}

function addUsage(r) {
  if (r.usage) {
    usage.input += r.usage.input + (r.usage.cacheRead || 0) + (r.usage.cacheWrite || 0);
    usage.output += r.usage.output;
    usage.costUsd += r.usage.costUsd || 0;
    usage.requests++;
    usage.model = r.model || usage.model;
  }
  usage.cached += r.cached || 0;
  renderCost();
}

function renderCost() {
  if (!usage.requests && !usage.cached) {
    $("costText").textContent = "--";
    return;
  }
  const tokens = (usage.input + usage.output).toLocaleString();
  const cached = usage.cached ? ` · cache ${usage.cached}` : "";
  $("costText").textContent = `${tokens} tok · ${costText(usage.costUsd)}${cached}`;
}

function getUi() {
  if (!ui || !ui.connected) {
    ui = Ui.create({
      onStop: () => cancelTranslation(),
      ...selection.handlers,
      onPanelClose: () => selection.handlers.onPanelClose(),
    });
  }
  return ui;
}

const selection = Selection.create({
  getUi,
  peekUi: () => ui,
  getSettings: () => settings,
  loadSettings,
  send,
  requestTranslation,
  addUsage,
  costText,
  newSessionId,
  errorMessage,
  keepAliveMs: KEEPALIVE_MS,
});

// ---------- ステータスと UI 更新 ----------
function renderStatus() {
  const dot = $("statusDot");
  const text = $("statusText");
  const bar = $("progressBar");
  const hasDoc = !!pdfDoc;

  dot.className = `dot ${state.error ? "error" : state.status === "loading" ? "running" : state.status}`;
  if (state.status === "loading") {
    text.textContent = "PDF を読み込み中…";
    bar.style.width = "18%";
  } else if (state.status === "running") {
    text.textContent = `翻訳中 ${state.progress.done}/${state.progress.total}`;
    bar.style.width = state.progress.total ? `${Math.round((state.progress.done / state.progress.total) * 100)}%` : "10%";
  } else if (state.status === "translated") {
    text.textContent = state.mode === "bilingual" ? `翻訳済み（対訳） · ${state.numPages}ページ` : `翻訳済み（置換） · ${state.numPages}ページ`;
    bar.style.width = "100%";
  } else if (state.error) {
    text.textContent = state.error;
    bar.style.width = "0";
  } else if (hasDoc) {
    text.textContent = `未翻訳 · ${state.numPages}ページ`;
    bar.style.width = "0";
  } else {
    text.textContent = "PDF を選択するか、URL から開いてください";
    bar.style.width = "0";
  }

  $("translateAll").disabled = !hasDoc || state.status === "loading";
  $("translateAll").hidden = state.status === "running" || (state.status === "translated" && allPagesTranslated());
  $("translateAll").textContent = pageController.hasChanges() ? "未訳ページを翻訳" : "すべて翻訳";
  $("cancelBtn").hidden = state.status !== "running";
  $("restoreBtn").hidden = !pageController.hasChanges() || state.status === "running";
  $("navGroup").hidden = !hasDoc;
  $("pageTotal").textContent = String(state.numPages);
  $("pageInput").max = String(Math.max(1, state.numPages));
  $("pageInput").value = String(state.currentPage);
  $("prevPage").disabled = state.currentPage <= 1;
  $("nextPage").disabled = state.currentPage >= state.numPages;

  for (const meta of pageMeta) {
    const busy = state.status === "running";
    if (meta.pageBtn) {
      meta.pageBtn.disabled = busy;
      meta.pageBtn.hidden = meta.translated || !meta.hasText;
    }
    if (meta.pageState) {
      meta.pageState.textContent = !meta.hasText ? "テキストなし" : meta.translated ? "翻訳済み" : "";
    }
  }
}

function allPagesTranslated() {
  const withText = pageMeta.filter((m) => m.hasText);
  return withText.length > 0 && withText.every((m) => m.translated);
}

function showEmpty({ heading, desc, error = "", showRetry = false } = {}) {
  $("emptyState").hidden = false;
  $("splitView").hidden = true;
  if (heading) $("emptyHeading").textContent = heading;
  if (desc) $("emptyDesc").textContent = desc;
  $("errorBox").hidden = !error;
  $("errorBox").textContent = error;
  $("retryBtn").hidden = !showRetry;
}

function showReader() {
  $("emptyState").hidden = true;
  $("splitView").hidden = false;
  $("errorBox").hidden = true;
}

// ---------- PDF の読み込みと描画 ----------
function cleanupDocument() {
  dropJob();
  ui?.hideBadge();
  pageController.restore();
  pageObserver?.disconnect();
  leftActiveObserver?.disconnect();
  rightActiveObserver?.disconnect();
  pageObserver = leftActiveObserver = rightActiveObserver = null;
  for (const meta of pageMeta) {
    try { meta.renderTask?.cancel(); } catch { /* ignore */ }
  }
  pageMeta = [];
  $("pdfPages").replaceChildren();
  $("textPages").replaceChildren();
  $("pdfScroll").replaceWith($("pdfScroll")); // 左が隠れていると前の PDF の表示位置が残るので、入れ直して先頭へ戻す
  loadingTask?.destroy().catch(() => {});
  loadingTask = pdfDoc = null;
  state.numPages = 0;
  state.currentPage = 1;
  state.status = "idle";
  state.progress = { done: 0, total: 0 };
}

function computeDisplayScale(meta) {
  if (state.zoomMode === "manual") return state.zoomScale;
  const available = Math.max(260, $("pdfScroll").clientWidth - 40);
  return Math.max(0.4, Math.min(2.2, available / meta.width));
}

function updateZoomLabel() {
  $("zoomValue").textContent = state.zoomMode === "fit" ? "幅に合わせる" : `${Math.round(state.zoomScale * 100)}%`;
  $("zoomFit").classList.toggle("on", state.zoomMode === "fit");
}

function sizeCard(meta) {
  const scale = computeDisplayScale(meta);
  const cssW = Math.round(meta.width * scale);
  const cssH = Math.round(meta.height * scale);
  meta.card.style.width = `${cssW}px`;
  meta.card.style.height = `${cssH}px`;
  return { scale, cssW, cssH };
}

async function renderPdfPage(meta) {
  if (!pdfDoc || state.layout === "text") return;
  const { scale, cssW, cssH } = sizeCard(meta);
  if (meta.renderedScale && Math.abs(meta.renderedScale - scale) < 0.01 && meta.canvas.isConnected) return;

  if (meta.renderTask) {
    try { meta.renderTask.cancel(); } catch { /* ignore */ }
    meta.renderTask = null;
  }

  try {
    const page = await pdfDoc.getPage(meta.num);
    if (!pdfDoc) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const viewport = page.getViewport({ scale: scale * dpr });
    const canvas = meta.canvas;
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const task = page.render({ canvasContext: ctx, viewport });
    meta.renderTask = task;
    await task.promise;
    if (meta.renderTask === task) {
      meta.renderTask = null;
      meta.renderedScale = scale;
      meta.placeholder?.remove();
    }
  } catch (e) {
    if (e?.name === "RenderingCancelledException") return;
  }
}

// PDF.js が返す文字の位置は、回転や切り抜き（CropBox）を反映していない。表示したときの向きと位置に直す。
async function readText(page, { height, transform }) {
  const content = await page.getTextContent();
  if (!page.rotate && !page.view[0] && !page.view[1]) return content;
  const items = content.items.filter((item) => item.transform);
  // 本文が横向きや逆さに表示されるページは、文字の向きのまま読む。
  if (page.rotate && items.filter(({ transform: [a, b] }) => a > Math.abs(b)).length * 2 > items.length) return content;
  for (const item of items) {
    const [a, b, c, d, x, y] = pdfjsLib.Util.transform(transform, item.transform);
    item.transform = [a, -b, c, -d, x, height - y]; // 画面は下向き、PDF は上向き
  }
  return content;
}

function buildTextNodesForBlocks(bodyEl, blocks) {
  bodyEl.replaceChildren();
  if (!blocks.length) {
    const empty = document.createElement("p");
    empty.className = "page-empty";
    empty.setAttribute("data-tf", "ui");
    empty.textContent = "このページには抽出できるテキストがありません（画像・図表のみのページなど）。";
    bodyEl.append(empty);
    return false;
  }
  let ul = null;
  for (const block of blocks) {
    if (block.kind === "list-item") {
      if (!ul) { ul = document.createElement("ul"); bodyEl.append(ul); }
      const li = document.createElement("li");
      li.textContent = block.text;
      ul.append(li);
      continue;
    }
    ul = null;
    const tag = block.kind === "heading" ? (block.level === 2 ? "h2" : "h3") : "p";
    const el = document.createElement(tag);
    el.textContent = block.text;
    bodyEl.append(el);
  }
  return true;
}

function setActivePage(pageNum, { scrollLeft = false, scrollRight = false } = {}) {
  const clamped = Math.max(1, Math.min(state.numPages || 1, pageNum));
  state.currentPage = clamped;
  for (const meta of pageMeta) {
    const active = meta.num === clamped;
    meta.card.classList.toggle("active", active);
    meta.textSection.classList.toggle("active", active);
  }
  $("pageInput").value = String(clamped);
  $("prevPage").disabled = clamped <= 1;
  $("nextPage").disabled = clamped >= state.numPages;

  const target = pageMeta[clamped - 1];
  if (!target) return;
  if (scrollLeft || scrollRight) {
    syncLockUntil = Date.now() + 450;
    if (scrollLeft && state.layout === "split") {
      target.card.scrollIntoView({ behavior: "smooth", block: "start" });
      renderPdfPage(target);
    }
    if (scrollRight) {
      target.textSection.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }
}

function setupObservers() {
  pageObserver?.disconnect();
  leftActiveObserver?.disconnect();
  rightActiveObserver?.disconnect();

  // 左ペインの遅延 Canvas 描画（表示範囲の前後 600px を事前描画）
  pageObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const num = Number(entry.target.dataset.page);
      const meta = pageMeta[num - 1];
      if (meta) renderPdfPage(meta);
    }
  }, { root: $("pdfScroll"), rootMargin: "600px 0px" });

  // 現在見ているページの検出と左右同期
  leftActiveObserver = new IntersectionObserver((entries) => {
    if (Date.now() < syncLockUntil || state.layout !== "split") return;
    let best = null;
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      if (!best || entry.intersectionRatio > best.intersectionRatio) best = entry;
    }
    if (!best) return;
    const num = Number(best.target.dataset.page);
    if (num && num !== state.currentPage) {
      setActivePage(num, { scrollRight: state.sync });
    }
  }, { root: $("pdfScroll"), threshold: [0.35, 0.65] });

  rightActiveObserver = new IntersectionObserver((entries) => {
    if (Date.now() < syncLockUntil) return;
    let best = null;
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      if (!best || entry.intersectionRatio > best.intersectionRatio) best = entry;
    }
    if (!best) return;
    const num = Number(best.target.dataset.page);
    if (num && num !== state.currentPage) {
      setActivePage(num, { scrollLeft: state.sync && state.layout === "split" });
    }
  }, { root: $("textScroll"), threshold: [0.25, 0.55] });

  for (const meta of pageMeta) {
    pageObserver.observe(meta.card);
    leftActiveObserver.observe(meta.card);
    rightActiveObserver.observe(meta.textSection);
  }
}

async function openPdfBytes(bytes, { title, sourceUrl = "", initialPage = 1, autoTranslate = false } = {}) {
  cleanupDocument();
  state.status = "loading";
  state.error = null;
  state.sourceUrl = sourceUrl;
  state.title = title || "PDF";
  document.title = `${state.title} — Yomeru`;
  $("docTitle").textContent = state.title;
  $("docMeta").textContent = sourceUrl || "ローカル PDF ファイル";
  $("sourceLink").hidden = !sourceUrl || !/^https?:/.test(sourceUrl);
  if (!$("sourceLink").hidden) $("sourceLink").href = sourceUrl;
  renderStatus();

  let task = null;
  const isSuperseded = () => loadingTask !== task; // 途中で別の PDF を開いた。
  try {
    task = loadingTask = pdfjsLib.getDocument({
      data: bytes,
      cMapUrl: chrome.runtime.getURL("vendor/pdfjs/cmaps/"),
      cMapPacked: true,
      standardFontDataUrl: chrome.runtime.getURL("vendor/pdfjs/standard_fonts/"),
      wasmUrl: chrome.runtime.getURL("vendor/pdfjs/wasm/"), // スキャン画像に多い JPEG 2000・JBIG2・FAX 形式の展開に使う
      useSystemFonts: true,
    });
    const doc = await task.promise;
    if (isSuperseded()) return;
    pdfDoc = doc;

    // PDF メタデータにタイトルがあれば表示名に反映
    try {
      const meta = await doc.getMetadata();
      if (isSuperseded()) return;
      const metaTitle = String(meta?.info?.Title || "").trim();
      if (metaTitle && metaTitle.length <= 160 && !/^untitled$/i.test(metaTitle)) {
        state.title = metaTitle;
        document.title = `${metaTitle} — Yomeru`;
        $("docTitle").textContent = metaTitle;
      }
    } catch { /* メタデータ取得失敗は無視 */ }

    state.numPages = doc.numPages;
    showReader();

    const pdfFrag = document.createDocumentFragment();
    const textFrag = document.createDocumentFragment();
    let totalWithText = 0;

    for (let num = 1; num <= doc.numPages; num++) {
      const page = await doc.getPage(num);
      const viewport = page.getViewport({ scale: 1 });
      const textContent = await readText(page, viewport);
      if (isSuperseded()) return;
      const blocks = extractStructuredBlocks(textContent, { width: viewport.width, height: viewport.height });

      // 左ペイン: PDF ページカード
      const card = document.createElement("div");
      card.className = "pdf-page-card";
      card.dataset.page = String(num);
      const badge = document.createElement("span");
      badge.className = "pdf-page-badge";
      badge.textContent = String(num);
      const placeholder = document.createElement("div");
      placeholder.className = "pdf-page-placeholder";
      placeholder.textContent = `Page ${num}`;
      const canvas = document.createElement("canvas");
      card.append(badge, placeholder, canvas);
      pdfFrag.append(card);

      // 右ペイン: 抽出テキストカード
      const textSection = document.createElement("section");
      textSection.className = "text-page";
      textSection.dataset.page = String(num);
      const head = document.createElement("div");
      head.className = "text-page-head";
      head.setAttribute("data-tf", "ui");
      const pageTag = document.createElement("button");
      pageTag.type = "button";
      pageTag.className = "page-tag";
      pageTag.textContent = `Page ${num}`;
      pageTag.title = "左の原本ページへ移動";
      pageTag.addEventListener("click", () => setActivePage(num, { scrollLeft: true }));
      const actions = document.createElement("div");
      actions.className = "page-actions";
      const pageState = document.createElement("span");
      pageState.className = "page-state";
      const pageBtn = document.createElement("button");
      pageBtn.type = "button";
      pageBtn.className = "btn ghost small";
      pageBtn.textContent = "このページを翻訳";
      pageBtn.addEventListener("click", () => translatePages({ pageNumbers: [num] }));
      actions.append(pageState, pageBtn);
      head.append(pageTag, actions);

      const body = document.createElement("div");
      body.className = "page-body";
      const hasText = buildTextNodesForBlocks(body, blocks);
      if (hasText) totalWithText++;
      textSection.append(head, body);
      textFrag.append(textSection);

      const meta = {
        num,
        width: viewport.width,
        height: viewport.height,
        card,
        canvas,
        placeholder,
        renderedScale: 0,
        renderTask: null,
        textSection,
        body,
        pageBtn,
        pageState,
        hasText,
        translated: false,
      };
      sizeCard(meta);
      pageMeta.push(meta);
    }

    $("pdfPages").append(pdfFrag);
    $("textPages").append(textFrag);
    updateZoomLabel();
    setupObservers();

    const startPage = Math.max(1, Math.min(state.numPages, initialPage));
    setActivePage(startPage, { scrollLeft: startPage > 1, scrollRight: startPage > 1 });
    // 初期表示ページと次のページを即座に描画
    for (let i = Math.max(0, startPage - 1); i < Math.min(pageMeta.length, startPage + 1); i++) {
      renderPdfPage(pageMeta[i]);
    }

    state.status = "idle";
    if (totalWithText === 0) {
      state.error = "テキストを抽出できませんでした（スキャン画像のみの PDF の可能性があります）。";
      getUi().showBadge(state.error, "error", 8000);
    }
    renderStatus();

    if (autoTranslate && totalWithText > 0) {
      await translatePages();
    }
  } catch (e) {
    if (isSuperseded()) return;
    cleanupDocument();
    const msg = `PDF を開けませんでした: ${errorMessage(e)}`;
    state.error = msg;
    showEmpty({ heading: "PDF を読み込めませんでした", desc: "ファイルが破損しているか、パスワード保護された PDF の可能性があります。", error: msg, showRetry: !!sourceUrl });
    renderStatus();
  }
}

async function openPdfFromUrl(rawUrl, { mode, autoTranslate = false } = {}) {
  if (loadAbort) loadAbort.abort();
  loadAbort = new AbortController();
  const signal = loadAbort.signal;

  if (mode === "replace" || mode === "bilingual") {
    state.mode = mode;
    modeSeg?.set(mode);
  }
  state.sourceUrl = rawUrl;
  state.title = PdfLocation.displayTitleFromUrl(rawUrl);
  state.status = "loading";
  state.error = null;
  document.title = `${state.title} — Yomeru`;
  $("docTitle").textContent = state.title;
  $("docMeta").textContent = rawUrl;
  renderStatus();

  try {
    const { bytes, url, filename } = await fetchPdfBytes(rawUrl, { signal });
    if (signal.aborted) return;
    await openPdfBytes(bytes, {
      title: filename,
      sourceUrl: url,
      initialPage: PdfLocation.initialPageFromUrl(url),
      autoTranslate,
    });
  } catch (e) {
    if (signal.aborted || errorMessage(e) === "cancelled") return;
    const msg = errorMessage(e);
    state.status = "idle";
    state.error = msg;
    showEmpty({
      heading: "PDF を取得できませんでした",
      desc: "元のページでログインが必要な場合やローカルファイルの場合は、PDF ファイルを下のエリアへ直接ドロップして開けます。",
      error: msg,
      showRetry: true,
    });
    renderStatus();
  }
}

async function openLocalFile(file) {
  if (!file) return;
  if (file.size > PDF_MAX_BYTES) {
    const msg = `PDF が大きすぎます（${Math.round(PDF_MAX_BYTES / (1024 * 1024))} MB まで）。`;
    state.error = msg;
    showEmpty({ error: msg });
    renderStatus();
    return;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!hasPdfMagic(bytes)) {
    const msg = "有効な PDF ファイルではありませんでした。";
    state.error = msg;
    showEmpty({ error: msg });
    renderStatus();
    return;
  }
  loadAbort?.abort();
  // ローカルファイルを開いたときは URL の src パラメータをクリア
  history.replaceState({}, "", chrome.runtime.getURL(PdfLocation.READER_PATH));
  await openPdfBytes(bytes, { title: file.name || "ローカル PDF", sourceUrl: "", initialPage: 1, autoTranslate: false });
}

// ---------- 翻訳ロジック ----------
function cancelJob(job) {
  if (!job || job.cancelled) return;
  job.cancelled = true;
  if (job.sessionId) send({ type: "cancel", sessionId: job.sessionId }).catch(() => {});
}

function cancelTranslation() {
  if (!activeJob) return;
  cancelJob(activeJob);
}

// 中止した仕事の後始末を待たずに、次へ進む。
function dropJob() {
  if (!activeJob) return;
  cancelJob(activeJob);
  clearInterval(activeJob.keepAlive);
  activeJob = null;
}

function restoreTranslation() {
  dropJob();
  pageController.restore();
  for (const meta of pageMeta) meta.translated = false;
  state.status = "idle";
  state.progress = { done: 0, total: 0 };
  state.error = null;
  ui?.hideBadge();
  renderStatus();
}

function collectUnitsForPages(pageNumbers, currentSettings) {
  const targets = pageNumbers
    ? pageNumbers.map((n) => pageMeta[n - 1]).filter((m) => m && m.hasText)
    : pageMeta.filter((m) => m.hasText);
  const units = [];
  for (const meta of targets) {
    const pageUnits = pageController.collectUnits(meta.body, { targetLang: currentSettings.targetLang, skipNav: false });
    for (const u of pageUnits) u._pageNum = meta.num;
    units.push(...pageUnits);
  }
  return { units, targets };
}

async function translatePages({ mode, pageNumbers = null } = {}) {
  if (!pdfDoc || activeJob) return;
  const job = { sessionId: null, keepAlive: null, cancelled: false };
  const current = () => activeJob === job && !job.cancelled;
  activeJob = job;

  try {
    state.error = null;
    const currentSettings = await loadSettings();
    if (!current()) return;
    if (!currentSettings.hasKey) {
      const provider = currentSettings.models?.find((m) => m.id === currentSettings.model)?.provider;
      const msg = `${provider === "openai" ? "OpenAI" : "Anthropic"} APIキーが未設定です。設定画面で登録してください。`;
      state.error = msg;
      getUi().showBadge(msg, "error", 6000);
      renderStatus();
      return;
    }

    const nextMode = mode || state.mode || currentSettings.displayMode || "replace";
    const modeChanged = pageController.hasChanges() && state.mode !== nextMode;
    if (modeChanged) {
      const previouslyTranslated = pageMeta.filter((m) => m.translated).map((m) => m.num);
      pageController.restore();
      for (const meta of pageMeta) meta.translated = false;
      if (!pageNumbers && previouslyTranslated.length) pageNumbers = previouslyTranslated;
    }
    state.mode = nextMode;
    modeSeg?.set(nextMode);

    const { units, targets } = collectUnitsForPages(pageNumbers, currentSettings);
    if (!units.length) {
      if (!pageController.hasChanges()) {
        getUi().showBadge("翻訳が必要なテキストは見つかりませんでした", "info", 3000);
      }
      renderStatus();
      return;
    }

    // 見えているページから優先的に翻訳する
    Seg.sortByViewport(units);
    pageController.begin(units);
    const batches = Seg.makeBatches(units, currentSettings.batchChars || 2500);
    const concurrency = currentSettings.concurrency || 4;

    job.sessionId = newSessionId();
    job.keepAlive = setInterval(() => { send({ type: "tf:keepalive" }).catch(() => {}); }, KEEPALIVE_MS);
    state.status = "running";
    state.progress = { done: 0, total: units.length };
    renderStatus();
    getUi().showProgress(0, units.length);

    let fatal = null;
    const retry = [];
    const canContinue = () => current() && !fatal;
    const noteFailure = (r) => {
      if (r.fatal) fatal = r.error;
      else state.error = r.error;
    };

    const pageRemaining = new Map();
    for (const u of units) pageRemaining.set(u._pageNum, (pageRemaining.get(u._pageNum) || 0) + 1);

    const markApplied = (unit) => {
      const left = (pageRemaining.get(unit._pageNum) || 1) - 1;
      pageRemaining.set(unit._pageNum, left);
      if (left <= 0) {
        const meta = pageMeta[unit._pageNum - 1];
        if (meta) meta.translated = true;
      }
    };

    await pool(batches, concurrency, canContinue, async (batch) => {
      const r = await requestTranslation(batch.map(({ id, text }) => ({ id, text })), job.sessionId);
      if (!canContinue()) return;
      if (!r.ok) {
        noteFailure(r);
        retry.push(...batch);
      } else {
        addUsage(r);
        for (const unit of batch) {
          const text = r.results?.[unit.id];
          if (text != null && pageController.applyTranslation(unit, text, { allowLoose: false })) {
            markApplied(unit);
          } else {
            retry.push(unit);
          }
        }
      }
      state.progress.done += batch.length;
      renderStatus();
      getUi().showProgress(state.progress.done, state.progress.total);
    });

    await pool(retry.slice(0, RETRY_LIMIT), Math.min(4, concurrency), canContinue, async (unit) => {
      const r = await requestTranslation([{ id: unit.id, text: unit.text }], job.sessionId, true);
      if (!canContinue()) return;
      if (!r.ok) { noteFailure(r); return; }
      addUsage(r);
      const text = r.results?.[unit.id];
      if (text != null && pageController.applyTranslation(unit, text, { allowLoose: true })) {
        markApplied(unit);
      }
    });

    // 翻訳対象だったが未適用ユニットが残っていないページを翻訳済み扱い
    for (const meta of targets) {
      if (!fatal && !job.cancelled && (pageRemaining.get(meta.num) || 0) <= 0) {
        meta.translated = true;
      }
    }

    if (activeJob === job) {
      if (fatal) {
        state.error = fatal;
        state.status = pageController.hasChanges() ? "translated" : "idle";
        getUi().showBadge(fatal, "error", 8000);
      } else if (job.cancelled) {
        state.status = pageController.hasChanges() ? "translated" : "idle";
        getUi().showBadge("中止しました", "info", 2000);
      } else {
        state.status = pageController.hasChanges() ? "translated" : "idle";
        const cached = usage.cached ? ` · キャッシュ ${usage.cached}` : "";
        if (state.error) getUi().showBadge(`一部失敗: ${state.error}`, "error", 8000);
        else getUi().showBadge(`翻訳完了 · ${costText(usage.costUsd)}${cached}`, "done", 3500);
      }
    }
  } catch (e) {
    if (current()) {
      cancelJob(job);
      state.error = errorMessage(e);
      state.status = pageController.hasChanges() ? "translated" : "idle";
      getUi().showBadge(state.error, "error", 8000);
    }
  } finally {
    if (activeJob === job) {
      clearInterval(job.keepAlive);
      pageController.releasePending();
      activeJob = null;
      renderStatus();
    }
  }
}

function pool(items, concurrency, canContinue, worker) {
  let next = 0;
  const count = Math.min(concurrency, items.length);
  return Promise.all(Array.from({ length: count }, async () => {
    while (next < items.length && canContinue()) await worker(items[next++]);
  }));
}

// ---------- リサイズ・ズーム・レイアウト ----------
function rerenderVisiblePages() {
  if (!pdfDoc || state.layout !== "split") return;
  for (const meta of pageMeta) {
    sizeCard(meta);
    meta.renderedScale = 0;
  }
  const scroll = $("pdfScroll");
  const top = scroll.scrollTop - 600;
  const bottom = scroll.scrollTop + scroll.clientHeight + 600;
  for (const meta of pageMeta) {
    const y = meta.card.offsetTop;
    const h = meta.card.offsetHeight;
    if (y + h >= top && y <= bottom) renderPdfPage(meta);
  }
}

function setZoom(nextScale) {
  state.zoomMode = "manual";
  state.zoomScale = Math.max(0.5, Math.min(2.5, nextScale));
  updateZoomLabel();
  rerenderVisiblePages();
}

function stepZoom(dir) {
  const current = state.zoomMode === "fit" && pageMeta[0]
    ? computeDisplayScale(pageMeta[0])
    : state.zoomScale;
  if (dir > 0) {
    const next = ZOOM_STEPS.find((s) => s > current + 0.03) || Math.min(2.5, current + 0.25);
    setZoom(next);
  } else {
    const prev = [...ZOOM_STEPS].reverse().find((s) => s < current - 0.03) || Math.max(0.5, current - 0.25);
    setZoom(prev);
  }
}

function setupDividerDrag() {
  const divider = $("divider");
  const split = $("splitView");
  let dragging = false;

  // 狭い画面では上下に並ぶ。
  const isStacked = () => getComputedStyle(split).flexDirection === "column";
  const applyPct = (pct) => {
    const clamped = Math.max(24, Math.min(76, pct));
    split.style.setProperty(isStacked() ? "--split-top" : "--split-left", `${clamped}%`);
  };

  divider.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || state.layout !== "split") return;
    dragging = true;
    divider.classList.add("dragging");
    divider.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  divider.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const rect = split.getBoundingClientRect();
    if (!rect.width) return;
    applyPct((isStacked() ? (e.clientY - rect.top) / rect.height : (e.clientX - rect.left) / rect.width) * 100);
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    divider.classList.remove("dragging");
    if (state.zoomMode === "fit") rerenderVisiblePages();
  };
  divider.addEventListener("pointerup", end);
  divider.addEventListener("pointercancel", end);
  divider.addEventListener("keydown", (e) => {
    const [less, more, ratio] = isStacked() ? ["ArrowUp", "ArrowDown", "--split-top"] : ["ArrowLeft", "ArrowRight", "--split-left"];
    if (e.key !== less && e.key !== more) return;
    applyPct(parseFloat(getComputedStyle(split).getPropertyValue(ratio)) + (e.key === more ? 4 : -4));
    if (state.zoomMode === "fit") rerenderVisiblePages();
  });
}

// ---------- ポップアップ・Alt+T・右クリックメニューとの連携 ----------
function getPublicState() {
  return {
    ok: true,
    status: state.status === "loading" ? "running" : state.status,
    mode: state.mode,
    progress: state.progress,
    error: state.error,
    pageKind: "pdf",
    usage,
    host: "",
    title: state.title,
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  switch (msg && msg.type) {
    case "tf:ping":
      sendResponse({ ok: true });
      return false;
    case "tf:state":
      sendResponse(getPublicState());
      return false;
    case "tf:translate":
      translatePages({ mode: msg.mode }).then(() => sendResponse(getPublicState()), (e) => sendResponse({ ...getPublicState(), error: errorMessage(e) }));
      return true;
    case "tf:restore":
      restoreTranslation();
      sendResponse(getPublicState());
      return false;
    case "tf:cancel":
      cancelTranslation();
      sendResponse(getPublicState());
      return false;
    case "tf:toggle":
      if (state.status === "running") cancelTranslation();
      else if (pageController.hasChanges()) restoreTranslation();
      else {
        translatePages().then(() => sendResponse(getPublicState()), (e) => sendResponse({ ...getPublicState(), error: errorMessage(e) }));
        return true;
      }
      sendResponse(getPublicState());
      return false;
    case "tf:translateSelection":
      selection.translate();
      sendResponse({ ok: true });
      return false;
    case "tf:explainSelection":
      selection.explain();
      sendResponse({ ok: true });
      return false;
    default:
      return false;
  }
});

// ---------- 初期化 ----------
let modeSeg = null;
let layoutSeg = null;

function setupFileDrop() {
  const input = $("fileInput");
  const openPicker = () => { input.value = ""; input.click(); };
  $("openFileBtn").addEventListener("click", openPicker);
  $("pickFileBtn").addEventListener("click", openPicker);
  $("dropBox").addEventListener("click", openPicker);
  $("dropBox").addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openPicker(); } });
  input.addEventListener("change", () => { if (input.files?.[0]) openLocalFile(input.files[0]); });

  let dragDepth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  window.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    $("dropOverlay").hidden = false;
    $("dropBox").classList.add("dragover");
  });
  window.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
  });
  window.addEventListener("dragleave", (e) => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) {
      $("dropOverlay").hidden = true;
      $("dropBox").classList.remove("dragover");
    }
  });
  window.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    $("dropOverlay").hidden = true;
    $("dropBox").classList.remove("dragover");
    const file = e.dataTransfer?.files?.[0];
    if (file) openLocalFile(file);
  });
}

async function init() {
  await loadSettings();
  state.mode = settings.displayMode || "replace";

  fillSelect($("langSelect"), LANG_PRESETS, settings.targetLang);
  fillSelect($("modelSelect"), MODELS, settings.model, (m) => m.label);
  $("langSelect").addEventListener("change", (e) => saveSetting({ targetLang: e.target.value }));
  $("modelSelect").addEventListener("change", (e) => saveSetting({ model: e.target.value }));
  $("openOptionsBtn").addEventListener("click", () => chrome.runtime.openOptionsPage());

  layoutSeg = segmented($("layoutSeg"), (layout) => {
    state.layout = layout;
    layoutSeg.set(layout);
    $("splitView").classList.toggle("text-only", layout === "text");
    if (layout === "split") rerenderVisiblePages();
  });
  layoutSeg.set("split");

  modeSeg = segmented($("modeSeg"), async (mode) => {
    await saveSetting({ displayMode: mode });
    if (pageController.hasChanges() && state.mode !== mode) {
      translatePages({ mode });
    } else {
      state.mode = mode;
      modeSeg.set(mode);
    }
  });
  modeSeg.set(state.mode);

  $("translateAll").addEventListener("click", () => translatePages());
  $("cancelBtn").addEventListener("click", () => cancelTranslation());
  $("restoreBtn").addEventListener("click", () => restoreTranslation());
  $("retryBtn").addEventListener("click", () => { if (state.sourceUrl) openPdfFromUrl(state.sourceUrl, { autoTranslate: false }); });

  $("prevPage").addEventListener("click", () => setActivePage(state.currentPage - 1, { scrollLeft: true, scrollRight: true }));
  $("nextPage").addEventListener("click", () => setActivePage(state.currentPage + 1, { scrollLeft: true, scrollRight: true }));
  $("pageInput").addEventListener("change", () => {
    const val = parseInt($("pageInput").value, 10);
    if (Number.isInteger(val)) setActivePage(val, { scrollLeft: true, scrollRight: true });
    else $("pageInput").value = String(state.currentPage);
  });
  $("syncBtn").addEventListener("click", () => {
    state.sync = !state.sync;
    $("syncBtn").classList.toggle("on", state.sync);
    $("syncBtn").setAttribute("aria-pressed", String(state.sync));
  });

  $("zoomIn").addEventListener("click", () => stepZoom(1));
  $("zoomOut").addEventListener("click", () => stepZoom(-1));
  $("zoomFit").addEventListener("click", () => {
    state.zoomMode = "fit";
    updateZoomLabel();
    rerenderVisiblePages();
  });

  window.addEventListener("resize", () => {
    if (state.zoomMode !== "fit") return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(rerenderVisiblePages, 160);
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes.settings || !settings) return;
    settings.explanationEnabled = changes.settings.newValue?.explanationEnabled !== false;
    selection.refreshToolbar();
  });

  setupDividerDrag();
  setupFileDrop();

  const parsed = PdfLocation.parseReaderUrl(location.href, chrome.runtime.getURL(PdfLocation.READER_PATH));
  if (parsed?.src) {
    await openPdfFromUrl(parsed.src, { mode: parsed.mode || state.mode, autoTranslate: parsed.auto });
  } else {
    showEmpty();
    renderStatus();
  }
}

init().catch((e) => {
  showEmpty({ heading: "初期化に失敗しました", error: errorMessage(e) });
});
