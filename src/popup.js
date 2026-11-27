const app = document.getElementById('app');
let state = { active: null, history: [] };
const expanded = new Set();
let renaming = null;
let flashId = null;

const REASONS = {
  you: 'Removed on YouTube',
  popup: 'Removed here',
  missing: 'Missing when you came back',
};

// ---------- tiny DOM helpers ----------

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  play: 'M8 5.5v13l10.5-6.5z',
  archive: 'M4 8h16v11a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1zM3 4h18v4H3zM10 12h4',
  close: 'M18 6 6 18M6 6l12 12',
  pin: 'M7 4h10a1 1 0 0 1 1 1v15l-6-4-6 4V5a1 1 0 0 1 1-1z',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12M9 7V4h6v3',
  chevron: 'm9 6 6 6-6 6',
  undo: 'M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  list: 'M4 6h12M4 12h12M4 18h8M17 15v6l4.5-3z',
  transfer: 'M7 20V5M3 9l4-4 4 4M17 4v15M13 15l4 4 4-4',
};

function icon(name, cls = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  if (cls) svg.setAttribute('class', cls);
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', ICONS[name]);
  svg.append(p);
  return svg;
}

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k);
  return el;
}

const iconBtn = (name, label, onclick, cls = '') =>
  h('button', { class: `icon ${cls}`.trim(), title: label, 'aria-label': label, onclick }, icon(name));

// ---------- formatting ----------

function ago(ts) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

function totalDuration(items) {
  let sec = 0;
  for (const i of items) {
    const parts = (i.duration || '').split(':').map(Number);
    if (!parts.length || parts.some(Number.isNaN)) continue;
    sec += parts.reduce((acc, n) => acc * 60 + n, 0);
  }
  if (!sec) return '';
  const hrs = Math.floor(sec / 3600);
  const min = Math.round((sec % 3600) / 60);
  return hrs ? `${hrs}h ${min}m` : `${min}m`;
}

const meta = (...parts) => parts.filter(Boolean).join(' · ');
const shortName = (s) => {
  const n = RQ.sessionLabel(s);
  return n.length > 28 ? n.slice(0, 27) + '…' : n;
};

// ---------- feedback: snackbar with undo ----------

const snackEl = document.getElementById('snack');
let snackTimer = null;

function snack(message, onUndo) {
  clearTimeout(snackTimer);
  snackEl.replaceChildren(h('span', { class: 'msg' }, message));
  if (onUndo) snackEl.append(h('button', { class: 'action', onclick: () => { hideSnack(); onUndo(); } }, 'Undo'));
  snackEl.append(iconBtn('close', 'Dismiss', hideSnack, 'snack-close'));
  snackEl.classList.add('show');
  snackTimer = setTimeout(hideSnack, onUndo ? 6000 : 3000);
}

function hideSnack() {
  clearTimeout(snackTimer);
  snackEl.classList.remove('show');
}
snackEl.addEventListener('mouseenter', () => clearTimeout(snackTimer));
snackEl.addEventListener('mouseleave', () => { if (snackEl.classList.contains('show')) snackTimer = setTimeout(hideSnack, 3000); });

// Every change goes through here: update, redraw right away, persist, confirm.
async function commit(message, mutate, { undo = true } = {}) {
  const before = JSON.parse(JSON.stringify(state));
  mutate();
  render();
  await RQ.save(state);
  if (!message) return;
  snack(message, undo ? async () => {
    state = before;
    flashId = null;
    render();
    await RQ.save(state);
    snack('Undone');
  } : null);
}

