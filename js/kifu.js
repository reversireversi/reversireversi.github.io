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
  const g = { pb: '', pw: '', dt: '', xt: '', re: '', br: '', wr: '', ev: '', moves: [], standard: true };
  for (const m of t.matchAll(/(PB|PW|DT|XT|RE|BR|WR|EV)\[([^\]]*)\]/g)) {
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
// OQ rank as a number: 1d = 1, 8d = 8, 1k = 0, 2k = -1 … (null: no rank).
function rankNum(r) {
  const m = /^(\d+)\s*([dk])/i.exec(r || '');
  if (!m) return null;
  return m[2].toLowerCase() === 'd' ? Number(m[1]) : 1 - Number(m[1]);
}
// Kind of game for the win % filter, with the opponent's rank:
// '1' / '5' OQ 1 / 5 min, 'q' other OQ, 't' no rank (tournaments and others).
function gameKind(g, me) {
  const r = rankNum(me === BLACK ? g.wr : g.br);
  if (r === null) return { t: 't', r: '' };
  return { t: /1\s*min/i.test(g.ev) ? '1' : /5\s*min/i.test(g.ev) ? '5' : 'q', r };
}
// Game result for `me` from RE[...]: 1 won, 0.5 draw, 0 lost, null unknown.
function resultFor(re, me) {
  const r = (re || '').trim().toUpperCase();
  if (!r) return null;
  if (r === '0' || r.startsWith('DRAW') || /^[BW]\+0$/.test(r)) return 0.5;
  const w = r[0] === 'B' ? BLACK : r[0] === 'W' ? WHITE : 0;
  return w ? (w === me ? 1 : 0) : null;
}
const dayOf = (dt) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dt || ''); return m ? Number(m[1] + m[2] + m[3]) : 0; };

