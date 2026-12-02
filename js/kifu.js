// KifuBox import: your own games from a KifuBox backup (.kbz), checked against your book.
// Everything is read on this device; games are never uploaded or saved anywhere else.
//
// A .kbz is a zip holding one zip per KifuBox folder; each of those holds one SGF file per game.
// Your moves are checked while the game is in the book (until the first position out of the
// book, whoever left it):
//   worse book move: your move is in the book (or is its stored best non-book move) and its
//                    value is lower than the best move's value (any loss counts)
//   left the book:   your move is not in the book although the book has moves there (no value)
// Positions are grouped over games (mirrored/rotated versions are the same position). Each
// import reads the whole backup again (KifuBox backups hold all games), so nothing is counted
// twice. Results are kept on this device (IndexedDB 'kifu'); your decisions per position
// ('ot.kifuDecisions') are in the training backup.

import { BLACK, WHITE, initialState, playMove, parseTranscript, sqName } from './reversi.js';
import { toStored, fromStored } from './book.js';
import { dbGet, dbPut } from './device-store.js';

// ---------- Zip reading (stored or deflated entries; no zip64) ----------
function zipEntries(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let e = u8.length - 22;
  while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('not a zip file');
  const n = dv.getUint16(e + 10, true);
  let p = dv.getUint32(e + 16, true);
  const dec = new TextDecoder();
  const out = [];
  for (let i = 0; i < n; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('damaged zip file');
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
    const lho = dv.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nl));
    p += 46 + nl + xl + cl;
    const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
    out.push({ name, method, data: u8.subarray(start, start + csize) });
  }
  return out;
}
async function entryBytes(e) {
  if (e.method === 0) return e.data;
  if (e.method !== 8) throw new Error(`unsupported compression in ${e.name}`);
  const stream = new Blob([e.data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// ---------- SGF (as KifuBox writes it) ----------
const START = initialState().board;
function parseSgf(t) {
  const g = { pb: '', pw: '', dt: '', xt: '', moves: [], standard: true };
  for (const m of t.matchAll(/(PB|PW|DT|XT)\[([^\]]*)\]/g)) {
    const k = m[1].toLowerCase();
    if (!g[k]) g[k] = m[2].trim();
  }
  const board = new Array(64).fill(0);
  let setup = false;
  for (const m of t.matchAll(/A([BW])((?:\[[a-h][1-8]\])+)/g)) {
    setup = true;
    for (const q of m[2].matchAll(/\[([a-h][1-8])\]/g)) board[sqOf(q[1])] = m[1] === 'B' ? BLACK : WHITE;
  }
  if (setup && board.some((v, i) => v !== START[i])) g.standard = false; // XOT or other starts
  for (const m of t.matchAll(/;([BW])\[([^\]]*)\]/g)) {
    const v = m[2].toLowerCase();
    if (/^[a-h][1-8]$/.test(v)) g.moves.push({ c: m[1] === 'B' ? BLACK : WHITE, sq: sqOf(v) }); // anything else is a pass
  }
  return g;
}
const sqOf = (s) => (s.charCodeAt(0) - 97) + 8 * (s.charCodeAt(1) - 49);
const dayOf = (dt) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dt || ''); return m ? Number(m[1] + m[2] + m[3]) : 0; };

