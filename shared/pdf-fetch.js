// PDF バイナリの取得と検証。拡張ページ・ユニットテストの両方から利用する。
import "./pdf-location.js";

export const PDF_MAX_BYTES = 50 * 1024 * 1024;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"
const MAGIC_SCAN_LIMIT = 1024;
const FILE_ACCESS_ERROR = "ローカル PDF を読み込めませんでした。Chrome の拡張機能設定で「ファイルの URL へのアクセスを許可する」をオンにするか、下のエリアへ PDF ファイルをドロップしてください。";

// PDF 仕様上、ファイル先頭 1024 バイト以内に "%PDF-" ヘッダが存在する。
export function hasPdfMagic(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < PDF_MAGIC.length) return false;
  const limit = Math.min(bytes.byteLength - PDF_MAGIC.length, MAGIC_SCAN_LIMIT);
  for (let i = 0; i <= limit; i++) {
    let ok = true;
    for (let j = 0; j < PDF_MAGIC.length; j++) {
      if (bytes[i + j] !== PDF_MAGIC[j]) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

async function readStreamWithLimit(response, maxBytes, signal) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`PDF が大きすぎます（${Math.round(maxBytes / (1024 * 1024))} MB まで）。`);
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error(`PDF が大きすぎます（${Math.round(maxBytes / (1024 * 1024))} MB まで）。`);
    return buf;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw new Error("cancelled");
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`PDF が大きすぎます（${Math.round(maxBytes / (1024 * 1024))} MB まで）。`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}

export async function fetchPdfBytes(rawUrl, { signal, fetchImpl = globalThis.fetch, maxBytes = PDF_MAX_BYTES, timeoutMs = 30000 } = {}) {
  const { validateSourceUrl, displayTitleFromUrl } = globalThis.TFPdfLocation;
  const url = validateSourceUrl(rawUrl);
  if (!url) throw new Error("対応していない PDF の URL です（http / https / file のみ対応）。");

  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  if (signal?.aborted) ctrl.abort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  let timedOut = false;
  const timer = timeoutMs ? setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs) : null;

  try {
    if (ctrl.signal.aborted) throw new Error("cancelled");
    const fetchUrl = new URL(url.href);
    fetchUrl.hash = "";
    let response;
    try {
      const opts = url.protocol === "file:"
        ? { signal: ctrl.signal }
        : { credentials: "include", cache: "no-store", signal: ctrl.signal };
      response = await fetchImpl(fetchUrl.href, opts);
    } catch (error) {
      if (ctrl.signal.aborted) throw error;
      if (url.protocol === "file:") throw new Error(FILE_ACCESS_ERROR);
      throw new Error("PDF を取得できませんでした。ネットワーク接続やページの閲覧権限を確認してください。");
    }

    if (url.protocol !== "file:") {
      if ([401, 403].includes(response.status)) {
        throw new Error("PDF を取得できません。サイトへのログイン状態や閲覧権限を確認してください。");
      }
      if (response.status === 404) {
        throw new Error("PDF が見つかりませんでした（HTTP 404）。");
      }
      if (!response.ok) {
        throw new Error(`PDF の取得に失敗しました（HTTP ${response.status}）。時間をおいて再試行してください。`);
      }
    }

    const bytes = await readStreamWithLimit(response, maxBytes, ctrl.signal);
    if (!hasPdfMagic(bytes)) {
      const ctype = String(response.headers?.get?.("content-type") || "");
      if (/text\/html/i.test(ctype)) {
        throw new Error("PDF の代わりに Web ページ（ログイン画面など）が返されました。元のページでログインしてからもう一度お試しください。");
      }
      throw new Error("有効な PDF データではありませんでした。");
    }
    return {
      bytes,
      url: url.href,
      filename: displayTitleFromUrl(url.href),
    };
  } catch (error) {
    if (timedOut) throw new Error("PDF の読み込みがタイムアウトしました。もう一度お試しください。");
    if (signal?.aborted) throw new Error("cancelled");
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