// ---------- Scan ----------
// Returns { games, mine, dup, other, newest, positions: [{ k, c, n, r, l, d, e: [[loss|-1, day, storedSq]] }] }
// k: book position id, c: your colour, n: move number, r: times you were to move there,
// l: moves leading there (newest game), e: your mistakes there (-1 = left the book),
// b: best book value there, m: every move you played there { storedSq: { n, v, w: { 'kind|rank|opponent': [points, games] } } }
// (see gameKind; opponent = index in opps). opps: [{ n: name, g: games, r: latest OQ rank or null, t: tournament games }]
// rk: visits per index in keys ('kind|rank|opponent'); each mistake in e also carries that index (4th value).
// (b, m, rk, opps and keys only in imports made with this version).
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
  const opps = [], oppIndex = new Map(); // opponent name -> index in opps
  const keys = [], keyIndex = new Map(); // 'kind|rank|opponent' -> index in keys (for the list filtered by opponent)
  // Every OQ game in the backup (yours and others' you imported), for Prediction (see thor.js):
  // { b, w: names, br, wr: ranks ('7d', '' if none), d: day (YYYYMMDD), k: '1' | '5' | 'q' time control,
  //   m: moves, one character per move (square + 48) }. OQ games are the ones with a rank.
  const oq = [];
  function keepOq(g) {
    if (!g.standard || !g.moves.length || (rankNum(g.br) === null && rankNum(g.wr) === null)) return;
    oq.push({ b: g.pb, w: g.pw, br: g.br || '', wr: g.wr || '', d: dayOf(g.dt), k: /1\s*min/i.test(g.ev) ? '1' : /5\s*min/i.test(g.ev) ? '5' : 'q',
      m: String.fromCharCode(...g.moves.map((x) => x.sq + 48)) });
  }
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
  res.opps = opps.map(({ n, g, r, t }) => ({ n, g, r, t }));
  res.keys = keys;
  res.oq = oq;
  return res;

  function scanGame(t) {
    if (!t) return;
    const g = parseSgf(t);
    const me = nameSet.has(g.pb) ? BLACK : nameSet.has(g.pw) ? WHITE : 0;
    const sig = `${g.xt}|${g.pb}|${g.pw}|${g.moves.map((m) => m.sq).join(',')}`;
    if (seen.has(sig)) { if (me) res.dup++; return; }
    seen.add(sig);
    keepOq(g);
    if (!me) return;
    if (!g.standard) { res.other++; return; }
    res.mine++;
    if (g.xt > res.newest) res.newest = g.xt;
    const day = dayOf(g.dt);
    const won = resultFor(g.re, me);
    const kind = gameKind(g, me);
    const oppName = (me === BLACK ? g.pw : g.pb) || '(no name)';
    let oi = oppIndex.get(oppName);
    if (oi === undefined) { oi = opps.length; oppIndex.set(oppName, oi); opps.push({ n: oppName, g: 0, r: null, rd: '', t: false }); }
    const op = opps[oi];
    op.g++;
    if (kind.t === 't') op.t = true;
    else if (g.xt >= op.rd) { op.r = kind.r; op.rd = g.xt; } // latest OQ rank
    const wkey = `${kind.t}|${kind.r}|${oi}`;
    let ki = keyIndex.get(wkey);
    if (ki === undefined) { ki = keys.length; keyIndex.set(wkey, ki); keys.push(wkey); }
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
        const best = Math.max(...info.moves.map((m) => m.score));
        if (!p) { p = { k: key, c: me, n: ply + 1, r: 0, l: line, d: 0, b: best, e: [], m: {}, rk: {} }; stats.set(key, p); }
        p.r++;
        p.rk[ki] = (p.rk[ki] || 0) + 1; // visits by kind of game and opponent
        if (day >= p.d) { p.d = day; p.l = line; p.c = me; p.n = ply + 1; }
        const mv = info.moves.find((m) => m.sq === sq);
        // Every move you played here: { n: times, v: book value or null, w: { kind: [points (win 1, draw ½), games with a result] } }
        const ss = toStored(sq, hit.symmetry);
        const pm = p.m[ss] || (p.m[ss] = { n: 0, v: mv ? mv.score : null, w: {} });
        pm.n++;
        if (won !== null) { const w = pm.w[wkey] || (pm.w[wkey] = [0, 0]); w[0] += won; w[1]++; }
        if (mv) { if (best - mv.score > 0) p.e.push([best - mv.score, day, ss, ki]); }
        else if (info.nLink > 0) p.e.push([-1, day, ss, ki]);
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
  const F = Object.assign({ loss: 1, times: 2, share: 25, since: 0, moves: 'all', left: true, decided: true,
    wOpp: 'rank', wOne: '', wRank: -99, wType: 'all', wTour: 'all', wList: false }, store.get('kifuFilter', {}));
  if (typeof F.wTour === 'boolean') F.wTour = F.wTour ? 'all' : 'none'; // saved by the first version of this filter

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
      const oqGames = res.oq;
      delete res.oq; // kept apart (Prediction reads them)
      if (!(await dbPut('kifu', res))) throw new Error('could not save the result on this device (storage full or blocked)');
      data = res;
      if (oqGames.length && (await dbPut('oqgames', { at: res.at, file: f.name, games: oqGames })) && deps.onOqGames) deps.onOqGames();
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
    // With "Use for the list too": only games that pass the opponent settings count.
    let ok = null;
    if (listByOpp()) { const ticked = strong(); ok = data.keys.map((k) => keyOk(k, ticked)); }
    const out = [];
    for (const p of data.positions) {
      if (f.moves === 'early' && p.n > 20) continue;
      if (f.moves === 'mid' && (p.n <= 20 || p.n > 30)) continue;
      if (f.moves === 'late' && p.n <= 30) continue;
      let visits = p.r;
      if (ok) {
        visits = 0;
        for (const [ki, c] of Object.entries(p.rk || {})) if (ok[ki]) visits += c;
        if (!visits) continue;
      }
      let n = 0, last = 0, score = 0, worst = 0;
      for (const [loss, day, , ki] of p.e) {
        if (ok && !ok[ki]) continue;
        if (loss < 0 ? !f.left : loss < f.loss) continue;
        n++;
        if (day > last) last = day;
        if (loss > worst) worst = loss;
        const age = day ? Math.max(0, (now - numToDate(day).getTime()) / (365 * 864e5)) : 5;
        score += (loss < 0 ? LEFT_WEIGHT : loss) * Math.pow(0.5, age);
      }
      if (n < f.times || n * 100 < f.share * visits || last < cutoff) continue;
      const d = dec[p.k];
      if (d && !f.decided) continue;
      out.push({ ...p, r: visits, wrong: n, last, worst, score, dec: d });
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
    if (on) { shownCount = 50; open = null; syncFilters(); renderList(); renderOpps(); }
    else renderInfo();
    window.scrollTo(0, 0);
  }
  const SEL = { 'kf-loss': 'loss', 'kf-times': 'times', 'kf-share': 'share', 'kf-since': 'since', 'kf-moves': 'moves',
    'kf-wopp': 'wOpp', 'kf-wrank': 'wRank', 'kf-wtype': 'wType', 'kf-wtour': 'wTour' };
  const TEXT = new Set(['moves', 'wOpp', 'wType', 'wTour']);
  const BOX = { 'kf-left': 'left', 'kf-decided': 'decided', 'kf-wlist': 'wList' };
  const WIN_ONLY = new Set(['wOpp', 'wRank', 'wType', 'wTour']); // change only the win % figures: the list stays as it is
  function syncFilters() {
    if (F.wOpp === 'one' && !F.wOne) F.wOpp = 'rank';
    for (const [id, k] of Object.entries(SEL)) $(id).value = String(F[k]);
    for (const [id, k] of Object.entries(BOX)) $(id).checked = F[k];
    // Show only the choices that matter for the chosen kind of opponents.
    $('kf-wrank-l').hidden = F.wOpp !== 'rank';
    $('kf-wtour-l').hidden = F.wOpp !== 'rank';
    $('kf-wtype-l').hidden = F.wOpp === 'one';
    $('kf-wone').hidden = F.wOpp !== 'one';
    $('kf-wone').textContent = F.wOpp === 'one' ? `Only against ${F.wOne}` : '';
    $('kf-wopp').querySelector('option[value="one"]').disabled = !F.wOne;
    $('kf-wtitle').textContent = F.wList ? 'Win % and list from:' : 'Win % from:';
  }
  for (const [id, k] of Object.entries(SEL)) {
    $(id).onchange = (e) => { F[k] = TEXT.has(k) ? e.target.value : Number(e.target.value); saveFilter(k); };
  }
  for (const [id, k] of Object.entries(BOX)) $(id).onchange = (e) => { F[k] = e.target.checked; saveFilter(k); };
  function saveFilter(k) {
    if (WIN_ONLY.has(k) || k === 'wList') syncFilters();
    store.set('kifuFilter', F);
    // Opponent settings change only win % (an open position stays open), unless the list follows them.
    if (!WIN_ONLY.has(k) || F.wList) { shownCount = 50; open = null; }
    renderList();
  }
  $('kifu-more').onclick = () => { shownCount += 100; renderList(); };

  function renderList() {
    const list = candidates(F);
    const undecided = list.filter((p) => !p.dec).length;
    const oppNote = !F.wList ? '' : listByOpp()
      ? ` Counting only these games: ${oppText(false)}.`
      : ' Import the KifuBox backup again to filter the list by opponent.';
    $('kifu-note').textContent = data
      ? `${undecided.toLocaleString()} positions to decide${list.length > undecided ? `, ${(list.length - undecided).toLocaleString()} decided (at the bottom)` : ''}. `
        + `From ${data.mine.toLocaleString()} of your games (import ${fmtDate(data.at)}).${oppNote} Sorted by mistakes × discs lost, recent games counting more. Tap a position to see it.`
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
      + `${p.worst ? ` · up to −${p.worst}${p.b !== undefined ? ` (${fmtScore(p.b - p.worst)})` : ''}` : ''} · last ${p.last ? fmtDay(p.last) : '?'}</span>`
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
    // Your moves here, most played first (with win %); older imports only have the wrong ones.
    const played = new Map();
    let you, winLine = '';
    const pct = (pts, n) => (n ? `${Math.round((100 * pts) / n)}%` : '–');
    const games = (n) => `${n.toLocaleString()} game${n === 1 ? '' : 's'}`;
    if (p.m && Object.values(p.m).every((m) => m && m.w)) {
      const top = p.b;
      const tot = { best: [0, 0], wrong: [0, 0] };
      const rows = Object.entries(p.m).map(([sq, { n, v, w }]) => {
        const [pts, rn] = winFrom(w);
        const isBest = v !== null && v >= top;
        const t = tot[isBest ? 'best' : 'wrong'];
        t[0] += pts; t[1] += rn;
        played.set(Number(sq), isBest ? 'best' : 'you');
        const what = v === null ? 'left the book' : isBest ? `best (${fmtScore(v)})` : `−${top - v} (${fmtScore(v)})`;
        return { n, html: `<li${isBest ? ' class="ok"' : ''}><b>${sqName(fromStored(Number(sq), s))}</b> ${what}: ${n}×, won ${pct(pts, rn)} of ${games(rn)}</li>` };
      }).sort((a, b) => b.n - a.n);
      you = `<ul class="kf-moves">${rows.map((r) => r.html).join('')}</ul>`;
      winLine = `<p>Win % (${winFilterText()}): best move <b>${pct(...tot.best)}</b> (${games(tot.best[1])}) · wrong moves <b>${pct(...tot.wrong)}</b> (${games(tot.wrong[1])}).</p>`;
    } else {
      const old = new Map();
      for (const [loss, , sq] of p.e) { const m = old.get(sq) || { n: 0, loss }; m.n++; old.set(sq, m); played.set(sq, 'you'); }
      you = [...old.entries()].sort((a, b) => b[1].n - a[1].n)
        .map(([sq, m]) => `${sqName(fromStored(sq, s))} ${m.loss < 0 ? 'left the book' : `−${m.loss}`} (${m.n}×)`).join(', ')
        + '. <i>Import the KifuBox backup again to see win % and your correct moves.</i>';
    }
    let best = '';
    if (info) {
      const top = Math.max(...info.moves.map((m) => m.score));
      best = info.moves.filter((m) => m.score === top).map((m) => `${sqName(m.sq)} (${fmtScore(m.score)}${m.inBook ? '' : ', not in book'})`).join(', ');
    }
    const marks = new Map();
    if (info) for (const m of info.moves) if (m.score === Math.max(...info.moves.map((x) => x.score))) marks.set(m.sq, 'best');
    for (const [sq, kind] of played) { const c = fromStored(sq, s); if (!marks.has(c) && kind === 'you') marks.set(c, 'you'); }
    let board = '<div class="kf-board">';
    for (let i = 0; i < 64; i++) {
      const v = st.board[i];
      board += `<div class="kf-cell${marks.has(i) ? ' ' + marks.get(i) : ''}">${v ? `<i class="${v === BLACK ? 'b' : 'w'}"></i>` : ''}</div>`;
    }
    board += '</div>';
    const d = p.dec;
    return `<div class="kf-detail">${board}<div class="kf-why">`
      + `<p>You play <b>${p.c === BLACK ? 'Black' : 'White'}</b>, move ${p.n}. You were here ${p.r} times and went wrong ${p.wrong} times.</p>`
      + (best ? `<p>Best: ${best}.</p>` : '<p>Not found in the open book.</p>')
      + winLine
      + (p.m ? `<div>You played:</div>${you}` : `<p>You played: ${you || '–'}</p>`)
      + `<p class="kf-line">${p.l.match(/../g)?.join(' ') || ''}</p>`
      + (d ? `<p class="kf-dec">${status(p)}.</p>` : '')
      + '<div class="kf-btns">'
      + `<button data-act="a">Add${d && d.d === 'a' ? ' again' : ''}</button><button data-act="n">Not added</button><button data-act="m" title="A move you play on purpose: kept out of the list">My choice</button>`
      + '<button data-act="o">Open in Analyze</button>'
      + (d ? '<button data-act="u">Undo decision</button>' : '')
      + '</div></div></div>';
  }
  // Win % filter (only the win % figures): opponent's OQ rank, OQ time control, tournament games.
  // Opponents: 'rank' (OQ rank and time control, tournament games all / ticked / none),
  // 'ticked' (only games against opponents you ticked as strong), 'one' (one opponent, F.wOne).
  const RANK_NAMES = { '-99': 'any', 1: '1d', 3: '3d', 5: '5d', 6: '6d', 7: '7d', 8: '8d' };
  const strong = () => new Set(store.get('kifuStrong', []) || []);
  const oppName = (i) => (data && data.opps && data.opps[i] ? data.opps[i].n : '');
  // Does a game ('kind|rank|opponent', see gameKind) pass the opponent settings?
  function keyOk(key, ticked) {
    const [t, r, oi] = key.split('|');
    const name = oppName(Number(oi));
    if (F.wOpp === 'one') return name === F.wOne;
    if (F.wOpp === 'ticked') return ticked.has(name) && (t === 't' || F.wType === 'all' || t === F.wType);
    if (t === 't') return F.wTour === 'all' || (F.wTour === 'ticked' && ticked.has(name));
    return (F.wType === 'all' || t === F.wType) && Number(r) >= F.wRank;
  }
  function winFrom(w) {
    const ticked = strong();
    let pts = 0, n = 0;
    for (const [key, [a, b]] of Object.entries(w)) {
      if (!keyOk(key, ticked)) continue;
      pts += a; n += b;
    }
    return [pts, n];
  }
  // The list follows the opponent settings ("Use for the list too"), with an import that has them.
  const listByOpp = () => F.wList && !!(data && data.keys);
  // The opponent settings in words (html: escaped for innerHTML).
  function oppText(html = true) {
    if (F.wOpp === 'one') return `only against ${html ? esc(F.wOne || '?') : F.wOne || '?'}`;
    const oq = F.wType === 'all' ? 'all OQ games' : `OQ ${F.wType} min`;
    if (F.wOpp === 'ticked') return `only against your ${strong().size} ticked opponents, ${oq} and tournament games`;
    const tour = { all: ', plus tournament games', ticked: ', plus tournament games against ticked opponents', none: '' }[F.wTour] || '';
    return `${oq}${F.wRank > -99 ? ` vs ${RANK_NAMES[F.wRank] || F.wRank + 'd'}+` : ''}${tour}`;
  }
  const winFilterText = () => `draw = ½; ${oppText()}`;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const rankText = (r) => (r === null || r === undefined ? '' : r >= 1 ? `${r}d` : `${1 - r}k`);

  // Opponent list: tick strong opponents, or "Only this" for win % against one opponent.
  let oppOpen = false;
  $('kf-opp-btn').onclick = () => { oppOpen = !oppOpen; renderOpps(); };
  $('kf-opp-search').oninput = () => renderOpps();
  function renderOpps() {
    const panel = $('kf-opp-panel');
    panel.hidden = !oppOpen;
    const ticked = strong();
    $('kf-opp-btn').textContent = `Opponents… (${ticked.size} ticked)`;
    if (!oppOpen) return;
    const list = data && data.opps ? data.opps : [];
    if (!list.length) { $('kf-opp-list').innerHTML = '<p class="hp-note">Import the KifuBox backup again to get the list of opponents.</p>'; return; }
    const q = $('kf-opp-search').value.trim().toLowerCase();
    const onlyTicked = $('kf-opp-ticked').checked;
    const rows = list.filter((o) => (!q || o.n.toLowerCase().includes(q)) && (!onlyTicked || ticked.has(o.n)))
      .sort((a, b) => b.g - a.g);
    $('kf-opp-list').innerHTML = rows.slice(0, 100).map((o) => `<div class="kf-opp-row${F.wOpp === 'one' && F.wOne === o.n ? ' one' : ''}">`
      + `<label><input type="checkbox" data-n="${esc(o.n)}"${ticked.has(o.n) ? ' checked' : ''}> ${esc(o.n)}</label>`
      + `<span class="kf-opp-meta">${o.g.toLocaleString()} game${o.g === 1 ? '' : 's'}${o.r !== null ? ` · OQ ${rankText(o.r)}` : ''}${o.t ? ' · tournament' : ''}</span>`
      + `<button data-only="${esc(o.n)}">Only this</button></div>`).join('')
      + (rows.length > 100 ? `<p class="hp-note">${(rows.length - 100).toLocaleString()} more: search to find them.</p>` : '')
      + (!rows.length ? '<p class="hp-note">No opponents match.</p>' : '');
  }
  $('kf-opp-ticked').onchange = () => renderOpps();
  $('kf-opp-list').addEventListener('change', (e) => {
    const n = e.target.dataset && e.target.dataset.n;
    if (n === undefined) return;
    const s = strong();
    if (e.target.checked) s.add(n); else s.delete(n);
    store.set('kifuStrong', [...s]);
    $('kf-opp-btn').textContent = `Opponents… (${s.size} ticked)`;
    renderList();
  });
  $('kf-opp-list').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-only]');
    if (!b) return;
    F.wOpp = 'one';
    F.wOne = b.dataset.only;
    syncFilters();
    saveFilter('wOpp');
    renderOpps();
  });
  const fmtScore = (v) => (v > 0 ? `+${v}` : v < 0 ? `−${-v}` : '0');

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
