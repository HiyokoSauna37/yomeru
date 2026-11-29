// 字幕翻訳に対応する動画ページの URL 判定。classic content script・service worker・popup で共有する。
(() => {
  if (globalThis.TFVideoSites) return;

  const SITES = Object.freeze({
    youtube: Object.freeze({
      origin: "https://www.youtube.com",
      label: "YouTube",
      id: /^[\w-]{11}$/,
      idFrom: (url) => url.pathname === "/watch" ? url.searchParams.get("v") || "" : "",
    }),
    udemy: Object.freeze({
      origin: "https://www.udemy.com",
      label: "Udemy",
      id: /^\d{1,12}$/,
      // 講義の URL: /course/<slug>/learn/lecture/<id>（?start= や #overview は付いてもよい）
      idFrom: (url) => url.pathname.match(/^\/course\/[^/]+\/learn\/lecture\/(\d{1,12})\/?$/)?.[1] || "",
    }),
  });

  const siteOf = (site) => typeof site === "string" && Object.hasOwn(SITES, site) ? SITES[site] : null;

  function validId(site, id) {
    return typeof id === "string" && !!siteOf(site)?.id.test(id);
  }

  // 対応サイト上なら { site, id } を返す。動画ページでなければ id は ""。
  function locate(value) {
    let url;
    try { url = new URL(value); } catch { return null; }
    for (const [site, def] of Object.entries(SITES)) {
      if (url.origin !== def.origin) continue;
      const id = def.idFrom(url);
      return { site, id: def.id.test(id) ? id : "" };
    }
    return null;
  }

  function siteOfOrigin(origin) {
    return Object.keys(SITES).find((site) => SITES[site].origin === origin) || null;
  }

  function videoUrlAllowed(value, site, id) {
    const where = locate(value);
    return validId(site, id) && where?.site === site && where.id === id;
  }

  globalThis.TFVideoSites = { SITES, validId, locate, siteOfOrigin, videoUrlAllowed };
})();
