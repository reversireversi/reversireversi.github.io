// Prediction: Thor tournament games (the FFO's public WTHOR database) for the Players list and
// for Train vs a player. The Thor files are picked on this device and kept here (IndexedDB
// 'thor'); they are never uploaded and not part of the site.
//
// Thor files (Format_WThor.pdf): a 16-byte header, then fixed-size records.
//   WTHOR.JOU    player names, 20 bytes each (latin-1, NUL padded)
//   WTHOR.TRN    tournament names, 26 bytes each
//   WTH_YYYY.wtb games, 68 bytes each: tournament no (u16), Black no (u16), White no (u16),
//                Black's discs, theoretical score, 60 moves (10 * row + column, 11 = a1; 0 = none).
// An optional rating list (ratings*.txt, "Name|rating|games;…") gives the Players list ratings.
//
// Games are turned so the first move is f5 (the four first moves are the same up to symmetry);
// a position is looked up by its board, so other move orders reaching it count too.

import { BLACK, WHITE, initialState } from './reversi.js';
import { dbGet, dbPut } from './device-store.js';

const MAX_PLY = 40;          // positions looked up only in the first 40 moves
const HALF_LIFE = 5;         // years: a game this old counts half when the move is picked
const POOL_MIN_GAMES = 100;  // without a rating list, "strong players" = 100+ Thor games

// ---------- Squares and symmetry ----------
// Square = row * 8 + col (a1 = 0). T[t][sq]: square sq turned by symmetry t (each is its own inverse).
const T = [0, 1, 2, 3].map((t) => Array.from({ length: 64 }, (_, sq) => {
  const r = sq >> 3, c = sq & 7;
  const [rr, cc] = t === 0 ? [r, c] : t === 1 ? [c, r] : t === 2 ? [7 - r, 7 - c] : [7 - c, 7 - r];
  return rr * 8 + cc;
}));
const F5 = 37;
const turnFor = (first) => T.findIndex((m) => m[first] === F5); // the symmetry that makes `first` f5

// ---------- Fast play for replaying games ----------
const DIRS = [-9, -8, -7, -1, 1, 7, 8, 9];
function flip(b, sq, p, apply) { // number of discs flipped by p at sq (and flips them if apply)
  if (b[sq]) return 0;
  const r = sq >> 3, c = sq & 7, o = 3 - p;
  let n = 0;
  for (const d of DIRS) {
    const dr = d === -9 || d === -8 || d === -7 ? -1 : d === 7 || d === 8 || d === 9 ? 1 : 0;
    const dc = d === -9 || d === -1 || d === 7 ? -1 : d === -7 || d === 1 || d === 9 ? 1 : 0;
    let rr = r + dr, cc = c + dc, k = 0;
    while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8 && b[rr * 8 + cc] === o) { rr += dr; cc += dc; k++; }
    if (k && rr >= 0 && rr < 8 && cc >= 0 && cc < 8 && b[rr * 8 + cc] === p) {
      n += k;
      if (apply) for (let s = sq + d, i = 0; i < k; i++, s += d) b[s] = p;
    }
  }
  if (n && apply) b[sq] = p;
  return n;
}
const START = Int8Array.from(initialState().board);

