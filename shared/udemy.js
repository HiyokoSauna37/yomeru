// Udemy の講義ページ自身が使う API と字幕ファイル（WebVTT）を、同じログイン状態で取得する。
// API キーや拡張の設定はページに渡さない。ページから返る値は未信頼として再検証する。
import "./video-sites.js";
import { parseVtt } from "./vtt.js";

const Sites = globalThis.TFVideoSites;
const MAX_CUES = 20000;
const MAX_TEXT = 800000;
const NAVIGATED = "講義が切り替わりました。もう一度開始してください。";

// "en_US" → "en-US"。字幕表示の lang 属性と翻訳の参考情報に使う。
function languageTag(value) {
  return typeof value === "string" && /^[a-z]{2,3}(?:[_-][A-Za-z0-9]{2,8}){0,2}$/.test(value) ? value.replace(/_/g, "-") : "auto";
}

export async function loadUdemyCaptions(sender, expectedLectureId) {
  let senderOrigin = "";
  try { senderOrigin = new URL(sender?.url).origin; } catch { /* 不正な送信元 */ }
  if (!sender?.tab?.id || sender.frameId !== 0 || !Sites.validId("udemy", expectedLectureId) || senderOrigin !== Sites.SITES.udemy.origin) {
    return { ok: false, error: "Udemy の講義ページで字幕を開始してください。" };
  }
  try {
    const tabId = sender.tab.id;
    const current = async () => Sites.videoUrlAllowed((await chrome.tabs.get(tabId)).url, "udemy", expectedLectureId);
    if (!await current()) return { ok: false, error: NAVIGATED };
    // 既定の ISOLATED world で実行する。ページ側が fetch などを差し替えても影響を受けない。
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] }, func: extractUdemyCaptions, args: [expectedLectureId],
    });
    if (!await current()) return { ok: false, error: NAVIGATED };
    const result = injection?.result;
    if (!result?.ok) return { ok: false, error: typeof result?.error === "string" ? result.error.slice(0, 500) : "字幕を取得できませんでした。もう一度お試しください。" };
    if (result.lectureId !== expectedLectureId || typeof result.vtt !== "string") throw new Error("字幕データの形式が正しくありません。");
    const cues = parseVtt(result.vtt);
    if (!cues.length) throw new Error("字幕がありません。字幕付きの講義でお試しください。");
    if (cues.length > MAX_CUES) throw new Error("字幕が多すぎます。より短い講義でお試しください。");
    let total = 0;
    for (const cue of cues) {
      if (cue.end > 86400 || cue.text.length > 2000) throw new Error("字幕データの形式が正しくありません。");
      total += cue.text.length;
      if (total > MAX_TEXT) throw new Error("字幕が長すぎます。より短い講義でお試しください。");
    }
    const label = typeof result.sourceLabel === "string" && result.sourceLabel.trim() ? result.sourceLabel.trim().slice(0, 80) : "";
    return { ok: true, videoId: expectedLectureId, title: String(result.title || "").slice(0, 300), sourceLang: languageTag(result.sourceLang),
      sourceLabel: label ? `Udemyの字幕（${label}）` : "Udemyの字幕", cues };
  } catch (error) {
    return { ok: false, error: String(error?.message || error).slice(0, 500) };
  }
}

