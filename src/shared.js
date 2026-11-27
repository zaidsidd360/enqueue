// Shared storage + model helpers. Loaded by the content script and the popup.
(() => {
  const KEY = 'enqueue';
  const MAX_HISTORY = 10;   // unpinned past queues kept; pinned ones are never pruned
  const MAX_RESTORE = 50;   // YouTube's watch_videos endpoint caps around 50 ids
  const MAX_REMOVED = 100;  // removed items remembered per queue

  const now = () => Date.now();
  const uid = () => Math.random().toString(36).slice(2, 8) + now().toString(36);
  const isVideoId = (id) => typeof id === 'string' && /^[\w-]{11}$/.test(id);
  // YouTube's badge sometimes repeats its text ("13:3113:31"): keep the first timestamp.
  const cleanDuration = (d) => (String(d || '').match(/\d{1,2}(?::\d{2}){1,2}/) || [''])[0];

  function cleanItem(i) {
    if (!i || !isVideoId(i.id)) return null;
    const out = {
      id: i.id,
      title: String(i.title || ''),
      channel: String(i.channel || ''),
      duration: cleanDuration(i.duration),
      addedAt: Number(i.addedAt) || now(),
    };
    if (i.watchedAt) out.watchedAt = Number(i.watchedAt);
    if (i.removedAt) out.removedAt = Number(i.removedAt);
    if (i.reason) out.reason = String(i.reason);
    return out;
  }

  function cleanSession(s) {
    if (!s || typeof s !== 'object') return null;
    const t = now();
    const out = {
      id: String(s.id || uid()),
      name: String(s.name || ''),
      createdAt: Number(s.createdAt) || t,
      updatedAt: Number(s.updatedAt) || Number(s.createdAt) || t,
      pinned: !!s.pinned,
      items: (Array.isArray(s.items) ? s.items : []).map(cleanItem).filter(Boolean),
      removed: (Array.isArray(s.removed) ? s.removed : []).map(cleanItem).filter(Boolean),
    };
    if (s.archivedAt) out.archivedAt = Number(s.archivedAt);
    return out;
  }

  function normalize(raw) {
    const s = raw && typeof raw === 'object' ? raw : {};
    return {
      active: cleanSession(s.active),
      history: (Array.isArray(s.history) ? s.history : []).map(cleanSession).filter(Boolean),
    };
  }

  async function load() {
    const res = await chrome.storage.local.get(KEY);
    return normalize(res[KEY]);
  }

  function prune(state) {
    let unpinned = 0;
    state.history = state.history.filter((s) => s.pinned || ++unpinned <= MAX_HISTORY);
    for (const s of [state.active, ...state.history]) {
      if (s) s.removed = s.removed.slice(0, MAX_REMOVED);
    }
  }

  async function save(state) {
    prune(state);
    await chrome.storage.local.set({ [KEY]: state });
  }

  function newSession(items = []) {
    const t = now();
    return {
      id: uid(), name: '', createdAt: t, updatedAt: t, pinned: false,
      items: items.map((i) => ({ ...i, addedAt: i.addedAt || t })),
      removed: [],
    };
  }

  // Move the active queue into history (if it has anything worth keeping).
  function archive(state) {
    const a = state.active;
    if (a && (a.items.length || a.removed.length)) {
      state.history.unshift({ ...a, archivedAt: now() });
    }
    state.active = null;
  }

  function restoreUrl(ids) {
    const clean = ids.filter(isVideoId).slice(0, MAX_RESTORE);
    return 'https://www.youtube.com/watch_videos?video_ids=' + clean.join(',');
  }

  function sessionLabel(s) {
    if (s.name) return s.name;
    return new Date(s.createdAt).toLocaleString(undefined, {
      day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
    });
  }

  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  // ---------- backups (moving between browsers) ----------

  function makeBackup(state) {
    return JSON.stringify({ app: 'enqueue', version: 1, exportedAt: now(), active: state.active, history: state.history }, null, 2);
  }

  // Throws if the text isn't an Enqueue backup.
  function parseBackup(text) {
    let raw;
    try { raw = JSON.parse(text); } catch { throw new Error('not-json'); }
    if (!raw || typeof raw !== 'object' || (raw.app !== 'enqueue' && !Array.isArray(raw.history))) {
      throw new Error('not-enqueue');
    }
    const data = normalize(raw);
    data.exportedAt = Number(raw.exportedAt) || null;
    data.sessions = [data.active, ...data.history].filter((s) => s && (s.items.length || s.removed.length));
    if (!data.sessions.length) throw new Error('empty');
    return data;
  }

  // Adds queues from a backup without touching what's already here.
  // The backup's current queue becomes current only if this browser has none.
  function mergeBackup(state, data) {
    const have = new Set([state.active?.id, ...state.history.map((s) => s.id)].filter(Boolean));
    const added = [];
    let skipped = 0;
    for (const s of data.sessions) {
      if (have.has(s.id)) { skipped++; continue; }
      const copy = JSON.parse(JSON.stringify(s));
      if (s === data.active && (!state.active || !state.active.items.length)) {
        state.active = copy;
      } else {
        copy.archivedAt = copy.archivedAt || copy.updatedAt;
        state.history.push(copy);
      }
      have.add(copy.id);
      added.push(copy.id);
    }
    state.history.sort((a, b) => (b.archivedAt || b.updatedAt) - (a.archivedAt || a.updatedAt));
    prune(state);
    const kept = new Set([state.active?.id, ...state.history.map((s) => s.id)]);
    const imported = added.filter((id) => kept.has(id)).length;
    return { imported, skipped, overLimit: added.length - imported };
  }

  function summarize(sessions) {
    const videos = sessions.reduce((n, s) => n + s.items.length, 0);
    return { queues: sessions.length, videos };
  }

  globalThis.RQ = {
    KEY, MAX_HISTORY, MAX_RESTORE,
    now, uid, isVideoId, cleanDuration, normalize, load, save, newSession, archive,
    restoreUrl, sessionLabel, plural,
    makeBackup, parseBackup, mergeBackup, summarize,
  };
})();