// ---------- Reading the files ----------
const latin1 = new TextDecoder('windows-1252');
function readNames(buf, size) {
  const u8 = new Uint8Array(buf), out = [];
  for (let o = 16; o + size <= u8.length; o += size) {
    let e = o; while (e < o + size && u8[e]) e++;
    out.push(latin1.decode(u8.subarray(o, e)).trim());
  }
  return out;
}
const nameKey = (s) => s.toLowerCase().replace(/[-.]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');

// files: { name: ArrayBuffer } → db { players, trns, n, moves, black, white, year, trn, ratings, years }
function parse(files) {
  const names = Object.keys(files);
  const find = (re) => names.find((n) => re.test(n));
  const jou = find(/^wthor\.jou$/i), trn = find(/^wthor\.trn$/i);
  if (!jou) throw new Error('WTHOR.JOU (the player names) is missing');
  const players = readNames(files[jou], 20);
  const trns = trn ? readNames(files[trn], 26) : [];
  const wtbs = names.filter((n) => /\.wtb$/i.test(n)).sort();
  if (!wtbs.length) throw new Error('no game files (WTH_YYYY.wtb)');
  let n = 0;
  for (const w of wtbs) n += Math.floor((files[w].byteLength - 16) / 68);
  const moves = new Uint8Array(n * 60).fill(255), black = new Uint16Array(n), white = new Uint16Array(n);
  const year = new Uint16Array(n), tour = new Uint16Array(n);
  const years = new Set();
  const xot = new Set(trns.map((t, i) => (/\bxot\b/i.test(t) ? i : -1)).filter((i) => i >= 0)); // XOT: openings drawn by lot, not chosen
  let g = 0, xotGames = 0;
  for (const w of wtbs) {
    const u8 = new Uint8Array(files[w]), dv = new DataView(files[w]);
    const y = dv.getInt16(10, true) || Number((/(\d{4})/.exec(w) || [])[1]) || 0;
    for (let o = 16; o + 68 <= u8.length; o += 68) {
      const first = u8[o + 8];
      if (!first) continue;
      if (xot.has(dv.getUint16(o, true))) { xotGames++; continue; }
      const sq0 = (Math.floor(first / 10) - 1) * 8 + (first % 10) - 1;
      const t = turnFor(sq0);
      if (t < 0) continue;
      for (let k = 0; k < 60; k++) {
        const m = u8[o + 8 + k];
        if (!m) break;
        moves[g * 60 + k] = T[t][(Math.floor(m / 10) - 1) * 8 + (m % 10) - 1];
      }
      tour[g] = dv.getUint16(o, true); black[g] = dv.getUint16(o + 2, true); white[g] = dv.getUint16(o + 4, true);
      year[g] = y;
      g++;
    }
    years.add(y);
  }
  // Rating list (optional)
  const ratings = new Map(); // player no -> rating
  const rl = find(/^ratings.*\.txt$/i);
  let ratingFile = '';
  if (rl) {
    ratingFile = rl;
    const byKey = new Map();
    players.forEach((p, i) => { const k = nameKey(p); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(i); });
    for (const e of new TextDecoder().decode(files[rl]).split(/[;\n]/)) {
      const [name, r] = e.split('|');
      const rating = Number(r);
      if (!name || !rating) continue;
      for (const i of byKey.get(nameKey(name)) || []) if (!ratings.has(i)) ratings.set(i, rating);
    }
  }
  return { players, trns, n: g, xotGames, moves, black, white, year, tour, ratings, ratingFile, years: [...years].sort((a, b) => a - b) };
}

// ---------- Looking up a position ----------
// The board and side to move after `line` (squares), turned so the first move is f5.
function normalized(line) {
  if (!line.length) return { t: 0, board: START, toMove: BLACK, lo: 0, hi: 0 };
  const t = turnFor(line[0]);
  const b = Int8Array.from(START);
  let p = BLACK, lo = 0, hi = 0;
  for (const sq of line) {
    const s = T[t][sq];
    if (s < 32) lo |= 1 << s; else hi |= 1 << (s - 32);
    if (!flip(b, s, p, false)) p = 3 - p; // the other side had to pass
    flip(b, s, p, true);
    p = 3 - p;
  }
  return { t, board: b, toMove: p, lo, hi };
}

// Moves played in this position by the players in `who` (Set of player numbers, or null = anyone in
// `pool`), from games where they were to move. Returns [{ sq (normalized), n, w, last, first, trn }].
function movesHere(db, pos, ply, who) {
  const b = new Int8Array(64), res = new Map();
  const now = new Date().getFullYear();
  for (let g = 0; g < db.n; g++) {
    const bl = db.black[g], wh = db.white[g];
    if (!who.has(bl) && !who.has(wh)) continue;
    const base = g * 60;
    if (db.moves[base + ply] === 255) continue; // the game ended before
    // Same position only if the same squares are filled (in any order): checked first, cheaply.
    let lo = 0, hi = 0;
    for (let k = 0; k < ply; k++) { const s = db.moves[base + k]; if (s < 32) lo |= 1 << s; else hi |= 1 << (s - 32); }
    if (lo !== pos.lo || hi !== pos.hi) continue;
    b.set(START);
    let p = BLACK, ok = true;
    for (let k = 0; k < ply; k++) {
      const s = db.moves[base + k];
      if (!flip(b, s, p, false)) p = 3 - p;
      if (!flip(b, s, p, true)) { ok = false; break; }
      p = 3 - p;
    }
    if (!ok) continue;
    const s = db.moves[base + ply];
    if (!flip(b, s, p, false)) p = 3 - p; // pass before this move
    if (p !== pos.toMove) continue;
    if (!who.has(p === BLACK ? bl : wh)) continue; // the move must be by one of `who`
    let same = true;
    for (let i = 0; i < 64; i++) if (b[i] !== pos.board[i]) { same = false; break; }
    if (!same) continue;
    const y = db.year[g];
    const e = res.get(s) || { sq: s, n: 0, w: 0, last: 0, first: 9999, trn: 0 };
    e.n++;
    e.w += Math.pow(0.5, Math.max(0, now - y) / HALF_LIFE);
    if (y >= e.last) { e.last = y; e.trn = db.tour[g]; }
    if (y < e.first) e.first = y;
    res.set(s, e);
  }
  return [...res.values()].sort((a, b) => b.w - a.w);
}

function pickWeighted(list) {
  const total = list.reduce((a, e) => a + e.w, 0);
  let r = Math.random() * total;
  for (const e of list) { r -= e.w; if (r <= 0) return e; }
  return list[list.length - 1];
}

// ---------- State and UI ----------
let db = null;         // parsed Thor data
let loading = null;
let pool = null;       // Set of "strong player" numbers
const counts = new Map(); // player no -> { g, b, w, first, last }

async function load() {
  if (db) return db;
  if (!loading) {
    loading = (async () => {
      const saved = await dbGet('thor');
      if (!saved || !saved.files) return null;
      db = parse(saved.files);
      db.savedAt = saved.savedAt;
      afterParse();
      return db;
    })().catch(() => null).finally(() => { loading = null; });
  }
  return loading;
}
function afterParse() {
  counts.clear();
  for (let g = 0; g < db.n; g++) {
    for (const [p, side] of [[db.black[g], 'b'], [db.white[g], 'w']]) {
      const c = counts.get(p) || { g: 0, b: 0, w: 0, first: 9999, last: 0 };
      c.g++; c[side]++;
      if (db.year[g] < c.first) c.first = db.year[g];
      if (db.year[g] > c.last) c.last = db.year[g];
      counts.set(p, c);
    }
  }
  pool = new Set();
  if (db.ratings.size) for (const p of db.ratings.keys()) pool.add(p);
  else for (const [p, c] of counts) if (c.g >= POOL_MIN_GAMES) pool.add(p);
}

// The trainer's move as `vs` (from startVs), after `line` (squares played so far), or null when
// neither the player nor the strong players have a Thor game here. Returns { sq, note }.
export function thorMove(vs, line) {
  if (!db || line.length >= MAX_PLY) return null;
  const pos = normalized(line);
  const back = (s) => T[pos.t][s];
  const firstMove = (s) => (line.length ? back(s) : T[Math.floor(Math.random() * 4)][s]); // any of the four first moves
  let list = movesHere(db, pos, line.length, vs.ids);
  let by = vs.name;
  if (!list.length) { list = movesHere(db, pos, line.length, pool); by = ''; }
  if (!list.length) return null;
  const e = pickWeighted(list);
  const total = list.reduce((a, x) => a + x.n, 0);
  const trn = db.trns[e.trn] ? `, ${db.trns[e.trn]}` : '';
  const span = e.first === e.last ? `${e.last}` : `${e.first}–${e.last}`;
  const sq = firstMove(e.sq);
  const name = (s) => 'abcdefgh'[s & 7] + ((s >> 3) + 1);
  const note = !line.length
    ? `${esc(by || 'Strong players')} opened <b>${name(sq)}</b> (the four first moves are the same up to symmetry).`
    : by
    ? `${esc(by)} played <b>${name(sq)}</b> here ${e.n} of ${total} time${total === 1 ? '' : 's'} (${span}; latest ${e.last}${esc(trn)}).`
    : `No Thor games by ${esc(vs.name)} here; strong players played <b>${name(sq)}</b> ${e.n} of ${total} time${total === 1 ? '' : 's'} (latest ${e.last}).`;
  return { sq, note, own: !!by };
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function initThor(deps) {
  const { $, store } = deps;
  let open = null; // expanded player
  const F = Object.assign({ q: '', min: 50, rated: true }, store.get('thorFilter', {}));

  function info(html, bad = false) { $('thor-info').innerHTML = bad ? `<span class="bad">${html}</span>` : html; }
  function renderInfo() {
    if (!db) { info('No Thor games on this device yet. Download the Thor files from the FFO website (page "La base WTHOR": WTHOR.JOU, WTHOR.TRN and the WTH_YYYY.wtb files), then pick them all here.'); return; }
    info(`${db.n.toLocaleString()} Thor games, ${db.years[0]}–${db.years[db.years.length - 1]}, ${db.players.length.toLocaleString()} players`
      + (db.xotGames ? ` (${db.xotGames.toLocaleString()} XOT games left out: their openings are drawn, not chosen)` : '')
      + (db.ratingFile ? ` · ratings from ${esc(db.ratingFile)} (${db.ratings.size} players found in Thor)` : ' · no rating list (add a ratings…txt file with the Thor files)')
      + ` · saved ${new Date(db.savedAt).toLocaleDateString()}.`);
  }

  // Pick files (adds to or replaces files with the same name)
  $('btn-thor-pick').onclick = () => $('thor-files').click();
  $('thor-files').onchange = async (e) => {
    const list = [...(e.target.files || [])];
    e.target.value = '';
    if (!list.length) return;
    info('Reading…');
    try {
      const saved = (await dbGet('thor')) || { files: {} };
      const files = { ...(saved.files || {}) };
      for (const f of list) if (/\.(wtb|jou|trn)$/i.test(f.name) || /^ratings.*\.txt$/i.test(f.name)) files[f.name] = await f.arrayBuffer();
      const parsed = parse(files); // throws if something essential is missing
      const savedAt = Date.now();
      if (!(await dbPut('thor', { files, savedAt }))) throw new Error('could not save on this device (storage full or blocked)');
      db = parsed; db.savedAt = savedAt;
      afterParse();
      renderInfo(); renderList();
    } catch (err) {
      info(`Could not read the Thor files: ${esc(err.message || err)}`, true);
    }
  };

  // Players list
  $('thor-search').value = F.q;
  $('thor-min').value = String(F.min);
  $('thor-rated').checked = F.rated;
  const saveF = () => store.set('thorFilter', F);
  $('thor-search').oninput = (e) => { F.q = e.target.value; saveF(); renderList(); };
  $('thor-min').onchange = (e) => { F.min = Number(e.target.value); saveF(); renderList(); };
  $('thor-rated').onchange = (e) => { F.rated = e.target.checked; saveF(); renderList(); };

  function renderList() {
    const el = $('thor-list');
    if (!db) { el.innerHTML = ''; return; }
    const q = F.q.trim().toLowerCase();
    const rows = [];
    for (const [p, c] of counts) {
      const name = db.players[p] || `#${p}`;
      if (q && !name.toLowerCase().includes(q)) continue;
      if (!q && c.g < F.min) continue;
      const r = db.ratings.get(p) || 0;
      if (!q && F.rated && db.ratings.size && !r) continue;
      rows.push({ p, name, c, r });
    }
    rows.sort((a, b) => b.r - a.r || b.c.g - a.c.g);
    $('thor-count').textContent = `${rows.length} player${rows.length === 1 ? '' : 's'}`;
    el.innerHTML = rows.slice(0, 300).map(({ p, name, c, r }) => `<div class="th-row${open === p ? ' open' : ''}" data-p="${p}">`
      + `<div class="th-sum"><span class="th-r">${r || ''}</span><span class="th-name">${esc(name)}</span>`
      + `<span class="th-meta">${c.g.toLocaleString()} games · ${c.first === c.last ? c.last : `${c.first}–${c.last}`}</span></div>`
      + (open === p ? detail(p, name, c) : '') + '</div>').join('')
      + (rows.length > 300 ? '<div class="th-more">First 300 shown: search for a name to find others.</div>' : '');
  }
  function detail(p, name, c) {
    return `<div class="th-detail"><p>${c.b.toLocaleString()} games as Black, ${c.w.toLocaleString()} as White in Thor (${c.first}–${c.last}).`
      + ' The trainer plays the moves this player chose in these games (recent years count more: a game 5 years old counts half),'
      + ' then moves of other strong players, then your book when no Thor game reached the position.</p>'
      + `<div class="th-btns"><button data-vs="${BLACK}">Train vs ${esc(name)}: you play Black</button>`
      + `<button data-vs="${WHITE}">You play White</button></div></div>`;
  }
  $('thor-list').addEventListener('click', (e) => {
    const row = e.target.closest('.th-row');
    if (!row) return;
    const p = Number(row.dataset.p);
    const vsBtn = e.target.closest('[data-vs]');
    if (vsBtn) {
      deps.startVs({ ids: new Set([p]), name: db.players[p] || `#${p}`, color: Number(vsBtn.dataset.vs) });
      return;
    }
    open = open === p ? null : p;
    renderList();
  });

  // Page
  function showPage(on) {
    document.body.classList.toggle('predict-view', on);
    $('predict-page').hidden = !on;
    if (on) { renderInfo(); load().then(() => { renderInfo(); renderList(); }); }
    window.scrollTo(0, 0);
  }
  load(); // read the saved files in the background (needed by Train vs a player after a restart)
  return { showPage, load };
}
