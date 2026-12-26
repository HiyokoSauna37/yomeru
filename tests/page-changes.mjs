// 翻訳中・翻訳後にページが本文を書き換えたときの追い翻訳・中止・復元を、実ブラウザで検証。
import assert from "node:assert/strict";
import { startServer } from "./mock_server.mjs";
import { launch } from "./harness.mjs";

const watchdog = setTimeout(() => { console.error("page changes E2E timed out"); process.exit(3); }, 120000);
watchdog.unref();

// #count と #linked は、画面の部品がよく作る「1 つの文が複数のテキストノードに分かれた」形にする。
const html = `<!doctype html><meta charset="utf-8"><title>Orders</title><body>
<h1>Order summary</h1><p id="status">Preparing the report</p>
<p id="parts">First part <b>second part</b></p>
<p id="count"></p><p id="linked">See <a href="/docs">the manual</a> for details.</p>
<ul><li>First entry</li><li>Second entry</li><li>Third entry</li></ul>
<script>document.getElementById("count").append("3", " items in your cart");</script></body>`;

const { server, port } = await startServer();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// 翻訳の応答を、answer() を呼ぶまで待たせる。
let gate = null;
let answer = () => {};
const hold = () => { gate = new Promise((resolve) => { answer = () => { gate = null; resolve(); }; }); };
let delay = 0;
let arrived = 0;
const serve = server.listeners("request")[0];
server.removeListener("request", serve);
server.on("request", async (req, res) => {
  if (req.method === "POST") {
    arrived++;
    await gate;
    await wait(delay);
  }
  serve(req, res);
});

