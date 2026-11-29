// 実際の拡張/background/ISOLATED world の取得を通し、Udemy だけをローカル fixture に置換する。
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { launch, EXT } from "./harness.mjs";

const COURSE = 984734;
const SLUG = "learn-website-hacking";
const LECTURE = "6040512";
const NEXT = "6040513";
const lectureUrl = (id) => `https://www.udemy.com/course/${SLUG}/learn/lecture/${id}`;
const fixture = readFileSync(join(EXT, "tests/fixture/udemy.html"), "utf8");
const requests = [];
const udemy = [];
const cookies = {};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (text) => console.log(`✓ ${text}`);
const server = http.createServer((req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/messages") { res.writeHead(404); res.end(); return; }
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    const request = JSON.parse(body);
    const payload = JSON.parse(request.messages[0].content);
    requests.push({ request, payload });
    const cues = payload.cues.map(({ id }) => ({ id, text: `Natural subtitle ${id}.` }));
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: request.model, content: [{ type: "text", text: JSON.stringify({ cues }) }], stop_reason: "end_turn",
        usage: { input_tokens: 120, output_tokens: 60 } }));
    }, 20);
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const vtt = (prefix) => `WEBVTT\n\n${Array.from({ length: 24 }, (_, id) => {
  const start = id * 5;
  const time = (s) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}.000`;
  return `${time(start)} --> ${time(start + 2)}\n${prefix} ${id}.`;
}).join("\n\n")}\n`;
let h;
try {
  h = await launch({ prefix: "yomeru-udemy-", viewport: { width: 1200, height: 850 } });
  await h.ctx.route("https://vtt-c.udemycdn.com/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    udemy.push(`vtt:${path.split("/")[2]}`);
    cookies.vtt = route.request().headers().cookie || "";
    return route.fulfill({ headers: { "access-control-allow-origin": "*" }, contentType: "text/vtt", body: vtt(path.includes("next") ? "Next lecture caption" : "Original caption") });
  });
  await h.ctx.route("https://www.udemy.com/**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === `/api-2.0/courses/${SLUG}/`) {
      udemy.push("course");
      return route.fulfill({ contentType: "application/json", body: JSON.stringify({ _class: "course", id: COURSE, title: "Website Hacking", locale: { locale: "en_US" } }) });
    }
    const lecture = url.pathname.match(new RegExp(`^/api-2\\.0/users/me/subscribed-courses/${COURSE}/lectures/(\\d+)/$`))?.[1];
    if (lecture) {
      udemy.push(`lecture:${lecture}`);
      cookies.lecture = route.request().headers().cookie || "";
      const file = lecture === NEXT ? "next" : "first";
      return route.fulfill({ contentType: "application/json", body: JSON.stringify({ _class: "lecture", id: Number(lecture), title: lecture === NEXT ? "Next Lecture" : "How To Hack a Website ?",
        asset: { asset_type: "Video", captions: [
          { locale_id: "ja_JP", source: "auto", status: 1, video_label: "日本語 [自動]", url: `https://vtt-c.udemycdn.com/7179152/ja_JP/${file}.vtt?Expires=1&Signature=s` },
          { locale_id: "en_US", source: "auto", status: 1, video_label: "英語 [自動]", url: `https://vtt-c.udemycdn.com/7179152/en_US/${file}.vtt?Expires=1&Signature=s` },
        ] } }) });
    }
    if (url.pathname.startsWith("/course/")) return route.fulfill({ contentType: "text/html; charset=utf-8", body: fixture });
    return route.fulfill({ status: 404, body: "" });
  });
  await h.ctx.addCookies([
    { name: "ud_session", value: "logged-in", domain: "www.udemy.com", path: "/", secure: true, httpOnly: true },
    { name: "cdn_cookie", value: "never-sent", domain: ".udemycdn.com", path: "/", secure: true },
  ]);
  await h.ctx.route("https://example.test/**", (route) => route.fulfill({ contentType: "text/html", body: fixture }));
  await h.setSettings({ schema: 3, apiKey: "test-key", apiBase: `http://127.0.0.1:${port}`, model: "claude-sonnet-5-5", effort: "low",
    targetLang: "日本語", displayMode: "replace", cacheEnabled: true, skipNav: true, autoHosts: [] });
  const { page, tabId } = await h.open(lectureUrl(LECTURE));
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForFunction(() => document.querySelector("video").readyState >= 1);
  const state = () => h.msg(tabId, { type: "tf:subtitleState" });
  async function waitState(test, description) {
    for (let i = 0; i < 100; i++) { const value = await state(); if (test(value)) return value; await wait(100); }
    throw new Error(`${description}: ${JSON.stringify(await state())}`);
  }
  async function setTime(time) {
    await page.evaluate((value) => { document.querySelector("video").currentTime = value; }, time);
    await page.waitForFunction((value) => Math.abs(document.querySelector("video").currentTime - value) < 0.1, time);
  }
  const waitLine = (id) => page.waitForFunction((id) => {
    const line = document.getElementById("tf-video-subtitles")?.shadowRoot?.querySelector(".translated");
    return line && !line.hidden && line.textContent === `Natural subtitle ${id}.`;
  }, id);
  const nativeVisibility = () => page.locator('[data-purpose="captions-cue-text"]').evaluate((el) => getComputedStyle(el).visibility);
  const bgFromTab = (id, msg, allFrames = false) => h.sw.evaluate(async ({ id, msg, allFrames }) => {
    return chrome.scripting.executeScript({ target: { tabId: id, allFrames }, func: (m) => chrome.runtime.sendMessage(m), args: [msg] });
  }, { id, msg, allFrames });

  await wait(350);
  let current = await state();
  assert.equal(current.status, "idle");
  assert.equal(current.site, "udemy");
  assert.equal(current.supported, true);
  assert.deepEqual(udemy, []);
  assert.equal(requests.length, 0);
  let popup = await h.ctx.newPage();
  await popup.goto(`chrome-extension://${h.extId}/popup/popup.html?tab=${tabId}`);
  await popup.locator("#subtitles").waitFor({ state: "visible" });
  assert.equal(await popup.textContent("#subtitleSite"), "UDEMY");
  assert.match(await popup.textContent("#subtitleStatus"), /動画講義/);
  assert.equal(await popup.textContent("#subtitleSiteNote"), "");
  assert.equal(await popup.inputValue("#subtitleModel"), "claude-haiku-5-5");
  await popup.locator("#subtitleStart").click();
  const initial = await waitState((s) => s.status === "active" && s.done === 9, "first Udemy subtitle batch");
  await popup.waitForFunction(() => document.getElementById("subtitleStatus").textContent.includes("Udemyの字幕（英語 [自動]） → 日本語 · 9/24"));
  await popup.close();
  await page.bringToFront();
  assert.equal(initial.total, 24);
  assert.equal(initial.sourceLang, "en-US");
  assert.deepEqual(udemy, ["course", `lecture:${LECTURE}`, "vtt:en_US"]);
  assert.match(cookies.lecture, /ud_session=logged-in/);
  assert.equal(cookies.vtt, "");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].payload.platform, "Udemy");
  assert.equal(requests[0].payload.video_id, LECTURE);
  assert.equal(requests[0].payload.source_language, "en-US");
  assert.equal(requests[0].payload.title, "Website Hacking — How To Hack a Website ?");
  assert.equal(requests[0].payload.cues[0].text, "Original caption 0.");
  assert.equal(requests[0].request.model, "claude-haiku-5-5");
  await waitLine(0);
  assert.match(await page.locator("#tf-video-subtitles .original").textContent(), /Original caption 0/);
  assert.equal(await page.locator("#tf-video-subtitles").evaluate((host) => host.parentElement.dataset.purpose), "shaka-video-player");
  // Udemy の全画面ボタンはプレイヤーの祖先を全画面にするため、プレイヤー内の字幕もそのまま見える。
  assert.equal(await page.locator("#tf-video-subtitles").evaluate((host) => !!host.closest('[data-purpose="curriculum-item-viewer-content"]')), true);
  assert.equal(await page.locator("#tf-video-subtitles .tools").evaluate((el) => el.classList.contains("right")), true);
  const layout = await page.evaluate(() => {
    const host = document.getElementById("tf-video-subtitles");
    const captions = host.shadowRoot.querySelector(".captions").getBoundingClientRect();
    const player = host.parentElement.getBoundingClientRect();
    return { gap: player.bottom - captions.bottom, height: player.height };
  });
  assert.ok(Math.abs(layout.gap - layout.height * 0.17) < 2, JSON.stringify(layout));
  assert.equal(await nativeVisibility(), "hidden");
  check("no automatic traffic; explicit start reads the lecture's spoken-language captions with the page's login and overlays synchronized bilingual text inside the player");
  check("the isolated-world lecture API request carries the Udemy login cookie while the signed caption file request carries no cookies");

  await setTime(95);
  await waitLine(19);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].payload.cues[0].id, 18);
  await setTime(1);
  await waitLine(0);
  assert.equal(requests.length, 2);
  check("seeking translates the relevant future batch and backward seeking reuses earlier results");

  await page.addScriptTag({ path: join(EXT, "content/segmenter.js") });
  const pageText = await page.evaluate(() => TFSeg.collectUnits(document.body, { skipNav: true }).map((run) => run.text).join("\n"));
  assert.match(pageText, /講義の説明文/);
  assert.doesNotMatch(pageText, /Udemy の元字幕|Natural subtitle|全画面/);
  check("page translation keeps the lecture description but excludes the Udemy player, its native captions and the subtitle overlay");

  // 自動再生で次の講義へ SPA 遷移した場合を再現する。次の講義の字幕は自動で取得・送信しない。
  const beforeAdvance = requests.length;
  await page.evaluate((path) => history.pushState({}, "", path), new URL(lectureUrl(NEXT)).pathname);
  await waitState((s) => s.status === "idle", "lecture auto-advance stop");
  assert.equal(await page.locator("#tf-video-subtitles").count(), 0);
  assert.equal(await nativeVisibility(), "visible");
  await wait(400);
  assert.equal(requests.length, beforeAdvance);
  assert.equal(udemy.includes(`lecture:${NEXT}`), false);
  check("moving to the next lecture stops subtitles, restores native captions and never sends the next lecture automatically");

  const stale = await bgFromTab(tabId, { type: "translateSubtitles", site: "udemy", sessionId: "stale", videoId: LECTURE, cues: [{ id: 0, start: 0, end: 1, text: "x" }] });
  assert.equal(stale[0].result.ok, false);
  const staleCaptions = await bgFromTab(tabId, { type: "getUdemyCaptions", lectureId: LECTURE });
  assert.equal(staleCaptions[0].result.ok, false);
  const wrongSite = await bgFromTab(tabId, { type: "translateSubtitles", sessionId: "wrong-site", videoId: NEXT, cues: [{ id: 0, start: 0, end: 1, text: "x" }] });
  assert.equal(wrongSite[0].result.ok, false);
  assert.equal(requests.length, beforeAdvance);
  await h.msg(tabId, { type: "tf:subtitleStart", targetLang: "English", mode: "replace" });
  await waitState((s) => s.status === "active" && s.done === 9, "next lecture explicit start");
  await waitLine(0);
  assert.equal(requests.at(-1).payload.video_id, NEXT);
  assert.equal(requests.at(-1).payload.target_language, "English");
  assert.equal(requests.at(-1).payload.cues[0].text, "Next lecture caption 0.");
  assert.equal(await page.locator("#tf-video-subtitles .original").isVisible(), false);
  check("stale-lecture and wrong-site messages are rejected; an explicit start on the new lecture uses that lecture's captions");

  await h.msg(tabId, { type: "tf:subtitleStop" });
  assert.equal((await state()).status, "idle");
  assert.equal(await page.locator("#tf-video-subtitles").count(), 0);
  assert.equal(await nativeVisibility(), "visible");
  await h.msg(tabId, { type: "tf:subtitleStart", targetLang: "English", mode: "bilingual" });
  const cached = await waitState((s) => s.done === 9, "cached restart");
  assert.equal(cached.usage.cached, 9);
  assert.equal(cached.usage.requests, 0);
  await h.msg(tabId, { type: "tf:subtitleStop" });
  check("stop removes the overlay and restores native captions; restarting the same lecture uses the persistent cache");

  // 記事・クイズなど動画のない講義では字幕カードを出さない。
  await page.evaluate(() => document.querySelector('[data-purpose="shaka-video-player"]').remove());
  current = await state();
  assert.equal(current.supported, false);
  await h.msg(tabId, { type: "tf:subtitleStart" });
  assert.match((await state()).error, /動画の読み込み/);
  await h.msg(tabId, { type: "tf:subtitleStop" });
  popup = await h.ctx.newPage();
  await popup.goto(`chrome-extension://${h.extId}/popup/popup.html?tab=${tabId}`);
  await popup.locator("#main").waitFor({ state: "visible" });
  await wait(300);
  assert.equal(await popup.locator("#subtitles").isVisible(), false);
  await popup.close();
  check("lectures without a video player hide the subtitle card and cannot start");

  const before = requests.length;
  const foreign = await h.open("https://example.test/course/x/learn/lecture/6040512");
  const notUdemy = await bgFromTab(foreign.tabId, { type: "getUdemyCaptions", lectureId: LECTURE });
  assert.equal(notUdemy[0].result.ok, false);
  const notUdemyTranslate = await bgFromTab(foreign.tabId, { type: "translateSubtitles", site: "udemy", sessionId: "foreign", videoId: LECTURE, cues: [{ id: 0, start: 0, end: 1, text: "x" }] });
  assert.equal(notUdemyTranslate[0].result.ok, false);
  assert.equal((await h.msg(foreign.tabId, { type: "tf:subtitleState" })), undefined);
  assert.equal(requests.length, before);
  check("other sites cannot request Udemy captions or Udemy subtitle translation, and get no subtitle controller");
  assert.deepEqual(errors, []);
  console.log("Udemy subtitle E2E passed.");
} finally {
  if (h) await h.close();
  await new Promise((resolve) => server.close(resolve));
}
