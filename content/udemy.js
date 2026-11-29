// Udemy の動画講義向けアダプター。先読み・同期・停止は subtitles.js が共通で扱う。
// 講義の自動再生で URL が次の講義に変わると、subtitles.js の ID 照合で停止する（次の講義は自動送信しない）。
(() => {
  if (location.hostname !== "www.udemy.com") return;
  const PLAYER = '[data-purpose="shaka-video-player"]';
  // 講義ページのプレイヤーは 1 つだが、念のため動画を含むものを選ぶ。全画面時もこの要素ごと表示される。
  const player = () => [...document.querySelectorAll(PLAYER)].find((el) => el.querySelector("video")) || null;
  const video = () => player()?.querySelector("video") || null;
  globalThis.TFSubtitles?.start({
    site: "udemy",
    player,
    video,
    available: () => !!video(),
    nativeCss: `${PLAYER} [id$="-captions-display-container"],${PLAYER} [data-purpose="captions-cue-text"]{visibility:hidden!important}`,
    unsupportedMessage: "Udemy の動画講義ページで開始してください",
    loadCaptions: (lectureId) => chrome.runtime.sendMessage({ type: "getUdemyCaptions", lectureId }),
    // 講義タイトルが左上に重なるため停止ボタンは右上に置き、字幕はシークバーより少し上に出す。
    toolsRight: true,
    captionsBottom: "17%",
  });
})();
