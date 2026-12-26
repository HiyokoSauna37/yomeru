// PDF の URL 判定と専用リーダー URL の組み立て。classic content script・service worker・popup・reader で共有する。
(() => {
  if (globalThis.TFPdfLocation) return;

  const MAX_URL_LENGTH = 8192;
  const READER_PATH = "pdf/reader.html";

  function parseUrl(value) {
    if (typeof value !== "string" || !value || value.length > MAX_URL_LENGTH) return null;
    try { return new URL(value); } catch { return null; }
  }

  // http / https / file のみ許可（認証情報付きは拒否）。
  function validateSourceUrl(value) {
    const url = parseUrl(value);
    if (!url) return null;
    if (!/^(?:https?|file):$/.test(url.protocol)) return null;
    if (url.username || url.password) return null;
    return url;
  }

  function looksLikePdfUrl(value) {
    const url = validateSourceUrl(value);
    if (!url) return false;
    const path = url.pathname || "";
    if (/\.pdf$/i.test(path)) return true;
    if (url.protocol === "file:") return false;
    const host = url.hostname.toLowerCase();
    // arXiv (/pdf/2611.34147 など拡張子なし) や OpenReview (/pdf?id=...)
    if ((host === "arxiv.org" || host === "export.arxiv.org") && /^\/pdf\/[^/]+/i.test(path)) return true;
    if (host === "openreview.net" && /^\/pdf\/?$/i.test(path) && url.searchParams.has("id")) return true;
    return false;
  }

  // content script から見たタブ DOM がブラウザ内蔵 PDF ビューアかどうか。
  function isPdfDocument(doc = globalThis.document) {
    if (!doc) return false;
    if (String(doc.contentType || "").toLowerCase() === "application/pdf") return true;
    const body = doc.body;
    if (!body || body.children.length !== 1) return false;
    const only = body.firstElementChild;
    return !!only && only.tagName === "EMBED" && String(only.getAttribute("type") || "").toLowerCase() === "application/pdf";
  }

  // URL フラグメント（#page=3 や #view=FitH&page=3）から初期ページ番号を読む。
  function initialPageFromUrl(value) {
    const url = parseUrl(value);
    if (!url || !url.hash) return 1;
    const match = url.hash.slice(1).match(/(?:^|&)page=(\d{1,5})(?:&|$)/i);
    if (!match) return 1;
    const page = Number(match[1]);
    return Number.isInteger(page) && page >= 1 ? page : 1;
  }

  function normalizeKey(value) {
    const url = validateSourceUrl(value);
    if (!url) return null;
    const copy = new URL(url.href);
    copy.hash = "";
    return copy.href;
  }

  function displayTitleFromUrl(value) {
    const url = validateSourceUrl(value);
    if (!url) return "PDF";
    const segments = url.pathname.split("/").filter(Boolean);
    const last = segments.length ? segments[segments.length - 1] : "";
    let decoded = last;
    try { decoded = decodeURIComponent(last); } catch { /* 不正なエスケープはそのまま */ }
    if (!decoded) return url.hostname || "PDF";
    if ((url.hostname === "arxiv.org" || url.hostname === "export.arxiv.org") && !/\.pdf$/i.test(decoded)) {
      return `arXiv:${decoded}`;
    }
    return decoded;
  }

  function readerUrlFor(readerBaseUrl, sourceUrl, { mode, auto } = {}) {
    const out = new URL(readerBaseUrl);
    if (sourceUrl) {
      const valid = validateSourceUrl(sourceUrl);
      if (valid) out.searchParams.set("src", valid.href);
    }
    if (mode === "replace" || mode === "bilingual") out.searchParams.set("mode", mode);
    if (auto) out.searchParams.set("auto", "1");
    return out.href;
  }

  function parseReaderUrl(value, readerBaseUrl) {
    const url = parseUrl(value);
    const base = parseUrl(readerBaseUrl);
    if (!url || !base) return null;
    if (url.origin !== base.origin || url.pathname !== base.pathname) return null;
    const rawSrc = url.searchParams.get("src") || "";
    const src = rawSrc ? validateSourceUrl(rawSrc)?.href || null : null;
    const mode = url.searchParams.get("mode");
    return {
      src,
      key: src ? normalizeKey(src) : null,
      mode: mode === "replace" || mode === "bilingual" ? mode : null,
      auto: url.searchParams.get("auto") === "1",
    };
  }

  globalThis.TFPdfLocation = {
    READER_PATH,
    validateSourceUrl,
    looksLikePdfUrl,
    isPdfDocument,
    initialPageFromUrl,
    normalizeKey,
    displayTitleFromUrl,
    readerUrlFor,
    parseReaderUrl,
  };
})();
