// PDF.js の getTextContent() 出力から、2段組・見出し・段落・箇条書き・ハイフン結合を考慮して本文ブロックを再構築する。
// DOM や chrome API に依存しない純粋関数モジュール。

const CJK_RE = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const LIST_MARKER_RE = /^(?:[•◦▪▫‣●○■□◆◇▸▹►–—]\s+|[-*]\s+|\(?\d{1,3}[.)]\s+|[a-zA-Z][.)]\s+)/;
const PAGE_NUM_RE = /^[-–—]?\s*\d{1,4}\s*[-–—]?$/;
const SENTENCE_END_RE = /[.!?:。！？]$/;

function weightedMedianSize(items) {
  const buckets = [];
  for (const item of items) {
    const weight = Math.max(1, item.str.trim().length);
    buckets.push({ size: item.fontSize, weight });
  }
  if (!buckets.length) return 10;
  buckets.sort((a, b) => a.size - b.size);
  const half = buckets.reduce((sum, b) => sum + b.weight, 0) / 2;
  let acc = 0;
  for (const b of buckets) {
    acc += b.weight;
    if (acc >= half) return b.size;
  }
  return buckets[buckets.length - 1].size;
}

function isBoldFont(fontName, styles) {
  const name = String(fontName || "");
  const family = String(styles?.[name]?.fontFamily || "");
  return /bold|black|heavy|semibold|demibold|medi|bx\d|cmb/i.test(`${name} ${family}`);
}

function joinInlineText(left, right, gap, fontSize) {
  if (!left) return right;
  if (!right) return left;
  if (/\s$/.test(left) || /^\s/.test(right)) return left + right;
  const lastChar = left[left.length - 1];
  const firstChar = right[0];
  // 日本語・中国語文字同士は狭い隙間ではスペースを挟まない
  if (CJK_RE.test(lastChar) && CJK_RE.test(firstChar)) {
    return gap > fontSize * 0.6 ? `${left} ${right}` : left + right;
  }
  if (gap > fontSize * 0.16) return `${left} ${right}`;
  return left + right;
}

function normalizeItems(rawItems, styles, pageWidth, pageHeight) {
  const out = [];
  for (const raw of rawItems || []) {
    if (!raw || typeof raw.str !== "string") continue;
    const str = raw.str.replace(/\u00a0/g, " ");
    if (!str.trim()) continue;
    const t = Array.isArray(raw.transform) && raw.transform.length >= 6 ? raw.transform : [10, 0, 0, 10, 0, 0];
    const [a, b, c, d, x, y] = t;
    // arXiv の左余白タイムスタンプなど 90 度回転した縦テキストを本文から除外する
    if (Math.abs(b) > Math.abs(a) * 0.85 && Math.abs(c) > Math.abs(d) * 0.85) continue;
    const fontSize = Math.max(1, Math.hypot(a, b) || Math.hypot(c, d) || raw.height || 10);
    const height = raw.height > 0 ? raw.height : fontSize;
    const width = raw.width > 0 ? raw.width : str.length * fontSize * 0.5;
    // ページ最上部・最下部の単独ページ番号は翻訳ノイズになるため除外
    if (pageHeight > 0 && PAGE_NUM_RE.test(str.trim()) && (y < pageHeight * 0.065 || y > pageHeight * 0.94)) continue;
    out.push({
      str,
      x,
      y,
      x2: x + width,
      width,
      height,
      fontSize,
      bold: isBoldFont(raw.fontName, styles),
      pageWidth,
    });
  }
  return out;
}

