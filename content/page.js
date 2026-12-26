// Yomeru page DOM controller: 翻訳対象の追跡、訳文の適用、原文への復元をまとめて管理する。
// content.js と同じ isolated world で globalThis.TFPage として共有する。
(() => {
  if (globalThis.TFPage) return;

  const Seg = globalThis.TFSeg;
  if (!Seg) return;

  // 1,234 や 0.5 は 1 つの数字。書式の印 <i0> の番号は数えない。
  const NUMBER = /(?<!<\s*\/?\s*i\d*)\d+(?:[.,]\d+)*/g;
  const numbersIn = (text) => text.match(NUMBER) ?? [];
  const withoutNumbers = (text) => text.replace(NUMBER, "0");

  // 訳文の数字が、それぞれ原文の何番目の数字か。同じ数字がほかにもあって決まらないときは -1。
  function matchNumbers(text, translation) {
    const lists = [text, translation].map(numbersIn);
    const isSingle = (number) => lists.every((list) => list.indexOf(number) === list.lastIndexOf(number));
    return lists[1].map((number) => (isSingle(number) ? lists[0].indexOf(number) : -1));
  }

  function create({ getMode, mutate }) {
    let records = new Set();
    let done = new WeakSet();
    let recordOf = new WeakMap(); // 訳し終えた文のテキストノードと書式の要素 → その記録
    let pendingUnits = null;
    const refreshed = new Map(); // 入れ直した文 → その回数。次のタスクで空にする。

    function collectUnits(root, opts) {
      return Seg.collectUnits(root, { ...opts, exclude: done });
    }

    // run 開始時に全ノードを予約し、並行バッチや observer による重複翻訳を防ぐ。
    function begin(units) {
      units.forEach((unit, index) => {
        unit.id = index;
        for (const node of unit.nodes) done.add(node);
      });
      pendingUnits = new Set(units);
    }

    // 訳文を、ページのいまの文に合わせて返す。数字だけが変わった文（残り時間、「3 分前」）は、訳し直さずに訳文の数字を入れ替える。
    // ほかの言葉も変わったとき、文が外されたとき、訳文のどの数字のことか決まらないときは null。
    // answer: 届いた訳文。省略すると、前に入れた訳文を使う。
    function fit(unit, answer) {
      if (answer != null) Object.assign(unit, { translation: answer, slots: matchNumbers(unit.text, answer) });
      const { parent, text, slots } = unit;
      const isInPlace = unit.nodes.every((node) => node.isConnected && node.parentNode === unit.nodes[0].parentNode);
      // 中身を丸ごと入れ替えた段落は、いまの中身と比べる。
      const nodes = isInPlace ? unit.nodes : [...(parent.isConnected ? parent.childNodes : [])];
      const now = Seg.serialize(nodes);
      const [before, after] = [text, now.text].map(numbersIn);
      const isKnown = (number, index) => number === after[index] || slots.includes(index);
      if (withoutNumbers(text) !== withoutNumbers(now.text) || !before.every(isKnown)) return null;
      let index = 0;
      const translation = unit.translation.replace(NUMBER, (number) => after[slots[index++]] ?? number);
      Object.assign(unit, now, { nodes, translation });
      return translation;
    }

    function release(unit) {
      pendingUnits?.delete(unit);
      for (const node of unit.nodes) done.delete(node);
    }

    // 適用できなかったユニットだけを次回の翻訳対象へ戻す。
    function releasePending() {
      pendingUnits?.forEach(release);
      pendingUnits = null;
    }

    function withUnit(unit, fn) {
      if (!unit.nodes[0].isConnected) return;
      pendingUnits?.delete(unit);
      mutate(fn);
    }

    // 訳す文字列のもとになったテキストノードと書式の要素。コードや画像は含まない。
    function partsOf({ nodes, refs, kinds }) {
      const inline = refs.filter((_, index) => kinds[index] === "inline");
      return [nodes, ...inline.map((ref) => [...ref.childNodes])].flat().filter((node) => node.nodeType === 3).concat(inline);
    }

    // 訳し終えたときの文字列を覚えておく。あとで違っていたら、ページが書き換えている。
    function keep(record) {
      record.texts = new Map(partsOf(record.unit).map((node) => [node, node.textContent]));
      records.add(record);
      for (const node of record.unit.nodes) done.add(node);
      for (const node of record.texts.keys()) {
        done.add(node);
        recordOf.set(node, record);
      }
    }

    // ページが書き換えたか。訳文に印が付いてノードが分かれただけなら（検索の強調表示など）、書き換えではない。
    function isChanged({ kind, unit, texts }, node) {
      const [before, now] = [texts.get(node), node.textContent];
      return now !== before && !(kind === "inplace" && before.startsWith(now) && unit.parent.textContent.includes(before));
    }

    // 訳し終えた文の一部を、ページが書き換えたり外したりしたか。訳して空になったノードは、外されてもよい（normalize() など）。
    function isRewritten(node) {
      const record = recordOf.get(node);
      return !!record && (node.isConnected ? isChanged(record, node) : !!record.texts.get(node));
    }

    // 段落ごと訳し直せるように、文の残りも原文に戻す。
    function forget(record) {
      mutate(() => revertRecord(record));
      records.delete(record);
      for (const part of [...record.unit.nodes, ...record.unit.refs, ...record.texts.keys()]) {
        done.delete(part);
        recordOf.delete(part);
      }
    }

    // ページが書き換えた文に、前の訳文を合わせて入れ直す。合わなければ原文に戻し、false を返す。
    function refresh(node) {
      const record = recordOf.get(node);
      const { unit } = record;
      forget(record);
      const translation = fit(unit);
      const rounds = refreshed.get(unit) ?? 0;
      if (!refreshed.size) setTimeout(() => refreshed.clear());
      refreshed.set(unit, rounds + 1);
      // 入れるたびに書き戻すページとは、競り合わない。
      return translation != null && rounds < 5 && applyTranslation(unit, translation, { allowLoose: true });
    }

    function markGenerated(fragment) {
      const walk = (node) => {
        done.add(node);
        if (node.nodeType === 1) node.setAttribute("data-tf", "gen");
        for (const child of node.childNodes) walk(child);
      };
      for (const child of fragment.childNodes) walk(child);
    }

    function replaceRun(unit, fragment, loose) {
      const first = unit.nodes[0];
      const parent = first.parentNode;
      if (!parent) return;
      let generated = Array.from(fragment.childNodes);
      if (loose) {
        const span = document.createElement("span");
        span.setAttribute("data-tf", "gen");
        span.setAttribute("data-tf-loose", "1");
        span.title = "書式マーカーの復元に失敗したため、書式の位置が原文と異なる可能性があります";
        span.appendChild(fragment);
        done.add(span);
        generated = [span];
        parent.insertBefore(span, first);
      } else {
        parent.insertBefore(fragment, first);
      }
      for (const node of unit.nodes) node.remove();
      records.add({ kind: "replace", originals: unit.nodes, generated, parent });
    }

    function insertBilingual(unit, fragment, loose) {
      const wrapper = document.createElement(unit.block ? "div" : "span");
      wrapper.className = "tf-trans" + (unit.block ? " tf-trans-block" : "");
      wrapper.setAttribute("data-tf", "gen");
      if (loose) wrapper.setAttribute("data-tf-loose", "1");
      wrapper.appendChild(fragment);
      done.add(wrapper);
      const last = unit.nodes[unit.nodes.length - 1];
      last.parentNode.insertBefore(wrapper, last.nextSibling);
      keep({ kind: "bilingual", unit, wrapper });
    }

    function applyTree(unit, tree) {
      withUnit(unit, () => {
        if (getMode() === "bilingual") {
          const fragment = Seg.build(tree, unit, { stripId: true });
          markGenerated(fragment);
          insertBilingual(unit, fragment, false);
          return;
        }
        // replace: まず in-place（元ノードを残す）を試み、構造が違えばクローン置換
        const inplace = Seg.applyInPlace(tree, unit);
        if (inplace) {
          for (const node of [...inplace.touched, ...unit.refs]) done.add(node);
          keep({ kind: "inplace", unit, changes: inplace.changes });
          return;
        }
        const fragment = Seg.build(tree, unit, { stripId: false });
        markGenerated(fragment);
        replaceRun(unit, fragment, false);
      });
    }

    function applyLoose(unit, text) {
      withUnit(unit, () => {
        const bilingual = getMode() === "bilingual";
        const fragment = Seg.buildLoose(text, unit, { stripId: bilingual });
        markGenerated(fragment);
        if (bilingual) insertBilingual(unit, fragment, true);
        else replaceRun(unit, fragment, true);
      });
    }

    // マーカー復元に失敗したら、allowLoose のときだけ書式を緩く復元する。
    function applyTranslation(unit, text, { allowLoose }) {
      const tree = Seg.parseTranslated(text, unit.kinds);
      if (tree) {
        applyTree(unit, tree);
        return true;
      }
      if (!allowLoose) return false;
      applyLoose(unit, text);
      return true;
    }

    function revertRecord(record) {
      if (record.kind === "inplace") {
        // 訳したあとにページが書き換えた文は、そのまま残す。
        Seg.revertInPlace(record.changes.filter(({ node }) => !node || !isChanged(record, node)));
        return;
      }
      if (record.kind === "bilingual") {
        record.wrapper.remove();
        return;
      }
      const anchor = record.generated.find((node) => node.parentNode === record.parent);
      if (!anchor) return; // ページが中身を書き換えた。前の原文を足さない。
      for (const original of record.originals) record.parent.insertBefore(original, anchor);
      for (const generated of record.generated) generated.remove();
    }

    function restore() {
      mutate(() => {
        for (const record of [...records].reverse()) {
          try {
            revertRecord(record);
          } catch {
            /* ページ側で既に消えた等 */
          }
        }
      });
      records = new Set();
      done = new WeakSet();
      recordOf = new WeakMap();
      pendingUnits = null;
    }

    return {
      collectUnits,
      begin,
      fit,
      release,
      releasePending,
      applyTranslation,
      restore,
      hasChanges: () => records.size > 0,
      isDone: (node) => done.has(node),
      isRewritten,
      refresh,
      paragraphOf: (node) => recordOf.get(node)?.unit.parent,
    };
  }

  globalThis.TFPage = { create };
})();
