const $ = (id) => document.getElementById(id);
let state = { active: null, history: [] };
let pendingData = null;

// ---------- feedback ----------

let snackTimer = null;
function snack(message, onUndo) {
  const el = $('snack');
  clearTimeout(snackTimer);
  const msg = document.createElement('span');
  msg.className = 'msg';
  msg.textContent = message;
  el.replaceChildren(msg);
  if (onUndo) {
    const b = document.createElement('button');
    b.className = 'action';
    b.textContent = 'Undo';
    b.onclick = () => { el.classList.remove('show'); onUndo(); };
    el.append(b);
  }
  const x = document.createElement('button');
  x.className = 'close';
  x.setAttribute('aria-label', 'Dismiss');
  x.title = 'Dismiss';
  x.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
  x.onclick = () => el.classList.remove('show');
  el.append(x);
  el.classList.add('show');
  snackTimer = setTimeout(() => el.classList.remove('show'), onUndo ? 8000 : 3500);
}

function showError(text) {
  $('error').textContent = text;
  $('error').hidden = !text;
}

// ---------- export ----------

function renderSummary() {
  const sessions = [state.active, ...state.history].filter((s) => s && s.items.length);
  const { videos } = RQ.summarize(sessions);
  const current = state.active && state.active.items.length ? 1 : 0;
  $('export').disabled = !sessions.length;
  $('export-summary').textContent = sessions.length
    ? [current ? 'Current queue' : '', state.history.length ? RQ.plural(state.history.length, 'previous queue') : '', RQ.plural(videos, 'video')]
      .filter(Boolean).join(' · ')
    : 'Nothing to back up yet.';
}

function exportBackup() {
  const name = `enqueue-backup-${new Date().toISOString().slice(0, 10)}.json`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([RQ.makeBackup(state)], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  snack(`Saved ${name} to your downloads`);
}

// ---------- import ----------

const ERRORS = {
  'not-json': 'That file isn’t a backup. Pick the .json file Enqueue exported.',
  'not-enqueue': 'That file isn’t an Enqueue backup.',
  empty: 'That backup has no queues in it.',
};

async function readFile(file) {
  showError('');
  if (!file) return;
  try {
    pendingData = RQ.parseBackup(await file.text());
  } catch (e) {
    pendingData = null;
    $('preview').hidden = true;
    $('drop').hidden = false;
    showError(ERRORS[e.message] || ERRORS['not-enqueue']);
    return;
  }
  const { queues, videos } = RQ.summarize(pendingData.sessions);
  const have = new Set([state.active?.id, ...state.history.map((s) => s.id)]);
  const dupes = pendingData.sessions.filter((s) => have.has(s.id)).length;
  $('preview-name').textContent = file.name;
  $('preview-meta').textContent = [
    RQ.plural(queues, 'queue'), RQ.plural(videos, 'video'),
    pendingData.exportedAt ? `exported ${new Date(pendingData.exportedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}` : '',
  ].filter(Boolean).join(' · ');
  $('preview-note').textContent = dupes === queues
    ? 'You already have every queue in this backup.'
    : dupes ? `${RQ.plural(dupes, 'queue')} already here will be skipped.` : '';
  $('import').disabled = dupes === queues;
  $('drop').hidden = true;
  $('preview').hidden = false;
}

function resetImport() {
  pendingData = null;
  $('file').value = '';
  $('preview').hidden = true;
  $('drop').hidden = false;
}

async function applyImport() {
  if (!pendingData) return;
  const before = JSON.parse(JSON.stringify(state));
  const { imported, skipped, overLimit } = RQ.mergeBackup(state, pendingData);
  await RQ.save(state);
  resetImport();
  renderSummary();
  const parts = [`Imported ${RQ.plural(imported, 'queue')}`];
  if (skipped) parts.push(`${skipped} already here`);
  if (overLimit) parts.push(`${overLimit} older over the ${RQ.MAX_HISTORY}-queue limit`);
  snack(parts.join(' · '), async () => {
    state = before;
    await RQ.save(state);
    renderSummary();
    snack('Import undone');
  });
}

// ---------- wiring ----------

$('export').addEventListener('click', exportBackup);
$('file').addEventListener('change', () => readFile($('file').files[0]));
$('cancel').addEventListener('click', resetImport);
$('import').addEventListener('click', applyImport);

const drop = $('drop');
drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file').click(); } });
['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', (e) => readFile(e.dataTransfer.files[0]));

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[RQ.KEY]) {
    state = RQ.normalize(changes[RQ.KEY].newValue);
    renderSummary();
  }
});

RQ.load().then((s) => { state = s; renderSummary(); });
