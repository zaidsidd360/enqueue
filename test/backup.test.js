// Export from "browser A", import into "browser B" through the real backup page.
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
const sess = (id, name, ids, extra = {}) => ({ id, name, createdAt: 1700000000000, updatedAt: 1700000000000,
  items: ids.map((x) => ({ id: v(x), title: 'T' + x })), removed: [], ...extra });

function browser(initial) {
  const html = fs.readFileSync(R + '/src/backup.html', 'utf8').replace(/<script[^>]*><\/script>/g, '');
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'chrome-extension://x/src/backup.html' });
  const w = dom.window;
  const store = { enqueue: initial };
  const listeners = [];
  const downloads = [];
  w.URL.createObjectURL = (blob) => { downloads.push(blob); return 'blob:x'; };
  w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = function () { downloads.name = this.download; };
  w.chrome = { storage: {
    local: {
      get: async (k) => ({ [k]: store[k] && JSON.parse(JSON.stringify(store[k])) }),
      set: async (o) => { Object.assign(store, JSON.parse(JSON.stringify(o)));
        setTimeout(() => listeners.forEach((l) => l({ enqueue: { newValue: JSON.parse(JSON.stringify(o.enqueue)) } }, 'local')), 5); },
    },
    onChanged: { addListener: (f) => listeners.push(f) },
  } };
  w.eval(fs.readFileSync(R + '/src/shared.js', 'utf8'));
  w.eval(fs.readFileSync(R + '/src/backup.js', 'utf8'));
  const d = w.document;
  return {
    w, d, store, downloads,
    text: (id) => d.getElementById(id).textContent,
    hidden: (id) => d.getElementById(id).hidden,
    snack: () => (d.getElementById('snack').classList.contains('show') ? d.getElementById('snack').textContent : ''),
    async pick(name, content) {
      // Same path as the file input / drop zone.
      const input = d.getElementById('file');
      Object.defineProperty(input, 'files', { configurable: true, value: [{ name, text: async () => content }] });
      input.dispatchEvent(new w.Event('change'));
      await wait(20);
    },
    async click(id) { d.getElementById(id).click(); await wait(30); },
  };
}

(async () => {
  // Browser A: current queue + 2 previous (one kept).
  const A = browser({ active: sess('cur', 'Tonight', ['A', 'B']),
    history: [sess('h1', 'Weekend', ['C'], { pinned: true, archivedAt: 1700000500000 }), sess('h2', '', ['D', 'E'], { archivedAt: 1700000400000 })] });
  await wait(30);
  check('export summary', A.text('export-summary') === 'Current queue · 2 previous queues · 5 videos', A.text('export-summary'));
  await A.click('export');
  check('export downloads a dated .json', /^enqueue-backup-\d{4}-\d{2}-\d{2}\.json$/.test(A.downloads.name), A.downloads.name);
  check('export confirms', A.snack().includes('Saved enqueue-backup-'), A.snack());
  const file = await new Promise((res) => { const r = new A.w.FileReader(); r.onload = () => res(r.result); r.readAsText(A.downloads[0]); });

  // Browser B: fresh install.
  const B = browser(undefined);
  await wait(30);
  check('empty browser: export disabled', B.d.getElementById('export').disabled && B.text('export-summary') === 'Nothing to back up yet.');
  await B.pick('enqueue-backup.json', file);
  check('preview shows contents', /3 queues · 5 videos · exported/.test(B.text('preview-meta')), B.text('preview-meta'));
  check('preview hides drop zone', B.hidden('drop') && !B.hidden('preview'));
  await B.click('import');
  const s = B.store.enqueue;
  check('current queue carried over as current', s.active?.name === 'Tonight' && s.active.items.length === 2, JSON.stringify(s.active));
  check('history carried over in order', s.history.map((h) => h.name || h.id).join() === 'Weekend,h2', s.history.map((h) => h.name || h.id).join());
  check('kept flag survives', s.history[0].pinned === true);
  check('import confirms', B.snack().startsWith('Imported 3 queues') && B.snack().includes('Undo'), B.snack());
  check('export summary refreshes', B.text('export-summary').includes('5 videos'), B.text('export-summary'));

  // Same file again: nothing to do.
  await B.pick('enqueue-backup.json', file);
  check('re-import detects duplicates', B.text('preview-note') === 'You already have every queue in this backup.' && B.d.getElementById('import').disabled, B.text('preview-note'));
  await B.click('cancel');
  check('cancel resets', !B.hidden('drop') && B.hidden('preview'));

  // Bad files.
  await B.pick('notes.json', '{"hello": 1}');
  check('rejects non-Enqueue JSON', !B.hidden('error') && B.text('error').includes('isn’t an Enqueue backup'), B.text('error'));
  await B.pick('photo.jpg', 'ÿØgarbage');
  check('rejects non-JSON', B.text('error').includes('Pick the .json file'), B.text('error'));
  await B.pick('empty.json', '{"app":"enqueue","history":[]}');
  check('rejects empty backup', B.text('error').includes('no queues'), B.text('error'));

  // Browser C already has its own current queue: backup's current goes to history, nothing overwritten.
  const C = browser({ active: sess('mine', 'Mine', ['Z']), history: [] });
  await wait(30);
  await C.pick('b.json', file);
  check('preview with nothing overlapping has no note', C.text('preview-note') === '', C.text('preview-note'));
  await C.click('import');
  const c = C.store.enqueue;
  check('own current queue untouched', c.active.name === 'Mine' && c.active.items.length === 1);
  check('backup current lands in history', c.history.some((h) => h.name === 'Tonight'), c.history.map((h) => h.name).join());
  // Undo.
  C.d.querySelector('#snack .action').click();
  await wait(30);
  check('import undo', C.store.enqueue.history.length === 0 && C.snack() === 'Import undone', JSON.stringify(C.store.enqueue.history));

  // Over the history limit: report what didn't fit instead of silently dropping.
  const many = { app: 'enqueue', history: Array.from({ length: 14 }, (_, i) => sess('m' + i, 'M' + i, ['Q' + i], { archivedAt: 1700000000000 + i })) };
  const D = browser(undefined);
  await wait(30);
  await D.pick('many.json', JSON.stringify(many));
  await D.click('import');
  check('reports queues over the limit', D.snack().includes('Imported 10 queues') && D.snack().includes('4 older over the 10-queue limit'), D.snack());

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
