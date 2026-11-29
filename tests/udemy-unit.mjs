// Udemy 字幕の URL 判定・WebVTT 解析・拡張側の検証境界（Chromium 不要）。
import assert from "node:assert/strict";
import "../shared/video-sites.js";
import { parseVtt } from "../shared/vtt.js";
import { normalizeSubtitles, subtitleSenderAllowed, subtitleVideoUrlAllowed, buildSubtitleMessage } from "../shared/subtitles.js";
import { loadUdemyCaptions } from "../shared/udemy.js";

const check = (name) => console.log(`✓ ${name}`);
const Sites = globalThis.TFVideoSites;
const LECTURE = "6040512";
const URL = `https://www.udemy.com/course/learn-website-hacking/learn/lecture/${LECTURE}`;

// ---------- WebVTT ----------
const vtt = [
  "﻿WEBVTT - Udemy",
  "",
  "NOTE generated captions",
  "",
  "STYLE",
  "::cue { color: yellow }",
  "",
  "00:00.620 --> 00:03.570",
  "Now let's translate this",
  "into our example.",
  "",
  "cue-2",
  "00:03.590 --> 00:07.760 align:start position:10%",
  "<v Zaid>Tea &amp; toast</v> &lt;b&gt; it&#39;s <i>ready</i>&#x21;",
  "   ",
  "01:00:01.000 --> 01:00:04.250",
  "Hour-long lecture.",
  "",
  "00:10.000 --> 00:09.000",
  "Reversed time is ignored.",
  "",
  "00:12.000 --> 00:13.000",
  "<c.yellow></c>",
  "",
].join("\r\n");
assert.deepEqual(parseVtt(vtt), [
  { start: 0.62, end: 3.57, text: "Now let's translate this into our example." },
  { start: 3.59, end: 7.76, text: "Tea & toast <b> it's ready!" },
  { start: 3601, end: 3604.25, text: "Hour-long lecture." },
]);
assert.deepEqual(parseVtt("WEBVTT\n\n00:05.000 --> 00:06.000\nLater\n\n00:01.000 --> 00:02.000\nEarlier\n").map((c) => c.text), ["Earlier", "Later"]);
assert.deepEqual(parseVtt("WEBVTT\n"), []);
for (const invalid of [null, "", "<html>login</html>", "WEBVTTX\n\n00:00.000 --> 00:01.000\nx", "00:00.000 --> 00:01.000\nNo header"]) {
  assert.throws(() => parseVtt(invalid));
}
for (const time of ["0:01.000", "00:60.000", "00:01,000", "00:01.0000", "aa:01.000"]) {
  assert.deepEqual(parseVtt(`WEBVTT\n\n${time} --> 00:09.000\nbad`), []);
}
check("WebVTT parsing supports Udemy's short and hour timestamps, cue IDs/settings, CRLF/BOM and strips markup without decoding it into HTML");