const base = `http://127.0.0.1:${port}`;
const check = (text) => console.log(`✓ ${text}`);
const h = await launch({ prefix: "yomeru-changes-" });
try {
  await h.ctx.route(`${base}/orders.html`, (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: html }));
  const configure = (options) => h.setSettings({ schema: 2, apiKey: "test-key", apiBase: base, model: "claude-sonnet-5-5", effort: "low",
    targetLang: "日本語", displayMode: "replace", cacheEnabled: false, skipNav: true, autoHosts: [], batchChars: 2500, concurrency: 4, ...options });
  await configure();

  async function until(read, expected) {
    let actual;
    for (let i = 0; i < 100; i++) {
      actual = await read();
      if (actual === expected) return;
      await wait(50);
    }
    assert.equal(actual, expected);
  }
  const untilArrived = (count) => until(() => arrived, count);

  async function open() {
    const { page, tabId } = await h.open(`${base}/orders.html`);
    arrived = 0;
    const text = (target) => page.evaluate((name) => document.querySelector(name).innerText.replace(/\s*\n\s*/g, " | "), target);
    return {
      page,
      text,
      send: (type, extra) => h.msg(tabId, { type, ...extra }),
      untilText: (target, expected) => until(() => text(target), expected),
      add: (id) => page.evaluate((name) => {
        document.body.append(Object.assign(document.createElement("p"), { id: name, textContent: `Paragraph ${name}` }));
      }, id),
    };
  }

  for (const mode of ["replace", "bilingual"]) {
    const shown = (before, after = before) => (mode === "replace" ? after : `${before} | ${after}`);
    const { page, send, text, untilText } = await open();

    // 1. 応答を待つ間に、文を書き換え、段落の一部を外す。
    hold();
    const translated = send("tf:translate", { mode });
    await untilArrived(1);
    await page.evaluate(() => {
      document.getElementById("status").firstChild.data = "Report is ready";
      document.querySelector("#parts b").remove();
      document.querySelector("li").textContent = "Added entry";
    });
    answer();
    const state = await translated;
    assert.equal(state.status, "translated");
    assert.equal(state.error, null);
    assert.equal(await text("h1"), shown("Order summary", "【Order summary】"));
    await untilText("#status", shown("Report is ready", "【Report is ready】"));
    await untilText("#parts", shown("First part", "【First part】"));
    await untilText("li", shown("Added entry", "【Added entry】"));

    // 2. 訳したあとに、文の一部だけ、または複数の文を一度に書き換える。
    await page.evaluate(() => {
      document.getElementById("count").firstChild.data = "4";
      document.querySelector("#linked a").textContent = "the handbook";
      for (const item of document.querySelectorAll("li:not(:first-child)")) item.firstChild.data = "Changed entry";
    });
    await untilText("#count", shown("4 items in your cart", "【4 items in your cart】"));
    await untilText("#linked", shown("See the handbook for details.", "【See】【the handbook】【for details.】"));
    await untilText("ul", ["Added entry", "Changed entry", "Changed entry"].map((entry) => shown(entry, `【${entry}】`)).join(" | "));

    // 3. 原文に戻すと、ページが最後に書いた文になる。
    await page.evaluate(() => { document.getElementById("status").firstChild.data = "Report was sent"; });
    await send("tf:restore");
    assert.deepEqual(await Promise.all(["#status", "#parts", "#count", "#linked", "ul"].map(text)),
      ["Report was sent", "First part", "4 items in your cart", "See the handbook for details.", "Added entry | Changed entry | Changed entry"]);
    await page.close();
  }
  check("text the page changes while waiting or after the translation is translated again as a whole paragraph, and restore keeps the page's latest text");

  // 4. 中止したあとは、ページが変わっても続きを訳さない。もう一度頼めば訳す。
  {
    await configure({ batchChars: 40, concurrency: 1 });
    const { page, send, text, untilText, add } = await open();
    hold();
    const translated = send("tf:translate");
    await untilArrived(1);
    answer();
    hold();
    await untilArrived(2);
    await send("tf:cancel");
    answer();
    assert.equal((await translated).status, "translated");
    await add("late");
    await wait(1300);
    assert.equal(arrived, 2);
    assert.equal(await text("#late"), "Paragraph late");
    await send("tf:translate");
    await untilText("#late", "【Paragraph late】");
    await page.close();
    await configure();
    check("after the user stops, page changes do not resume the translation until they ask again");
  }

  // 5. 追加された文を訳している途中でも、表示の切り替えと「原文に戻す」をすぐに受け付ける。
  {
    const { page, send, text, untilText, add } = await open();
    await send("tf:translate");
    hold();
    await add("one");
    await untilArrived(2);
    assert.equal((await send("tf:state")).status, "translated");
    const switched = send("tf:translate", { mode: "bilingual" });
    await untilArrived(3);
    answer();
    assert.equal((await switched).mode, "bilingual");
    assert.equal(await text("h1"), "Order summary | 【Order summary】");
    await untilText("#one", "Paragraph one | 【Paragraph one】");

    hold();
    await add("two");
    await untilArrived(4);
    assert.equal((await send("tf:toggle")).status, "idle");
    answer();
    await wait(300);
    assert.equal(await page.locator(".tf-trans").count(), 0);
    await page.close();
    check("a mode switch and restore work at once while added text is being translated");
  }

  // 6. 文が次々に伸びる間は、そのたびに訳さず、落ち着いてから訳す。
  {
    delay = 250;
    const { page, send, untilText } = await open();
    await page.evaluate(() => {
      const target = document.getElementById("status").firstChild;
      let answer = "Answer";
      const timer = setInterval(() => { target.data = answer += " word"; if (answer.length > 130) clearInterval(timer); }, 100);
    });
    await send("tf:translate");
    await untilText("#status", `【Answer${" word".repeat(25)}】`);
    assert.equal(arrived, 2);
    await page.close();
    check("text that keeps growing is translated once it settles");
    delay = 0;
  }

  // 7. 残り時間のように数字だけが動く文は、送り直さず、訳文の数字を入れ替える。訳文のどの数字のことか決まらなければ訳し直す。
  for (const mode of ["replace", "bilingual"]) {
    const shown = (before, after) => (mode === "replace" ? after : `${before} | ${after}`);
    const { page, send, text, untilText } = await open();
    await page.evaluate(() => {
      document.body.insertAdjacentHTML("beforeend", `<p id="data">Ends in 90 seconds</p><p id="inline">Ends in <b>90</b> seconds</p>
        <p id="html">Ends in 90 seconds</p><p id="timer">Ends in 10m 90s</p><p id="pages">Page 3 of 3</p>`);
    });
    await send("tf:translate", { mode });
    assert.equal(arrived, 1);
    await page.evaluate(async () => {
      const at = (id) => document.getElementById(id);
      for (let left = 89; left >= 5; left--) {
        at("data").firstChild.data = `Ends in ${left} seconds`;
        at("inline").querySelector("b").textContent = left;
        at("html").innerHTML = `Ends in ${left} seconds`;
        at("timer").textContent = `Ends in 10m ${left}s`; // 途中で 10m 10s になる
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    });
    await wait(900);
    assert.equal(arrived, 1);
    const sentence = shown("Ends in 5 seconds", "【Ends in 5 seconds】");
    assert.deepEqual(await Promise.all(["#data", "#inline", "#html", "#timer"].map(text)),
      [sentence, shown("Ends in 5 seconds", "【Ends in】【5】【seconds】"), sentence, shown("Ends in 10m 5s", "【Ends in 10m 5s】")]);
    await page.evaluate(() => { document.getElementById("pages").firstChild.data = "Page 4 of 5"; });
    await untilText("#pages", shown("Page 4 of 5", "【Page 4 of 5】"));
    assert.equal(arrived, 2);
    await send("tf:restore");
    assert.deepEqual(await Promise.all(["#data", "#inline", "#html", "#timer"].map(text)),
      ["Ends in 5 seconds", "Ends in 5 seconds", "Ends in 5 seconds", "Ends in 10m 5s"]);
    await page.close();
  }
  check("a running number is updated inside the translation without another request");

  // 8. 選んでいる段落は、選び終えるまで入れ直さない。訳文に付けた印は、書き換えとみなさない。
  {
    const { page, send, text, untilText } = await open();
    await send("tf:translate");
    const selected = await page.evaluate(async () => {
      const [first] = document.getElementById("linked").childNodes;
      getSelection().setBaseAndExtent(first, 1, first, 4);
      document.querySelector("#linked a").textContent = "the handbook";
      const title = document.querySelector("h1").firstChild;
      const range = document.createRange();
      range.setStart(title, title.length - 1);
      range.setEnd(title, title.length);
      range.surroundContents(document.createElement("mark"));
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return getSelection().toString();
    });
    assert.equal(selected, "See");
    assert.equal(await text("h1"), "【Order summary】");
    assert.equal(arrived, 1);
    await page.evaluate(() => { getSelection().removeAllRanges(); });
    await untilText("#linked", "【See】【the handbook】【for details.】");
    assert.equal(arrived, 2);
    await page.close();
    check("a selected paragraph keeps the selection until the user is done, and highlighting a translation does not translate it again");
  }

  // 9. 見た目だけが動き続けるページでも、追加された文を訳す。
  {
    const { page, send, untilText, add } = await open();
    await page.evaluate(() => {
      const bar = document.body.appendChild(document.createElement("div"));
      let width = 0;
      setInterval(() => { bar.style.width = `${++width % 100}px`; }, 50);
    });
    await send("tf:translate");
    await add("late");
    await untilText("#late", "【Paragraph late】");
    await page.close();
    check("added text is translated even while an animation keeps changing the page");
  }
} finally {
  await h.close();
  await new Promise((resolve) => server.close(resolve));
  clearTimeout(watchdog);
}