// ---------- Scan ----------
// Returns { games, mine, dup, other, newest, positions: [{ k, c, n, r, l, d, e: [[loss|-1, day, storedSq]] }] }
// k: book position id, c: your colour, n: move number, r: times you were to move there,
// l: moves leading there (newest game), e: your mistakes there (-1 = left the book).
export async function scanKbz(file, book, names, onProgress = () => {}) {
  onProgress('Opening the backup…');
  const outer = zipEntries(new Uint8Array(await file.arrayBuffer()));
  const folders = outer.filter((e) => /\.zip$/i.test(e.name));
  if (!folders.length) throw new Error('no KifuBox game folders in this file');
  // Every game file, without unpacking any game yet.
  const files = [];
  for (const f of folders) {
    let inner;
    try { inner = zipEntries(await entryBytes(f)); } catch { continue; }
    for (const e of inner) if (/\.sgf$/i.test(e.name)) files.push(e);
  }
  const dec = new TextDecoder();
  const nameSet = new Set(names);
  const stats = new Map(), seen = new Set();
  const res = { games: files.length, mine: 0, dup: 0, other: 0, newest: '' };
  const BATCH = 250;
  for (let i = 0; i < files.length; i += BATCH) {
    const texts = await Promise.all(files.slice(i, i + BATCH).map(async (e) => {
      try { return dec.decode(await entryBytes(e)); } catch { return ''; }
    }));
    for (const t of texts) scanGame(t);
    onProgress(`Reading games… ${Math.min(i + BATCH, files.length).toLocaleString()} / ${files.length.toLocaleString()}`);
    await new Promise((r) => setTimeout(r, 0)); // keep the page responsive
  }
  res.positions = [...stats.values()].filter((p) => p.e.length);
  return res;

  function scanGame(t) {
    if (!t) return;
    const g = parseSgf(t);
    const me = nameSet.has(g.pb) ? BLACK : nameSet.has(g.pw) ? WHITE : 0;
    if (!me) return;
    const sig = `${g.xt}|${g.pb}|${g.pw}|${g.moves.map((m) => m.sq).join(',')}`;
    if (seen.has(sig)) { res.dup++; return; }
    seen.add(sig);
    if (!g.standard) { res.other++; return; }
    res.mine++;
    if (g.xt > res.newest) res.newest = g.xt;
    const day = dayOf(g.dt);
    let st = initialState(), line = '';
    for (let ply = 0; ply < g.moves.length; ply++) {
      const { c, sq } = g.moves[ply];
      if (st.toMove !== c) st = { ...st, toMove: c }; // a pass KifuBox did not write
      const hit = book.find(st.board, c);
      if (!hit) break; // out of the book: the rest of the game is not checked
      if (c === me) {
        const info = book.decode(hit.index, hit.symmetry);
        const key = book.recordKey(hit.index);
        let p = stats.get(key);
        if (!p) { p = { k: key, c: me, n: ply + 1, r: 0, l: line, d: 0, e: [] }; stats.set(key, p); }
        p.r++;
        if (day >= p.d) { p.d = day; p.l = line; p.c = me; p.n = ply + 1; }
        const best = Math.max(...info.moves.map((m) => m.score));
        const mv = info.moves.find((m) => m.sq === sq);
        if (mv) { if (best - mv.score > 0) p.e.push([best - mv.score, day, toStored(sq, hit.symmetry)]); }
        else if (info.nLink > 0) p.e.push([-1, day, toStored(sq, hit.symmetry)]);
      }
      const next = playMove(st, sq);
      if (!next) break; // not legal here: stop this game
      st = next;
      line += sqName(sq);
    }
  }
}

// ---------- Candidate list ----------
const LEFT_WEIGHT = 2; // sorting weight of a "left the book" mistake (its value is unknown)
const todayNum = () => { const d = new Date(); return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate(); };
const numToDate = (n) => new Date(Math.floor(n / 10000), Math.floor(n / 100) % 100 - 1, n % 100);
const fmtDay = (n) => `${Math.floor(n / 10000)}-${String(Math.floor(n / 100) % 100).padStart(2, '0')}-${String(n % 100).padStart(2, '0')}`;
const fmtDate = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

