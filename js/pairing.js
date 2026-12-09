import { minCostPerfectMatching } from './matching.js';

// Prediction · In tournament: guess the next round's pairings of a Swiss tournament.
//
// Flipthedisc pairs much like PAPP (see pappTable): on 360 of its finished events, 65% of the
// rounds are exactly the cheapest PAPP pairing (67% with the Flipthedisc float rules), 96% within one half-point float of it. Inside a
// score group the players meet about at random, as PAPP shuffles them before every round. So
// predict() draws the cheapest pairing many times with random tie-breaks and counts how often
// each pair comes up (back-test: the real opponent got 33% on average with the Flipthedisc float
// rules, 31% with PAPP's own, 25% with the older greedy draws, samplePairing without papp). The WOC rules II.7.2 give the same priorities:
// no rematch, same points, colour balance, floats, alternate colours, not the same country.
// A bye (odd number of players) counts as a win (1 point) on Flipthedisc.
//
// Pure functions, no page code: used by tourney.js and by the back-test.

// ---------- Players before a round ----------
// standings: Flipthedisc rows ({ player_id, surname, name, country_code, rating, left_after_round,
// round_results: [{ round, opponentId (-1 = bye), color, result (2 win, 1 draw, 0 loss, null = not
// played yet), discs }] }). Returns the players who play `round`, with what happened before it.
export function playersBefore(standings, round) {
  const rows = standings.filter((p) => p.left_after_round == null || p.left_after_round >= round);
  const byId = new Map();
  for (const p of standings) {
    const games = (p.round_results || []).filter((g) => g.round < round).sort((a, b) => a.round - b.round);
    byId.set(p.player_id, { p, games });
  }
  // scores after each earlier round, for floats
  const scoreAt = (id, r) => { // points before round r
    let s = 0;
    for (const g of byId.get(id)?.games || []) if (g.round < r) s += g.opponentId === -1 ? 1 : (g.result ?? 0) / 2;
    return s;
  };
  return rows.map((p) => {
    const games = byId.get(p.player_id).games;
    let score = 0, discs = 0, nb = 0, nw = 0, last = null, bye = false, up = 0, down = 0, lastFloat = 0;
    const opps = new Set();
    const hist = new Map(); // round -> { opp (-1 bye), col (1 Black, 2 White, 0 bye), res (2 win, 1 draw, 0 loss), float }
    for (const g of games) {
      if (g.opponentId === -1) { // PAPP: a bye counts as floating down, and not as a win in its float rule
        score += 1; bye = true; hist.set(g.round, { opp: -1, col: 0, res: 0, float: 1 }); continue;
      }
      if (g.result == null) continue; // not finished
      hist.set(g.round, { opp: g.opponentId, col: g.color === 'black' ? 1 : 2, res: g.result, float: Math.sign(scoreAt(p.player_id, g.round) - scoreAt(g.opponentId, g.round)) });
      score += g.result / 2; discs += g.discs || 0;
      opps.add(g.opponentId);
      if (g.color === 'black') nb++; else nw++;
      last = g.color === 'black' ? 'B' : 'W';
      const mine = scoreAt(p.player_id, g.round), theirs = scoreAt(g.opponentId, g.round);
      if (theirs > mine) { up++; lastFloat = 1; } else if (theirs < mine) { down++; lastFloat = -1; } else lastFloat = 0;
    }
    return {
      id: p.player_id,
      name: [p.name, p.surname].filter(Boolean).join(' ').trim(),
      surname: p.surname || '', given: p.name || '',
      cc: p.country_code || '', rating: p.rating || 0,
      score, discs, nb, nw, last, bye, opps, up, down, lastFloat, hist,
    };
  });
}