// Collapse a row out before it disappears, so you can see what went.
async function leave(el) {
  if (!el || !el.animate || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const h0 = el.offsetHeight;
  el.style.overflow = 'hidden';
  await el.animate(
    [{ height: `${h0}px`, opacity: 1 }, { height: '0px', opacity: 0, marginTop: '0px', marginBottom: '0px' }],
    { duration: 180, easing: 'cubic-bezier(.2,0,0,1)', fill: 'forwards' }).finished.catch(() => {});
}

const rowOf = (e, sel) => e?.currentTarget?.closest(sel);

// ---------- actions ----------

const openVideo = (id) => chrome.tabs.create({ url: `https://www.youtube.com/watch?v=${id}` });

function openQueue(items) {
  if (items.length) chrome.tabs.create({ url: RQ.restoreUrl(items.map((i) => i.id)) });
}

async function removeItem(id, e) {
  const it = state.active.items.find((x) => x.id === id);
  if (!it) return;
  await leave(rowOf(e, '.video'));
  commit('Removed from saved queue', () => {
    const s = state.active;
    s.items = s.items.filter((x) => x.id !== id);
    s.removed = [{ ...it, removedAt: Date.now(), reason: 'popup' }, ...s.removed.filter((r) => r.id !== id)];
    s.updatedAt = Date.now();
  });
}

async function undoRemove(id, e) {
  await leave(rowOf(e, '.video'));
  commit('Put back in queue', () => {
    const s = state.active;
    const it = s.removed.find((x) => x.id === id);
    if (!it) return;
    s.removed = s.removed.filter((x) => x.id !== id);
    delete it.removedAt;
    delete it.reason;
    if (!s.items.some((x) => x.id === id)) s.items.push(it);
    s.updatedAt = Date.now();
  });
}

async function archiveCurrent() {
  const s = state.active;
  if (!s) return;
  await leave(document.querySelector('.videos.current'));
  flashId = s.id;
  commit('Moved to previous queues', () => RQ.archive(state));
  setTimeout(() => document.querySelector('.session.flash')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 50);
}

async function restoreFromHistory(id) {
  await commit(null, () => {
    const i = state.history.findIndex((s) => s.id === id);
    if (i === -1) return;
    const [s] = state.history.splice(i, 1);
    delete s.archivedAt;
    RQ.archive(state);
    s.updatedAt = Date.now();
    state.active = s;
  });
  openQueue(state.active?.items || []);
}

function togglePin(id) {
  const s = state.history.find((x) => x.id === id);
  if (!s) return;
  const next = !s.pinned;
  commit(next ? 'Kept. It won’t be auto-removed' : 'No longer kept', () => { s.pinned = next; });
}

async function deleteSession(id, e) {
  const s = state.history.find((x) => x.id === id);
  if (!s) return;
  await leave(rowOf(e, '.session'));
  expanded.delete(id);
  commit(`Deleted “${shortName(s)}”`, () => {
    state.history = state.history.filter((x) => x.id !== id);
  });
}

function commitRename(id, value) {
  renaming = null;
  const s = state.active?.id === id ? state.active : state.history.find((x) => x.id === id);
  const name = value.trim().slice(0, 80);
  if (!s || name === s.name) return render();
  commit(null, () => { s.name = name; });
}

// ---------- rendering ----------

function thumb(it, { played = false, overlay = null } = {}) {
  return h('div', { class: 'thumb' },
    h('img', { src: `https://i.ytimg.com/vi/${it.id}/mqdefault.jpg`, alt: '', loading: 'lazy' }),
    overlay || (it.duration ? h('span', { class: 'dur' }, it.duration) : null),
    played ? h('span', { class: 'played' }) : null);
}

function videoRow(it, action, { showReason = false } = {}) {
  return h('li', { class: 'video' },
    h('button', { class: 'row', title: it.title || it.id, onclick: () => openVideo(it.id) },
      thumb(it, { played: !!it.watchedAt }),
      h('div', { class: 'text' },
        h('div', { class: 'title' }, it.title || it.id),
        h('div', { class: 'sub' }, showReason ? REASONS[it.reason] || it.channel : it.channel))),
    action);
}

function nameEl(s) {
  if (renaming === s.id) {
    const input = h('input', {
      class: 'rename', value: s.name, placeholder: RQ.sessionLabel({ ...s, name: '' }), maxlength: '80',
      'aria-label': 'Queue name',
      onclick: (e) => e.stopPropagation(),
      onkeydown: (e) => {
        if (e.key === 'Enter') commitRename(s.id, input.value);
        if (e.key === 'Escape') { renaming = null; render(); }
      },
      onblur: () => { if (renaming === s.id) commitRename(s.id, input.value); },
    });
    setTimeout(() => { input.focus(); input.select(); }, 0);
    return input;
  }
  return h('span', {
    class: 'name', title: 'Click to rename', tabindex: '0',
    onclick: (e) => { e.stopPropagation(); renaming = s.id; render(); },
    onkeydown: (e) => { if (e.key === 'Enter') { renaming = s.id; render(); } },
  }, RQ.sessionLabel(s));
}

function emptyState(iconName, text) {
  return h('div', { class: 'empty' }, icon(iconName), h('p', {}, text));
}

function currentSection() {
  const s = state.active;
  const sec = h('section', {});
  if (!s || !s.items.length) {
    sec.append(
      h('div', { class: 'label' }, 'Current queue'),
      emptyState('list', 'Use "Add to queue" on YouTube as usual. Your queue shows up here and comes back if YouTube drops it.'));
    if (s && s.removed.length) sec.append(removedBlock(s));
    return sec;
  }
  sec.append(
    h('div', { class: 'label' }, 'Current queue'),
    h('div', { class: 'qhead' },
      h('div', { class: 'qinfo' },
        h('div', { class: 'qname' }, nameEl(s)),
        h('div', { class: 'sub' }, meta(RQ.plural(s.items.length, 'video'), totalDuration(s.items), `updated ${ago(s.updatedAt)}`))),
      h('div', { class: 'qactions' },
        iconBtn('archive', 'Move to previous queues', archiveCurrent),
        h('button', {
          class: 'filled', onclick: () => openQueue(s.items),
          title: s.items.length > RQ.MAX_RESTORE ? `Opens the first ${RQ.MAX_RESTORE} on YouTube` : 'Open on YouTube',
        }, icon('play', 'solid'), 'Play all'))),
    h('ul', { class: 'videos current' }, s.items.map((it) =>
      videoRow(it, iconBtn('close', 'Remove from saved queue', (e) => removeItem(it.id, e), 'hover')))));
  if (s.removed.length) sec.append(removedBlock(s));
  return sec;
}

function removedBlock(s) {
  const open = expanded.has('removed');
  return h('div', { class: 'removed' },
    h('button', {
      class: 'disclose' + (open ? ' open' : ''), 'aria-expanded': String(open),
      onclick: () => { open ? expanded.delete('removed') : expanded.add('removed'); render(); },
    }, icon('chevron'), 'Removed', h('span', { class: 'count' }, s.removed.length)),
    open ? h('ul', { class: 'videos' }, s.removed.map((it) =>
      videoRow(it, iconBtn('undo', 'Put back', (e) => undoRemove(it.id, e), 'hover'), { showReason: true }))) : null);
}

function historySection() {
  const sec = h('section', {},
    h('div', { class: 'label' }, 'Previous queues', state.history.length ? h('span', { class: 'count' }, state.history.length) : null));
  if (!state.history.length) {
    sec.append(emptyState('archive', `Past queues land here. The last ${RQ.MAX_HISTORY} are kept, plus any you bookmark.`));
    return sec;
  }
  for (const s of state.history) {
    const open = expanded.has(s.id);
    const first = s.items[0];
    const toggle = () => { open ? expanded.delete(s.id) : expanded.add(s.id); render(); };
    sec.append(h('div', { class: 'session' + (open ? ' open' : '') + (flashId === s.id ? ' flash' : '') },
      h('div', { class: 'srow', role: 'button', tabindex: '0', 'aria-expanded': String(open), onclick: toggle,
        onkeydown: (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) toggle(); } },
        h('div', { class: 'stack' }, first
          ? thumb(first, { overlay: h('span', { class: 'cover' }, icon('list'), String(s.items.length)) })
          : h('div', { class: 'thumb' })),
        h('div', { class: 'text' },
          h('div', { class: 'title' }, nameEl(s), s.pinned ? icon('pin', 'pinned') : null),
          h('div', { class: 'sub' }, meta(RQ.plural(s.items.length, 'video'), totalDuration(s.items), ago(s.archivedAt || s.updatedAt)))),
        h('div', { class: 'sactions', onclick: (e) => e.stopPropagation() },
          iconBtn('pin', s.pinned ? 'Stop keeping' : 'Keep (never auto-removed)', () => togglePin(s.id), s.pinned ? 'on' : ''),
          iconBtn('trash', 'Delete', (e) => deleteSession(s.id, e)),
          iconBtn('play', 'Make current and play', () => restoreFromHistory(s.id), 'play'))),
      open ? h('ul', { class: 'videos nested' }, s.items.map((it) => videoRow(it, null))) : null));
  }
  return sec;
}

function render() {
  const scroller = document.scrollingElement || document.documentElement;
  const y = scroller.scrollTop;
  app.replaceChildren(currentSection(), historySection());
  scroller.scrollTop = y;
  if (flashId) setTimeout(() => { flashId = null; }, 0); // highlight plays once
}

// ---------- wiring ----------

const header = document.querySelector('header');
const backupBtn = document.getElementById('backup');
backupBtn.append(icon('transfer'));
backupBtn.addEventListener('click', () => { chrome.runtime.openOptionsPage(); window.close(); });
window.addEventListener('scroll', () => header.classList.toggle('scrolled', window.scrollY > 0), { passive: true });

// Changes from YouTube tabs (the queue updating live) show up while the popup is open.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[RQ.KEY]) return;
  const next = RQ.normalize(changes[RQ.KEY].newValue);
  if (JSON.stringify(next) === JSON.stringify(state)) return; // our own write, already drawn
  state = next;
  if (!renaming) render();
});

RQ.load().then((s) => { state = s; render(); });
