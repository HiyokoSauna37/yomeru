// YouTube の通常動画向けアダプター。先読み・同期・停止は subtitles.js が共通で扱う。
(() => {
  if (location.hostname !== "www.youtube.com") return;
  const player = () => document.getElementById("movie_player");
  globalThis.TFSubtitles?.start({
    site: "youtube",
    player,
    video: () => player()?.querySelector("video"),
    showingAd: (p) => p.classList.contains("ad-showing") || p.classList.contains("ad-interrupting"),
    nativeCss: "#movie_player .ytp-caption-window-container{visibility:hidden!important}",
    unsupportedMessage: "YouTube の通常動画ページで開始してください",
    loadCaptions: (videoId) => chrome.runtime.sendMessage({ type: "getYouTubeCaptions", videoId }),
    watchNavigation: (stop) => document.addEventListener("yt-navigate-start", stop),
  });
})();