// ---------- PAPP penalties ----------
// PAPP (Thierry Bousch; the FFO's pairing program, used at the WOC) pairs a round by giving
// every possible game a penalty and taking the pairing with the smallest total. Values from its
// papp.cfg (v1.37), rules from its penalties.c; written here from that description:
//   rematch: same colours as before impossible, opposite colours 5 000 000, +1 if last round;
//   colours: Black-White gap after the game 1..5+ -> 20, 105, 225, 530, 1075; +15 same colour
//     as last round;
//   float of d half points: PAPP_FLOAT[d], +25 floating the same way as last round, -10 floating
//     back after floating up and losing / floating down and winning; "elitism": + E * (sum of
//     the two scores) * d / 2 (half points; E = 100 rounds 1-3, 200 4-5, 300 6-9, 400 later);
//   same country: 2. Bye: a player with one half point less than the lowest score; never twice.
// Flipthedisc balances floats a little differently (its developer: floating is one of the few
// differences). What fits its 360 finished events best, and is the default here: the float
// direction is the sum of all earlier floats, not only last round's (floatAll); -10 for floating
// back whatever the result (backAlways, PAPP's older rule); no elitism (elite). Back-test: real
// opponent 32.9% on average, against 30.7% with PAPP's rules (opts floatAll, backAlways, elite).
// cost(i, j) of players i, j (index in `players`, players.length = bye) is the cheaper colour
// order; black(i, j) says if i has Black then (null: the same, see pappColours).
const PAPP_COLOUR = [0, 20, 105, 225, 530, 1075];
const PAPP_FLOAT = [0, 20000, 40588, 62785, 87119, 114041, 143998, 177453, 214908, 256910, 304062, 357037,
  416582, 483534, 558828, 643514, 738767, 845906, 966413, 1101949, 1254381, 1425805, 1618578, 1835345, 2079081];
const PAPP_INF = Infinity;
const elitism = (round) => (round <= 3 ? 100 : round <= 5 ? 200 : round <= 9 ? 300 : 400);

export function pappTable(players, round, { country = true, elite = false, floatHist = true, floatAll = true, backAlways = true, colourRepeat = 15, colours = PAPP_COLOUR } = {}) {
  const n = players.length;
  const N = n % 2 ? n + 1 : n; // with the bye as player n
  const bye = n % 2 ? n : -1;
  const last = round - 1;
  const hs = players.map((p) => Math.round(p.score * 2)); // half points
  const minScore = Math.min(...hs);
  const sc = (i) => (i === bye ? minScore - 1 : hs[i]);
  const cd = players.map((p) => p.nb - p.nw);
  const lastCol = players.map((p) => p.hist.get(last)?.col || 0);
  // > 0: floated down. Flipthedisc (floatAll): the sign of all earlier floats added up; PAPP: last round's.
  const lastFloat = players.map((p) => (floatAll
    ? Math.sign([...p.hist.values()].reduce((s, h) => s + (h.float || 0), 0))
    : p.hist.get(last)?.float || 0));
  const lastRes = players.map((p) => p.hist.get(last)?.res ?? 0);
  const idx = new Map(players.map((p, i) => [p.id, i]));
  // m[i][j]: i has Black against j
  const m = Array.from({ length: N }, () => new Float64Array(N));
  for (let i = 0; i < n; i++) {
    for (const [r, h] of players[i].hist) {
      if (h.opp === -1) {
        if (bye >= 0) { m[i][bye] = m[bye][i] = PAPP_INF; }
        continue;
      }
      const j = idx.get(h.opp);
      if (j === undefined || h.col !== 1) continue; // each game once, from Black's side
      m[i][j] += PAPP_INF; m[j][i] += 5000000;
      if (r === last) { m[i][j] += 1; m[j][i] += 1; }
    }
  }
  for (let i = 0; i < n; i++) {
    const asB = colours[Math.min(Math.abs(cd[i] + 1), 5)] + (lastCol[i] === 1 ? colourRepeat : 0);
    const asW = colours[Math.min(Math.abs(cd[i] - 1), 5)] + (lastCol[i] === 2 ? colourRepeat : 0);
    for (let j = 0; j < n; j++) if (i !== j) { m[i][j] += asB; m[j][i] += asW; }
    if (bye >= 0) { const c = colours[Math.min(Math.abs(cd[i]), 5)]; m[i][bye] += c; m[bye][i] += c; }
  }
  const E = elitism(round);
  for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) {
    const si = sc(i), sj = sc(j), f = si - sj, af = Math.abs(f);
    let pf = PAPP_FLOAT[Math.min(af, 24)];
    const lfi = i === bye ? 0 : lastFloat[i], lfj = j === bye ? 0 : lastFloat[j];
    if (floatHist && f * lfi > 0) pf += 25;
    if (floatHist && f * lfj < 0) pf += 25;
    if (floatHist && round > 2) { // floating back: always (Flipthedisc, backAlways), or only after losing up / winning down (PAPP)
      const back = (lf, res) => backAlways || (lf < 0 && res === 0) || (lf > 0 && res === 2);
      if (i !== bye && f * lfi < 0 && back(lfi, lastRes[i])) pf -= 10;
      if (j !== bye && f * lfj > 0 && back(lfj, lastRes[j])) pf -= 10;
    }
    if (elite && f !== 0 && si >= 0 && sj >= 0) pf += Math.floor(E * (si + sj) * af / 2);
    if (country && i < n && j < n && players[i].cc && players[i].cc === players[j].cc) pf += 2;
    m[i][j] += pf; m[j][i] += pf;
  }
  const cost = (i, j) => Math.min(m[i][j], m[j][i]);
  const black = (i, j) => (m[i][j] < m[j][i] ? true : m[i][j] > m[j][i] ? false : null);
  return { n, N, bye, cost, black, m };
}

