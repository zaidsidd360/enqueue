// Home-page queues: no queue list in the DOM, only YouTube's playlist manager.
// Runs bridge.js (page world) + content.js (extension world) together.
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');
const R = path.resolve(__dirname, '..');
const shared = fs.readFileSync(R + '/src/shared.js', 'utf8');
const bridge = fs.readFileSync(R + '/src/bridge.js', 'utf8').replace('setInterval(publish, 500)', 'setInterval(publish, 20)');
const content = fs.readFileSync(R + '/src/content.js', 'utf8')
  .replace('TICK_MS = 1500', 'TICK_MS = 40').replace('SETTLE_MS = 700', 'SETTLE_MS = 15').replace('GRACE_MS = 4000', 'GRACE_MS = 250');

let failed = 0;
const check = (name, cond, detail = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  -> ' + detail}`); if (!cond) failed++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const v = (n) => (n + '___________').slice(0, 11);

let store = {};
function page(url, { manager = true } = {}) {
  const listeners = [];
  const dom = new JSDOM('<html><body><ytd-app><ytd-miniplayer></ytd-miniplayer></ytd-app></body></html>',
    { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  let data = null;
  if (manager) {
    const pm = w.document.createElement('yt-playlist-manager');
    pm.getPlaylistData = () => data && JSON.parse(JSON.stringify(data));
    w.document.body.append(pm);
  }
  w.chrome = { runtime: { id: 'test' }, storage: {
    local: {
      get: async (k) => ({ [k]: store[k] && JSON.parse(JSON.stringify(store[k])) }),
      set: async (o) => { Object.assign(store, JSON.parse(JSON.stringify(o))); listeners.forEach((l) => l({ enqueue: { newValue: JSON.parse(JSON.stringify(o.enqueue)) } }, 'local')); },
    },
    onChanged: { addListener: (f) => listeners.push(f) },
  } };
  w.eval(bridge);
  w.eval(shared);
  w.eval(content);
  return {
    // Same shape YouTube returns (verified against youtube.com, Nov 2026).
    setQueue(ids, { list = 'TLPQMjcxMTIwMjZdVOIyt5zFuw', selected = ids?.[0] } = {}) {
      data = ids === null ? null : {
        playlistId: list, title: 'Queue',
        contents: ids.map((id) => ({ playlistPanelVideoRenderer: {
          videoId: v(id), selected: id === selected,
          title: { simpleText: 'Title ' + id, accessibility: {} },
          shortBylineText: { runs: [{ text: 'Channel ' + id }] },
          lengthText: { simpleText: '1:00:20' },
        } })),
      };
    },
    ui: () => w.document.querySelector('enqueue-ui')?.shadowRoot.querySelector('.wrap')?.textContent || '',
    close: () => w.close(),
  };
}
const ids = () => (store.enqueue?.active?.items || []).map((i) => i.id.replace(/_+$/, '')).join(',');

(async () => {
  // 1. Home page: add to queue twice. No DOM list, still saved, no reload.
  let p = page('https://www.youtube.com/');
  await wait(100);
  p.setQueue(['A']);
  await wait(250);
  check('home: first add is saved', ids() === 'A', ids());
  p.setQueue(['A', 'B']);
  await wait(250);
  check('home: second add is saved without reload', ids() === 'A,B', ids());
  const a = store.enqueue.active.items[0];
  check('home: metadata from YouTube', a.title === 'Title A' && a.channel === 'Channel A' && a.duration === '1:00:20', JSON.stringify(a));
  check('home: playing video marked', !!a.watchedAt);

  // 2. Removing via YouTube is recorded.
  p.setQueue(['B']);
  await wait(250);
  check('home: removal recorded', ids() === 'B' && store.enqueue.active.removed[0]?.reason === 'you', JSON.stringify(store.enqueue.active.removed));

  // 3. YouTube's transient "no id yet" state right after an add is not a queue change.
  p.setQueue(['B', 'C'], { list: '' });
  await wait(150);
  check('transient state ignored', ids() === 'B', ids());
  p.setQueue(['B', 'C']);
  await wait(250);
  check('then picked up', ids() === 'B,C', ids());

  // 4. Closing the player (manager returns null) deletes nothing.
  p.setQueue(null);
  await wait(250);
  check('closed player keeps saved queue', ids() === 'B,C', ids());
  p.close();

  // 5. Regular playlists and mixes are not queues.
  p = page('https://www.youtube.com/watch?v=xxxxxxxxxxx');
  await wait(100);
  p.setQueue(['M1', 'M2'], { list: 'RDxxxxxxxx' });
  await wait(400);
  check('mix ignored, restore offered for saved queue', ids() === 'B,C' && /Your queue had 2 videos/.test(p.ui()), p.ui());
  p.close();

  // 6. Search page, fresh tab: different queue triggers the comparison card.
  p = page('https://www.youtube.com/results?search_query=x');
  await wait(100);
  p.setQueue(['C', 'D']);
  await wait(300);
  check('search: mismatch card shows', /Your queue changed/.test(p.ui()) && /Missing\s*1/.test(p.ui()) && /New\s*1/.test(p.ui()), p.ui());
  p.close();

  // 7. If YouTube removes the manager, the DOM reader still works.
  store = { enqueue: { active: null, history: [] } };
  p = page('https://www.youtube.com/', { manager: false });
  await wait(300);
  check('no manager: falls back without errors', !p.ui().includes('changed'), p.ui());
  p.close();

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
