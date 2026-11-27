// Runs in YouTube's own page context (manifest "world": "MAIN").
//
// YouTube keeps the queue in its playlist manager on every page (home, search,
// watch). The miniplayer doesn't render the list, so reading the DOM misses
// queues built from the home page. This script reads the manager and publishes a
// compact snapshot on <html data-enqueue-queue="...">, which the extension's
// content script reads. Nothing is sent anywhere.
(() => {
  const ATTR = 'data-enqueue-queue';
  const READY = 'data-enqueue-bridge';
  let last = null;

  const text = (t) => (t ? t.simpleText || (t.runs || []).map((r) => r.text).join('') : '');

  function read() {
    const pm = document.querySelector('yt-playlist-manager');
    if (!pm || typeof pm.getPlaylistData !== 'function') return undefined; // unknown: let the DOM reader decide
    let d;
    try { d = pm.getPlaylistData(); } catch { return undefined; }
    // Only temporary lists: TLPQ is the queue, TLGG is a watch_videos restore.
    if (!d || !Array.isArray(d.contents) || !String(d.playlistId || '').startsWith('TL')) return null;
    const items = [];
    let current = null;
    for (const c of d.contents) {
      const v = c && c.playlistPanelVideoRenderer;
      if (!v || !v.videoId) continue;
      if (v.selected) current = v.videoId;
      items.push({
        id: v.videoId,
        title: text(v.title),
        channel: text(v.shortBylineText) || text(v.longBylineText),
        duration: text(v.lengthText),
      });
    }
    return items.length ? { list: d.playlistId, items, current } : null;
  }

  function publish() {
    const q = read();
    const root = document.documentElement;
    if (q === undefined) {
      if (root.hasAttribute(READY)) { root.removeAttribute(READY); root.removeAttribute(ATTR); last = null; }
      return;
    }
    const json = JSON.stringify(q);
    if (json === last && root.hasAttribute(READY)) return;
    last = json;
    root.setAttribute(ATTR, json);
    root.setAttribute(READY, '1');
  }

  // A newer copy (after an extension update) replaces the older one.
  if (window.__enqueueBridge) clearInterval(window.__enqueueBridge);
  publish();
  window.__enqueueBridge = setInterval(publish, 500);
})();
