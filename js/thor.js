// Prediction: tournament games from Thor (the FFO's public WTHOR database) and OQ games from your
// KifuBox backup, for the Players list and for Train vs a player. Everything is read on this
// device: the Thor files you pick (IndexedDB 'thor') and the OQ games of your last KifuBox import
// (IndexedDB 'oqgames', see kifu.js). Nothing is uploaded or part of the site.
//
// Thor files (Format_WThor.pdf): a 16-byte header, then fixed-size records.
//   WTHOR.JOU    player names, 20 bytes each (latin-1, NUL padded)
//   WTHOR.TRN    tournament names, 26 bytes each
//   WTH_YYYY.wtb games, 68 bytes each: tournament no (u16), Black no (u16), White no (u16),
//                Black's discs, theoretical score, 60 moves (10 * row + column, 11 = a1; 0 = none).
// An optional rating list (ratings*.txt, "Name|rating|games;…") gives Thor players ratings.
// XOT tournaments are left out (their openings are drawn, not chosen).
//
// OQ players are their nicks; you can link a nick to a Thor player ('thorLinks': nick -> Thor
// name), and Train vs that player then uses both.
//
// Games are turned so the first move is f5 (the four first moves are the same up to symmetry);
// a position is looked up by its board, so other move orders reaching it count too.

import { BLACK, WHITE, initialState } from './reversi.js';
import { dbGet, dbPut } from './device-store.js';

const MAX_PLY = 40;          // positions looked up only in the first 40 moves
const HALF_LIFE = 5;         // years: a game this old counts half when the move is picked
const POOL_MIN_GAMES = 100;  // without a rating list, "strong players" = 100+ Thor games
const KIND = { thor: 0, oq1: 1, oq5: 5, oq: 2 }; // kind of game

// ---------- Squares and symmetry ----------
// Square = row * 8 + col (a1 = 0). T[t][sq]: square sq turned by symmetry t (each is its own inverse).
const T = [0, 1, 2, 3].map((t) => Array.from({ length: 64 }, (_, sq) => {
  const r = sq >> 3, c = sq & 7;
  const [rr, cc] = t === 0 ? [r, c] : t === 1 ? [c, r] : t === 2 ? [7 - r, 7 - c] : [7 - c, 7 - r];
  return rr * 8 + cc;
}));
const F5 = 37;
const turnFor = (first) => T.findIndex((m) => m[first] === F5); // the symmetry that makes `first` f5
const sqName = (s) => 'abcdefgh'[s & 7] + ((s >> 3) + 1);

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

// ---------- Reading Thor ----------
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

