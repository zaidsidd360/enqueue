// Drives the popup in jsdom with a chrome.storage mock that behaves like Chrome's
// (onChanged fires in the page that wrote, asynchronously).
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');
const R = path.resolve(__dirname, '..');

let failed = 0;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  -> ' + detail}`);
  if (!cond) failed++;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const v = (n) => (n + '___________').slice(0, 11);

const html = fs.readFileSync(R + '/src/popup.html', 'utf8').replace(/<script[^>]*><\/script>/g, '');
const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'chrome-extension://x/src/popup.html' });
const w = dom.window;
const store = {};
const listeners = [];
const tabs = [];
w.chrome = {
  tabs: { create: (o) => tabs.push(o.url) },
  storage: {
    local: {
      get: async (k) => ({ [k]: store[k] && JSON.parse(JSON.stringify(store[k])) }),
      set: async (o) => {
        Object.assign(store, JSON.parse(JSON.stringify(o)));
        setTimeout(() => listeners.forEach((l) => l(Object.fromEntries(Object.entries(o).map(([k, val]) =>
          [k, { newValue: JSON.parse(JSON.stringify(val)) }])), 'local')), 5);
      },
    },
    onChanged: { addListener: (f) => listeners.push(f) },
  },
};
const now = Date.now();
store.enqueue = {
  active: { id: 'a', name: 'Today', createdAt: now, updatedAt: now,
    items: [{ id: v('A'), title: 'Alpha', channel: 'Ch', duration: '4:00', watchedAt: 1 }, { id: v('B'), title: 'Beta' }],
    removed: [{ id: v('C'), title: 'Gamma', reason: 'missing', removedAt: 1 }] },
  history: [{ id: 'h1', name: 'Old one', createdAt: now - 86400000, archivedAt: now - 3600000, items: [{ id: v('X'), title: 'Ex' }], removed: [] }],
};
w.eval(fs.readFileSync(R + '/src/shared.js', 'utf8'));
w.eval(fs.readFileSync(R + '/src/popup.js', 'utf8'));

const d = w.document;
const snack = () => (d.getElementById('snack').classList.contains('show') ? d.getElementById('snack').textContent : '');
const btn = (label, root = d) => [...root.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === label || b.textContent === label);
const sessions = () => [...d.querySelectorAll('.session')].map((s) => s.querySelector('.name').textContent);
const current = () => [...d.querySelectorAll('.videos.current .title')].map((t) => t.textContent);
const undo = async () => { btn('Undo', d.getElementById('snack')).click(); await wait(50); };

(async () => {
  await wait(50);
  check('no import/export in header', !d.getElementById('import') && !d.getElementById('export'));
  check('renders current queue', current().join() === 'Alpha,Beta', current().join());

  // Remove a video: immediate redraw + snackbar + undo.
  btn('Remove from saved queue').click();
  await wait(30);
  check('remove redraws immediately', current().join() === 'Beta', current().join());
  check('remove confirms', snack().includes('Removed from saved queue') && snack().includes('Undo'), snack());
  await undo();
  check('remove undo restores', current().join() === 'Alpha,Beta', current().join());
  check('undo confirms', snack() === 'Undone', snack());

  // Archive: current empties, history gains it at the top with a highlight.
  btn('Move to previous queues').click();
  await wait(30);
  check('archive redraws immediately', !d.querySelector('.videos.current') && sessions()[0] === 'Today', sessions().join());
  check('archived queue is highlighted', !!d.querySelector('.session.flash'));
  check('archive confirms', snack().includes('Moved to previous queues'), snack());
  check('archive persisted', store.enqueue.active === null && store.enqueue.history[0].name === 'Today');
  await undo();
  check('archive undo', current().join() === 'Alpha,Beta' && sessions().join() === 'Old one', sessions().join());

  // Delete a past queue: one click, gone at once, undo brings it back.
  btn('Delete').click();
  await wait(30);
  check('delete redraws immediately', sessions().length === 0, sessions().join());
  check('delete confirms with name', snack().includes('Deleted') && snack().includes('Old one'), snack());
  check('delete persisted', store.enqueue.history.length === 0);
  await undo();
  check('delete undo', sessions().join() === 'Old one' && store.enqueue.history.length === 1, sessions().join());

  // Keep (bookmark).
  btn('Keep (never auto-removed)').click();
  await wait(30);
  check('keep confirms', snack().includes('Kept'), snack());
  check('keep shows marker', !!d.querySelector('svg.pinned'));

  // Put back a removed video.
  d.querySelector('.disclose').click();
  await wait(10);
  btn('Put back').click();
  await wait(30);
  check('put back redraws', current().join() === 'Alpha,Beta,Gamma', current().join());
  check('put back confirms', snack().includes('Put back in queue'), snack());

  // Restore a past queue: becomes current, opens YouTube.
  btn('Make current and play').click();
  await wait(30);
  check('restore makes it current', current().join() === 'Ex', current().join());
  check('restore opens YouTube', tabs.at(-1)?.includes('watch_videos'), tabs.join());

  // Live change from a YouTube tab still updates an open popup.
  const st = JSON.parse(JSON.stringify(store.enqueue));
  st.active.items.push({ id: v('L'), title: 'Live add', addedAt: Date.now() });
  await w.chrome.storage.local.set({ enqueue: st });
  await wait(30);
  check('live updates from YouTube tabs show', current().includes('Live add'), current().join());

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