// 段の間が狭い 2 段組（ACL・IEEE・ICML などの論文）を、ページ全体の並びから見分ける。
// 中央付近の隙間で左右に分かれ、しかも段の端がそろっている行が、中央をまたぐ行より多ければ、その隙間を段の境目とみなす。
function findGutter(rows, pageWidth) {
  const [leftEnd, rightStart] = [pageWidth * 0.515, pageWidth * 0.485];
  const isGutter = (left, right) =>
    left.x2 <= leftEnd && right.x >= rightStart && right.x - left.x2 > Math.min(left.fontSize, right.fontSize) * 0.9;
  const isText = (items) => items.map((item) => item.str).join("").replace(/\P{L}/gu, "").length >= 25;

  const split = []; // 隙間で左右に分かれる行
  const whole = []; // 中央をまたぐ行
  rows.forEach(({ items }, row) => {
    const at = items.findIndex((item, i) => i > 0 && isGutter(items[i - 1], item));
    if (at > 0) {
      const [left, right] = [items[at - 1].x2, items[at].x];
      const text = right - left < pageWidth * 0.08 && isText(items.slice(0, at)) && isText(items.slice(at));
      const widest = items.every((item, i) => !i || i === at || item.x - items[i - 1].x2 < right - left);
      split.push({ row, left, right, start: items[0].x, text, widest });
    }
    if (items.some((item) => item.x < rightStart && item.x2 > leftEnd)) whole.push(row);
  });

  // 段の端が最も多くそろっているところの行
  const aligned = (side) =>
    split.map((edge) => split.filter((other) => other[side] >= edge[side] && other[side] <= edge[side] + pageWidth * 0.005));
  const column = [...aligned("left"), ...aligned("right")].reduce((a, b) => (b.length > a.length ? b : a), []);

  // 左右とも文章の行が 4 行以上あれば、表ではなく本文の段組。ページの一部だけのこともある（長い要約の下など）ので、
  // その範囲の中だけで比べる。
  const hasText = column.filter((edge) => edge.text).length >= 4;
  const across = hasText ? whole.filter((row) => row > column[0].row && row < column.at(-1).row) : whole;
  // 索引などの短い行の段組は、表と違って段の間がいちばん広く、項目名と値の一覧と違って左の行頭もそろう。
  const lists = column.filter((edge) => edge.widest && column.filter((other) => Math.abs(other.start - edge.start) < 1).length >= 10);
  const found = (hasText ? column.length >= 5 : lists.length >= 10) && column.length > across.length;
  // 分けるのは、見つけた段の間に隙間がある行だけ。題名の全角空白や表の列の間など、中央の近くにあるだけの隙間では分けない。
  const edges = hasText ? split.filter((edge) => edge.text) : lists;
  const end = Math.max(...edges.map((edge) => edge.left)) + 1;
  const start = edges.map((edge) => edge.right).sort((a, b) => a - b)[2] - 1;
  return { isGutter: (left, right) => found && left.x2 <= end && right.x >= start, hasTextColumns: found && hasText };
}

// 同一 Y 座標帯のアイテムを行にまとめ、大きな水平ギャップ（段組のガター等）でセグメント分割する。
function buildLineSegments(items, pageWidth) {
  if (!items.length) return { segments: [], hasTextColumns: false };
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const yRows = [];
  for (const item of sorted) {
    const last = yRows[yRows.length - 1];
    if (last && Math.abs(last.y - item.y) <= Math.max(last.fontSize, item.fontSize) * 0.45) {
      last.items.push(item);
      // 重み付き平均で基準 Y を安定させる
      last.y = (last.y * (last.items.length - 1) + item.y) / last.items.length;
      last.fontSize = Math.max(last.fontSize, item.fontSize);
    } else {
      yRows.push({ y: item.y, fontSize: item.fontSize, items: [item] });
    }
  }

  for (const row of yRows) row.items.sort((a, b) => a.x - b.x);
  const { isGutter, hasTextColumns } = findGutter(yRows, pageWidth);

  const segments = [];
  for (const row of yRows) {
    let current = null;
    for (const item of row.items) {
      if (!current) {
        current = {
          y: item.y,
          x: item.x,
          x2: item.x2,
          fontSize: item.fontSize,
          height: item.height,
          text: item.str.trimStart(),
          boldChars: item.bold ? item.str.trim().length : 0,
          totalChars: item.str.trim().length,
        };
        continue;
      }
      const gap = item.x - current.x2;
      const splitThreshold = Math.max(Math.min(current.fontSize, item.fontSize) * 2.2, pageWidth > 0 ? pageWidth * 0.032 : 18);
      if (gap > splitThreshold || isGutter(current, item)) {
        current.text = current.text.trim();
        if (current.text) segments.push(current);
        current = {
          y: item.y,
          x: item.x,
          x2: item.x2,
          fontSize: item.fontSize,
          height: item.height,
          text: item.str.trimStart(),
          boldChars: item.bold ? item.str.trim().length : 0,
          totalChars: item.str.trim().length,
        };
      } else {
        const refSize = Math.min(current.fontSize, item.fontSize);
        current.text = joinInlineText(current.text, item.str, gap, refSize);
        current.x2 = Math.max(current.x2, item.x2);
        current.height = Math.max(current.height, item.height);
        // 本文の主サイズを代表値にするため文字数が多い方を優先
        const len = item.str.trim().length;
        if (len > current.totalChars) current.fontSize = item.fontSize;
        else current.fontSize = Math.max(current.fontSize, item.fontSize * 0.98);
        current.boldChars += item.bold ? len : 0;
        current.totalChars += len;
      }
    }
    if (current) {
      current.text = current.text.trim();
      if (current.text) segments.push(current);
    }
  }

  for (const seg of segments) {
    seg.bold = seg.totalChars > 0 && seg.boldChars / seg.totalChars >= 0.7;
  }
  return { segments, hasTextColumns };
}

