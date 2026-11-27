// Enqueue content script.
//
// How it thinks:
//  - "Live": while a YouTube queue is on screen, every change between two stable
//    reads is applied to the saved queue. A video that disappears while the queue
//    still exists was removed by you; a new one was added by you.
//  - "Reconcile": the first time a queue shows up on a page (fresh load, or after
//    it was gone), it is compared with the saved queue. Same videos: silent.
//    Only new videos: accepted with a small note. Anything missing: you decide.
//  - A queue vanishing entirely never deletes anything. That's the case we exist for.
(() => {
  if (window.top !== window || !globalThis.RQ) return;
  const RQ = globalThis.RQ;

  // After the extension updates, the old copy of this script keeps running in open
  // tabs but can no longer save. Tell any older copy to stand down, then take over.
  document.dispatchEvent(new CustomEvent('enqueue:retire'));
  document.querySelectorAll('enqueue-ui').forEach((el) => el.remove());
  let stopped = false;
  let timer = null;
  const alive = () => { try { return !stopped && !!chrome.runtime?.id; } catch { return false; } };
  function shutdown() {
    stopped = true;
    clearInterval(timer);
    host?.remove();
  }
  document.addEventListener('enqueue:retire', shutdown);

  const TICK_MS = 1500;   // how often to look at the queue
  const SETTLE_MS = 700;  // two reads this far apart must agree before we trust them
  const GRACE_MS = 4000;  // wait this long after load before deciding "no queue"
  const startedAt = Date.now();

  let state = null;
  let trackedId = null;   // id of the saved queue this tab is syncing with
  let prev = null;        // ids from the last stable live read, null = no queue on screen
  let mode = 'init';      // init | idle | live | reconcile | paused
  let pending = null;     // queue snapshot waiting on a decision
  let offeredRestore = false;
  let busy = false;

  // ---------- reading YouTube's queue ----------

  function parseRow(row) {
    const a = row.querySelector('a#wc-endpoint') || row.querySelector('a[href*="watch?v="]');
    if (!a) return null;
    let url;
    try { url = new URL(a.getAttribute('href'), location.origin); } catch { return null; }
    const id = url.searchParams.get('v');
    if (!RQ.isVideoId(id)) return null;
    const t = row.querySelector('#video-title');
    const time = row.querySelector('ytd-thumbnail-overlay-time-status-renderer');
    return {
      id,
      list: url.searchParams.get('list') || '',
      title: ((t && (t.getAttribute('title') || t.textContent)) || '').trim(),
      channel: (row.querySelector('#byline')?.textContent || '').trim(),
      duration: RQ.cleanDuration(
        time?.querySelector('#text, .badge-shape-wiz__text, .yt-badge-shape__text')?.textContent || time?.textContent),
      selected: row.hasAttribute('selected'),
    };
  }

  const isVisible = (el) => el.getClientRects().length > 0;

  function readPanel(panel) {
    const items = [];
    const seen = new Set();
    let list = '';
    let current = null;
    for (const row of panel.querySelectorAll('ytd-playlist-panel-video-renderer')) {
      if (row.hidden) continue;
      const r = parseRow(row);
      if (!r || seen.has(r.id)) continue;
      seen.add(r.id);
      list ||= r.list;
      if (r.selected) current = r.id;
      items.push({ id: r.id, title: r.title, channel: r.channel, duration: r.duration });
    }
    return { items, list, current };
  }

  // Preferred source: YouTube's playlist manager, published by bridge.js (runs in
  // the page). It knows the queue on every page, including home and search where
  // the miniplayer doesn't render the list.
  function readFromBridge() {
    const root = document.documentElement;
    if (!root.hasAttribute('data-enqueue-bridge')) return undefined;
    try {
      const q = JSON.parse(root.getAttribute('data-enqueue-queue') || 'null');
      if (!q || !Array.isArray(q.items)) return null;
      const items = q.items.filter((i) => RQ.isVideoId(i.id))
        .map((i) => ({ ...i, duration: RQ.cleanDuration(i.duration) }));
      return items.length ? { items, list: q.list || '', current: q.current || null } : null;
    } catch {
      return undefined;
    }
  }

  // Fallback: the queue list YouTube renders on watch pages. Queue lists are
  // temporary "TL..." playlists (TLPQ for the queue, TLGG for watch_videos restores).
  // Regular playlists, mixes and Watch Later are ignored.
  function readFromDom() {
    const onWatch = location.pathname === '/watch';
    const panels = [...document.querySelectorAll('ytd-playlist-panel-renderer')].filter((p) => {
      const inWatch = !!p.closest('ytd-watch-flexy');
      // Off the watch page the watch panel is hidden and stale, so only trust visible panels.
      return onWatch ? inWatch : !inWatch && isVisible(p);
    });
    let best = null;
    for (const p of panels) {
      const q = readPanel(p);
      if (!q.items.length) continue;
      const inMini = !!p.closest('ytd-miniplayer');
      const isQueue = q.list ? q.list.startsWith('TL') : inMini;
      if (!isQueue) continue;
      const score = (isVisible(p) ? 1e6 : 0) + q.items.length;
      if (!best || score > best.score) best = { ...q, score };
    }
    return best;
  }

  function readQueue() {
    const q = readFromBridge();
    return q === undefined ? readFromDom() : q;
  }

  const sig = (q) => (q ? q.items.map((i) => i.id).join(',') : '');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function stableRead() {
    const a = readQueue();
    await sleep(SETTLE_MS);
    const b = readQueue();
    return sig(a) === sig(b) ? { q: b } : null;
  }

  // ---------- applying changes to the saved queue ----------

  // prevIds: what we believed was in the queue before. q: what is there now.
  function applyDiff(prevIds, q, reason) {
    const s = state.active;
    const t = Date.now();
    const before = JSON.stringify([s.items, s.removed]);
    const pos = new Map(q.items.map((it, i) => [it.id, i]));
    const was = new Set(prevIds);

    for (const id of prevIds) {
      if (pos.has(id)) continue;
      const i = s.items.findIndex((x) => x.id === id);
      if (i === -1) continue;
      const [it] = s.items.splice(i, 1);
      s.removed = [{ ...it, removedAt: t, reason }, ...s.removed.filter((r) => r.id !== id)];
    }
    for (const it of q.items) {
      const ex = s.items.find((x) => x.id === it.id);
      if (ex) {
        if (it.title) ex.title = it.title;
        if (it.channel) ex.channel = it.channel;
        if (it.duration) ex.duration = it.duration;
      } else if (!was.has(it.id)) {
        // Genuinely new. (Something in `was` but not saved was removed in the popup: leave it out.)
        s.items.push({ ...it, addedAt: t });
        s.removed = s.removed.filter((r) => r.id !== it.id);
      }
    }
    if (q.current) {
      const c = s.items.find((x) => x.id === q.current);
      if (c && !c.watchedAt) c.watchedAt = t;
    }
    const at = (x) => (pos.has(x.id) ? pos.get(x.id) : 1e9);
    s.items.sort((a, b) => at(a) - at(b));

    const changed = JSON.stringify([s.items, s.removed]) !== before;
    if (changed) s.updatedAt = t;
    return changed;
  }

  // Resolves true only once the queue is really stored. Confirmations wait for it.
  async function persist() {
    try {
      if (!alive()) throw new Error('stale');
      await RQ.save(state);
      return true;
    } catch {
      if (!alive()) {
        shutdown();
        stopped = false; // keep the UI alive long enough to explain
        toast('Enqueue was updated. Reload this page to keep saving your queue.',
          { label: 'Reload', onClick: () => location.reload() }, 0);
        stopped = true;
      } else {
        toast('Couldn\u2019t save your queue. Try again.');
      }
      return false;
    }
  }

  function goLive(q) {
    prev = q.items.map((i) => i.id);
    trackedId = state.active.id;
    mode = 'live';
    pending = null;
  }

  function diffAgainstSaved(q) {
    const saved = state.active ? state.active.items : [];
    const cur = new Set(q.items.map((i) => i.id));
    const savedIds = new Set(saved.map((i) => i.id));
    return {
      saved,
      missing: saved.filter((i) => !cur.has(i.id)),
      added: q.items.filter((i) => !savedIds.has(i.id)),
    };
  }

  function reconcile(q) {
    const { saved, missing, added } = diffAgainstSaved(q);
    if (!saved.length || !missing.length) {
      if (!state.active) state.active = RQ.newSession();
      const changed = applyDiff(saved.map((i) => i.id), q, 'you');
      goLive(q);
      if (changed) persist();
      if (saved.length && added.length) {
        toast(`${RQ.plural(added.length, 'new video')} added to your saved queue`);
      }
      return;
    }
    mode = 'reconcile';
    pending = q;
    showBanner();
  }

  // ---------- decisions ----------

  // Every choice closes the card first, then confirms once the save has landed.
  async function restoreMissing() {
    clearMain();
    const s = state.active;
    const t = Date.now();
    for (const it of pending.items) {
      if (!s.items.some((x) => x.id === it.id)) s.items.push({ ...it, addedAt: t });
    }
    s.updatedAt = t;
    const ids = s.items.map((i) => i.id);
    if (!(await persist())) return;
    const n = Math.min(ids.length, RQ.MAX_RESTORE);
    toast(`Restoring ${RQ.plural(n, 'video')}\u2026`);
    location.href = RQ.restoreUrl(ids);
  }

  async function keepCurrent() {
    clearMain();
    const q = pending;
    applyDiff(state.active.items.map((i) => i.id), q, 'missing');
    goLive(q);
    if (await persist()) toast('Saved queue now matches YouTube');
  }

  async function startNew() {
    clearMain();
    const q = pending;
    RQ.archive(state);
    state.active = RQ.newSession(q.items);
    goLive(q);
    if (await persist()) toast('Previous queue saved to history');
  }

  function decideLater() {
    mode = 'paused';
    showChip();
  }

  function offerRestore() {
    const s = state.active;
    if (!s || !s.items.length) return;
    const key = 'enqueue:dismissed';
    const stamp = `${s.id}:${s.updatedAt}`;
    try { if (sessionStorage.getItem(key) === stamp) return; } catch {}
    showPill(s.items.length, () => {
      location.href = RQ.restoreUrl(s.items.map((i) => i.id));
    }, () => {
      try { sessionStorage.setItem(key, stamp); } catch {}
      clearMain();
    });
  }

  // ---------- main loop ----------

  function handle(res) {
    const q = res.q;
    if (!q) {
      prev = null;
      if (mode === 'live') mode = 'idle';
      if (mode === 'reconcile' || mode === 'paused') { clearMain(); mode = 'idle'; pending = null; }
      if (Date.now() - startedAt > GRACE_MS) {
        if (mode === 'init') mode = 'idle';
        if (!offeredRestore) { offeredRestore = true; offerRestore(); }
      }
      return;
    }
    if (!offeredRestore) offeredRestore = true;
    if (mainKind === 'pill') clearMain();

    if (mode === 'reconcile' || mode === 'paused') {
      if (sig(q) !== sig(pending)) {
        pending = q;
        if (!diffAgainstSaved(q).missing.length) { clearMain(); mode = 'idle'; reconcile(q); }
        else if (mode === 'reconcile') showBanner();
      }
      return;
    }
    if (!prev || !state.active || trackedId !== state.active.id) return reconcile(q);
    if (applyDiff(prev, q, 'you')) persist();
    prev = q.items.map((i) => i.id);
  }

  async function tick() {
    if (!alive()) return shutdown();
    if (busy || !state || document.hidden) return;
    busy = true;
    try {
      const res = await stableRead();
      if (res) handle(res);
    } catch (e) {
      console.debug('[Enqueue]', e);
    } finally {
      busy = false;
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (stopped || area !== 'local' || !changes[RQ.KEY]) return;
    state = RQ.normalize(changes[RQ.KEY].newValue);
    // The popup switched or archived the queue: re-check what's on screen against it.
    if (mode === 'live' && (!state.active || state.active.id !== trackedId)) {
      prev = null;
      mode = 'idle';
    }
  });

  RQ.load().then((s) => {
    if (stopped) return;
    state = s;
    tick();
    timer = setInterval(tick, TICK_MS);
  });

  // ---------- UI (shadow DOM, bottom-left like YouTube's own snackbars) ----------

  let host, mainSlot, toastSlot, mainKind = null;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICONS = {
    close: 'M18 6 6 18M6 6l12 12',
    queue: 'M3 6h13M3 12h9M3 18h9M16 13v8l6-4z',
  };

  function icon(name, size = 20) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', size);
    svg.setAttribute('height', size);
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', ICONS[name]);
    svg.append(path);
    return svg;
  }

  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else el.setAttribute(k, v);
    }
    for (const k of kids.flat()) if (k != null && k !== false) el.append(k);
    return el;
  }

  function mount() {
    if (stopped) return;
    if (!host || !host.isConnected) {
      host = document.createElement('enqueue-ui');
      const root = host.attachShadow({ mode: 'open' });
      root.append(h('style', {}, CSS));
      mainSlot = h('div', { class: 'slot' });
      toastSlot = h('div', { class: 'slot' });
      root.append(h('div', { class: 'wrap' }, toastSlot, mainSlot));
      document.documentElement.append(host);
    }
    host.classList.toggle('dark', document.documentElement.hasAttribute('dark'));
  }

  function setMain(kind, node) {
    if (stopped) return;
    mount();
    mainKind = kind;
    mainSlot.replaceChildren(node);
  }

  function clearMain() {
    mainKind = null;
    if (mainSlot) mainSlot.replaceChildren();
  }

  // Snackbars always have a close button. ms = 0 keeps one up until closed.
  function toast(text, action = null, ms = 5000) {
    if (stopped) return;
    mount();
    const el = h('div', { class: 'snack' }, h('span', { class: 'msg' }, text));
    const hide = () => { el.classList.add('out'); setTimeout(() => el.remove(), 200); };
    if (action) el.append(h('button', { class: 'action', onclick: () => { hide(); action.onClick(); } }, action.label));
    el.append(closeBtn(hide, 'Dismiss'));
    toastSlot.replaceChildren(el);
    if (ms) setTimeout(hide, ms);
  }

  const closeBtn = (onclick, label) =>
    h('button', { class: 'icon', 'aria-label': label, title: label, onclick }, icon('close'));

  function videoList(items, max = 4) {
    const rows = items.slice(0, max).map((i) =>
      h('a', { class: 'vid', href: `https://www.youtube.com/watch?v=${i.id}`, target: '_blank', rel: 'noopener' },
        h('span', { class: 'thumb' },
          h('img', { src: `https://i.ytimg.com/vi/${i.id}/mqdefault.jpg`, alt: '', loading: 'lazy' }),
          i.duration ? h('span', { class: 'dur' }, i.duration) : null),
        h('span', { class: 'txt' },
          h('span', { class: 'title' }, i.title || i.id),
          i.channel ? h('span', { class: 'sub' }, i.channel) : null)));
    if (items.length > max) rows.push(h('div', { class: 'more' }, `and ${items.length - max} more`));
    return h('div', { class: 'list' }, rows);
  }

  function showBanner() {
    const { missing, added } = diffAgainstSaved(pending);
    const card = h('div', { class: 'card', role: 'dialog', 'aria-label': 'Enqueue: queue changed' },
      h('div', { class: 'head' },
        h('span', { class: 'mark' }, icon('queue', 18)),
        h('span', { class: 'heading' }, 'Your queue changed'),
        closeBtn(decideLater, 'Decide later')),
      h('div', { class: 'body' },
        h('div', { class: 'label' }, 'Missing', h('span', { class: 'count' }, missing.length)),
        videoList(missing),
        added.length ? h('div', { class: 'label' }, 'New', h('span', { class: 'count' }, added.length)) : null,
        added.length ? videoList(added) : null),
      h('div', { class: 'actions' },
        h('button', { class: 'text', onclick: startNew, title: 'Move the saved queue to history' }, 'Start new'),
        h('button', { class: 'tonal', onclick: keepCurrent, title: 'Saved queue follows what YouTube has now' }, 'Keep current'),
        h('button', { class: 'filled', onclick: restoreMissing, title: 'Rebuild the queue with everything' }, 'Restore')));
    setMain('banner', card);
  }

  function showChip() {
    const n = pending ? diffAgainstSaved(pending).missing.length : 0;
    setMain('chip', h('div', { class: 'snack' },
      h('span', { class: 'msg' }, `${RQ.plural(n, 'video')} missing from your queue`),
      h('button', { class: 'action', onclick: () => { mode = 'reconcile'; showBanner(); } }, 'Review'),
      closeBtn(clearMain, 'Dismiss')));
  }

  function showPill(n, onRestore, onDismiss) {
    const extra = n > RQ.MAX_RESTORE ? ` (first ${RQ.MAX_RESTORE})` : '';
    setMain('pill', h('div', { class: 'snack' },
      h('span', { class: 'msg' }, `Your queue had ${RQ.plural(n, 'video')}${extra}`),
      h('button', { class: 'action', onclick: onRestore }, 'Restore'),
      closeBtn(onDismiss, 'Dismiss')));
  }

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .wrap {
      position: fixed; left: 24px; bottom: 24px; z-index: 2147483000;
      display: flex; flex-direction: column; gap: 8px; align-items: flex-start;
      font-family: "Roboto", "Arial", sans-serif; font-size: 14px; line-height: 20px;
      -webkit-font-smoothing: antialiased;
      --bg: #fff; --fg: #0f0f0f; --muted: #606060; --tonal: rgba(0,0,0,.05); --tonal-hover: rgba(0,0,0,.1);
      --line: rgba(0,0,0,.1); --snack-bg: #0f0f0f; --snack-fg: #fff; --link: #3ea6ff;
    }
    :host(.dark) .wrap {
      --bg: #212121; --fg: #f1f1f1; --muted: #aaa; --tonal: rgba(255,255,255,.1); --tonal-hover: rgba(255,255,255,.2);
      --line: rgba(255,255,255,.1); --snack-bg: #f1f1f1; --snack-fg: #0f0f0f; --link: #065fd4;
    }
    .slot:empty { display: none; }
    @keyframes rise { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
    .card, .snack { animation: rise .2s cubic-bezier(.2,0,0,1); }
    @media (prefers-reduced-motion: reduce) { .card, .snack { animation: none; } }

    button { font: inherit; font-weight: 500; cursor: pointer; border: 0; background: none; color: inherit; }
    button:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
    button.icon {
      width: 36px; height: 36px; border-radius: 50%; display: grid; place-items: center;
      color: inherit; opacity: .8; flex-shrink: 0;
    }
    button.icon:hover { background: var(--tonal); opacity: 1; }
    svg { fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }

    /* snackbar: same shape and colors as YouTube's own */
    .snack {
      display: flex; align-items: center; gap: 4px; min-height: 48px; max-width: 480px;
      padding: 6px 6px 6px 16px; border-radius: 12px;
      background: var(--snack-bg); color: var(--snack-fg);
      box-shadow: 0 4px 16px rgba(0,0,0,.2);
      transition: opacity .2s;
    }
    .snack.out { opacity: 0; }
    .snack .msg { padding: 8px 8px 8px 0; flex: 1; }
    .snack .action {
      color: var(--link); padding: 0 12px; height: 36px; border-radius: 18px; white-space: nowrap;
    }
    .snack .action:hover { background: rgba(127,127,127,.18); }
    .snack button.icon:hover { background: rgba(127,127,127,.18); }

    /* decision card */
    .card {
      width: 360px; max-height: min(560px, 70vh); display: flex; flex-direction: column;
      background: var(--bg); color: var(--fg); border-radius: 12px;
      box-shadow: 0 4px 32px rgba(0,0,0,.16), 0 0 0 1px var(--line);
    }
    .head { display: flex; align-items: center; gap: 10px; padding: 8px 6px 4px 16px; }
    .mark { display: grid; place-items: center; color: var(--muted); }
    .heading { flex: 1; font-size: 16px; line-height: 22px; font-weight: 500; }
    .body { overflow: auto; padding: 0 8px 4px; }
    .label {
      display: flex; align-items: center; gap: 6px; padding: 12px 8px 4px;
      font-size: 12px; line-height: 16px; font-weight: 500; color: var(--muted);
    }
    .count {
      min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px; display: inline-grid; place-items: center;
      background: var(--tonal); color: var(--fg); font-size: 11px;
    }
    .list { display: flex; flex-direction: column; }
    .vid {
      display: flex; gap: 10px; align-items: center; padding: 4px 8px; border-radius: 8px;
      color: inherit; text-decoration: none;
    }
    .vid:hover { background: var(--tonal); }
    .thumb { position: relative; width: 80px; height: 45px; flex-shrink: 0; border-radius: 6px; overflow: hidden; background: var(--tonal); }
    .thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .dur {
      position: absolute; right: 3px; bottom: 3px; padding: 0 4px; border-radius: 4px;
      background: rgba(0,0,0,.8); color: #fff; font-size: 11px; line-height: 15px; font-weight: 500;
    }
    .txt { min-width: 0; display: flex; flex-direction: column; }
    .title {
      font-size: 13px; line-height: 18px; font-weight: 500;
      display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
    }
    .sub { font-size: 12px; line-height: 16px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .more { padding: 4px 8px 0; font-size: 12px; color: var(--muted); }
    .actions { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 12px 12px; border-top: 1px solid var(--line); margin-top: 8px; }
    .actions button { height: 36px; padding: 0 16px; border-radius: 18px; white-space: nowrap; }
    .actions .text:hover { background: var(--tonal); }
    .actions .tonal { background: var(--tonal); }
    .actions .tonal:hover { background: var(--tonal-hover); }
    .actions .filled { background: var(--fg); color: var(--bg); }
    .actions .filled:hover { opacity: .88; }
  `;
})();
