// Simulates YouTube pages in jsdom and drives the content script through real scenarios.
const { JSDOM, VirtualConsole } = require('jsdom');
const fs = require('fs');
const path = require('path');
const SRC = path.resolve(__dirname, '..');
const shared = fs.readFileSync(path.join(SRC, 'src/shared.js'), 'utf8');
const content = fs.readFileSync(path.join(SRC, 'src/content.js'), 'utf8')
  .replace('TICK_MS = 1500', 'TICK_MS = 40')
  .replace('SETTLE_MS = 700', 'SETTLE_MS = 15')
  .replace('GRACE_MS = 4000', 'GRACE_MS = 250');

// One storage shared across "page loads", like chrome.storage.local.
let store = {};
let listeners = [];
function chromeMock() {
  return {
    runtime: { id: 'test' },
    storage: {
      local: {
        get: async (k) => ({ [k]: store[k] && JSON.parse(JSON.stringify(store[k])) }),
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) {
            const old = store[k];
            store[k] = JSON.parse(JSON.stringify(v));
            for (const l of listeners) l({ [k]: { oldValue: old, newValue: JSON.parse(JSON.stringify(v)) } }, 'local');
          }
        },
      },
      onChanged: { addListener: (fn) => listeners.push(fn) },
    },
  };
}

const vid = (n) => (n + '___________').slice(0, 11);
function rowsHtml(ids, list = 'TLPQabc', selected) {
  return ids.map((id) => `
    <ytd-playlist-panel-video-renderer ${id === selected ? 'selected' : ''}>
      <a id="wc-endpoint" href="/watch?v=${vid(id)}&list=${list}&index=1">
        <span id="video-title" title="Title ${id}">Title ${id}</span>
        <span id="byline">Channel ${id}</span>
      </a>
      <ytd-thumbnail-overlay-time-status-renderer>4:0${id.length}</ytd-thumbnail-overlay-time-status-renderer>
    </ytd-playlist-panel-video-renderer>`).join('');
}