// 2段組を自動検出し、全幅帯（タイトル・アブストラクト等）と2段組帯（左カラム→右カラム）に分けて読む順に並べる。
function orderSegmentsForReading({ segments, hasTextColumns }, pageWidth) {
  if (!segments.length || !(pageWidth > 0)) {
    return segments.map((s) => ({ ...s, col: "full" }));
  }
  const midX = pageWidth / 2;
  const gutterMargin = pageWidth * 0.015;

  const classify = (seg) => {
    if (seg.x2 <= midX + gutterMargin) return "left";
    if (seg.x >= midX - gutterMargin) return "right";
    return "full";
  };

  const tagged = segments.map((seg) => ({ ...seg, col: classify(seg) }));
  const leftSegs = tagged.filter((s) => s.col === "left");
  const rightSegs = tagged.filter((s) => s.col === "right");
  const totalChars = tagged.reduce((sum, s) => sum + s.totalChars, 0) || 1;
  const leftChars = leftSegs.reduce((sum, s) => sum + s.totalChars, 0);
  const rightChars = rightSegs.reduce((sum, s) => sum + s.totalChars, 0);

  // 左右カラムが同じ Y 帯に重なって存在している行数を数える
  let overlapPairs = 0;
  for (const l of leftSegs) {
    if (rightSegs.some((r) => Math.abs(r.y - l.y) <= Math.max(l.height, r.height) * 1.2)) {
      overlapPairs++;
    }
  }

  const isTwoColumn =
    overlapPairs >= 3 && (hasTextColumns || (leftChars / totalChars >= 0.15 && rightChars / totalChars >= 0.15));
  if (!isTwoColumn) {
    // 1段組: Y 降順、同じ行（同一 Y 帯）の断片は X 昇順
    const single = [...tagged].sort((a, b) => {
      if (Math.abs(a.y - b.y) <= Math.max(a.height, b.height) * 0.45) return a.x - b.x;
      return b.y - a.y;
    });
    // 同一 Y 帯の断片を1行に結合して戻す（表や単語間隔が広い行の誤分割を防ぐ）
    const merged = [];
    for (const seg of single) {
      const prev = merged[merged.length - 1];
      if (prev && Math.abs(prev.y - seg.y) <= Math.max(prev.height, seg.height) * 0.45) {
        prev.text = `${prev.text} ${seg.text}`;
        prev.x2 = Math.max(prev.x2, seg.x2);
        prev.totalChars += seg.totalChars;
        prev.boldChars += seg.boldChars;
        prev.bold = prev.boldChars / prev.totalChars >= 0.7;
      } else {
        merged.push({ ...seg, col: "full" });
      }
    }
    return merged;
  }

  // 全幅の段落の、左半分で終わる最後の行は、左の段ではなく段落の続き。
  tagged.forEach((seg, i) => {
    const prev = tagged[i - 1];
    const step = prev ? prev.y - seg.y : 0;
    const alone = !tagged.some((r) => r !== seg && Math.abs(r.y - seg.y) <= Math.max(r.height, seg.height) * 0.45);
    if (seg.col === "left" && prev?.col === "full" && alone && step > 0 && step < seg.fontSize * 1.6
      && Math.abs(seg.x - prev.x) < seg.fontSize * 3 && Math.abs(seg.fontSize - prev.fontSize) < seg.fontSize * 0.1) seg.col = "full";
  });

  // 2段組: 全幅の行で帯を区切り、各2段組帯の中で「左カラム全部 → 右カラム全部」の順に並べる
  const ordered = [];
  let bandLeft = [];
  let bandRight = [];
  const flushBand = () => {
    bandLeft.sort((a, b) => b.y - a.y || a.x - b.x);
    bandRight.sort((a, b) => b.y - a.y || a.x - b.x);
    ordered.push(...bandLeft, ...bandRight);
    bandLeft = [];
    bandRight = [];
  };

  for (const seg of tagged) {
    if (seg.col === "full") {
      flushBand();
      ordered.push(seg);
    } else if (seg.col === "left") {
      bandLeft.push(seg);
    } else {
      bandRight.push(seg);
    }
  }
  flushBand();
  return ordered;
}

function appendLineText(prevText, nextText) {
  if (!prevText) return nextText;
  if (!nextText) return prevText;
  // 行末の英語ハイフネーション（例: "compac-" + "tion" -> "compaction"）
  if (/[a-zA-Z]-$/.test(prevText) && /^[a-z]/.test(nextText)) {
    return prevText.slice(0, -1) + nextText;
  }
  const lastChar = prevText[prevText.length - 1];
  const firstChar = nextText[0];
  if (CJK_RE.test(lastChar) && CJK_RE.test(firstChar)) {
    return prevText + nextText;
  }
  return `${prevText} ${nextText}`;
}