// Colours when PAPP's penalties are the same both ways: the latest round in which the two had
// different colours decides (who had Black then gets White); otherwise either.
export function pappColours(a, b, round, rand = Math.random) {
  for (let r = round - 1; r >= 1; r--) {
    const pa = a.hist.get(r)?.col || 0, pb = b.hist.get(r)?.col || 0;
    if (pa === pb) continue;
    if (pa === 1 || pb === 2) return [b, a];
    return [a, b];
  }
  return rand() < 0.5 ? [a, b] : [b, a];
}

// Is `round` complete for these standings (every player who played it has a result)?
export function roundDone(standings, round) {
  let any = false;
  for (const p of standings) for (const g of p.round_results || []) {
    if (g.round !== round) continue;
    any = true;
    if (g.opponentId !== -1 && g.result == null) return false;
  }
  return any;
}

// The pairing that was played in `round` (or published for it): [[blackId, whiteId|-1]].
export function actualPairs(standings, round) {
  const out = [];
  for (const p of standings) for (const g of p.round_results || []) {
    if (g.round !== round) continue;
    if (g.opponentId === -1) out.push([p.player_id, -1]);
    else if (g.color === 'black') out.push([p.player_id, g.opponentId]);
  }
  return out;
}

// ---------- One pairing ----------
// A small seeded random generator (the same seed gives the same prediction).
export function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}
const shuffle = (a, rand) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

// Who has Black: fewer Blacks than Whites so far first, then White last round, then either.
export function colours(a, b, rand = Math.random) {
  const da = a.nb - a.nw, db = b.nb - b.nw;
  if (da !== db) return da < db ? [a, b] : [b, a];
  if (a.last && b.last && a.last !== b.last) return a.last === 'W' ? [a, b] : [b, a];
  return rand() < 0.5 ? [a, b] : [b, a];
}
// 0 when the two can get the colours they are due, 1 when both are due the same one.
function colourClash(a, b) {
  const da = a.nb - a.nw, db = b.nb - b.nw;
  if (da !== 0 && db !== 0) return Math.sign(da) === Math.sign(db) ? 1 : 0;
  return 0;
}

