// 通常ページの DOM と開いた Shadow DOM を監視する。
(() => {
  if (globalThis.TFPageObserver) return;
  const Exclusions = globalThis.TFExclusions;
  const MEDIA_SKIP = globalThis.TFSeg?.MEDIA_SKIP || "";
  const RESCAN_DELAY_MS = 700;
  const MAX_MOTION_WAIT_MS = 2000;
  const isOurs = (node) => node.nodeType === 1 && node.hasAttribute("data-tf");
  // 訳す文がありそうか。時計のように、数字だけの文字は含めない。
  const mayHaveText = (node) => (node.nodeType === 3 ? /\p{L}/u.test(node.data) : node.nodeType === 1 && !isOurs(node));

  // 選んでいる文字を含む段落かを調べる関数を返す。
  function readSelection() {
    const selection = getSelection();
    const range = selection && !selection.isCollapsed ? selection.getRangeAt(0) : null;
    return (paragraph) => !!range?.intersectsNode(paragraph);
  }

  // keepPosition: 訳文を入れ直しても、読んでいる場所を動かさないための包み（iOS 版だけ）。
  function create({ page, isTranslated, hideAds, rescan, selectionTest = readSelection, keepPosition = (work) => work() }) {
    let observer = null;
    let observedRoots = new WeakSet();
    let timer = null;
    let deadline = Infinity;
    let isSelected = null;
    const held = new Set(); // 選んでいる段落の、ページが書き換えたところ

    function mutate(callback) {
      try { return callback(); } finally { observer?.takeRecords(); }
    }

    const rewrittenPart = ({ target, removedNodes }) => [target, target.parentNode, ...removedNodes].find(page.isRewritten);

    // 訳文を入れ直す。訳し直しが要るなら false。選んでいる段落は、入れ直すと選択が消えるので、選び終えるまで待つ。
    function refresh(part) {
      if (!isSelected(page.paragraphOf(part))) return page.refresh(part);
      held.add(part);
      return true;
    }

    // 訳文を入れ直す間、選択と読んでいる場所を保つ。選択を読むと画面の計算がやり直しになるので、段落ごとには読まない。
    function quietly(work) {
      isSelected = selectionTest();
      keepPosition(work);
    }

    function releaseHeld() {
      if (!held.size) return;
      const parts = [...held];
      held.clear();
      let stale;
      quietly(() => { stale = parts.filter((part) => page.isRewritten(part) && !refresh(part)); });
      if (stale.length) schedule();
    }

    function needsRescan(mutation) {
      const { target, type, addedNodes } = mutation;
      const parent = target.nodeType === 1 ? target : target.parentElement;
      if (parent?.closest("[data-tf]") || Exclusions?.isWithinAd(parent)) return false;
      if (MEDIA_SKIP && parent?.closest(MEDIA_SKIP)) return false;
      const part = rewrittenPart(mutation);
      if (part) return !refresh(part);
      if (type === "attributes") return true;
      return (type === "childList" ? [...addedNodes] : [target]).some((node) => !page.isDone(node) && mayHaveText(node));
    }

    function observe(root) {
      if (observedRoots.has(root)) return;
      observer.observe(root, {
        childList: true, subtree: true, characterData: true,
        attributes: true, attributeFilter: ["open", "hidden", "class", "style", "id", "data-ad-slot", "data-ad-client", "data-ad-unit", "data-google-query-id", "aria-label"],
      });
      observedRoots.add(root);
    }

    function observeShadowRoots(root) {
      if (isOurs(root)) return;
      if (root.shadowRoot) {
        observe(root.shadowRoot);
        observeShadowRoots(root.shadowRoot);
      }
      for (const child of root.children || []) observeShadowRoots(child);
    }

    // 続けて変わる間は待ち、落ち着いてから訳す。
    // isMotion: 見た目だけの変化。再生の位置や動くバナーのように止まらないものがあるので、長くは待たない。
    function schedule(isMotion = false) {
      const now = Date.now();
      deadline = isMotion ? Math.min(deadline, now + MAX_MOTION_WAIT_MS) : Infinity;
      clearTimeout(timer);
      timer = setTimeout(() => { deadline = Infinity; rescan(); }, Math.min(RESCAN_DELAY_MS, deadline - now));
    }

    function start() {
      if (observer) return;
      observer = new MutationObserver((mutations) => {
        if (!isTranslated()) return;
        const changedRoots = new Set();
        for (const { type, target, addedNodes } of mutations) {
          for (const node of addedNodes) observeShadowRoots(node);
          if (type !== "characterData") changedRoots.add(target);
        }
        // 後から配信された広告も、追い翻訳の上限とは別に隠す。
        for (const root of changedRoots) {
          const element = root.nodeType === 1 ? root : root.host;
          if (element && !element.closest("[data-tf]")) hideAds(root);
        }
        // needsRescan は、書き換えられた文に訳文を入れ直すか、翻訳の対象に戻す。1 件目で止めず、すべての変更を見る。
        let changes;
        const check = () => { changes = mutations.filter(needsRescan); };
        if (mutations.some(rewrittenPart)) quietly(check);
        else check();
        if (changes.length) schedule(changes.every(({ type }) => type === "attributes"));
      });
      observe(document.documentElement);
      observeShadowRoots(document.body);
      document.addEventListener("selectionchange", releaseHeld);
    }

    function stop() {
      observer?.disconnect();
      observer = null;
      observedRoots = new WeakSet();
      clearTimeout(timer);
      deadline = Infinity;
      document.removeEventListener("selectionchange", releaseHeld);
      held.clear();
    }

    return { start, stop, mutate, schedule };
  }

  globalThis.TFPageObserver = { create };
})();