// chrome.scripting によって関数本体だけがコピーされるため、依存を内部にまとめる。
// 講義の場所と字幕ファイルの取得だけを行い、字幕の解析は拡張側（parseVtt）で行う。
export async function extractUdemyCaptions(expectedLectureId) {
  const MAX_BYTES = 3 * 1024 * 1024;
  const NAVIGATED = "講義が切り替わりました。もう一度開始してください。";
  const LECTURE = /^\/course\/([^/]+)\/learn\/lecture\/(\d{1,12})\/?$/;
  function courseSlug() {
    const url = new URL(location.href);
    const match = url.origin === "https://www.udemy.com" ? url.pathname.match(LECTURE) : null;
    if (!match || match[2] !== expectedLectureId) throw new Error(NAVIGATED);
    return match[1];
  }
  async function read(url, credentials) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const res = await fetch(url.href, { credentials, signal: ctrl.signal, redirect: "error" });
      if (res.status === 401 || res.status === 403) {
        throw new Error(credentials === "omit" ? "字幕ファイルの有効期限が切れました。ページを再読み込みしてから、もう一度開始してください。"
          : "字幕を取得できません。Udemy にログインし、受講中の講座で開始してください。");
      }
      if (!res.ok || Number(res.headers.get("content-length")) > MAX_BYTES || !res.body) throw new Error("字幕を取得できませんでした。少し待ってから、もう一度お試しください。");
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let size = 0, body = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > MAX_BYTES) { await reader.cancel(); throw new Error("字幕が長すぎます。より短い講義でお試しください。"); }
          body += decoder.decode(value, { stream: true });
        }
        return body + decoder.decode();
      } finally { reader.releaseLock(); }
    } catch (error) {
      if (error?.name === "AbortError") throw new Error("字幕の取得がタイムアウトしました。もう一度お試しください。");
      throw error;
    } finally { clearTimeout(timer); }
  }
  async function api(path) {
    try { return JSON.parse(await read(new URL(path, "https://www.udemy.com"), "same-origin")); }
    catch (error) { throw error instanceof SyntaxError ? new Error("Udemy の応答を読み取れませんでした。もう一度お試しください。") : error; }
  }
  function captionUrl(value) {
    try {
      const url = new URL(value);
      return url.origin === "https://vtt-c.udemycdn.com" && /\.vtt$/i.test(url.pathname) && !url.username && !url.password ? url : null;
    } catch { return null; }
  }
  try {
    const slug = courseSlug();
    // 講義ページのコース情報と同じ API。ID と元の言語（字幕の選択に使う）を得る。
    let path;
    try { path = encodeURIComponent(decodeURIComponent(slug)); } catch { throw new Error("講座の URL を読み取れませんでした。"); }
    const course = await api(`/api-2.0/courses/${path}/?fields[course]=id,title,locale`);
    if (!Number.isSafeInteger(course?.id) || course.id <= 0) throw new Error("講座の情報を読み取れませんでした。");
    courseSlug();
    const lecture = await api(`/api-2.0/users/me/subscribed-courses/${course.id}/lectures/${expectedLectureId}/?fields[lecture]=title,asset&fields[asset]=asset_type,captions`);
    courseSlug();
    if (lecture?.id != null && String(lecture.id) !== expectedLectureId) throw new Error(NAVIGATED);
    if (lecture?.asset?.asset_type !== "Video") throw new Error("動画の講義ではありません。動画の講義で開始してください。");
    const captions = (Array.isArray(lecture.asset.captions) ? lecture.asset.captions.slice(0, 200) : [])
      .filter((c) => c && typeof c.locale_id === "string" && (c.status == null || c.status === 1) && captionUrl(c.url));
    if (!captions.length) throw new Error("この講義には字幕がありません。字幕付きの講義でお試しください。");
    // 機械翻訳済みの他言語字幕ではなく、話者の言語（講座の言語）の字幕を優先する。次に手動作成、英語の順。
    const original = typeof course.locale?.locale === "string" ? course.locale.locale : "";
    const base = (value) => String(value || "").split(/[_-]/)[0].toLowerCase();
    const rank = (c) => (original && c.locale_id === original ? 8 : 0) + (original && base(c.locale_id) === base(original) ? 4 : 0)
      + (c.source !== "auto" ? 2 : 0) + (base(c.locale_id) === "en" ? 1 : 0);
    const caption = captions.reduce((best, c) => rank(c) > rank(best) ? c : best);
    // 署名付き URL の字幕ファイルには Cookie を付けない（ページと同じく CORS で取得する）。
    const vtt = await read(captionUrl(caption.url), "omit");
    courseSlug();
    const title = [course.title, lecture.title].filter((value) => typeof value === "string" && value.trim()).join(" — ");
    return { ok: true, lectureId: expectedLectureId, title: title.slice(0, 300), sourceLang: caption.locale_id.slice(0, 40),
      sourceLabel: typeof caption.video_label === "string" ? caption.video_label.slice(0, 80) : caption.locale_id.slice(0, 40), vtt };
  } catch (error) {
    return { ok: false, error: String(error?.message || error).slice(0, 500) };
  }
}