// opts: { sameCountry: avoid two players of one country when it costs nothing else,
//         colour: prefer opponents due the other colour, float: follow the float rule }
// One PAPP pairing: the cheapest by pappTable, ties broken at random (PAPP shuffles the players
// before every round; here each game also gets a random fraction of a point, below every real
// difference, so every cheapest pairing can come up).
const pappCache = new WeakMap(); // players array -> its table (the same players in every draw)
export function samplePapp(players, round, rand, opts = {}) {
  let T = pappCache.get(players);
  if (!T || T.round !== round) { T = pappTable(players, round, opts); T.round = round; pappCache.set(players, T); }
  const noise = new Float64Array(T.N * T.N);
  for (let k = 0; k < noise.length; k++) noise[k] = Math.floor(rand() * 1000);
  const cost = (i, j) => { const c = T.cost(i, j); return Number.isFinite(c) ? c * 1000 + noise[i * T.N + j] : c; };
  let mate = minCostPerfectMatching(T.N, cost);
  if (mate.some((x) => x < 0)) { // no pairing without a forbidden game: allow them as a last resort
    mate = minCostPerfectMatching(T.N, (i, j) => { const c = cost(i, j); return Number.isFinite(c) ? c : 1e13; });
  }
  const out = [];
  let total = 0;
  for (let i = 0; i < T.N; i++) {
    const j = mate[i];
    if (j < i) continue;
    total += T.cost(i, j);
    if (i === T.bye || j === T.bye) { out.push([players[i === T.bye ? j : i].id, -1]); continue; }
    const bl = T.black(i, j);
    const [b, w] = bl === true ? [players[i], players[j]] : bl === false ? [players[j], players[i]] : pappColours(players[i], players[j], round, rand);
    out.push([b.id, w.id]);
  }
  out.totalCost = total;
  return out;
}

export function samplePairing(players, rand, opts = {}) {
  if (opts.papp) return samplePapp(players, opts.round, rand, opts);
  const tries = opts.tries || 1;
  if (tries > 1) { // draw a few, keep the one that breaks the fewest rules
    let best = null, bestCost = Infinity;
    for (let t = 0; t < tries; t++) {
      const pr = samplePairing(players, rand, { ...opts, tries: 1 });
      const c = pr.totalCost;
      if (c < bestCost) { bestCost = c; best = pr; }
    }
    return best;
  }
  const o = { sameCountry: true, colour: true, float: false, ...opts };
  let list = players.slice();
  const out = [];
  if (list.length % 2) { // bye: fewest points, not had one yet
    const free = list.filter((p) => !p.bye);
    const pool = free.length ? free : list;
    const low = Math.min(...pool.map((p) => p.score));
    const lows = pool.filter((p) => p.score === low);
    const b = lows[Math.floor(rand() * lows.length)];
    out.push([b.id, -1]);
    list = list.filter((p) => p !== b);
  }
  // highest score first, in a random order inside each score group
  shuffle(list, rand);
  list.sort((a, b) => b.score - a.score);
  const cost = (p, q) => {
    let c = Math.abs(p.score - q.score) * 1000;
    if (o.float && p.score !== q.score) { // the higher one floats down, the lower one up
      const [hi, lo] = p.score > q.score ? [p, q] : [q, p];
      if (hi.lastFloat === -1) c += 30; if (lo.lastFloat === 1) c += 30;
      if (hi.down > hi.up) c += 10; if (lo.up > lo.down) c += 10;
    }
    if (o.colour) c += colourClash(p, q) * 5;
    if (o.sameCountry && p.cc && p.cc === q.cc) c += 1;
    return c;
  };
  let budget = 20000; // steps before giving up the strict search
  const rec = (rest, allowRematch) => {
    if (!rest.length) return [];
    if (--budget < 0) return null;
    const [p, ...others] = rest;
    const cands = others.filter((q) => allowRematch || !p.opps.has(q.id))
      .map((q, i) => ({ q, c: cost(p, q) + (allowRematch && p.opps.has(q.id) ? 1e6 : 0), i }))
      .sort((x, y) => x.c - y.c || x.i - y.i);
    for (const { q } of cands) {
      const r = rec(others.filter((x) => x !== q), allowRematch);
      if (r) return [[p, q], ...r];
      if (budget < 0) return null;
    }
    return null;
  };
  let pairs = rec(list, false);
  if (!pairs) { budget = 20000; pairs = rec(list, true) || []; }
  let total = 0;
  for (const [p, q] of pairs) { total += cost(p, q) + (p.opps.has(q.id) ? 1e6 : 0); const [b, w] = colours(p, q, rand); out.push([b.id, w.id]); }
  out.totalCost = total;
  return out;
}

