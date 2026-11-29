// WebVTT の字幕ファイルを時刻付きの字幕へ変換する。DOM / Chrome API に依存しない。
const TIME = /^(?:(\d{1,3}):)?([0-5]\d):([0-5]\d)\.(\d{3})$/;
const NAMED = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", lrm: "", rlm: "" };

function seconds(value) {
  const m = TIME.exec(value);
  return m ? Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000 : NaN;
}

function decode(entity, name) {
  if (name[0] === "#") {
    const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
  }
  return Object.hasOwn(NAMED, name.toLowerCase()) ? NAMED[name.toLowerCase()] : entity;
}

// 字幕の装飾タグ（<v Speaker>・<i>・<c.class>・時刻タグ）は表示用なので取り除き、文字参照を戻す。
function cueText(lines) {
  return lines.join(" ")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[\da-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, decode)
    .replace(/\s+/g, " ")
    .trim();
}

export function parseVtt(body) {
  if (typeof body !== "string") throw new Error("字幕ファイルを読み取れませんでした。");
  const blocks = body.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split(/\n(?:[ \t]*\n)+/);
  if (!/^WEBVTT(?:[ \t].*)?$/.test(blocks[0].split("\n")[0])) throw new Error("字幕ファイルの形式が正しくありません。");
  const cues = [];
  for (const block of blocks.slice(1)) {
    const lines = block.split("\n");
    // 先頭行は任意の識別子。NOTE・STYLE・REGION など時刻行のないブロックは読み飛ばす。
    const at = lines.findIndex((line) => line.includes("-->"));
    if (at < 0 || at > 1) continue;
    const [left, right = ""] = lines[at].split("-->");
    const start = seconds(left.trim());
    const end = seconds(right.trim().split(/[ \t]+/)[0]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const text = cueText(lines.slice(at + 1));
    if (text) cues.push({ start, end, text });
  }
  return cues.sort((a, b) => a.start - b.start);
}
