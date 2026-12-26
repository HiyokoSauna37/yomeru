// PDF タブの検出と、専用の見開き PDF リーダー起動・重複タブ制御。
import "../shared/pdf-location.js";

function readerBaseUrl() {
  return chrome.runtime.getURL(globalThis.TFPdfLocation.READER_PATH);
}

export function isExtensionSender(sender) {
  const origin = chrome.runtime.getURL("");
  return !!sender?.url && sender.url.startsWith(origin);
}

export async function detectPdfTab(tabOrId, { ensureContent } = {}) {
  const { looksLikePdfUrl, parseReaderUrl, validateSourceUrl } = globalThis.TFPdfLocation;
  let tab = typeof tabOrId === "number" ? await chrome.tabs.get(tabOrId).catch(() => null) : tabOrId;
  if (!tab || !tab.id || !tab.url) return { ok: true, isPdf: false, isReader: false, url: "" };

  const base = readerBaseUrl();
  if (parseReaderUrl(tab.url, base)) {
    return { ok: true, isPdf: false, isReader: true, url: tab.url };
  }
  if (looksLikePdfUrl(tab.url)) {
    return { ok: true, isPdf: true, isReader: false, url: tab.url };
  }
  const valid = validateSourceUrl(tab.url);
  if (valid && /^https?:$/.test(valid.protocol) && ensureContent) {
    try {
      if (await ensureContent(tab.id)) {
        const st = await chrome.tabs.sendMessage(tab.id, { type: "tf:state" });
        if (st?.isPdf) return { ok: true, isPdf: true, isReader: false, url: tab.url };
      }
    } catch { /* 非対応タブや PDF ビューア固有の制約は無視 */ }
  }
  return { ok: true, isPdf: false, isReader: false, url: tab.url };
}

export async function openPdfReader(msg = {}, sender = null) {
  const { validateSourceUrl, normalizeKey, readerUrlFor, parseReaderUrl } = globalThis.TFPdfLocation;
  const fromExt = sender ? isExtensionSender(sender) : true;
  const rawUrl = typeof msg.url === "string" ? msg.url.trim() : "";

  if (!rawUrl) {
    if (!fromExt) return { ok: false, error: "forbidden" };
  } else {
    const valid = validateSourceUrl(rawUrl);
    if (!valid) return { ok: false, error: "対応していない PDF の URL です。" };
    if (!fromExt) {
      // content script からは、そのタブ自身が表示中の URL しか開かせない。
      const tabUrl = sender?.tab?.url || "";
      if (sender?.frameId !== 0 || !sender?.tab?.id || normalizeKey(tabUrl) !== normalizeKey(rawUrl)) {
        return { ok: false, error: "forbidden" };
      }
    }
  }

  const base = readerBaseUrl();
  const mode = msg.mode === "replace" || msg.mode === "bilingual" ? msg.mode : undefined;
  const auto = !!msg.auto;

  // 同じ PDF をすでに開いているリーダータブがあれば再利用する
  if (rawUrl) {
    const targetKey = normalizeKey(rawUrl);
    const tabs = await chrome.tabs.query({});
    const existing = tabs.find((t) => {
      const parsed = t.url ? parseReaderUrl(t.url, base) : null;
      return parsed?.key && parsed.key === targetKey;
    });
    if (existing?.id != null) {
      await chrome.tabs.update(existing.id, { active: true });
      if (existing.windowId != null) await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
      if (auto) {
        chrome.tabs.sendMessage(existing.id, { type: "tf:translate", ...(mode ? { mode } : {}) }).catch(() => {});
      }
      return { ok: true, tabId: existing.id, reused: true };
    }
  }

  let opener = msg.openerTab || sender?.tab || null;
  if (!opener && Number.isInteger(msg.tabId)) {
    opener = await chrome.tabs.get(msg.tabId).catch(() => null);
  }
  const createOpts = {
    url: readerUrlFor(base, rawUrl, { mode, auto }),
  };
  if (opener && Number.isInteger(opener.index)) createOpts.index = opener.index + 1;
  if (opener && Number.isInteger(opener.windowId)) createOpts.windowId = opener.windowId;

  const created = await chrome.tabs.create(createOpts);
  return { ok: true, tabId: created.id, reused: false };
}