// files: { name: ArrayBuffer } → { players, trns, n, moves, black, white, year, tour, ratings, ratingFile, xotGames, years }
function parseThor(files) {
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
  const xot = new Set(trns.map((t, i) => (/\bxot\b/i.test(t) ? i : -1)).filter((i) => i >= 0));
  let g = 0, xotGames = 0;
  for (const w of wtbs) {
    const u8 = new Uint8Array(files[w]), dv = new DataView(files[w]);
    const y = dv.getInt16(10, true) || Number((/(\d{4})/.exec(w) || [])[1]) || 0;
    for (let o = 16; o + 68 <= u8.length; o += 68) {
      const first = u8[o + 8];
      if (!first) continue;
      if (xot.has(dv.getUint16(o, true))) { xotGames++; continue; }
      const t = turnFor((Math.floor(first / 10) - 1) * 8 + (first % 10) - 1);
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
  const ratings = new Map(); // player no -> rating
  const rl = find(/^ratings.*\.txt$/i);
  if (rl) {
    const byKey = new Map();
    players.forEach((p, i) => { const k = nameKey(p); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(i); });
    for (const e of new TextDecoder().decode(files[rl]).split(/[;\n]/)) {
      const [name, r] = e.split('|');
      const rating = Number(r);
      if (!name || !rating) continue;
      for (const i of byKey.get(nameKey(name)) || []) if (!ratings.has(i)) ratings.set(i, rating);
    }
  }
  return { players, trns, n: g, moves, black, white, year, tour, ratings, ratingFile: rl || '', xotGames, years: [...years].sort((a, b) => a - b) };
}

// ---------- All games: Thor + OQ ----------
// db: players (Thor names, then OQ nicks from no. nThorPlayers on), games as arrays: moves (60 per
// game, turned to f5), black, white, day (YYYYMMDD; Thor: year * 10000), tour (Thor tournament, -1 OQ),
// kind (KIND). rank: OQ nick -> latest rank text.
const rankNum = (r) => { const m = /^(\d+)\s*([dk])/i.exec(r || ''); return m ? (m[2].toLowerCase() === 'd' ? Number(m[1]) : 1 - Number(m[1])) : null; };
function build(thor, oq) {
  const oqGames = (oq && oq.games) || [];
  const nThor = thor ? thor.n : 0;
  const players = thor ? thor.players.slice() : [];
  const nThorPlayers = players.length;
  const nick = new Map(); // nick -> player no
  const rank = new Map(); // player no -> { r, d }
  const idOf = (name) => { let i = nick.get(name); if (i === undefined) { i = players.length; nick.set(name, i); players.push(name); } return i; };
  const n = nThor + oqGames.length;
  const moves = new Uint8Array(n * 60).fill(255), black = new Uint32Array(n), white = new Uint32Array(n);
  const day = new Uint32Array(n), tour = new Int32Array(n), kind = new Uint8Array(n);
  if (thor) {
    moves.set(thor.moves);
    black.set(thor.black); white.set(thor.white);
    for (let g = 0; g < nThor; g++) { day[g] = thor.year[g] * 10000; tour[g] = thor.tour[g]; }
  }
  let g = nThor;
  for (const x of oqGames) {
    const t = turnFor(x.m.charCodeAt(0) - 48);
    if (t < 0 || !x.b || !x.w) continue;
    for (let k = 0; k < x.m.length && k < 60; k++) moves[g * 60 + k] = T[t][x.m.charCodeAt(k) - 48];
    black[g] = idOf(x.b); white[g] = idOf(x.w);
    day[g] = x.d || 0; tour[g] = -1;
    kind[g] = x.k === '1' ? KIND.oq1 : x.k === '5' ? KIND.oq5 : KIND.oq;
    for (const [p, r] of [[black[g], x.br], [white[g], x.wr]]) {
      const old = rank.get(p);
      if (r && (!old || x.d >= old.d)) rank.set(p, { r, d: x.d });
    }
    g++;
  }
  return {
    players, nThorPlayers, nick, rank, n: g, moves, black, white, day, tour, kind,
    trns: thor ? thor.trns : [], ratings: thor ? thor.ratings : new Map(), ratingFile: thor ? thor.ratingFile : '',
    xotGames: thor ? thor.xotGames : 0, years: thor ? thor.years : [], nThor, nOq: g - nThor, oqFile: oq ? oq.file : '', oqAt: oq ? oq.at : 0,
  };
}
const isOq = (db, p) => p >= db.nThorPlayers;

// ---------- Looking up a position ----------
// The board and side to move after `line` (squares), turned so the first move is f5; lo/hi: the
// filled squares (for a quick check before replaying a game).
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

const dayMs = (d) => (d % 10000 ? new Date(Math.floor(d / 10000), Math.floor(d / 100) % 100 - 1, d % 100) : new Date(Math.floor(d / 10000), 6, 1)).getTime();
const fmtDay = (d) => (d % 10000 ? `${Math.floor(d / 10000)}-${String(Math.floor(d / 100) % 100).padStart(2, '0')}-${String(d % 100).padStart(2, '0')}` : String(Math.floor(d / 10000)));

// Moves played in this position by the players in `who` (a Set of player numbers), from games where
// they were to move; ok(g) filters games. Returns [{ sq (turned), n, w, last, first, lastG }].
function movesHere(db, pos, ply, who, ok) {
  const b = new Int8Array(64), res = new Map();
  const now = Date.now();
  for (let g = 0; g < db.n; g++) {
    const bl = db.black[g], wh = db.white[g];
    if (!who.has(bl) && !who.has(wh)) continue;
    const base = g * 60;
    if (db.moves[base + ply] === 255 || !ok(g)) continue; // the game ended before
    // Same position only if the same squares are filled (in any order): checked first, cheaply.
    let lo = 0, hi = 0;
    for (let k = 0; k < ply; k++) { const s = db.moves[base + k]; if (s < 32) lo |= 1 << s; else hi |= 1 << (s - 32); }
    if (lo !== pos.lo || hi !== pos.hi) continue;
    b.set(START);
    let p = BLACK, good = true;
    for (let k = 0; k < ply; k++) {
      const s = db.moves[base + k];
      if (!flip(b, s, p, false)) p = 3 - p;
      if (!flip(b, s, p, true)) { good = false; break; }
      p = 3 - p;
    }
    if (!good) continue;
    const s = db.moves[base + ply];
    if (!flip(b, s, p, false)) p = 3 - p; // pass before this move
    if (p !== pos.toMove) continue;
    if (!who.has(p === BLACK ? bl : wh)) continue; // the move must be by one of `who`
    let same = true;
    for (let i = 0; i < 64; i++) if (b[i] !== pos.board[i]) { same = false; break; }
    if (!same) continue;
    const d = db.day[g];
    const e = res.get(s) || { sq: s, n: 0, w: 0, last: 0, first: 99999999, lastG: g };
    e.n++;
    e.w += Math.pow(0.5, Math.max(0, now - dayMs(d)) / (365.25 * 864e5 * HALF_LIFE));
    if (d >= e.last) { e.last = d; e.lastG = g; }
    if (d < e.first) e.first = d;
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
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- State ----------
let db = null;          // all games
let loading = null;
let pool = new Set();   // "strong players"
let counts = new Map(); // player no -> { g, b, w, first, last (days), thor, oq }
let oqFilter = 'all';   // OQ games that count: all | no1 (not 1 min) | 5 (5 min only)
let links = {};         // OQ nick -> Thor name

const gameOk = (g) => {
  const k = db.kind[g];
  return k === KIND.thor || oqFilter === 'all' || (oqFilter === 'no1' ? k !== KIND.oq1 : k === KIND.oq5);
};
function thorIdByName(name) {
  for (let i = 0; i < db.nThorPlayers; i++) if (db.players[i] === name) return i;
  return -1;
}
// Player numbers that play as `p`: the Thor player and the OQ nicks linked to it.
function idsFor(p) {
  const ids = new Set([p]);
  const thorName = isOq(db, p) ? links[db.players[p]] : db.players[p];
  if (!thorName) return ids;
  const t = thorIdByName(thorName);
  if (t >= 0) ids.add(t);
  for (const [nk, tn] of Object.entries(links)) if (tn === thorName && db.nick.has(nk)) ids.add(db.nick.get(nk));
  return ids;
}
const displayName = (p) => (isOq(db, p) && links[db.players[p]] ? links[db.players[p]] : db.players[p]);

async function load(force = false) {
  if (db && !force) return db;
  if (loading && force) await loading; // a load already running may have read older data
  if (!loading) {
    loading = (async () => {
      const [saved, oq] = await Promise.all([dbGet('thor'), dbGet('oqgames')]);
      const thor = saved && saved.files ? parseThor(saved.files) : null;
      if (!thor && !(oq && oq.games && oq.games.length)) { db = null; return null; }
      db = build(thor, oq);
      db.savedAt = saved ? saved.savedAt : 0;
      afterBuild();
      return db;
    })().catch(() => null).finally(() => { loading = null; });
  }
  return loading;
}
function afterBuild() {
  counts = new Map();
  for (let g = 0; g < db.n; g++) {
    const oq = db.kind[g] !== KIND.thor;
    for (const [p, side] of [[db.black[g], 'b'], [db.white[g], 'w']]) {
      const c = counts.get(p) || { g: 0, b: 0, w: 0, first: 99999999, last: 0, thor: 0, oq: 0 };
      c.g++; c[side]++; c[oq ? 'oq' : 'thor']++;
      if (db.day[g] < c.first) c.first = db.day[g];
      if (db.day[g] > c.last) c.last = db.day[g];
      counts.set(p, c);
    }
  }
  pool = new Set();
  if (db.ratings.size) for (const p of db.ratings.keys()) pool.add(p);
  else for (const [p, c] of counts) if (!isOq(db, p) && c.g >= POOL_MIN_GAMES) pool.add(p);
  for (const [nk, tn] of Object.entries(links)) { // OQ nicks of strong Thor players
    const t = thorIdByName(tn);
    if (t >= 0 && pool.has(t) && db.nick.has(nk)) pool.add(db.nick.get(nk));
  }
  profiles.clear();
  poolProfile = null;
  sugCache.clear();
}
const sugCache = new Map(); // nick -> suggestions

// The trainer's move as `vs` (from startVs: { ids, name }), after `line` (squares played so far),
// or null when neither the player nor the strong players have a game here. Returns { sq, note }.
export function thorMove(vs, line) {
  if (!db || line.length >= MAX_PLY) return null;
  const pos = normalized(line);
  let list = movesHere(db, pos, line.length, vs.ids, gameOk);
  let by = vs.name;
  if (!list.length) { list = movesHere(db, pos, line.length, pool, gameOk); by = ''; }
  if (!list.length) return null;
  const e = pickWeighted(list);
  const total = list.reduce((a, x) => a + x.n, 0);
  const g = e.lastG;
  const where = db.kind[g] === KIND.thor ? (db.trns[db.tour[g]] || 'Thor')
    : `OQ ${db.kind[g] === KIND.oq1 ? '1 min' : db.kind[g] === KIND.oq5 ? '5 min' : 'game'}`;
  const y0 = Math.floor(e.first / 10000), y1 = Math.floor(e.last / 10000);
  const span = y0 === y1 ? `${y1}` : `${y0}–${y1}`;
  const sq = line.length ? T[pos.t][e.sq] : T[Math.floor(Math.random() * 4)][e.sq]; // any of the four first moves
  const times = `${e.n} of ${total} time${total === 1 ? '' : 's'}`;
  const note = !line.length
    ? `${esc(by || 'Strong players')} opened <b>${sqName(sq)}</b> (the four first moves are the same up to symmetry).`
    : by
    ? `${esc(by)} played <b>${sqName(sq)}</b> here ${times} (${span}; latest ${fmtDay(e.last)}, ${esc(where)}).`
    : `No games by ${esc(vs.name)} here; strong players played <b>${sqName(sq)}</b> ${times} (latest ${fmtDay(e.last)}).`;
  return { sq, note };
}

// ---------- Nick suggestions: Thor players whose opening choices match a nick's ----------
// Profile: for each move order (first moves, turned to f5) where the player is to move, their moves.
const PROFILE_PLY = 14;
const profiles = new Map(); // player no -> Map(prefix -> Map(move -> count))
// Builds the profiles of all players in `ps` (not built yet) in one pass over the games.
function buildProfiles(ps) {
  const todo = new Set([...ps].filter((p) => !profiles.has(p)));
  if (!todo.size) return;
  for (const p of todo) profiles.set(p, new Map());
  for (let g = 0; g < db.n; g++) {
    const bp = todo.has(db.black[g]), wp = todo.has(db.white[g]);
    if ((!bp && !wp) || !gameOk(g)) continue;
    const prB = bp ? profiles.get(db.black[g]) : null, prW = wp ? profiles.get(db.white[g]) : null;
    let key = '';
    for (let k = 0; k < PROFILE_PLY; k++) {
      const s = db.moves[g * 60 + k];
      if (s === 255) break;
      const pr = k % 2 === 0 ? prB : prW; // passes ignored: openings rarely have them
      if (pr) {
        let m = pr.get(key);
        if (!m) pr.set(key, (m = new Map()));
        m.set(s, (m.get(s) || 0) + 1);
      }
      key += String.fromCharCode(s + 48);
    }
  }
}
function profile(p) { buildProfiles([p]); return profiles.get(p); }
// Strong players often choose alike, so a candidate is ranked by how much closer the nick's choices
// are to theirs than to all strong players together ("lift"). [{ p, score, base, lift, shared }], best first.
let poolProfile = null;
function overlap(ma, mb) { // share of choices in common, 0–1
  let na = 0, nb = 0;
  for (const v of ma.values()) na += v;
  for (const v of mb.values()) nb += v;
  let ov = 0;
  for (const [s, v] of ma) ov += Math.min(v / na, (mb.get(s) || 0) / nb);
  return { ov, na, nb };
}
function suggest(nickId) {
  const cands = [...pool].filter((p) => !isOq(db, p));
  buildProfiles([nickId, ...cands]);
  const a = profile(nickId);
  if (!poolProfile) {
    poolProfile = new Map();
    for (const p of cands) for (const [key, m] of profile(p)) {
      let pm = poolProfile.get(key);
      if (!pm) poolProfile.set(key, (pm = new Map()));
      for (const [s, v] of m) pm.set(s, (pm.get(s) || 0) + v);
    }
  }
  const out = [];
  const baseOf = new Map(); // key -> the nick's overlap with all strong players (worked out once)
  for (const p of cands) {
    const b = profile(p);
    let wsum = 0, agree = 0, base = 0;
    for (const [key, mb] of b) { // the candidate's positions are fewer than a busy nick's
      const ma = a.get(key);
      if (!ma) continue;
      const { ov, na, nb } = overlap(ma, mb);
      const w = Math.min(na, nb);
      let bo = baseOf.get(key);
      if (bo === undefined) { bo = overlap(ma, poolProfile.get(key)).ov; baseOf.set(key, bo); }
      wsum += w; agree += w * ov; base += w * bo;
    }
    if (wsum >= 20) out.push({ p, score: agree / wsum, base: base / wsum, lift: (agree - base) / wsum, shared: wsum });
  }
  return out.sort((x, y) => y.lift - x.lift).slice(0, 5);
}

// ---------- Page ----------
export function initThor(deps) {
  const { $, store } = deps;
  let open = null; // expanded player
  const F = Object.assign({ q: '', min: 50, rated: true, src: 'all', oq: 'all' }, store.get('thorFilter', {}));
  oqFilter = F.oq;
  links = store.get('thorLinks', {}) || {};

  function info(html, bad = false) { $('thor-info').innerHTML = bad ? `<span class="bad">${html}</span>` : html; }
  function renderInfo() {
    const parts = [];
    if (!db || !db.nThor) parts.push('No Thor games on this device yet. Download the Thor files from the FFO website (page "La base WTHOR": WTHOR.JOU, WTHOR.TRN and the WTH_YYYY.wtb files), then pick them all here.');
    else {
      parts.push(`${db.nThor.toLocaleString()} Thor games, ${db.years[0]}–${db.years[db.years.length - 1]}`
        + (db.xotGames ? ` (${db.xotGames.toLocaleString()} XOT games left out: their openings are drawn, not chosen)` : '')
        + (db.ratingFile ? ` · ratings from ${esc(db.ratingFile)} (${db.ratings.size} players found)` : ' · no rating list (add a ratings…txt file with the Thor files)')
        + ` · saved ${new Date(db.savedAt).toLocaleDateString()}.`);
    }
    parts.push(db && db.nOq
      ? `${db.nOq.toLocaleString()} OQ games from your KifuBox import of ${new Date(db.oqAt).toLocaleDateString()} (${esc(db.oqFile)}), ${(db.players.length - db.nThorPlayers).toLocaleString()} nicks. Other players' games you import in KifuBox (enter their nick in KifuBox's OQ import) come in with the next KifuBox import here.`
      : 'No OQ games yet: they come from your KifuBox backup (Training → KifuBox games → Import). Games of other players you import in KifuBox (enter their nick in its OQ import) count too.');
    info(parts.join('<br>'));
  }

  // Pick Thor files (adds to or replaces files with the same name)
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
      parseThor(files); // throws if something essential is missing
      if (!(await dbPut('thor', { files, savedAt: Date.now() }))) throw new Error('could not save on this device (storage full or blocked)');
      await load(true);
      renderInfo(); renderList();
    } catch (err) {
      info(`Could not read the Thor files: ${esc(err.message || err)}`, true);
    }
  };

  // Filters
  $('thor-search').value = F.q;
  $('thor-min').value = String(F.min);
  $('thor-rated').checked = F.rated;
  $('thor-src').value = F.src;
  $('thor-oq').value = F.oq;
  const saveF = () => store.set('thorFilter', F);
  $('thor-search').oninput = (e) => { F.q = e.target.value; saveF(); renderList(); };
  $('thor-min').onchange = (e) => { F.min = Number(e.target.value); saveF(); renderList(); };
  $('thor-rated').onchange = (e) => { F.rated = e.target.checked; saveF(); renderList(); };
  $('thor-src').onchange = (e) => { F.src = e.target.value; saveF(); renderList(); };
  $('thor-oq').onchange = (e) => { F.oq = e.target.value; oqFilter = F.oq; saveF(); profiles.clear(); poolProfile = null; sugCache.clear(); renderList(); };

  function renderList() {
    const el = $('thor-list');
    if (!db) { el.innerHTML = ''; $('thor-count').textContent = ''; return; }
    const q = F.q.trim().toLowerCase();
    const rows = [];
    for (const [p, c] of counts) {
      const oq = isOq(db, p);
      if (F.src === 'thor' && oq) continue;
      if (F.src === 'oq' && !oq) continue;
      const name = db.players[p] || `#${p}`;
      const linked = oq ? links[name] || '' : '';
      if (q && !name.toLowerCase().includes(q) && !linked.toLowerCase().includes(q)) continue;
      if (!q && c.g < F.min) continue;
      const r = oq ? 0 : db.ratings.get(p) || 0;
      if (!q && !oq && F.rated && db.ratings.size && !r) continue;
      const rk = oq ? db.rank.get(p) : null;
      rows.push({ p, name, c, r, rk: rk ? rk.r : '', rn: rk ? rankNum(rk.r) || -99 : -99, oq, linked });
    }
    rows.sort((a, b) => b.r - a.r || b.rn - a.rn || b.c.g - a.c.g);
    $('thor-count').textContent = `${rows.length} player${rows.length === 1 ? '' : 's'}`;
    const yrs = (c) => { const a = Math.floor(c.first / 10000), b = Math.floor(c.last / 10000); return a === b ? `${b}` : `${a}–${b}`; };
    el.innerHTML = rows.slice(0, 300).map(({ p, name, c, r, rk, oq, linked }) => `<div class="th-row${open === p ? ' open' : ''}" data-p="${p}">`
      + `<div class="th-sum"><span class="th-r">${oq ? esc(rk) : r || ''}</span><span class="th-name">${esc(name)}${oq ? ' <em class="th-src">OQ</em>' : ''}`
      + `${linked ? ` <span class="th-link">= ${esc(linked)}</span>` : ''}</span>`
      + `<span class="th-meta">${c.g.toLocaleString()} games · ${yrs(c)}</span></div>`
      + (open === p ? detail(p, name, c, oq) : '') + '</div>').join('')
      + (rows.length > 300 ? '<div class="th-more">First 300 shown: search for a name to find others.</div>' : '');
  }
  function detail(p, name, c, oq) {
    const ids = idsFor(p);
    let all = 0, nThor = 0, nOq = 0;
    for (const i of ids) { const k = counts.get(i); if (k) { all += k.g; nThor += k.thor; nOq += k.oq; } }
    let html = `<div class="th-detail"><p>${c.b.toLocaleString()} games as Black, ${c.w.toLocaleString()} as White`
      + ` (${oq ? `OQ, ${fmtDay(c.first)} – ${fmtDay(c.last)}` : `Thor, ${Math.floor(c.first / 10000)}–${Math.floor(c.last / 10000)}`}).`
      + (ids.size > 1 ? ` Together with linked accounts: ${all.toLocaleString()} games (${nThor.toLocaleString()} Thor, ${nOq.toLocaleString()} OQ).` : '')
      + ' The trainer plays the moves this player chose (recent games count more: a game 5 years old counts half),'
      + ' then moves of other strong players, then your book.</p>';
    if (oq) {
      const linked = links[name];
      if (linked) html += `<p>Linked to Thor player <b>${esc(linked)}</b>. <button class="small" data-unlink="1">Unlink</button></p>`;
      else if (db.nThor && !sugCache.has(p)) {
        html += '<div class="th-sug">Comparing opening choices with strong Thor players… (the first time takes a few seconds)</div>';
        setTimeout(() => { sugCache.set(p, suggest(p)); if (open === p) renderList(); }, 30);
      } else {
        const sug = sugCache.get(p) || [];
        html += '<div class="th-sug">Link this nick to a Thor player'
          + (sug.length ? ' (most alike first: same opening choices, against the average of strong players):' : ':')
          + sug.map((s) => ` <button class="small" data-link="${esc(db.players[s.p])}" title="Same choices ${Math.round(s.score * 100)}% (strong players on average ${Math.round(s.base * 100)}%), over ${Math.round(s.shared)} compared positions">${esc(db.players[s.p])} ${Math.round(s.score * 100)}% <span class="th-avg">vs ${Math.round(s.base * 100)}%</span></button>`).join('')
          + ` <input type="text" class="th-link-in" list="thor-names" placeholder="or type a Thor name" autocomplete="off" autocapitalize="off" spellcheck="false"> <button class="small" data-link-typed="1">Link</button></div>`;
      }
    } else {
      const nicks = Object.entries(links).filter(([, tn]) => tn === name).map(([nk]) => nk);
      if (nicks.length) html += `<p>Linked OQ nicks: ${nicks.map((n) => `<b>${esc(n)}</b>`).join(', ')}.</p>`;
    }
    const shown = esc(displayName(p));
    html += `<div class="th-btns"><button data-vs="${BLACK}">Train vs ${shown}: you play Black</button><button data-vs="${WHITE}">You play White</button></div></div>`;
    return html;
  }
  function setLink(nickName, thorName) {
    if (thorName) links[nickName] = thorName; else delete links[nickName];
    store.set('thorLinks', links);
    afterBuild();
    renderList();
  }
  $('thor-list').addEventListener('click', (e) => {
    const row = e.target.closest('.th-row');
    if (!row) return;
    const p = Number(row.dataset.p);
    const name = db.players[p];
    const t = e.target;
    if (t.closest('[data-vs]')) { deps.startVs({ ids: idsFor(p), name: displayName(p), color: Number(t.closest('[data-vs]').dataset.vs) }); return; }
    if (t.dataset.unlink) { setLink(name, ''); return; }
    if (t.dataset.link) { setLink(name, t.dataset.link); return; }
    if (t.dataset.linkTyped) {
      const typed = row.querySelector('.th-link-in').value.trim();
      const id = thorIdByName(typed);
      if (id < 0) { row.querySelector('.th-link-in').setCustomValidity('Not a Thor player name'); row.querySelector('.th-link-in').reportValidity(); return; }
      setLink(name, typed);
      return;
    }
    if (t.closest('.th-detail')) return; // clicks inside the opened player
    open = open === p ? null : p;
    renderList();
  });
  function fillNames() { // the names offered when typing a link
    if (!db) return;
    const opts = [];
    for (let i = 0; i < db.nThorPlayers; i++) { const c = counts.get(i); if (c && c.g >= 20) opts.push(`<option value="${esc(db.players[i])}">`); }
    $('thor-names').innerHTML = opts.join('');
  }

  function showPage(on) {
    document.body.classList.toggle('predict-view', on);
    $('predict-page').hidden = !on;
    if (on) { renderInfo(); load().then(() => { renderInfo(); renderList(); fillNames(); }); }
    window.scrollTo(0, 0);
  }
  load(); // read the saved games in the background (needed by Train vs a player after a restart)
  // After a KifuBox import: OQ games changed.
  const reload = () => load(true).then(() => { if (!$('predict-page').hidden) { renderInfo(); renderList(); fillNames(); } });
  // A tournament player (Flipthedisc: given name, surname) as a Thor player, for Train vs from
  // Prediction · In tournament. Thor writes "Surname Given", cut to 19 characters.
  let byNorm = null, byNormDb = null;
  const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  function findPlayer(given, surname) {
    if (!db || !db.nThorPlayers) return null;
    if (byNormDb !== db) {
      byNormDb = db; byNorm = new Map();
      for (let i = 0; i < db.nThorPlayers; i++) { const c = counts.get(i); if (c && c.g) byNorm.set(norm(db.players[i]), i); }
    }
    const tries = [norm(`${surname} ${given}`), norm(`${given} ${surname}`)];
    let p = -1;
    for (const t of tries) { if (byNorm.has(t)) { p = byNorm.get(t); break; } }
    if (p < 0) for (const [n, i] of byNorm) if (n.length >= 17 && tries.some((t) => t.startsWith(n))) { p = i; break; }
    if (p < 0) return null;
    const ids = idsFor(p);
    let games = 0;
    for (const i of ids) games += counts.get(i)?.g || 0;
    return { ids, name: displayName(p), games };
  }
  return { showPage, load, reload, findPlayer };
}
