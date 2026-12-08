// Prediction · In tournament: load a Flipthedisc event and guess the next round's pairings
// (see pairing.js for the model and ftd.js for reading Flipthedisc). For a round that has been
// paired already, the page shows how the guess compares with the real pairing.

import { eventId, listEvents, loadEvent } from './ftd.js';
import { playersBefore, roundDone, actualPairs, predict, withResults, blackWinChance, rng } from './pairing.js';
import { BLACK, WHITE } from './reversi.js';

const SAMPLES = 1000;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (x) => (x >= 0.995 ? '100%' : x < 0.005 ? '<1%' : `${Math.round(x * 100)}%`);
const pts = (s) => (Number.isInteger(s) ? String(s) : s.toFixed(1));

export function initTourney(deps) {
  const { $, store } = deps;
  let ev = null;       // { id, info, standings, at }
  let round = null;    // the round shown
  let res = null;      // { players, byId, pr, actual }
  let open = null;     // opened player id
  let events = null;   // list for the picker
  let pinned = store.get('tnPinned', '') || ''; // a player's name shown first (you, usually)
  let q = '';
  let edits = new Map(); // results you set, see fixedFor
  let guessed = new Set(); // `${round}:${blackId}` set while the game was not finished
  let alt = 0; // which of the most likely pairings is shown (0 = the most likely)

  // ---------- Tabs: Players | In tournament ----------
  function setTab(t) {
    store.set('predTab', t);
    $('pred-players').hidden = t !== 'players';
    $('pred-tourney').hidden = t !== 'tourney';
    $('pred-tab-players').classList.toggle('on', t === 'players');
    $('pred-tab-tourney').classList.toggle('on', t === 'tourney');
    if (t === 'tourney' && !events) fillEvents();
  }
  $('pred-tab-players').onclick = () => setTab('players');
  $('pred-tab-tourney').onclick = () => setTab('tourney');

  function info(html, bad = false) { $('tn-info').innerHTML = bad ? `<span class="bad">${html}</span>` : html; }

  // ---------- Events to pick from ----------
  async function fillEvents() {
    const sel = $('tn-events');
    events = [];
    sel.innerHTML = '<option value="">Reading the Flipthedisc events…</option>';
    try {
      const [live, upcoming, finished] = await Promise.all(['live', 'upcoming', 'finished'].map((s) => listEvents(s, s === 'finished' ? 30 : 50).catch(() => [])));
      const swiss = (e) => !/round robin|scheveningen|joa/i.test(e.pairing_system || '');
      const opt = (e) => `<option value="${e.id}">${esc(e.name)} · ${e.players || 0} players${swiss(e) ? '' : ` · ${esc(e.pairing_system)}`}</option>`;
      const group = (label, list) => (list.length ? `<optgroup label="${label}">${list.map(opt).join('')}</optgroup>` : '');
      events = [...live, ...upcoming, ...finished];
      sel.innerHTML = '<option value="">Pick an event…</option>'
        + group('Live now', live) + group('Coming up', upcoming) + group('Finished', finished);
      if (!events.length) sel.innerHTML = '<option value="">Flipthedisc did not answer: paste a link instead</option>';
    } catch {
      sel.innerHTML = '<option value="">Flipthedisc did not answer: paste a link instead</option>';
    }
  }
  $('tn-events').onchange = (e) => { if (e.target.value) { $('tn-link').value = `https://flipthedisc.com/live/${e.target.value}`; load(Number(e.target.value)); } };
  $('btn-tn-load').onclick = () => {
    const id = eventId($('tn-link').value);
    if (!id) { info('Paste a Flipthedisc event link (flipthedisc.com/live/<number>) or the event number.', true); return; }
    load(id);
  };
  $('tn-link').onkeydown = (e) => { if (e.key === 'Enter') $('btn-tn-load').click(); };
  $('btn-tn-refresh').onclick = () => { if (ev) load(ev.id, true); };

  // ---------- Load an event ----------
  async function load(id, keepRound = false) {
    info('Reading the event from Flipthedisc…');
    $('tn-out').innerHTML = '';
    $('tn-controls').hidden = true;
    try {
      const { info: inf, standings } = await loadEvent(id);
      const same = keepRound && ev && ev.id === id;
      const prevRound = same ? round : null;
      ev = { id, info: inf, standings, at: new Date() };
      if (!same) { edits = new Map(); guessed = new Set(); } else {
        // after Refresh: a game you set while it was not finished now follows its real result
        for (const [r, m] of edits) for (const g of gamesOf(r)) if (g.real != null && guessed.has(`${r}:${g.b}`)) { m.delete(g.b); guessed.delete(`${r}:${g.b}`); }
      }
      store.set('tnEvent', id);
      open = null;
      setupRounds(prevRound);
    } catch (err) {
      ev = null;
      info(`Could not read event ${id} from Flipthedisc: ${esc(err.message || err)}. Check the link; if it opens on flipthedisc.com, Flipthedisc may have changed how its pages get their data.`, true);
    }
  }

  function rounds() { // { R, done: last round with all results in, published: last round with pairings }
    const R = ev.info.rounds || 0;
    let done = 0;
    while (done < R && roundDone(ev.standings, done + 1)) done++;
    let published = done;
    while (published < R && actualPairs(ev.standings, published + 1).length) published++;
    return { R, done, published };
  }

  function setupRounds(prev) {
    const sys = ev.info.pairing_system || '';
    const head = `<b>${esc(ev.info.name)}</b> · ${esc(sys)}${ev.standings.length ? ` · ${ev.standings.length} players` : ''}`
      + ` · <a href="https://flipthedisc.com/live/${ev.id}" target="_blank" rel="noopener">Flipthedisc</a>`
      + ` · read ${ev.at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    if (/round robin|scheveningen|joa/i.test(sys)) {
      info(`${head}<br>Not a Swiss event: in a ${esc(sys)} the pairings follow a fixed table, so there is nothing to guess.`);
      return;
    }
    const { R, done, published } = rounds();
    const next = Math.min(R, done + 1);
    if (!R || (next < 2 && !(published === 1 && R > 1))) {
      info(`${head}<br>${done === 0 && published === 0 ? 'Not started yet. ' : ''}Round 1 is drawn (at random, or as the event's rules say), so the guessing starts with round 2, once round 1 has all its results.`);
      return;
    }
    // Early guess: round N is being played, guess N + 1 with its results set by you or drawn
    const early = published > done && published < R ? published + 1 : 0;
    const top = Math.max(next, early);
    const opts = [];
    for (let r = top; r >= 2; r--) {
      const tag = r === early ? `early guess: round ${r - 1} not finished` : r <= done ? 'played' : r <= published ? 'paired, being played' : 'next';
      opts.push(`<option value="${r}">Round ${r} (${tag})</option>`);
    }
    $('tn-round').innerHTML = opts.join('');
    round = prev && prev >= 2 && prev <= top ? prev : top;
    $('tn-round').value = String(round);
    let state;
    if (done === R) state = `finished (${R} rounds): pick a round to see how the guess did`;
    else if (early) state = `round ${published} is being played: round ${early} is guessed early (set the results you know under "Results of round ${published}"; the others are drawn from the ratings; Refresh for new results)`;
    else if (published > done) state = `round ${published} is being played (the last round)`;
    else state = `${done} of ${R} rounds played`;
    info(`${head}<br>${state}.`);
    $('tn-controls').hidden = false;
    run();
  }
  $('tn-round').onchange = (e) => { round = Number(e.target.value); open = null; run(); };

  // ---------- Predict and show ----------
  // Results of the round before the guessed one that you set (what if, or not finished yet):
  // Map(round -> Map(blackId -> 2 Black wins | 1 draw | 0 White wins)), for this event only.
  function fixedFor(r) { if (!edits.has(r)) edits.set(r, new Map()); return edits.get(r); }
  function gamesOf(r) { // [{ b, w, real (null = not finished) }]
    const out = [];
    for (const p of ev.standings) for (const g of p.round_results || []) {
      if (g.round === r && g.color === 'black' && g.opponentId !== -1) out.push({ b: p.player_id, w: g.opponentId, real: g.result });
    }
    return out;
  }

  function run() {
    alt = 0;
    $('tn-out').innerHTML = '<p class="hp-note">Drawing pairings…</p>';
    setTimeout(() => {
      const actual = actualPairs(ev.standings, round);
      const inRound = actual.length ? new Set(actual.flat()) : null; // a round already paired: who really played it
      const prev = round - 1;
      const fixed = fixedFor(prev);
      const missing = gamesOf(prev).some((g) => g.real == null && !fixed.has(g.b));
      const make = (st) => { const ps = playersBefore(st, round); return inRound ? ps.filter((p) => inRound.has(p.id)) : ps; };
      const sure = !fixed.size && !missing; // every result before the round known
      const players = sure ? make(ev.standings) : (rand) => make(withResults(ev.standings, prev, fixed, rand));
      const pr = predict(players, { samples: SAMPLES, seed: ev.id * 1000 + round, round, budgetMs: 3000, minSamples: 200 }); // PAPP draws, at most ~3 s
      const meta = sure ? players : make(withResults(ev.standings, prev, fixed, rng(1))); // names, colours so far
      res = { players: meta, byId: new Map(meta.map((p) => [p.id, p])), pr, actual, prev, sure, changed: fixed.size > 0 };
      render();
    }, 20);
  }

  // Points before the guessed round: one number, or a range when results are not known yet.
  function scoreOf(id) {
    const m = res.pr.scores.get(id);
    if (!m || !m.size) return { text: '', mean: 0 };
    const ks = [...m.keys()].sort((a, b) => a - b);
    let mean = 0; for (const [k, n] of m) mean += k * n / res.pr.n;
    return { text: ks.length === 1 ? pts(ks[0]) : `${pts(ks[0])}–${pts(ks[ks.length - 1])}`, mean, ks, m };
  }
  function scoreText(id) { // "5 points", or "5 points 62%, 4 points 38%" when not known yet
    const s = scoreOf(id);
    if (!s.ks || s.ks.length < 2) return `${s.text} points`;
    return s.ks.slice().reverse().map((k) => `${pts(k)} points ${pct(s.m.get(k) / res.pr.n)}`).join(', ');
  }
  function nameOf(id) { if (id === -1) return 'Bye'; const p = res.byId.get(id); return p ? p.name : `#${id}`; }
  function who(id) {
    const p = res.byId.get(id);
    if (!p) return esc(nameOf(id));
    return `${esc(p.name)} <span class="tn-pts">${scoreOf(id).text}</span>`;
  }

  // Results of the round before: set them (Black wins, draw, White wins) or leave them open (?)
  function resultsPanel() {
    const r = res.prev;
    if (r < 1) return '';
    const fixed = fixedFor(r);
    const games = gamesOf(r);
    const unknown = games.filter((g) => g.real == null).length;
    const rating = (id) => res.byId.get(id)?.rating || 0;
    const rowHtml = (g) => {
      const cur = fixed.has(g.b) ? fixed.get(g.b) : g.real;
      const btn = (v, label) => `<button class="small${cur === v ? ' on' : ''}${g.real === v ? ' real' : ''}" data-res="${v}" data-b="${g.b}">${label}</button>`;
      const pb = blackWinChance(rating(g.b) || 1500, rating(g.w) || 1500);
      const state = fixed.has(g.b) ? (g.real == null ? 'set by you' : 'changed by you') : g.real == null ? `not finished: drawn (Black wins ${pct(pb)})` : 'real result';
      return `<div class="tn-game${fixed.has(g.b) ? ' set' : ''}"><span class="tn-gp">${esc(nameOf(g.b))} – ${esc(nameOf(g.w))}</span>`
        + `<span class="tn-gb">${btn(2, 'Black wins')}${btn(1, 'Draw')}${btn(0, 'White wins')}<button class="small${cur == null ? ' on' : ''}" data-res="?" data-b="${g.b}" title="${g.real == null ? 'Not known: drawn from the ratings' : 'Back to the real result'}">${g.real == null ? '?' : 'Real'}</button></span>`
        + `<span class="tn-gs">${state}</span></div>`;
    };
    const head = unknown ? `${unknown} of ${games.length} games not finished: set the results you know; the others are drawn from the ratings (Elo) in every guess.`
      : `All ${games.length} results are in. Change some to see what would happen (what if).`;
    const openAttr = unknown || fixed.size ? ' open' : '';
    return `<details class="tn-results"${openAttr}><summary>Results of round ${r}${fixed.size ? ` · ${fixed.size} set by you` : ''}${unknown ? ` · ${unknown} not finished` : ''}</summary>`
      + `<p class="hp-note">${head}${fixed.size ? ' <button class="small" data-res-clear="1">Clear mine</button>' : ''}</p>`
      + games.sort((x, y) => (y.real == null) - (x.real == null)).map(rowHtml).join('') + '</details>';
  }
  const pairKey = (a, b) => (a < b ? `${a}-${b}` : `${b}-${a}`);

  function render() {
    const { players, pr, actual } = res;
    const chance = (a, b) => { const e = pr.opp.get(a)?.get(b); return e ? e.n / pr.n : 0; };
    const actualSet = new Set(actual.map(([b, w]) => pairKey(b, w)));
    const actualOpp = new Map();
    for (const [b, w] of actual) { actualOpp.set(b, { o: w, black: true }); if (w !== -1) actualOpp.set(w, { o: b, black: false }); }
    let html = resultsPanel();

    // How the guess did, for a round already paired
    if (actual.length) {
      let hit = 0, sum = 0, top = 0;
      for (const [b, w] of pr.best) if (actualSet.has(pairKey(b, w))) hit++;
      for (const p of players) {
        const a = actualOpp.get(p.id);
        if (!a) continue;
        sum += chance(p.id, a.o);
        let best = null, bn = -1;
        for (const [o, e] of pr.opp.get(p.id)) if (e.n > bn) { bn = e.n; best = o; }
        if (best === a.o) top++;
      }
      html += `<p class="tn-check">Real pairing of round ${round}: <b>${hit} of ${actual.length}</b> pairs are in the most likely pairing below;`
        + ` ${top} of ${players.length} players got their most likely opponent; on average the real opponent had <b>${pct(sum / players.length)}</b>${res.changed ? ' (with the results you changed)' : ''}.</p>`;
    }

    // The most likely pairings: one at a time, swipe or ◀ ▶ for the next ones
    html += '<div id="tn-pairing"></div>';

    // By player
    html += `<h3 class="tn-h">By player</h3><div class="kf-filters"><input type="search" id="tn-search" placeholder="Find a player" value="${esc(q)}" autocomplete="off" autocapitalize="off" spellcheck="false"></div><div class="kf-list" id="tn-list"></div>`;
    $('tn-out').innerHTML = html;
    $('tn-search').oninput = (e) => { q = e.target.value; renderList(); };
    renderPairing();
    renderList();
  }

  // Pairing number `alt` (0 = the most likely), best-placed pairs first. Pairs not in the most
  // likely pairing are marked.
  const ordinal = (k) => (k === 1 ? 'Most likely' : `${k}${k % 10 === 2 && k !== 12 ? 'nd' : k % 10 === 3 && k !== 13 ? 'rd' : 'th'} most likely`);
  function renderPairing() {
    const el = $('tn-pairing');
    if (!el) return;
    const { pr, actual } = res;
    const list = pr.ranked;
    if (!list.length) { el.innerHTML = ''; return; }
    alt = Math.max(0, Math.min(alt, list.length - 1));
    const { pairs, count } = list[alt];
    const chance = (a, b) => { const e = pr.opp.get(a)?.get(b); return e ? e.n / pr.n : 0; };
    const actualSet = new Set(actual.map(([b, w]) => pairKey(b, w)));
    const firstSet = new Set(list[0].pairs.map(([b, w]) => pairKey(b, w)));
    const rows = pairs.map(([b, w]) => ({ b, w, top: Math.max(scoreOf(b).mean, w === -1 ? -1 : scoreOf(w).mean) }))
      .sort((x, y) => y.top - x.top);
    const diff = alt ? pairs.filter(([b, w]) => !firstSet.has(pairKey(b, w))).length : 0;
    const hit = actual.length ? pairs.filter(([b, w]) => actualSet.has(pairKey(b, w))).length : 0;
    const notes = [];
    if (alt) notes.push(`${diff} pair${diff === 1 ? '' : 's'} not in the most likely one (marked)`);
    notes.push(count > 1 ? `drawn ${count} times of ${pr.n}` : `${pr.n} draws`);
    if (actual.length) notes.push(`${hit} of ${actual.length} pairs real`);
    el.innerHTML = `<div class="tn-ph"><button class="small" data-alt="-1"${alt ? '' : ' disabled'} title="More likely pairing">◀</button>`
      + `<h3 class="tn-h">${ordinal(alt + 1)} pairing · round ${round} <span class="tn-pts">${alt + 1}/${list.length}</span></h3>`
      + `<button class="small" data-alt="1"${alt < list.length - 1 ? '' : ' disabled'} title="Next likely pairing">▶</button></div>`
      + (notes.length ? `<p class="hp-note tn-pnote">${notes.join(' · ')}. Swipe the table or use ◀ ▶ for the others.</p>` : '<p class="hp-note tn-pnote">Swipe the table or use ◀ ▶ for the next most likely pairings.</p>')
      + `<div class="hp-scroll"><table class="hp-table tn-table"><thead><tr><th>Black</th><th>White</th><th>Chance of this pair</th>${actual.length ? '<th>Real</th>' : ''}</tr></thead><tbody>`
      + rows.map(({ b, w }) => {
        const real = actual.length ? `<td>${actualSet.has(pairKey(b, w)) ? '<span class="tn-ok">✓</span>' : ''}</td>` : '';
        const changed = alt && !firstSet.has(pairKey(b, w));
        return `<tr${changed ? ' class="tn-diff"' : ''}><th>${who(b)}</th><td class="tn-l">${w === -1 ? '<i>Bye</i>' : who(w)}</td><td>${pct(chance(b, w))}</td>${real}</tr>`;
      }).join('') + '</tbody></table></div>';
  }
  function stepPairing(d) {
    const n = res ? res.pr.ranked.length : 0;
    const next = Math.max(0, Math.min(alt + d, n - 1));
    if (next !== alt) { alt = next; renderPairing(); }
  }
  // Swipe on the pairing: finger to the left shows the next one, to the right the one before.
  let touch = null;
  $('tn-out').addEventListener('touchstart', (e) => {
    if (!e.target.closest('#tn-pairing') || e.touches.length !== 1) { touch = null; return; }
    touch = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  }, { passive: true });
  $('tn-out').addEventListener('touchend', (e) => {
    if (!touch) return;
    const dx = e.changedTouches[0].clientX - touch.x, dy = e.changedTouches[0].clientY - touch.y;
    touch = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > 1.5 * Math.abs(dy)) stepPairing(dx < 0 ? 1 : -1);
  }, { passive: true });

  function oppList(id) { // [{ o, p, black }] most likely first
    const m = res.pr.opp.get(id) || new Map();
    return [...m].map(([o, e]) => ({ o, p: e.n / res.pr.n, black: e.n ? e.black / e.n : 0 })).sort((a, b) => b.p - a.p);
  }

  function renderList() {
    const el = $('tn-list');
    if (!el) return;
    const { players, actual } = res;
    const actualOpp = new Map();
    for (const [b, w] of actual) { actualOpp.set(b, { o: w, black: true }); if (w !== -1) actualOpp.set(w, { o: b, black: false }); }
    const qq = q.trim().toLowerCase();
    const list = players.filter((p) => !qq || p.name.toLowerCase().includes(qq))
      .sort((a, b) => (b.name === pinned) - (a.name === pinned) || scoreOf(b.id).mean - scoreOf(a.id).mean || b.rating - a.rating || a.name.localeCompare(b.name));
    el.innerHTML = list.map((p) => {
      const ops = oppList(p.id);
      const black = ops.reduce((s, x) => s + x.p * x.black, 0);
      const real = actualOpp.get(p.id);
      const short = ops.slice(0, 3).map((x) => `<span class="${real && real.o === x.o ? 'tn-real' : ''}">${esc(nameOf(x.o))} ${pct(x.p)}</span>`).join(' · ');
      return `<div class="th-row${open === p.id ? ' open' : ''}" data-id="${p.id}">`
        + `<div class="th-sum"><span class="th-r">${scoreOf(p.id).text}</span><span class="th-name">${p.name === pinned ? '★ ' : ''}${esc(p.name)} <span class="tn-cc">${esc(p.cc)}</span></span>`
        + `<span class="th-meta">${short}${ops.length > 3 ? ' · …' : ''} · Black ${pct(black)}</span></div>`
        + (open === p.id ? detail(p, ops, real) : '') + '</div>';
    }).join('') || '<div class="th-more">No player found.</div>';
  }

  function detail(p, ops, real) {
    let html = `<div class="th-detail"><p>${scoreText(p.id)}, ${p.nb} Black and ${p.nw} White so far${p.last ? ` (${p.last === 'B' ? 'Black' : 'White'} last round)` : ''}${p.rating ? `, rating ${p.rating}` : ''}.`
      + (real ? ` Really played: <b>${esc(nameOf(real.o))}</b>${real.o === -1 ? '' : ` with ${real.black ? 'Black' : 'White'}`}.` : '') + '</p>';
    html += `<table class="hp-table tn-opps"><thead><tr><th>Opponent</th><th>Chance</th><th>${esc(p.name)} has Black</th><th></th></tr></thead><tbody>`;
    const shown = ops.filter((x) => x.p >= 0.005 || (real && real.o === x.o));
    for (const x of shown) {
      const o = res.byId.get(x.o);
      const vs = o && deps.findPlayer ? deps.findPlayer(o.given, o.surname) : null;
      html += `<tr${real && real.o === x.o ? ' class="tn-realrow"' : ''}><th>${x.o === -1 ? '<i>Bye</i>' : `${esc(o ? o.name : nameOf(x.o))} <span class="tn-pts">${o ? scoreOf(o.id).text : ''}</span>`}</th>`
        + `<td>${pct(x.p)}</td><td>${x.o === -1 ? '' : pct(x.black)}</td>`
        + `<td class="tn-l">${vs ? `<button class="small" data-vs="${x.o}" title="Train vs ${esc(vs.name)} (${vs.games.toLocaleString()} games): you play the colour you would have">Train vs ${esc(vs.name)}</button>` : ''}</td></tr>`;
    }
    html += '</tbody></table>';
    if (shown.length < ops.length) html += `<p>${ops.length - shown.length} more opponent${ops.length - shown.length === 1 ? '' : 's'} under 1%.</p>`;
    html += `<div class="th-btns"><button class="small" data-pin="1">${p.name === pinned ? 'Unpin' : 'Pin to the top (you)'}</button></div></div>`;
    return html;
  }

  $('tn-out').addEventListener('click', (e) => {
    const ab = e.target.closest('[data-alt]');
    if (ab) { stepPairing(Number(ab.dataset.alt)); return; }
    const rb = e.target.closest('[data-res]');
    if (rb) { // a result of the round before, set by you
      const r = res.prev, b = Number(rb.dataset.b), m = fixedFor(r);
      const g = gamesOf(r).find((x) => x.b === b);
      const v = rb.dataset.res;
      if (v === '?' || (g && g.real === Number(v))) { m.delete(b); guessed.delete(`${r}:${b}`); } else {
        m.set(b, Number(v));
        if (g && g.real == null) guessed.add(`${r}:${b}`);
      }
      run();
      return;
    }
    if (e.target.closest('[data-res-clear]')) { edits.delete(res.prev); run(); return; }
    const row = e.target.closest('.th-row');
    if (!row) return;
    const id = Number(row.dataset.id);
    const p = res.byId.get(id);
    const t = e.target;
    const vsBtn = t.closest('[data-vs]');
    if (vsBtn) {
      const o = res.byId.get(Number(vsBtn.dataset.vs));
      const vs = deps.findPlayer(o.given, o.surname);
      const x = oppList(id).find((y) => y.o === o.id);
      const color = x && x.black >= 0.5 ? BLACK : WHITE; // the colour this player most likely has
      if (vs) deps.startVs({ ids: vs.ids, name: vs.name, color });
      return;
    }
    if (t.dataset.pin) { pinned = p.name === pinned ? '' : p.name; store.set('tnPinned', pinned); renderList(); return; }
    if (t.closest('.th-detail')) return;
    open = open === id ? null : id;
    renderList();
  });

  // ---------- Show ----------
  function show() {
    setTab(store.get('predTab', 'players') === 'tourney' ? 'tourney' : 'players');
    if (!ev) { const last = store.get('tnEvent', null); if (last) $('tn-link').value = `https://flipthedisc.com/live/${last}`; }
  }
  return { show };
}