// deps: { $, store, getBook, inReview(key) -> box|null, addReview(key, line, color) -> text, openLine(key, line) }
export function initKifu(deps) {
  const { $, store } = deps;
  let data = null;      // last scan (from IndexedDB)
  let shownCount = 50;
  let open = null;      // key of the expanded row
  const decisions = () => store.get('kifuDecisions', {});
  const F = Object.assign({ loss: 1, times: 2, share: 25, since: 0, moves: 'all', left: true, decided: true }, store.get('kifuFilter', {}));

  // Names
  $('kifu-names').value = (store.get('kifuNames', []) || []).join(', ');
  $('kifu-names').onchange = (e) => {
    const names = e.target.value.split(',').map((s) => s.trim()).filter(Boolean);
    store.set('kifuNames', names);
    e.target.value = names.join(', ');
    renderInfo();
  };

  // Import
  $('btn-kifu-import').onclick = () => {
    const book = deps.getBook();
    if (!book) { info('Open your book first (Train needs it to check the games).', true); return; }
    if (!(store.get('kifuNames', []) || []).length) { info('Enter your player names first (as in KifuBox, separated by commas).', true); $('kifu-names').focus(); return; }
    $('kifu-file').click();
  };
  $('kifu-file').onchange = async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    const book = deps.getBook();
    const btn = $('btn-kifu-import');
    btn.disabled = true;
    const t0 = Date.now();
    try {
      const res = await scanKbz(f, book, store.get('kifuNames', []), (msg) => info(msg));
      const prev = data;
      res.at = Date.now();
      res.file = f.name;
      res.newGames = prev ? Math.max(0, res.mine - prev.mine) : res.mine;
      res.book = book.date;
      if (!(await dbPut('kifu', res))) throw new Error('could not save the result on this device (storage full or blocked)');
      data = res;
      renderInfo(`Read in ${Math.round((Date.now() - t0) / 1000)} s.`);
    } catch (err) {
      info(`Could not read this file as a KifuBox backup: ${err.message || err}`, true);
    } finally {
      btn.disabled = false;
    }
  };

  function info(html, bad = false) { $('kifu-info').innerHTML = bad ? `<span class="bad">${html}</span>` : html; }
  function renderInfo(extra = '') {
    const names = store.get('kifuNames', []) || [];
    if (!data) { info(names.length ? 'No KifuBox backup imported yet.' : 'Enter your player names, then import a KifuBox backup (.kbz).'); return; }
    const toDecide = candidates({ ...F, decided: false }).length;
    info(`Last import ${fmtDate(data.at)} (${data.file}): ${data.mine.toLocaleString()} of your games`
      + (data.newGames && data.newGames !== data.mine ? `, ${data.newGames.toLocaleString()} new` : '')
      + ` · ${toDecide.toLocaleString()} candidate positions to decide with the current filter. ${extra}`);
    $('btn-kifu-list').textContent = `Candidate positions (${toDecide.toLocaleString()})`;
  }

  // Filtering and sorting
  function candidates(f) {
    if (!data) return [];
    const today = todayNum();
    const cutoff = f.since ? dateNum(new Date(Date.now() - f.since * 864e5)) : 0; // since: days back
    const dec = decisions();
    const now = numToDate(today).getTime();
    const out = [];
    for (const p of data.positions) {
      if (f.moves === 'early' && p.n > 20) continue;
      if (f.moves === 'mid' && (p.n <= 20 || p.n > 30)) continue;
      if (f.moves === 'late' && p.n <= 30) continue;
      let n = 0, last = 0, score = 0, worst = 0;
      for (const [loss, day] of p.e) {
        if (loss < 0 ? !f.left : loss < f.loss) continue;
        n++;
        if (day > last) last = day;
        if (loss > worst) worst = loss;
        const age = day ? Math.max(0, (now - numToDate(day).getTime()) / (365 * 864e5)) : 5;
        score += (loss < 0 ? LEFT_WEIGHT : loss) * Math.pow(0.5, age);
      }
      if (n < f.times || n * 100 < f.share * p.r || last < cutoff) continue;
      const d = dec[p.k];
      if (d && !f.decided) continue;
      out.push({ ...p, wrong: n, last, worst, score, dec: d });
    }
    out.sort((a, b) => (!!a.dec - !!b.dec) || (a.dec && b.dec ? b.dec.t - a.dec.t : b.score - a.score));
    return out;
  }
  const dateNum = (d) => d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();

  // Page
  $('btn-kifu-list').onclick = () => showPage(true);
  $('btn-kifu-back').onclick = () => showPage(false);
  function showPage(on) {
    document.body.classList.toggle('kifu-view', on);
    $('kifu-page').hidden = !on;
    if (on) { shownCount = 50; open = null; syncFilters(); renderList(); }
    else renderInfo();
    window.scrollTo(0, 0);
  }
  const SEL = { 'kf-loss': 'loss', 'kf-times': 'times', 'kf-share': 'share', 'kf-since': 'since', 'kf-moves': 'moves' };
  function syncFilters() {
    for (const [id, k] of Object.entries(SEL)) $(id).value = String(F[k]);
    $('kf-left').checked = F.left;
    $('kf-decided').checked = F.decided;
  }
  for (const [id, k] of Object.entries(SEL)) {
    $(id).onchange = (e) => { F[k] = k === 'moves' ? e.target.value : Number(e.target.value); saveFilter(); };
  }
  $('kf-left').onchange = (e) => { F.left = e.target.checked; saveFilter(); };
  $('kf-decided').onchange = (e) => { F.decided = e.target.checked; saveFilter(); };
  function saveFilter() { store.set('kifuFilter', F); shownCount = 50; open = null; renderList(); }
  $('kifu-more').onclick = () => { shownCount += 100; renderList(); };

  function renderList() {
    const list = candidates(F);
    const undecided = list.filter((p) => !p.dec).length;
    $('kifu-note').textContent = data
      ? `${undecided.toLocaleString()} positions to decide${list.length > undecided ? `, ${(list.length - undecided).toLocaleString()} decided (at the bottom)` : ''}. `
        + `From ${data.mine.toLocaleString()} of your games (import ${fmtDate(data.at)}). Sorted by mistakes × discs lost, recent games counting more. Tap a position to see it.`
      : 'No KifuBox backup imported yet: use Import KifuBox backup at the bottom of Train.';
    const shown = list.slice(0, shownCount);
    $('kifu-list').innerHTML = shown.map((p, i) => rowHtml(p, i + 1)).join('') || (data ? '<p class="hp-note">No positions with these filters.</p>' : '');
    $('kifu-more').hidden = list.length <= shownCount;
    $('kifu-more').textContent = `Show more (${(list.length - shownCount).toLocaleString()} left)`;
  }

  function status(p) {
    if (p.dec) return { a: 'Added', n: 'Not added', m: 'My choice' }[p.dec.d] + ' ' + fmtDate(p.dec.t);
    const box = deps.inReview(p.k);
    return box === null ? '' : `In reviews (Box ${box})`;
  }
  function rowHtml(p, rank) {
    const side = p.c === BLACK ? 'Black' : 'White';
    const pct = Math.round((100 * p.wrong) / p.r);
    const st = status(p);
    let h = `<div class="kf-row${p.dec ? ' decided' : ''}" data-k="${p.k}"><div class="kf-sum">`
      + `<span class="kf-rank">${rank}</span><span class="kf-main">Move ${p.n} · ${side} · wrong ${p.wrong} of ${p.r} (${pct}%)`
      + `${p.worst ? ` · up to −${p.worst}` : ''} · last ${p.last ? fmtDay(p.last) : '?'}</span>`
      + (st ? `<span class="kf-st">${st}</span>` : '') + '</div>';
    if (open === p.k) h += detailHtml(p);
    return h + '</div>';
  }

  function detailHtml(p) {
    const book = deps.getBook();
    const { states } = parseTranscript(p.l);
    const st = states[states.length - 1];
    const hit = book && book.find(st.board, st.toMove);
    const info = hit && book.decode(hit.index, hit.symmetry);
    const s = hit ? hit.symmetry : 0;
    // Your moves here, worst first.
    const played = new Map();
    for (const [loss, , sq] of p.e) {
      const m = played.get(sq) || { n: 0, loss };
      m.n++;
      played.set(sq, m);
    }
    const you = [...played.entries()].sort((a, b) => b[1].n - a[1].n)
      .map(([sq, m]) => `${sqName(fromStored(sq, s))} ${m.loss < 0 ? 'left the book' : `−${m.loss}`} (${m.n}×)`).join(', ');
    let best = '';
    if (info) {
      const top = Math.max(...info.moves.map((m) => m.score));
      best = info.moves.filter((m) => m.score === top).map((m) => `${sqName(m.sq)} (${fmtScore(m.score)}${m.inBook ? '' : ', not in book'})`).join(', ');
    }
    const marks = new Map();
    if (info) for (const m of info.moves) if (m.score === Math.max(...info.moves.map((x) => x.score))) marks.set(m.sq, 'best');
    for (const sq of played.keys()) { const c = fromStored(sq, s); if (!marks.has(c)) marks.set(c, 'you'); }
    let board = '<div class="kf-board">';
    for (let i = 0; i < 64; i++) {
      const v = st.board[i];
      board += `<div class="kf-cell${marks.has(i) ? ' ' + marks.get(i) : ''}">${v ? `<i class="${v === BLACK ? 'b' : 'w'}"></i>` : ''}</div>`;
    }
    board += '</div>';
    const d = p.dec;
    return `<div class="kf-detail">${board}<div class="kf-why">`
      + `<p>You play <b>${p.c === BLACK ? 'Black' : 'White'}</b>, move ${p.n}. You were here ${p.r} times and went wrong ${p.wrong} times.</p>`
      + `<p>You played: ${you || '–'}.</p>`
      + (best ? `<p>Best: ${best}.</p>` : '<p>Not found in the open book.</p>')
      + `<p class="kf-line">${p.l.match(/../g)?.join(' ') || ''}</p>`
      + (d ? `<p class="kf-dec">${status(p)}.</p>` : '')
      + '<div class="kf-btns">'
      + `<button data-act="a">Add${d && d.d === 'a' ? ' again' : ''}</button><button data-act="n">Not added</button><button data-act="m" title="A move you play on purpose: kept out of the list">My choice</button>`
      + '<button data-act="o">Open in Analyze</button>'
      + (d ? '<button data-act="u">Undo decision</button>' : '')
      + '</div></div></div>';
  }
  const fmtScore = (v) => (v > 0 ? `+${v}` : `${v}`);

  $('kifu-list').addEventListener('click', (e) => {
    const row = e.target.closest('.kf-row');
    if (!row) return;
    const k = row.dataset.k;
    const p = data && data.positions.find((q) => q.k === k);
    if (!p) return;
    const btn = e.target.closest('button[data-act]');
    if (!btn) { if (e.target.closest('.kf-sum')) { open = open === k ? null : k; renderList(); } return; }
    const act = btn.dataset.act;
    if (act === 'o') { showPage(false); deps.openLine(k, p.l); return; }
    const dec = decisions();
    if (act === 'u') delete dec[k];
    else {
      if (act === 'a') deps.addReview(k, p.l, p.c);
      dec[k] = { d: act, t: Date.now() };
    }
    store.set('kifuDecisions', dec);
    if (act !== 'u') open = null;
    renderList();
  });

  // Start
  dbGet('kifu').then((d) => { if (d && Array.isArray(d.positions)) data = d; renderInfo(); });
  return { refresh: renderInfo };
}