function estimateColumnBounds(lines) {
  const bounds = { left: { minX: Infinity, maxX2: 0 }, right: { minX: Infinity, maxX2: 0 }, full: { minX: Infinity, maxX2: 0 } };
  for (const line of lines) {
    const b = bounds[line.col] || bounds.full;
    if (line.x < b.minX) b.minX = line.x;
    if (line.x2 > b.maxX2) b.maxX2 = line.x2;
  }
  return bounds;
}

function estimateTypicalLineStep(lines, bodySize) {
  const bodySteps = [];
  const allSteps = [];
  for (let i = 1; i < lines.length; i++) {
    const prev = lines[i - 1];
    const curr = lines[i];
    if (prev.col !== curr.col) continue;
    const dy = prev.y - curr.y;
    if (dy <= 0 || dy >= prev.fontSize * 3) continue;
    allSteps.push(dy);
    if (Math.abs(prev.fontSize - bodySize) <= bodySize * 0.15 && Math.abs(curr.fontSize - bodySize) <= bodySize * 0.15) {
      bodySteps.push(dy);
    }
  }
  const source = bodySteps.length ? bodySteps : allSteps;
  if (!source.length) return 0;
  // 段落間や箇条書き間の広い余白に引っ張られないよう、35 パーセンタイルで通常行送りを推定する。
  const sorted = [...source].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) * 0.35)];
}

export function extractStructuredBlocks({ items = [], styles = {} } = {}, { width = 0, height = 0 } = {}) {
  const normalized = normalizeItems(items, styles, width, height);
  if (!normalized.length) return [];

  const bodySize = weightedMedianSize(normalized);
  const lines = orderSegmentsForReading(buildLineSegments(normalized, width), width);
  if (!lines.length) return [];

  const bounds = estimateColumnBounds(lines);
  const typicalStep = estimateTypicalLineStep(lines, bodySize) || bodySize * 1.25;

  const isHeadingLine = (line) => {
    if (line.fontSize >= bodySize * 1.18) return true;
    if (line.bold && line.fontSize >= bodySize * 0.95 && line.text.length <= 100 && !SENTENCE_END_RE.test(line.text)) return true;
    return false;
  };

  const blocks = [];
  let current = null;
  let prevLine = null;

  const pushCurrent = () => {
    if (!current) return;
    const text = current.text.replace(/\s+/g, " ").trim();
    if (text) {
      blocks.push(current.level ? { kind: current.kind, level: current.level, text } : { kind: current.kind, text });
    }
    current = null;
  };

  for (const line of lines) {
    const heading = isHeadingLine(line);
    const listItem = !heading && LIST_MARKER_RE.test(line.text);
    const colBound = bounds[line.col] || bounds.full;
    const colWidth = Math.max(1, colBound.maxX2 - colBound.minX);

    let startNew = !current || !prevLine;
    if (!startNew) {
      const sameCol = prevLine.col === line.col;
      const dy = prevLine.y - line.y;
      const sizeDiff = Math.abs(line.fontSize - prevLine.fontSize) > bodySize * 0.14;
      const bigVerticalGap = !sameCol || dy < -line.fontSize * 0.5 || dy > Math.max(typicalStep * 1.35, prevLine.fontSize * 1.55);
      const indented = sameCol && colWidth > bodySize * 8 && (line.x - colBound.minX) > bodySize * 1.0 && (line.x - prevLine.x) > bodySize * 0.6;
      const listOutdented = current.kind === "list-item" && sameCol && (prevLine.x - line.x) > bodySize * 0.5;
      const prevShortSentence = sameCol && SENTENCE_END_RE.test(prevLine.text) && (colBound.maxX2 - prevLine.x2) > Math.max(bodySize * 3.2, colWidth * 0.14);

      if (heading) {
        // 複数行タイトルなど、見出し同士で同じサイズ帯かつ近接なら結合
        const continueHeading = current.kind === "heading" && sameCol && !sizeDiff && dy > 0 && dy <= Math.max(prevLine.fontSize * 1.65, typicalStep * 1.45);
        startNew = !continueHeading;
      } else if (listItem) {
        startNew = true;
      } else if (current.kind === "heading") {
        startNew = true;
      } else if (bigVerticalGap || sizeDiff || indented || listOutdented || prevShortSentence) {
        startNew = true;
      }
    }

    if (startNew) {
      pushCurrent();
      const level = heading ? (line.fontSize >= bodySize * 1.38 ? 2 : 3) : undefined;
      current = {
        kind: heading ? "heading" : listItem ? "list-item" : "paragraph",
        ...(level ? { level } : {}),
        text: line.text,
      };
    } else {
      current.text = appendLineText(current.text, line.text);
    }
    prevLine = line;
  }
  pushCurrent();

  return blocks;
}