// ---------- URL と送信元 ----------
assert.deepEqual(Sites.locate(URL), { site: "udemy", id: LECTURE });
assert.deepEqual(Sites.locate(`${URL}/?start=150#overview`), { site: "udemy", id: LECTURE });
assert.deepEqual(Sites.locate("https://www.udemy.com/course/learn-website-hacking/"), { site: "udemy", id: "" });
assert.deepEqual(Sites.locate("https://www.udemy.com/home/my-courses/learning/"), { site: "udemy", id: "" });
assert.deepEqual(Sites.locate("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), { site: "youtube", id: "dQw4w9WgXcQ" });
for (const url of [
  `https://acme.udemy.com/course/x/learn/lecture/${LECTURE}`,
  `https://www.udemy.com.evil.example/course/x/learn/lecture/${LECTURE}`,
  `https://evil-udemy.com/course/x/learn/lecture/${LECTURE}`,
  `http://www.udemy.com/course/x/learn/lecture/${LECTURE}`,
  "bad URL",
]) assert.equal(Sites.locate(url), null, url);
assert.equal(Sites.validId("udemy", LECTURE), true);
for (const [site, id] of [["udemy", "dQw4w9WgXcQ"], ["youtube", LECTURE], ["udemy", 6040512], ["__proto__", LECTURE], ["constructor", LECTURE], ["udemy", "1234567890123"]]) {
  assert.equal(Sites.validId(site, id), false, `${site}:${id}`);
}
check("only www.udemy.com lecture URLs are Udemy video pages; lookalike hosts, http, other subdomains and prototype keys are rejected");

const sender = { tab: { id: 4 }, frameId: 0, url: URL };
assert.equal(subtitleSenderAllowed(sender), true);
assert.equal(subtitleSenderAllowed({ ...sender, url: "https://www.udemy.com/home/my-courses/learning/" }), true);
for (const invalid of [
  { ...sender, frameId: 1 },
  { ...sender, tab: null },
  { ...sender, url: `https://www.udemy.com.evil.example/course/x/learn/lecture/${LECTURE}` },
  { ...sender, url: `https://evil-udemy.com/course/x/learn/lecture/${LECTURE}` },
  { ...sender, url: `http://www.udemy.com/course/x/learn/lecture/${LECTURE}` },
]) assert.equal(subtitleSenderAllowed(invalid), false);
assert.equal(subtitleVideoUrlAllowed(URL, LECTURE, "udemy"), true);
assert.equal(subtitleVideoUrlAllowed(URL, LECTURE), false); // site 省略は YouTube
assert.equal(subtitleVideoUrlAllowed(URL.replace(LECTURE, "6040513"), LECTURE, "udemy"), false);
assert.equal(subtitleVideoUrlAllowed("https://www.youtube.com/watch?v=dQw4w9WgXcQ", "dQw4w9WgXcQ", "udemy"), false);
check("subtitle senders may be Udemy top frames, and the current tab must still show the same lecture on the same site");

// ---------- 翻訳リクエスト ----------
const request = { site: "udemy", videoId: LECTURE, sourceLang: "en-US", cues: [{ id: 0, start: 0.62, end: 3.57, text: "Now let's translate this." }], context: { title: "Website Hacking — How To Hack a Website ?" } };
const input = normalizeSubtitles(request);
assert.equal(input.site, "udemy");
assert.equal(input.videoId, LECTURE);
const body = JSON.parse(buildSubtitleMessage(input));
assert.equal(body.platform, "Udemy");
assert.equal(body.video_id, LECTURE);
// YouTube は既存の字幕キャッシュを使い続けられるよう、導入前と同じメッセージのまま。
const youtubeBody = JSON.parse(buildSubtitleMessage(normalizeSubtitles({ ...request, site: undefined, videoId: "dQw4w9WgXcQ" })));
assert.equal(Object.hasOwn(youtubeBody, "platform"), false);
assert.deepEqual(Object.keys(youtubeBody), ["task", "video_id", "title", "source_language", "target_language", "context_before", "cues", "context_after"]);
assert.notEqual(buildSubtitleMessage(input), buildSubtitleMessage(normalizeSubtitles({ ...request, site: "youtube", videoId: "60405120000" })));
for (const invalid of [{ site: "udemy", videoId: "dQw4w9WgXcQ" }, { site: "youtube", videoId: LECTURE }, { site: "vimeo" }, { site: "__proto__" }, { site: ["udemy"] }]) {
  assert.throws(() => normalizeSubtitles({ ...request, ...invalid }));
}
check("translation requests carry the site, validate the ID format for that site and keep Udemy/YouTube prompts and caches distinct");

// ---------- 拡張側の境界 ----------
const vttBody = "WEBVTT\n\n00:00.620 --> 00:03.570\nNow let's translate this.\n\n00:03.590 --> 00:07.760\nSo in our example.\n";
let tabUrl = URL;
let injected = 0;
let injection = { ok: true, lectureId: LECTURE, title: "Website Hacking — How To Hack a Website ?", sourceLang: "en_US", sourceLabel: "英語 [自動]", vtt: vttBody };
globalThis.chrome = {
  tabs: { get: async () => ({ url: tabUrl }) },
  scripting: { executeScript: async (options) => { injected++; assert.equal(options.world, undefined); assert.deepEqual(options.target.frameIds, [0]); return [{ result: injection }]; } },
};
let result = await loadUdemyCaptions(sender, LECTURE);
assert.equal(result.ok, true);
assert.equal(result.videoId, LECTURE);
assert.equal(result.sourceLang, "en-US");
assert.equal(result.sourceLabel, "Udemyの字幕（英語 [自動]）");
assert.deepEqual(result.cues, [{ start: 0.62, end: 3.57, text: "Now let's translate this." }, { start: 3.59, end: 7.76, text: "So in our example." }]);
for (const invalid of [
  [{ ...sender, frameId: 1 }, LECTURE],
  [{ ...sender, url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }, LECTURE],
  [{ ...sender, url: `https://www.udemy.com.evil.example/course/x/learn/lecture/${LECTURE}` }, LECTURE],
  [sender, "dQw4w9WgXcQ"],
  [sender, "6040513"],
]) assert.equal((await loadUdemyCaptions(...invalid)).ok, false);
assert.equal(injected, 1);
tabUrl = URL.replace(LECTURE, "6040513");
result = await loadUdemyCaptions({ ...sender, url: tabUrl }, LECTURE);
assert.equal(result.ok, false);
assert.match(result.error, /切り替わりました/);
assert.equal(injected, 1);
tabUrl = URL;
for (const bad of [
  { ...injection, lectureId: "6040513" },
  { ...injection, vtt: "<html>Sign in</html>" },
  { ...injection, vtt: "WEBVTT\n" },
  { ...injection, vtt: `WEBVTT\n\n00:00.000 --> 00:01.000\n${"x".repeat(2001)}\n` },
  { ...injection, vtt: 42 },
  { ok: false, error: "動画の講義ではありません。" },
]) {
  injection = bad;
  assert.equal((await loadUdemyCaptions(sender, LECTURE)).ok, false);
}
injection = { ok: false, error: "x".repeat(900) };
assert.equal((await loadUdemyCaptions(sender, LECTURE)).error.length, 500);
injection = { ok: true, lectureId: LECTURE, sourceLang: "en_US\" onload=\"x", sourceLabel: 7, vtt: vttBody };
result = await loadUdemyCaptions(sender, LECTURE);
assert.equal(result.sourceLang, "auto");
assert.equal(result.sourceLabel, "Udemyの字幕");
check("the extension boundary rejects foreign senders, subframes, stale lectures and malformed page results, and parses VTT itself");
delete globalThis.chrome;