function page(ids, opts = {}) {
  listeners = [];
  const vc = new VirtualConsole();
  const navs = [];
  vc.on('jsdomError', (e) => { if (/navigation/i.test(e.message)) navs.push(e.message); else console.error(e); });
  const panel = ids ? `<ytd-playlist-panel-renderer>${rowsHtml(ids, opts.list, opts.selected)}</ytd-playlist-panel-renderer>` : '';
  const dom = new JSDOM(`<html><body><ytd-app><ytd-watch-flexy><div id="playlist">${panel}</div></ytd-watch-flexy></ytd-app></body></html>`,
    { url: 'https://www.youtube.com/watch?v=zzzzzzzzzzz', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc });
  dom.window.chrome = chromeMock();
  dom.window.eval(shared);
  dom.window.eval(content);
  const doc = dom.window.document;
  return {
    dom, navs,
    setQueue(next, o = {}) {
      const host = doc.querySelector('#playlist');
      host.innerHTML = next ? `<ytd-playlist-panel-renderer>${rowsHtml(next, o.list, o.selected)}</ytd-playlist-panel-renderer>` : '';
    },
    ui() { const h = doc.querySelector('enqueue-ui'); return h ? (h.shadowRoot.querySelector('.wrap')?.textContent || '').replace(/\s+/g, ' ') : ''; },
    click(label) {
      const b = [...doc.querySelector('enqueue-ui').shadowRoot.querySelectorAll('button')].find((x) => x.textContent === label || x.getAttribute('aria-label') === label);
      if (!b) throw new Error('no button ' + label + ' in: ' + this.ui());
      b.click();
    },
    close() { dom.window.close(); },
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const S = () => store.enqueue;
const ids = (items) => items.map((i) => i.id[0] === '_' ? '' : i.id.replace(/_+$/, '')).join(',');
let failed = 0;
function check(name, cond, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  -> ' + detail}`);
  if (!cond) failed++;
}

(async () => {
  // 1. First queue gets saved.
  let p = page(['A', 'B', 'C'], { selected: 'A' });
  await wait(300);
  check('saves a fresh queue', ids(S().active.items) === 'A,B,C', JSON.stringify(S()));
  check('marks the playing video', !!S().active.items[0].watchedAt, '');
  check('keeps metadata', S().active.items[1].title === 'Title B' && S().active.items[1].channel === 'Channel B', JSON.stringify(S().active.items[1]));

  // 2. Live add + remove.
  p.setQueue(['A', 'C', 'D']);
  await wait(300);
  check('live add', ids(S().active.items) === 'A,C,D', ids(S().active.items));
  check('live remove is recorded as yours', S().active.removed[0]?.id.startsWith('B') && S().active.removed[0].reason === 'you', JSON.stringify(S().active.removed));

  // 3. Reorder follows YouTube.
  p.setQueue(['D', 'A', 'C']);
  await wait(300);
  check('order follows YouTube', ids(S().active.items) === 'D,A,C', ids(S().active.items));

  // 4. Whole queue vanishing deletes nothing.
  p.setQueue(null);
  await wait(300);
  check('vanishing queue keeps everything', ids(S().active.items) === 'D,A,C', ids(S().active.items));
  p.close();

  // 5. Come back with no queue: restore pill.
  p = page(null);
  await wait(500);
  check('offers restore when queue is gone', /Your queue had 3 videos/.test(p.ui()), p.ui());
  p.click('Restore');
  await wait(50);
  check('restore navigates to watch_videos', p.navs.length === 1, p.navs.join());
  p.close();

  // 6. Same queue comes back: silent.
  p = page(['D', 'A', 'C'], { list: 'TLGGxyz' });
  await wait(400);
  check('matching queue is silent', p.ui().trim() === '', p.ui());
  p.close();

  // 7. Mismatch: D missing, E new. Keep current.
  p = page(['A', 'C', 'E']);
  await wait(400);
  const t = p.ui();
  check('mismatch banner lists missing', /Missing\s*1/.test(t) && /Title D/.test(t), t);
  check('mismatch banner lists new', /New\s*1/.test(t) && /Title E/.test(t), t);
  check('nothing saved before decision', ids(S().active.items) === 'D,A,C', ids(S().active.items));
  p.click('Keep current');
  check('card closes on click', !/Your queue changed/.test(p.ui()), p.ui());
  await wait(100);
  check('confirms after save', /Saved queue now matches YouTube/.test(p.ui()), p.ui());
  check('every snackbar can be dismissed', !!p.dom.window.document.querySelector('enqueue-ui').shadowRoot.querySelector('.snack button[aria-label="Dismiss"]'));
  check('keep current applies', ids(S().active.items) === 'A,C,E', ids(S().active.items));
  check('missing marked as missing', S().active.removed.some((r) => r.id.startsWith('D') && r.reason === 'missing'), JSON.stringify(S().active.removed));
  p.close();

  // 8. Entirely different queue: start new, old goes to history.
  p = page(['X', 'Y']);
  await wait(400);
  check('different queue asks', /Missing\s*3/.test(p.ui()), p.ui());
  p.click('Start new');
  check('start new closes card', !/Your queue changed/.test(p.ui()), p.ui());
  await wait(100);
  check('start new confirms', /Previous queue saved to history/.test(p.ui()), p.ui());
  check('new queue is current', ids(S().active.items) === 'X,Y', ids(S().active.items));
  check('old queue in history', ids(S().history[0].items) === 'A,C,E', JSON.stringify(S().history));

  // 9. Popup removal is not undone by the live queue.
  const st = JSON.parse(JSON.stringify(S()));
  const [y] = st.active.items.splice(1, 1);
  st.active.removed.unshift({ ...y, reason: 'popup', removedAt: Date.now() });
  await p.dom.window.chrome.storage.local.set({ enqueue: st });
  await wait(300);
  check('popup removal sticks', ids(S().active.items) === 'X', ids(S().active.items));
  p.setQueue(['X', 'Y', 'Z']);
  await wait(300);
  check('later live add still works', ids(S().active.items) === 'X,Z', ids(S().active.items));
  p.close();

  // 10. Superset on return: accepted with a note.
  p = page(['X', 'Z', 'W']);
  await wait(400);
  check('superset accepted', ids(S().active.items) === 'X,Z,W', ids(S().active.items));
  check('superset toast', /1 new video added/.test(p.ui()), p.ui());
  p.close();

  // 11. Restore missing merges and navigates.
  p = page(['Q']);
  await wait(400);
  p.click('Restore');
  await wait(100);
  check('restore missing merges', ids(S().active.items) === 'X,Z,W,Q', ids(S().active.items));
  check('restore missing navigates', p.navs.length === 1, p.navs.join());
  p.close();

  // 12. Decide later collapses to a chip, then reopens.
  p = page(['M']);
  await wait(400);
  p.click('Decide later');
  check('decide later shows chip', /4 videos missing from your queue/.test(p.ui()), p.ui());
  p.click('Review');
  check('chip reopens banner', /Your queue changed/.test(p.ui()), p.ui());
  p.click('Decide later');
  p.click('Dismiss');
  check('chip can be dismissed', p.ui().trim() === '', p.ui());
  p.close();

  // 13. Regular playlists are ignored.
  const before = JSON.stringify(S());
  p = page(['P1', 'P2'], { list: 'PLsomething' });
  await wait(400);
  check('ignores normal playlists', JSON.stringify(S()) === before, '');
  p.close();

  // 15. Doubled durations from YouTube's badge are cleaned.
  p = page(null);
  await wait(50);
  check('cleans doubled durations', p.dom.window.RQ.cleanDuration('13:3113:31') === '13:31' && p.dom.window.RQ.cleanDuration('1:00:201:00:20') === '1:00:20' && p.dom.window.RQ.cleanDuration('') === '', '');
  // 16. Outdated copy after an update: stops, doesn't pretend to save.
  p.dom.window.chrome.runtime.id = undefined;
  await wait(150);
  check('outdated copy shuts down quietly', !p.dom.window.document.querySelector('enqueue-ui'), '');
  p.close();
  // 17. A newer copy retires the older one in the same tab.
  p = page(['A']);
  await wait(100);
  p.dom.window.eval(shared); p.dom.window.eval(content);
  await wait(150);
  check('only one UI host after re-injection', p.dom.window.document.querySelectorAll('enqueue-ui').length <= 1, '');
  p.close();

  // 14. History keeps 10 unpinned + pinned.
  const RQ = (() => { const w = new JSDOM('', { runScripts: 'outside-only' }).window; w.chrome = chromeMock(); w.eval(shared); return w.RQ; })();
  const s = RQ.normalize(S());
  s.history[0].pinned = true;
  for (let i = 0; i < 15; i++) { RQ.archive(s); s.active = RQ.newSession([{ id: vid('H' + i) }]); }
  await RQ.save(s);
  check('history capped at 10 + pinned', S().history.length === 11 && S().history.some((h) => h.pinned), S().history.length);

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