// ---------- Many pairings: how likely each opponent is ----------
// players: the players (playersBefore), or a function (rand) -> players when the results before
// the round are not all known (see withResults): then each draw has its own results.
// Returns { n, opp: Map(id -> Map(oppId -> { n, black })), scores: Map(id -> Map(points -> n)),
// best: [[b, w]] }: opp[id].get(x).n / n is the chance id meets x (-1 = bye), .black how often id
// has Black then; ranked: the 10 most likely distinct pairings drawn ({ pairs, count }), best = ranked[0].
// PAPP draws by default (opts.papp false: the older greedy draws, best of `tries`). budgetMs: stop
// drawing after that long (but not before minSamples), so a large event does not take too long.
export function predict(players, { samples = 500, seed = 1, papp = true, tries = papp ? 1 : 3, keep = 10, budgetMs = 0, minSamples = 100, ...opts } = {}) {
  opts.tries = tries;
  opts.papp = papp;
  const t0 = Date.now();
  const rand = rng(seed);
  const opp = new Map();
  const scores = new Map();
  const drawn = [];
  for (let s = 0; s < samples; s++) {
    const ps = typeof players === 'function' ? players(rand) : players;
    for (const p of ps) {
      if (!opp.has(p.id)) { opp.set(p.id, new Map()); scores.set(p.id, new Map()); }
      const sc = scores.get(p.id); sc.set(p.score, (sc.get(p.score) || 0) + 1);
    }
    const pr = samplePairing(ps, rand, opts);
    drawn.push(pr);
    for (const [b, w] of pr) {
      const add = (x, y, black) => { const m = opp.get(x); const e = m.get(y) || { n: 0, black: 0 }; e.n++; if (black) e.black++; m.set(y, e); };
      add(b, w, true);
      if (w !== -1) add(w, b, false);
    }
    if (budgetMs && s + 1 >= minSamples && Date.now() - t0 > budgetMs) break;
  }
  const n = drawn.length;
  // Distinct drawn pairings, most likely first (their pairs most likely together); count: how
  // often exactly this pairing was drawn.
  const distinct = new Map();
  for (const pr of drawn) {
    const key = pr.map(([b, w]) => (b < w ? `${b}-${w}` : `${w}-${b}`)).sort().join(',');
    const d = distinct.get(key);
    if (d) { d.count++; continue; }
    let sc = 0;
    for (const [b, w] of pr) sc += Math.log(opp.get(b).get(w).n / n);
    distinct.set(key, { pairs: pr, count: 1, sc });
  }
  const ranked = [...distinct.values()].sort((a, b) => b.sc - a.sc).slice(0, keep)
    .map(({ pairs, count }) => ({ pairs, count }));
  return { n, opp, scores, ranked, best: ranked.length ? ranked[0].pairs : [] };
}

// ---------- Results not known yet ----------
// Chance that Black wins, draws: from the ratings (Elo), draws ~2% (they are rare).
const DRAW = 0.02;
export function blackWinChance(rb, rw) {
  return (1 - DRAW) / (1 + 10 ** ((rw - rb) / 400));
}
// standings with every game of `round` given a result: fixed (Map blackId -> 2 Black wins,
// 1 draw, 0 White wins) first, then the real result, otherwise drawn by blackWinChance.
// Ratings missing (0) count as the average.
export function withResults(standings, round, fixed, rand) {
  const rated = standings.filter((p) => p.rating > 0);
  const avg = rated.length ? rated.reduce((s, p) => s + p.rating, 0) / rated.length : 1500;
  const rating = new Map(standings.map((p) => [p.player_id, p.rating > 0 ? p.rating : avg]));
  const res = new Map(); // player id -> own result in this round
  for (const p of standings) for (const g of p.round_results || []) {
    if (g.round !== round || g.color !== 'black' || g.opponentId === -1) continue;
    let r = fixed && fixed.has(p.player_id) ? fixed.get(p.player_id) : g.result;
    if (r == null) {
      const x = rand(), pb = blackWinChance(rating.get(p.player_id), rating.get(g.opponentId) ?? avg);
      r = x < pb ? 2 : x < pb + DRAW ? 1 : 0;
    }
    res.set(p.player_id, r);
    res.set(g.opponentId, 2 - r);
  }
  return standings.map((p) => ({
    ...p,
    round_results: (p.round_results || []).map((g) => (g.round === round && res.has(p.player_id) ? { ...g, result: res.get(p.player_id) } : g)),
  }));
}
