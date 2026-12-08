// Prediction · In tournament: guess the next round's pairings of a Swiss tournament.
//
// WOC rules II.7.2 (the World Federation's championship rules, WOF website) give priorities, not one exact
// procedure: no rematch; same number of points (else the smallest difference); Black and White
// the same number of times; who floated up should float down and the other way round; alternate
// colours; not two players of the same country. Flipthedisc pairs on its server; on its finished
// events (both its "Swiss System" and "Dutch System") the players inside a score group meet
// about at random, so this draws many pairings that follow the rules and counts how often each
// pair comes up. Colours follow the data: fewer Blacks so far gets Black, then the one who had
// White last round, otherwise either. A bye (odd number of players) goes to a player with the
// fewest points who has not had one, and counts as a win (1 point).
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
    for (const g of games) {
      if (g.opponentId === -1) { score += 1; bye = true; continue; }
      if (g.result == null) continue; // not finished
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
      score, discs, nb, nw, last, bye, opps, up, down, lastFloat,
    };
  });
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
export function samplePairing(players, rand, opts = {}) {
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
export function predict(players, { samples = 500, seed = 1, tries = 3, keep = 10, ...opts } = {}) {
  opts.tries = tries; // keep the best of 3 drawn pairings: fits Flipthedisc's rounds best (back-test)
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
  }
  // Distinct drawn pairings, most likely first (their pairs most likely together); count: how
  // often exactly this pairing was drawn.
  const distinct = new Map();
  for (const pr of drawn) {
    const key = pr.map(([b, w]) => (b < w ? `${b}-${w}` : `${w}-${b}`)).sort().join(',');
    const d = distinct.get(key);
    if (d) { d.count++; continue; }
    let sc = 0;
    for (const [b, w] of pr) sc += Math.log(opp.get(b).get(w).n / samples);
    distinct.set(key, { pairs: pr, count: 1, sc });
  }
  const ranked = [...distinct.values()].sort((a, b) => b.sc - a.sc).slice(0, keep)
    .map(({ pairs, count }) => ({ pairs, count }));
  return { n: samples, opp, scores, ranked, best: ranked.length ? ranked[0].pairs : [] };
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
