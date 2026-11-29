// Udemy の講義 API・字幕ファイル取得を実際の Chromium の fetch で確認する。ネットワークは固定応答に置き換える。
import assert from "node:assert/strict";
import { loadChromium } from "./harness.mjs";
import { extractUdemyCaptions } from "../shared/udemy.js";

const COURSE = 984734;
const LECTURE = "6040512";
const SLUG = "learn-website-hacking";
const url = `https://www.udemy.com/course/${SLUG}/learn/lecture/${LECTURE}`;
const vttUrl = (locale) => `https://vtt-c.udemycdn.com/7179152/${locale}/2022-07-27_15-41-12-aa62910c.vtt?Expires=1&Signature=s&Key-Pair-Id=k`;
const caption = (locale, source = "auto", extra = {}) => ({ _class: "caption", id: locale.length, locale_id: locale, source, status: 1, url: vttUrl(locale),
  video_label: `${locale} [${source === "auto" ? "自動" : "手動"}]`, asset_id: 7179152, ...extra });
const chromium = await loadChromium();
const browser = await chromium.launch({ headless: true, ...(process.env.PW_EXECUTABLE_PATH ? { executablePath: process.env.PW_EXECUTABLE_PATH } : {}) });
const context = await browser.newContext();
const page = await context.newPage();
const check = (name) => console.log(`✓ ${name}`);
let course;
let lecture;
let lectureStatus;
let vttStatus;
let vttDelay;
const requests = [];
let foreign = 0;
function reset() {
  course = { _class: "course", id: COURSE, title: "Website Hacking", locale: { _class: "locale", locale: "en_US" } };
  lecture = { _class: "lecture", id: Number(LECTURE), title: "How To Hack a Website ?", asset: { _class: "asset", id: 7179152, asset_type: "Video",
    captions: [caption("ja_JP"), caption("de_DE"), caption("en_US"), caption("fr_FR", "manual")] } };
  lectureStatus = 200; vttStatus = 200; vttDelay = 0;
  requests.length = 0;
}
try {
  await context.route("https://example.com/**", async (route) => { foreign++; await route.abort(); });
  await context.route("https://vtt-c.udemycdn.com/**", async (route) => {
    const request = new URL(route.request().url());
    requests.push({ kind: "vtt", path: request.pathname, cookie: route.request().headers().cookie || "" });
    if (vttDelay) await new Promise((resolve) => setTimeout(resolve, vttDelay));
    await route.fulfill({ status: vttStatus, headers: { "access-control-allow-origin": "*" }, contentType: "text/vtt", body: `WEBVTT\n\n00:00.620 --> 00:03.570\n${request.pathname.split("/")[2]} caption\n` });
  });
  await context.route("https://www.udemy.com/**", async (route) => {
    const request = new URL(route.request().url());
    if (request.pathname === `/api-2.0/courses/${SLUG}/`) {
      requests.push({ kind: "course", fields: request.searchParams.get("fields[course]") });
      return route.fulfill({ contentType: "application/json", body: JSON.stringify(course) });
    }
    if (request.pathname === `/api-2.0/users/me/subscribed-courses/${COURSE}/lectures/${LECTURE}/`) {
      requests.push({ kind: "lecture", asset: request.searchParams.get("fields[asset]"), cookie: route.request().headers().cookie || "" });
      return route.fulfill({ status: lectureStatus, contentType: "application/json", body: JSON.stringify(lectureStatus === 200 ? lecture : { detail: "Forbidden" }) });
    }
    return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Udemy lecture</title><div data-purpose=\"shaka-video-player\"><video></video></div>" });
  });
  await context.addCookies([{ name: "ud_session", value: "logged-in", domain: "www.udemy.com", path: "/", secure: true, httpOnly: true }]);
  const extract = async () => { await page.goto(url); return page.evaluate(extractUdemyCaptions, LECTURE); };

  reset();
  let result = await extract();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.lectureId, LECTURE);
  assert.equal(result.title, "Website Hacking — How To Hack a Website ?");
  assert.equal(result.sourceLang, "en_US");
  assert.equal(result.sourceLabel, "en_US [自動]");
  assert.match(result.vtt, /en_US caption/);
  assert.deepEqual(requests.map((r) => r.kind), ["course", "lecture", "vtt"]);
  assert.equal(requests[0].fields, "id,title,locale");
  assert.equal(requests[1].asset, "asset_type,captions");
  assert.match(requests[1].cookie, /ud_session=logged-in/);
  assert.equal(requests[2].cookie, "");
  check("the course and lecture APIs use the page's own login cookies; the signed VTT file is fetched without cookies");
  check("captions in the course's spoken language are preferred over machine-translated tracks and manual tracks in other languages");

  reset();
  course.locale.locale = "ja_JP";
  lecture.asset.captions = [caption("en_US", "manual"), caption("ja_JP", "auto"), caption("ja_JP", "manual", { url: vttUrl("ja_JP").replace("aa62910c", "manualja") })];
  result = await extract();
  assert.equal(result.ok, true);
  assert.equal(requests.at(-1).path, "/7179152/ja_JP/2022-07-27_15-41-12-manualja.vtt");
  reset();
  course.locale = null;
  lecture.asset.captions = [caption("de_DE"), caption("en_US"), caption("ko_KR", "manual")];
  result = await extract();
  assert.equal(result.sourceLang, "ko_KR");
  reset();
  lecture.asset.captions = [caption("en_US", "auto", { status: 0 }), caption("de_DE")];
  result = await extract();
  assert.equal(result.sourceLang, "de_DE");
  check("a manual track in the spoken language wins; without a course language, manual tracks win; unfinished tracks are ignored");

  reset();
  lecture.asset = { _class: "asset", asset_type: "Article", captions: [] };
  result = await extract();
  assert.equal(result.ok, false);
  assert.match(result.error, /動画の講義ではありません/);
  reset();
  lecture.asset.captions = [];
  result = await extract();
  assert.equal(result.ok, false);
  assert.match(result.error, /字幕がありません/);
  reset();
  lectureStatus = 403;
  result = await extract();
  assert.equal(result.ok, false);
  assert.match(result.error, /受講中の講座/);
  reset();
  vttStatus = 403;
  result = await extract();
  assert.equal(result.ok, false);
  assert.match(result.error, /再読み込み/);
  check("article lectures, lectures without captions, unenrolled courses and expired caption URLs fail with actionable messages");

  reset();
  lecture.asset.captions = [caption("en_US", "manual", { url: "https://example.com/7179152/en_US/x.vtt" }), caption("ja_JP", "auto", { url: "http://vtt-c.udemycdn.com/7179152/ja_JP/x.vtt" }),
    caption("de_DE", "auto", { url: "https://vtt-c.udemycdn.com/7179152/de_DE/x.html" })];
  result = await extract();
  assert.equal(result.ok, false);
  assert.equal(foreign, 0);
  assert.equal(requests.some((r) => r.kind === "vtt"), false);
  check("page-supplied caption URLs outside the Udemy caption CDN never cause a request");

  reset();
  vttDelay = 150;
  await page.goto(url);
  const pending = page.evaluate(extractUdemyCaptions, LECTURE);
  await page.waitForTimeout(60);
  await page.evaluate(() => history.pushState({}, "", location.pathname.replace(/\d+$/, "6040513")));
  result = await pending;
  assert.equal(result.ok, false);
  assert.match(result.error, /切り替わりました/);
  reset();
  await page.goto(url);
  result = await page.evaluate(extractUdemyCaptions, "6040513");
  assert.equal(result.ok, false);
  assert.equal(requests.length, 0);
  check("a lecture change during extraction, or a request for a different lecture, cannot return another lecture's captions");
} finally {
  await browser.close();
}
