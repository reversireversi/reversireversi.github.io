import {
  BLACK, WHITE, EMPTY, sqName, legalMoves, countDiscs,
  initialState, playMove, parseTranscript,
} from './reversi.js';
import { Engine, toEdaxBoard } from './engine.js';
import { Book, toStored, fromStored } from './book.js';
import {
  Repetition, PositionStats, INTERVALS, DEFAULT_INTERVALS, setIntervals, validIntervals,
  opponentCandidates, withinMargin, pickRandom,
  dailyHistory, FLAG_FIXED, FLAG_REMOVED, storageIssue, reportStorage, loadItems,
} from './train.js';
import { dbGet, dbPut, dbDelete, dbRead, dbWriter, askPersist } from './device-store.js';
import { initKifu } from './kifu.js';
import { initThor, thorMove } from './thor.js';
import { initTourney } from './tourney.js';
import { initScoreGraph } from './score-graph.js';

// Offline support and "Add to Home Screen" app (see sw.js).
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').catch((err) => console.warn('Service worker not registered:', err));
}

// ---------- Settings (per browser) ----------
// An entry that exists but cannot be read is never saved over (blockedKeys); a warning is shown.
const blockedKeys = new Set();
const store = {
  get(k, d) {
    let raw;
    try { raw = localStorage.getItem('ot.' + k); } catch { blockedKeys.add(k); reportStorage('load', 'ot.' + k); return d; }
    if (raw === null) return d;
    try { return JSON.parse(raw); } catch { blockedKeys.add(k); reportStorage('load', 'ot.' + k); return d; }
  },
  set(k, v) {
    if (blockedKeys.has(k)) { reportStorage('load', 'ot.' + k); return; }
    try { localStorage.setItem('ot.' + k, JSON.stringify(v)); } catch { reportStorage('save', 'ot.' + k); }
  },
};

// ---------- Game state ----------
let states = [initialState()];
let cursor = 0;
const cur = () => states[cursor];
let showMoveNo = store.get('showMoveNo', true); // "Show move number" (Analyse): "Black to move (1)"
let scoreGraph = null; // Analyse: score graph (set up at the end, see initScoreGraph)

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);

// Warning at the top when the training data could not be read or saved (see train.js).
const storageProblems = { load: new Set(), save: new Set() };
storageIssue.onError = (kind, key) => {
  (storageProblems[kind] || storageProblems.save).add(key);
  $('storage-warn-text').textContent = storageProblems.load.size
    ? 'Some saved training data could not be read. It is kept exactly as it is and nothing is saved over it, '
      + 'so new answers are not being saved now. Export a backup, then close and reopen the app.'
    : 'Could not save your training (storage full or blocked). Everything saved before is safe, '
      + 'but new answers are not being saved. Export a backup now.';
  $('storage-warn').hidden = false;
};
$('storage-warn-close').onclick = () => { $('storage-warn').hidden = true; };

// Answer history (Train) lives in the device database (IndexedDB), which has far more room than
// localStorage. Older versions kept it in localStorage ('ot.posStats'): on the first start it is
// copied over, read back and compared, and only then removed from localStorage. If anything
// fails it stays in localStorage and is used from there as before. Loaded here, before anything
// else runs, so the rest of the app can use it at once.
const POS_DB_KEY = 'posStats';
const POS_MOVED = 'ot.posStats.moved'; // set once the copy in the device database was checked
const posStatsLoaded = await (async () => {
  const writer = dbWriter(POS_DB_KEY, () => reportStorage('save', 'answer history'));
  const valid = (v) => v && v.items && typeof v.items === 'object' && !Array.isArray(v.items);
  let moved = false, hasLs = false;
  try { moved = !!localStorage.getItem(POS_MOVED); hasLs = localStorage.getItem('ot.posStats') !== null; } catch { /* ignore */ }
  const db = await dbRead(POS_DB_KEY);
  if (db.ok && valid(db.value) && (moved || !hasLs)) {
    if (!moved) { try { localStorage.setItem(POS_MOVED, String(Date.now())); } catch { /* ignore */ } }
    // Moved already. Anything still in localStorage (e.g. answers saved by an older version of
    // the app) is added to positions not in the database, then removed there.
    const ls = loadItems('ot.posStats');
    if (ls.ok && hasLs) {
      const items = db.value.items;
      for (const [k, it] of Object.entries(ls.items)) if (!(k in items)) items[k] = it;
      if (await dbPut(POS_DB_KEY, { v: 1, items })) { try { localStorage.removeItem('ot.posStats'); } catch { /* ignore */ } }
    }
    return { items: db.value.items, ok: true, writer };
  }
  if (moved && !hasLs && db.ok && db.value === undefined) return { items: {}, ok: true, writer }; // database emptied (e.g. website data cleared): start again
  if (moved && !(db.ok && db.value === undefined)) {
    // Moved, but the database could not be read or holds something unexpected: it must not be
    // replaced, so nothing is saved until the app is restarted.
    reportStorage('load', 'answer history');
    return { items: {}, ok: false, writer };
  }
  if (!db.ok) return null; // database not available here: localStorage as before
  // Not moved yet (the localStorage copy is the one in use): copy, check, then remove the old copy.
  const ls = loadItems('ot.posStats');
  if (!ls.ok) return null; // unreadable: left untouched (the localStorage class guards it)
  const want = JSON.stringify(ls.items);
  if (!(await dbPut(POS_DB_KEY, { v: 1, items: ls.items }))) return null;
  const back = await dbRead(POS_DB_KEY);
  if (!back.ok || !valid(back.value) || JSON.stringify(back.value.items) !== want) { await dbDelete(POS_DB_KEY); return null; }
  try { localStorage.setItem(POS_MOVED, String(Date.now())); } catch { return null; }
  try { localStorage.removeItem('ot.posStats'); } catch { /* the copy in the database is used */ }
  return { items: back.value.items, ok: true, writer };
})();

const boardEl = $('board');
const cells = [];
const discEls = new Array(64).fill(null);
const shown = new Array(64).fill(EMPTY);

for (let s = 0; s < 64; s++) {
  const c = document.createElement('div');
  c.className = 'cell';
  c.dataset.sq = s;
  c.setAttribute('role', 'gridcell');
  c.setAttribute('aria-label', sqName(s));
  c.addEventListener('click', () => onCell(s));
  boardEl.appendChild(c);
  cells.push(c);
}

// The four marker dots sit on grid intersections b2/c3, f2/g3, b6/c7, f6/g7.
for (const [x, y] of [[2, 2], [6, 2], [2, 6], [6, 6]]) {
  const d = document.createElement('div');
  d.className = 'dot';
  d.style.left = `calc(${x} * (100% - var(--g)) / 8 + var(--g) / 2)`;
  d.style.top = `calc(${y} * (100% - var(--g)) / 8 + var(--g) / 2)`;
  boardEl.appendChild(d);
}

function makeDisc(color, drop) {
  const holder = document.createElement('div');
  holder.className = 'holder' + (drop ? ' drop' : '');
  setSpot(holder);
  const disc = document.createElement('div');
  disc.className = 'disc' + (color === WHITE ? ' is-white' : '');
  disc.innerHTML = '<div class="face black"></div><div class="face white"></div>';
  holder.appendChild(disc);
  return holder;
}

// Random off-centre spot of a disc (used when Disc placement is not Centred): --jx/--jy in the
// unit circle, uniformly at random. Set when a disc is placed, flipped, or a new game starts.
function setSpot(holder) {
  const a = Math.random() * 2 * Math.PI, r = Math.sqrt(Math.random());
  holder.style.setProperty('--jx', (r * Math.cos(a)).toFixed(3));
  holder.style.setProperty('--jy', (r * Math.sin(a)).toFixed(3));
}

// ---------- Rendering ----------
let spotGame = null; // first state of the game the disc spots belong to
function renderBoard(animate) {
  const st = cur();
  const b = st.board;
  const mr = st.move >> 3, mc = st.move & 7;
  if (states[0] !== spotGame) { // a new game or line: new spots for the discs that stay on the board
    spotGame = states[0];
    for (const h of discEls) if (h) { h.style.transition = 'none'; setSpot(h); }
  }

  for (let s = 0; s < 64; s++) {
    const v = b[s];
    if (v === EMPTY) {
      if (discEls[s]) { discEls[s].remove(); discEls[s] = null; }
    } else if (!discEls[s]) {
      discEls[s] = makeDisc(v, animate && s === st.move);
      cells[s].appendChild(discEls[s]);
    } else if (shown[s] !== v) {
      const disc = discEls[s].firstChild;
      // Ripple the flips outward from the played square.
      const dist = animate && st.move >= 0 ? Math.max(Math.abs((s >> 3) - mr), Math.abs((s & 7) - mc)) : 0;
      disc.style.transitionDelay = animate ? `${60 + dist * 55}ms` : '0ms';
      disc.classList.toggle('is-white', v === WHITE);
      // A flipped disc lands on a new random spot, sliding there while it turns.
      discEls[s].style.transition = animate ? `translate .42s ease ${60 + dist * 55}ms` : 'none';
      setSpot(discEls[s]);
    }
    shown[s] = v;
    cells[s].classList.remove('legal', 'w', 'last');
  }

  if (st.move >= 0) cells[st.move].classList.add('last');
  if (!st.over) {
    for (const m of legalMoves(b, st.toMove)) {
      cells[m].classList.add('legal');
      if (st.toMove === WHITE) cells[m].classList.add('w');
    }
  }
}

function renderStatus() {
  const st = cur();
  const { black, white } = countDiscs(st.board);
  $('count-black').textContent = black;
  $('count-white').textContent = white;
  $('side-black').classList.toggle('active', !st.over && st.toMove === BLACK);
  $('side-white').classList.toggle('active', !st.over && st.toMove === WHITE);

  const name = (p) => (p === BLACK ? 'Black' : 'White');
  let text;
  if (st.over) {
    text = black === white ? `Game over: draw ${black}–${white}`
      : `Game over: ${black > white ? 'Black' : 'White'} wins ${Math.max(black, white)}–${Math.min(black, white)}`;
  } else {
    // "Show move number": the number of the move to be played (discs on the board - 3, so a pass
    // does not count; the same numbering as "move 41" in Endgame).
    const no = showMoveNo ? ` (${black + white - 3})` : '';
    text = (st.passed ? `${name(3 - st.toMove)} passes. ` : '') + `${name(st.toMove)} to move${no}`;
  }
  $('status').textContent = text;

  $('btn-first').disabled = $('btn-back').disabled = cursor === 0;
  $('btn-fwd').disabled = $('btn-last').disabled = cursor === states.length - 1;
}

function renderMoves() {
  const el = $('moves');
  el.innerHTML = '';
  for (let i = 1; i < states.length; i++) {
    const st = states[i];
    const d = document.createElement('div');
    d.className = 'mv' + (i === cursor ? ' current' : '') + (i > cursor ? ' future' : '');
    d.innerHTML = `<span class="n">${i}</span><span class="c ${st.mover === BLACK ? 'b' : 'w'}"></span>${sqName(st.move)}`;
    d.addEventListener('click', () => goTo(i));
    el.appendChild(d);
  }
  // Keep the current move visible inside the list only. (scrollIntoView would also scroll
  // the page, which on a phone jumps away from the board after every move.)
  const currentEl = el.querySelector('.current');
  if (currentEl) {
    const t = currentEl.offsetTop, b = t + currentEl.offsetHeight;
    if (t < el.scrollTop) el.scrollTop = t;
    else if (b > el.scrollTop + el.clientHeight) el.scrollTop = b - el.clientHeight;
  }
}

const transcript = () => states.slice(1).map((s) => sqName(s.move)).join('');

function render(animate = false) {
  renderBoard(animate);
  renderStatus();
  renderMoves();
  renderExplore();
  const ta = $('transcript');
  if (document.activeElement !== ta) ta.value = transcript();
  const ar = $('add-review');
  if (!ar.hidden && ar.pos !== cur()) ar.hidden = true; // "Add to review" message is for another position
  requestAnalysis();
  if (scoreGraph && mode === 'analyse') scoreGraph.update();
}

// ---------- Edax analysis ----------
let engine = null;
let engineState = 'off';
let analysisOn = store.get('edax', false);
let level = store.get('level', 18);
let anaToken = 0;
const cache = new Map(); // "board|level" -> { moves, ms }

const QUICK_LEVEL = 8;
// Most empty squares Edax solves exactly at a level (its LEVEL table). In such positions a quick
// level-8 search first makes Edax run all its depths at 100% instead of 73%: the depth-by-depth
// numbers come much later (measured, 24 empties: depth 14 after 19 s instead of 2 s, nothing more
// until the exact result vs 73% and 87% results on the way) and the total is a little longer.
function exactEmpties(lv) {
  if (lv >= 60) return 60;
  if (lv <= 10) return 2 * lv;
  if (lv <= 18) return 21;
  if (lv <= 24) return 24;
  if (lv <= 29) return 27;
  if (lv <= 35) return 30;
  return lv - 6;
}

// ---------- Time-capped analysis (Train) ----------
// Edax runs at rising levels up to `target`; when `capMs` runs out, the deepest finished level
// is used. The first level always finishes. onStep(step) is called after each level.
// Returns { res, level, capped } | { stale: true } | { error }.
const CAP_STEPS = [8, 12, 16, 20, 24, 28];
const capCache = new Map(); // "board|level|n" -> result
async function cappedAnalyze(board, target, n, capMs, onStep) {
  const levels = [...CAP_STEPS.filter((l) => l < target), target];
  let best = null, timer = 0, capHit = false;
  const cap = capMs ? new Promise((r) => { timer = setTimeout(() => { capHit = true; r('cap'); }, capMs); }) : null;
  try {
    for (const lv of levels) {
      const key = `${board}|${lv}|${n}`;
      let res = capCache.get(key);
      if (!res) {
        const p = engine.analyze(board, lv, n);
        const id = engine.lastId();
        res = best && cap ? await Promise.race([p, cap]) : await p;
        if (res === 'cap') { engine.abort(id); break; }
        if (res.stale) return { stale: true };
        if (res.error) return { error: res.error };
        capCache.set(key, res);
      }
      best = { res, level: lv };
      if (onStep) onStep({ ...best, capped: lv < target });
      if (capHit) break;
    }
  } finally {
    clearTimeout(timer);
  }
  return { ...best, capped: best.level < target };
}

function setEngineStatus(text, isErr = false) {
  const el = $('engine-status');
  el.textContent = text;
  el.classList.toggle('err', isErr);
}

function ensureEngine() {
  if (engine) return;
  engine = new Engine((state, err) => {
    engineState = state;
    if (state === 'loading') setEngineStatus('Loading Edax…');
    else if (state === 'error') setEngineStatus('Engine error: ' + err, true);
    else if (state === 'ready') requestAnalysis();
  });
}

const fmtScore = (v) => (v > 0 ? '+' + v : String(v));
const fmtPv = (pv) => (pv.match(/.{2}/g) || []).map((m) => (m === 'ps' ? 'pass' : m)).slice(0, 12).join(' ');
const moveSq = (name) => (Number(name[1]) - 1) * 8 + (name.charCodeAt(0) - 97);

// ---------- Scores drawn on the board: book first, Edax otherwise ----------
let edaxView = null; // { res, partial } for the current position

function clearBoardScores() {
  for (const c of cells) {
    c.classList.remove('scored', 'peek');
    const s = c.querySelector('.score');
    if (s) s.remove();
    const p = c.querySelector('.pct');
    if (p) p.remove();
  }
}

// list: [{ sq, score, leaf }]
function paintScores(list, partial) {
  clearBoardScores();
  const shown = list.filter((m) => m.sq < 64);
  if (!shown.length) return;
  // Edax scores added among book scores (m.edax) never take the "best" mark.
  const main = shown.filter((m) => !m.edax);
  const best = Math.max(...(main.length ? main : shown).map((m) => m.score));
  for (const m of shown) {
    const el = document.createElement('div');
    el.className = 'score' + (m.edax ? ' edax' : m.score === best ? ' best' : best - m.score >= 6 ? ' bad' : '')
      + (m.leaf ? ' leaf' : '') + (partial || m.partial ? ' partial' : '');
    if (m.edax) el.title = 'Edax score (not in book)';
    el.textContent = fmtScore(m.score);
    if (m.umi) {
      // Umigame numbers of the position after this move: Black's (dark) and White's (light),
      // the side to move first.
      const ub = `<span class="ub">${fmtCount(m.umi.b)}</span>`, uw = `<span class="uw">${fmtCount(m.umi.w)}</span>`;
      el.innerHTML = `<span class="v">${fmtScore(m.score)}</span>`
        + `<span class="umi">${cur().toMove === WHITE ? uw + ub : ub + uw}</span>`;
      el.title = `Umigame: Black ${m.umi.b}, White ${m.umi.w}`;
    }
    cells[m.sq].appendChild(el);
    cells[m.sq].classList.add('scored');
  }
}

const fmtCount = (n) => (n < 10000 ? String(n) : n < 1e6 ? Math.round(n / 1000) + 'k' : (n / 1e6).toPrecision(2) + 'M');

// Umigame numbers { b, w } of a position, or of the position after `sq` is played.
// null while the numbers are still being computed in the background.
function umiOf(st) {
  if (!book || st.over) return { b: 1, w: 1 };
  let hit = book.find(st.board, st.toMove), mover = st.toMove;
  if (!hit) { mover = 3 - st.toMove; hit = book.find(st.board, mover); } // pass positions
  if (!hit) return { b: 1, w: 1 };
  const u = book.umigameOf(hit.index);
  if (!u) return null;
  const [m, t] = u;
  return mover === BLACK ? { b: m, w: t } : { b: t, w: m };
}

// Compute all Umigame numbers after the book loads (in a worker; in slices here if that
// fails), then repaint.
let umiWorker = null;
function computeUmigame(b) {
  if (umiWorker) { umiWorker.terminate(); umiWorker = null; }
  const progress = (done) => {
    $('book-meta').dataset.umi = `Umigame numbers: computing… ${Math.floor(done * 100)}%`;
    renderBookMeta();
  };
  const tick = () => { // fallback on the main thread
    if (book !== b) return; // another book was opened
    const done = b.umigameStep(30);
    if (done < 1) { progress(done); setTimeout(tick, 0); return; }
    umigameReady(b);
  };
  try {
    const w = new Worker(new URL('./umigame-worker.js', import.meta.url), { type: 'module' });
    umiWorker = w;
    w.onmessage = (e) => {
      if (book !== b) { w.terminate(); return; }
      const d = e.data;
      if (d.umi) { b.umigameSet(d.umi); w.terminate(); umiWorker = null; umigameReady(b); }
      else if (d.error) { w.terminate(); umiWorker = null; setTimeout(tick, 0); }
      else progress(d.progress);
    };
    w.onerror = () => { w.terminate(); umiWorker = null; setTimeout(tick, 0); };
    w.postMessage(b.dv.buffer.slice(0));
  } catch {
    setTimeout(tick, 0);
  }
}
function umigameReady(b) {
  if (book !== b) return;
  if (!b.umiSaved && bookRemembered) { // keep the numbers for next time
    b.umiSaved = true;
    dbPut('umi', { id: b.id, data: b.umi.buffer });
  }
  delete $('book-meta').dataset.umi;
  renderBookMeta();
  const wrongSt = mode === 'train' && T.phase === 'wrong' && T.anchor && T.anchor.marks ? T.anchor.states[T.anchor.cursor] : null;
  const wrongInfo = wrongSt && probe(wrongSt); // none for a position not in the book
  if (wrongInfo) { // add the numbers to the mistake view
    const st = wrongSt, old = T.anchor.marks.list;
    const fresh = bookList(st, wrongInfo);
    for (const e of old) if (!fresh.find((f) => f.sq === e.sq)) fresh.push(e); // the wrong move's Edax score
    T.anchor.marks.list = fresh;
  }
  if (mode === 'analyse' || exploring()) requestAnalysis();
}
function renderBookMeta() {
  const el = $('book-meta');
  el.textContent = `${bookName} · ${book.n.toLocaleString()} positions · level ${book.level} · ${book.date}`
    + (el.dataset.umi ? ` · ${el.dataset.umi}` : '');
}
function umiAfter(st, sq) {
  const child = playMove(st, sq);
  return child ? umiOf(child) : null;
}

// Umigame numbers after book move m; the stored best non-book move always ends its line (1 and 1).
function umiMove(st, m) {
  if (!m.inBook) return book && book.umigameReady() ? { b: 1, w: 1 } : null; // shown once computed
  return umiAfter(st, m.sq);
}

// Book moves of `info` (position `st`) for painting, with their Umigame numbers.
function bookList(st, info) {
  return info.moves.filter((m) => m.sq < 64)
    .map((m) => ({ sq: m.sq, score: m.score, leaf: !m.inBook, umi: umiMove(st, m) }));
}

function paintBoard() {
  if (isTrain()) {
    if (!exploring()) { boardNote(null); return; }
    for (const c of cells) c.classList.remove('wrong', 'right');
    if (T.phase === 'wrong' && atAnchor()) { boardNote(null); paintAnchorMarks(); return; }
  }
  let edax = null; // the Edax result whose scores are drawn, if any
  if (bookOn && bookInfo) {
    const extra = edaxExtra();
    paintScores(bookList(cur(), bookInfo).concat(extra), false);
    if (extra.length) edax = edaxView;
  } else if (edaxView) {
    paintScores(edaxView.res.moves.map((m) => ({ sq: moveSq(m.move), score: m.score })), edaxView.partial);
    edax = edaxView;
  } else clearBoardScores();
  boardNote(edax);
  paintPct();
}
// Under the board: the depth of the Edax scores drawn on it, e.g. "Edax depth: 22@73% · thinking…".
function boardNote(view) {
  const el = $('board-note');
  if (!el) return;
  el.hidden = !view;
  if (!view) return;
  const d = analysisDepthText(view.res);
  el.innerHTML = (d === 'exact' ? 'Edax: <b>exact</b>' : `Edax depth: <b>${d.replace('depth ', '')}</b>`)
    + (view.partial ? ' · thinking…' : '');
}

// Analyse with Book and Edax on, in book: Edax scores for the legal moves that have no book
// score, drawn dimmer (`edax`). [] otherwise.
function edaxExtra() {
  if (mode !== 'analyse' || !analysisOn || !edaxView || !bookInfo) return [];
  const has = new Set(bookInfo.moves.map((m) => m.sq));
  return edaxView.res.moves.filter((m) => /^[a-h][1-8]$/.test(m.move))
    .map((m) => ({ sq: moveSq(m.move), score: m.score, edax: true, partial: edaxView.partial }))
    .filter((m) => !has.has(m.sq));
}
// The same moves as rows under the book moves, marked "Edax".
function showEdaxBookRows() {
  const lines = $('book-lines');
  lines.querySelectorAll('.edax-row').forEach((r) => r.remove());
  for (const m of edaxExtra()) {
    const row = document.createElement('div');
    row.className = 'eline edax-row';
    row.innerHTML = `<span class="m">${sqName(m.sq)}</span><span class="s">${fmtScore(m.score)}</span>`
      + `<span class="pv">Edax${m.partial ? ' (quick)' : ''} · not in book</span>`;
    row.onmouseenter = () => cells[m.sq].classList.add('peek');
    row.onmouseleave = () => cells[m.sq].classList.remove('peek');
    row.onclick = () => onCell(m.sq);
    lines.appendChild(row);
  }
}

function showAnalysis(res, partial, ms) {
  $('engine-lines').innerHTML = '';
  const moves = (res.moves || []).slice().sort((a, b) => b.score - a.score);
  edaxView = moves.length ? { res: { ...res, moves }, partial } : null;
  paintBoard();
  showEdaxBookRows();
  if (!moves.length) return;
  const best = moves[0].score;

  const lines = $('engine-lines');
  for (const m of moves) {
    const sq = moveSq(m.move);
    const row = document.createElement('div');
    row.className = 'eline' + (m.score === best ? ' best' : '');
    row.innerHTML = `<span class="m">${m.move}</span><span class="s">${fmtScore(m.score)}</span><span class="pv">${fmtPv(m.pv)}</span>`;
    row.title = fmtPv(m.pv);
    row.onmouseenter = () => cells[sq].classList.add('peek');
    row.onmouseleave = () => cells[sq].classList.remove('peek');
    row.onclick = () => onCell(sq);
    lines.appendChild(row);
  }

  setEngineStatus(partial ? `Thinking… (quick ${analysisDepthText(res)})`
    : `Level ${level} · ${analysisDepthText(res)}${ms != null ? ` · ${(ms / 1000).toFixed(1)}s` : ''}`);
}
// "depth 22@73%", "depth 24" or "exact" for an analysis result (its best move's search).
function analysisDepthText(res) {
  const d = res.moves.reduce((a, b) => (b.score > a.score ? b : a));
  if (d.depth >= res.empties && d.selectivity === 100) return 'exact';
  return d.selectivity < 100 ? `depth ${d.depth}@${d.selectivity}%` : `depth ${d.depth}`;
}

// ---------- Opening book ----------
let book = null;
let bookName = '';
let bookOn = store.get('bookOn', true);
let bookInfo = null;

function setBookStatus(text, isErr = false) {
  const el = $('book-status');
  el.textContent = text;
  el.classList.toggle('err', isErr);
}

function updateBook() {
  const st = cur();
  const lines = $('book-lines');
  lines.innerHTML = '';
  // Endgame training does not use the book after the start position.
  bookInfo = book && bookOn && !st.over && mode !== 'endgame' ? book.probe(st.board, st.toMove) : null;
  if (!book) { setBookStatus('No book loaded. Your book is read in this browser only and never uploaded.'); return; }
  if (!bookOn) { setBookStatus('Book scores hidden'); return; }
  if (st.over) { setBookStatus('Game over'); return; }
  if (!bookInfo) { setBookStatus('Out of book' + (analysisOn ? ' (Edax scores shown)' : '')); return; }

  const i = bookInfo;
  const u = umiOf(st);
  setBookStatus(`In book · value ${fmtScore(i.value)} · ${i.nLink} book move${i.nLink === 1 ? '' : 's'}`
    + (u ? ` · Umigame Black ${u.b}, White ${u.w}` : ''));
  const best = i.moves.length ? i.moves[0].score : 0;
  for (const m of i.moves) {
    const row = document.createElement('div');
    row.className = 'eline' + (m.score === best ? ' best' : '');
    const name = m.sq === 64 ? 'pass' : sqName(m.sq);
    const mu = m.sq < 64 ? umiMove(st, m) : null;
    row.innerHTML = `<span class="m">${name}</span><span class="s">${fmtScore(m.score)}</span>`
      + `<span class="pv">${m.inBook ? 'book' : 'best non-book move'}${mu ? ` · Umigame ${mu.b} / ${mu.w}` : ''}</span>`;
    if (m.sq < 64) {
      row.onmouseenter = () => cells[m.sq].classList.add('peek');
      row.onmouseleave = () => cells[m.sq].classList.remove('peek');
      row.onclick = () => onCell(m.sq);
    }
    lines.appendChild(row);
  }
}

$('opt-book').checked = bookOn;
$('opt-book').onchange = (e) => { bookOn = e.target.checked; store.set('bookOn', bookOn); updateBook(); paintBoard(); };
$('btn-book').onclick = () => $('book-file').click();
// ---------- Book kept on this device ----------
// The opened book is saved in this browser's own storage (IndexedDB) so it opens by itself
// next time, together with its Umigame numbers. It never leaves the device.
let bookRemembered = false;
const bookId = (b, name) => `${name}|${b.dv.byteLength}|${b.date}|${b.n}`;

function renderRemember() {
  $('btn-book-forget').hidden = !bookRemembered;
  $('book-note').textContent = bookRemembered ? 'Remembered on this device; opens by itself next time.' : '';
}

// Use `buffer` (the book file) as the current book. fromDevice: it came from storage.
async function openBook(buffer, name, fromDevice = false) {
  const t = performance.now();
  const b = new Book(buffer);
  book = b;
  bookName = name;
  b.id = bookId(b, name);
  $('btn-book').textContent = 'Change…';
  $('book-meta').dataset.umi = 'Umigame numbers: computing…';
  renderBookMeta();
  console.log(`Book loaded in ${Math.round(performance.now() - t)} ms`);
  updateBook();
  paintBoard();
  if (isTrain() && T.phase === 'idle') { setFeedback('Book loaded. Press <b>Start</b>.'); renderTrainStats(); }
  endPos = null;
  endNext = null; prepToken++;
  loadEndPositions(b);

  const saved = await dbGet('umi');
  if (book !== b) return;
  if (saved && saved.id === b.id && saved.data && saved.data.byteLength === b.n * 16) {
    b.umigameSet(new Float64Array(saved.data));
    b.umiSaved = true; // already stored
    umigameReady(b);
  } else {
    computeUmigame(b);
  }

  if (!fromDevice) {
    bookRemembered = false;
    renderRemember();
    if (saved && saved.id !== b.id) await dbDelete('umi');
    bookRemembered = await dbPut('book', { name, data: buffer, savedAt: Date.now() });
    if (book !== b) return;
    renderRemember();
    if (bookRemembered && b.umigameReady() && !b.umiSaved) { // numbers finished before the book was saved
      b.umiSaved = true;
      dbPut('umi', { id: b.id, data: b.umi.buffer });
    }
    if (bookRemembered && endPos && endPos.scores && !b.endSaved) { // start positions found before that
      b.endSaved = true;
      dbPut('endpos', { id: b.id, moves: endPos.moves, lens: endPos.lens, scores: endPos.scores });
    }
    askPersist();
  }
}

$('book-file').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  setBookStatus(`Reading ${file.name}…`);
  try {
    await openBook(await file.arrayBuffer(), file.name);
  } catch (err) {
    book = null;
    setBookStatus('Could not read book: ' + err.message, true);
  } finally {
    e.target.value = '';
  }
};

$('btn-book-forget').onclick = async () => {
  await dbDelete('book');
  await dbDelete('umi');
  await dbDelete('endpos');
  bookRemembered = false;
  renderRemember();
  $('book-note').textContent = 'Removed from this device. The book stays open until you reload.';
};

// On start: reopen the book saved on this device, if any.
(async () => {
  const saved = await dbGet('book');
  if (!saved || !saved.data || book) return;
  setBookStatus(`Opening ${saved.name} from this device…`);
  try {
    bookRemembered = true;
    renderRemember();
    await openBook(saved.data, saved.name, true);
  } catch (err) {
    bookRemembered = false;
    renderRemember();
    setBookStatus('Could not open the saved book: ' + err.message, true);
  }
})();

async function requestAnalysis() {
  const token = ++anaToken;
  if (isTrain() && !exploring()) { edaxView = null; return; } // training draws its own feedback
  edaxView = null;
  $('engine-lines').innerHTML = '';
  updateBook();
  paintBoard();
  // Playing on in Train: book scores if in book, otherwise Edax (always on there).
  if (isTrain() && (bookInfo || (T.phase === 'wrong' && atAnchor()))) return;
  if (!analysisOn && !isTrain()) { if (engine) engine.cancel(); setEngineStatus('Off'); return; }
  ensureEngine();

  const st = cur();
  if (st.over) { engine.cancel(); setEngineStatus('Game over'); return; }
  if (mode === 'endgame') { // playing on in an endgame: exact scores
    let r = await solve(st);
    if (token !== anaToken || !r.moves) return;
    if (!r.res) { // scores came from the device: the engine lines need a solve of their own
      const res = await engine.analyze(toEdaxBoard(st.board, st.toMove), 60, 60);
      if (token !== anaToken || res.stale || res.error || !res.moves) return;
      r = solvedFrom(res);
      solveCache.set(toEdaxBoard(st.board, st.toMove), Promise.resolve(r));
    }
    showAnalysis(r.res, false);
    return;
  }
  const board = toEdaxBoard(st.board, st.toMove);
  if (mode === 'train') { // playing on: rising levels within the time cap
    const r = await cappedAnalyze(board, level, 60, T.cap * 1000, (step) => {
      if (token === anaToken) showAnalysis(step.res, step.level < level);
    });
    if (token !== anaToken || r.stale) return;
    if (r.error) { setEngineStatus('Engine error: ' + r.error, true); return; }
    showAnalysis(r.res, false);
    return;
  }
  const key = board + '|' + level;
  if (cache.has(key)) { const c = cache.get(key); showAnalysis(c, false, c.ms); return; }
  if (engineState !== 'ready') { setEngineStatus('Loading Edax…'); }
  else setEngineStatus('Thinking…');

  // A quick level-8 search first (numbers at once; in the midgame it also makes the full search
  // faster, about a third at level 20), then the full one. Not where the full search solves exactly
  // (see exactEmpties) when the engine reports each finished depth: the first depths come within a
  // moment anyway. Engine builds that report each finished depth update the numbers as they go.
  const empties = st.board.filter((v) => v === 0).length;
  if (level > QUICK_LEVEL && !(engine.progress && empties <= exactEmpties(level))) {
    const quick = await engine.analyze(board, QUICK_LEVEL, 60);
    if (token !== anaToken || quick.stale) return;
    if (quick.error) { setEngineStatus('Engine error: ' + quick.error, true); return; }
    showAnalysis(quick, true);
  }
  const t = performance.now();
  let step = null, tick = 0; // the latest finished depth, shown with the time so far
  const thinking = () => {
    if (token !== anaToken) { clearInterval(tick); return; }
    setEngineStatus(`Thinking… level ${level} · ${analysisDepthText(step)} · ${((performance.now() - t) / 1000).toFixed(0)}s`);
  };
  const res = await engine.analyze(board, level, 60, (r) => {
    if (token !== anaToken || !r.moves || !r.moves.length) return;
    step = { empties: r.empties, moves: r.moves.map((m) => ({ ...m, depth: r.depth, selectivity: r.selectivity })) };
    showAnalysis(step, true);
    thinking();
    if (!tick) tick = setInterval(thinking, 1000);
  });
  clearInterval(tick);
  if (token !== anaToken || res.stale) return;
  if (res.error) { setEngineStatus('Engine error: ' + res.error, true); return; }
  res.ms = performance.now() - t;
  cache.set(key, res);
  showAnalysis(res, false, res.ms);
}

$('opt-edax').checked = analysisOn;
$('opt-level').value = String(level);
$('opt-edax').onchange = (e) => { analysisOn = e.target.checked; store.set('edax', analysisOn); requestAnalysis(); };
$('opt-level').onchange = (e) => { level = Number(e.target.value); store.set('level', level); requestAnalysis(); };

// ---------- Training ----------
let mode = 'analyse';            // analyse | train | endgame
const isTrain = () => mode === 'train' || mode === 'endgame';
// Separate review lists: book positions (Train) and endgame positions (Train Endgame).
setIntervals(store.get('reviewTimes', null)); // "Review times" (Train and Endgame); default if none or not valid
const srsBook = new Repetition();
const srsEnd = new Repetition('ot.srsEnd');
const posStats = new PositionStats('ot.posStats', posStatsLoaded); // Train: answers per position (device database; see posStatsLoaded)
posStats.importMisses(srsBook);
const srsNow = () => (mode === 'endgame' ? srsEnd : srsBook);
// Positions not in the book, added from Analyse ("Still add?"): in Train's review list, keyed by
// the board ('x' + Edax board; book keys are hex), checked by exact Edax solve and played to the end.
const exactKey = (st) => 'x' + toEdaxBoard(st.board, st.toMove).replace(' ', '');
const isExactKey = (k) => typeof k === 'string' && k[0] === 'x';
const EXACT_WARN_MOVE = 36; // earlier than this, exact solving can take minutes
// Out of book in Train (a review of such a position, or a line continued past the book): positions
// with at most EXACT_LIMIT empty squares are solved exactly; above it Edax scores at your level and
// time cap (not exact; a move within T.tol discs of the best counts as correct). A saved position
// with at most SAVE_EXACT_MAX empty squares gets an exact solve in the background, one with more a
// timed Edax evaluation (T.evalMin minutes, not exact).
const EXACT_LIMIT = matchMedia('(pointer: coarse)').matches ? 20 : 24;
const SAVE_EXACT_MAX = 30;
const oobLine = () => mode === 'train' && (T.oob || (!!T.review && isExactKey(T.review.key)));
// True while the line is scored by Edax instead of the book: Endgame, or Train out of book.
const exactLine = () => mode === 'endgame' || oobLine();
const END_SCORES = [-6, -4, -2, 0, 2, 4, 6, 8];
const T = {
  phase: 'idle',          // idle | user | checking | trainer | wrong | end
  colorPref: store.get('trainColor', 1), // 1 black, 2 white, 3 both
  margin: store.get('trainMargin', 2),
  floor: store.get('trainFloor', null),   // trainer never plays a book move below this (null = no limit)
  endMargin: store.get('endMargin', 2),   // Train Endgame: trainer within this many discs of perfect
  endScores: store.get('endScores', END_SCORES.slice()), // ticked start scores
  endFrom: store.get('endFrom', 39),      // games start after a move in endFrom..endTo
  endTo: store.get('endTo', 40),
  endNoReviews: store.get('endNoReviews', false), // Endgame: only new positions
  endShowScores: store.get('endShowScores', false), // Endgame: start score and scores after correct moves
  trainShowScores: store.get('trainShowScores', false), // Train: scores after correct moves
  endEqual: store.get('endEqual', true),  // Endgame: each ticked score equally likely (else by book counts)
  lineId: 0,
  reviewsOnly: store.get('reviewsOnly', false),
  newPct: store.get('newPct', 0), // Train: % chance of a new line even when reviews are due
  reviewPly: 0,           // move number of the reviewed position (cursor there)
  cap: store.get('trainCap', 3),          // seconds for Edax checks and play-on scores; 0 = none
  oob: false,             // this line was continued past the book
  vs: null,               // Train vs a player (Prediction): { ids, name, color }; null = the usual trainer
  vsBook: false,          // this line has left the player's Thor games (book moves from there)
  oobMode: store.get('oobMode', 'ask'),   // when a Train line leaves the book: ask | save | stop
  evalMin: store.get('evalMin', 20),      // background evaluation time per position (minutes)
  tol: store.get('notExactTol', 2),       // not-exact Edax scores: within this many discs counts as correct
  lineColor: BLACK,
  retrying: false,
  warnRetry: null, // after an Umigame warning, until your next answer: { states, cursor } of the position answered
  review: null,           // review item being replayed, if any
  line: { correct: 0, total: 0 },
  session: { correct: 0, total: 0 },
  endSession: { correct: 0, total: 0 },
  timer: 0,
  anchor: null,           // trained position saved at a mistake or line end: { states, cursor, marks }
};
const colorName = (p) => (p === BLACK ? 'Black' : 'White');
const prefColors = () => (T.colorPref === 3 ? [BLACK, WHITE] : [T.colorPref]);

// "Show scores" off: scores in the feedback (class "sc") are hidden while you play and shown
// again once the line has ended (feedback class "end"). Train and Endgame have their own setting.
const sc = (v) => `<span class="sc"> ${fmtScore(v)}</span>`;
function applyShowScores() {
  const show = mode === 'endgame' ? T.endShowScores : T.trainShowScores;
  document.body.classList.toggle('hide-scores', !show);
}

function setFeedback(html, kind = '') {
  const el = $('train-feedback');
  el.innerHTML = html;
  el.className = 'feedback' + (kind ? ' ' + kind : '');
}

function showButtons(...ids) {
  for (const id of ['btn-train-start', 'btn-train-retry', 'btn-train-accept', 'btn-train-best', 'btn-train-next', 'btn-train-copy']) $(id).hidden = !ids.includes(id);
}

function renderTrainStats() {
  renderStatsLine();
  renderMoveChart();
  if (mode !== 'endgame') { renderWorst(); renderBoxes(); }
}
function renderStatsLine() {
  const end = mode === 'endgame';
  const srs = srsNow(), colors = end ? [BLACK, WHITE] : prefColors();
  const c = srs.count(colors);
  const held = srs.due(colors).filter((it) => waitsForSolve(srs, it.key)).length;
  const s = end ? T.endSession : T.session;
  let text = `Session: ${s.correct}/${s.total} correct · Reviews due: ${c.due - held}`
    + (held ? ` (+${held} waiting for background solve)` : '') + ` · Saved positions: ${c.total}`;
  if (end && endPos && endPos.byKey) text += ` · Book positions to start from: ${endCount().toLocaleString()}`;
  $('train-stats').textContent = text;
}
// ---------- Training history (a page of its own, opened from the bottom of Train) ----------
// Answers carry the "fixed" flag from this time on; before it, fixed is estimated.
if (!store.get('fixedLogSince', 0)) store.set('fixedLogSince', Date.now());
const HP_COLS = [
  ['answers', 'Answers'], ['positions', 'Positions'], ['c', 'Correct'], ['w', 'Warning'], ['x', 'Wrong'],
  ['a', 'Accepted'], ['trained', 'Trained mistakes'], ['fixed', 'Fixed'], ['newPos', 'New positions'],
  ['newWrong', 'New, wrong'], ['saved', 'Saved, no error'], ['removed', 'Removed'],
];
function renderHistory() {
  const colors = prefColors();
  const days = dailyHistory(posStats, colors, store.get('fixedLogSince', 0));
  const who = T.colorPref === 3 ? 'Black and White' : colorName(T.colorPref);
  $('hp-note').textContent = days.length
    ? `Train, you play ${who} (follows "You play"). Days are counted from when each answer started being saved with its date; older answers have no date and are not included.`
    : `No dated Train answers yet for ${who}.`;
  // Correct, Warning, Wrong and Accepted with their share of the answers: whole percents that add up
  // to exactly 100 (largest remainders get the leftover points).
  const PCT_KEYS = ['c', 'w', 'x', 'a'];
  const shares = (d) => {
    const n = PCT_KEYS.reduce((s, k) => s + d[k], 0);
    if (!n) return {};
    const raw = PCT_KEYS.map((k) => (100 * d[k]) / n);
    const out = raw.map(Math.floor);
    let left = 100 - out.reduce((s, v) => s + v, 0);
    for (const i of raw.map((v, i) => i).sort((i, j) => (raw[j] - out[j]) - (raw[i] - out[i]))) if (left-- > 0) out[i]++;
    return Object.fromEntries(PCT_KEYS.map((k, i) => [k, out[i]]));
  };
  const show = (d, k) => (d.pct && k in d.pct ? `${d[k]} <span class="hp-pct">(${d.pct[k]}%)</span>` : d[k]);
  const cell = (d, k) => `<td class="${k}${d[k] ? '' : ' zero'}">${show(d, k)}</td>`;
  const sum = { day: 'All days' };
  for (const [k] of HP_COLS) sum[k] = days.reduce((s, d) => s + d[k], 0);
  for (const d of days) d.pct = shares(d);
  sum.pct = shares(sum);
  sum.positions = '–'; // positions repeat across days
  const fmtDay = (s) => new Date(s + 'T12:00').toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  const t = $('hp-table');
  t.classList.toggle('flip', phone.matches);
  if (!days.length) { t.innerHTML = ''; return; }
  if (phone.matches) { // phones: one row per figure, one column per day (newest first), then all days
    t.innerHTML = `<thead><tr><th></th>${days.map((d) => `<th>${fmtDay(d.day)}</th>`).join('')}<th>${sum.day}</th></tr></thead><tbody>`
      + HP_COLS.map(([k, name]) => `<tr><th>${name}</th>${days.map((d) => cell(d, k)).join('')}<td class="${k} all${sum[k] ? '' : ' zero'}">${show(sum, k)}</td></tr>`).join('')
      + '</tbody>';
    return;
  }
  t.innerHTML = `<thead><tr><th>Day</th>${HP_COLS.map(([, n]) => `<th>${n}</th>`).join('')}</tr></thead><tbody>`
    + days.map((d) => `<tr><th>${fmtDay(d.day)}</th>${HP_COLS.map(([k]) => cell(d, k)).join('')}</tr>`).join('')
    + `</tbody><tfoot><tr><th>${sum.day}</th>${HP_COLS.map(([k]) => cell(sum, k)).join('')}</tr></tfoot>`;
}
function showHistory(on) {
  document.body.classList.toggle('history-view', on);
  $('history-page').hidden = !on;
  if (on) renderHistory();
  window.scrollTo(0, 0);
}
$('btn-history').onclick = () => showHistory(true);
$('btn-history-back').onclick = () => showHistory(false);

// ---------- Backup ----------
// Export: every 'ot.' entry of this browser's storage (review lists, answer history, settings),
// copied as stored, to a file. Import: adds what this device does not have yet; a position
// already here is never changed and nothing is deleted.
const BACKUP_APP = 'reversi-trainer-backup';
const REVIEW_STORES = () => [
  [srsBook, 'ot.srs', 'Train review positions'],
  [srsEnd, 'ot.srsEnd', 'Endgame review positions'],
  [posStats, 'ot.posStats', 'positions with answer history'],
];
const countIn = (raw) => { try { return Object.keys(JSON.parse(raw || '{}') || {}).length; } catch { return 0; } };

function renderBackupInfo() {
  const last = store.get('lastExport', 0);
  $('backup-info').textContent = last ? `Last export: ${fmtWhen(last)}.` : 'Not exported from this device yet.';
}

function saveFile(file) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url; a.download = file.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60e3);
}

async function exportBackup() {
  const data = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('ot.') && k !== 'ot.lastExport' && k !== POS_MOVED) data[k] = localStorage.getItem(k);
    }
  } catch {
    alert('Could not read the saved training data to export it.');
    return;
  }
  // The answer history from the device database, in the same place in the file as before.
  if (posStats.writer) {
    if (posStats.loadOk) data['ot.posStats'] = JSON.stringify(posStats.items);
    else alert('Your answer history could not be read, so it is not in this backup. Everything else is.');
  }
  const now = Date.now(), d = new Date(now);
  const counts = Object.fromEntries(REVIEW_STORES().map(([, k]) => [k, countIn(data[k])]));
  const json = JSON.stringify({ app: BACKUP_APP, format: 1, exported: now, counts, data });
  const name = `reversi-trainer-backup-${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}.json`;
  // Phones: the share sheet ("Save to Files", iCloud Drive, mail…); computers: a download.
  const coarse = window.matchMedia && matchMedia('(pointer: coarse)').matches;
  let shared = false;
  if (coarse && navigator.share && navigator.canShare) {
    for (const type of ['application/json', 'text/plain']) {
      const file = new File([json], name, { type });
      if (!navigator.canShare({ files: [file] })) continue;
      try { await navigator.share({ files: [file] }); shared = true; } catch (e) { if (e && e.name === 'AbortError') return; }
      break;
    }
  }
  if (!shared) saveFile(new File([json], name, { type: 'application/json' }));
  store.set('lastExport', now);
  renderBackupInfo();
}
$('btn-export').onclick = exportBackup;
$('storage-warn-export').onclick = exportBackup;

$('btn-import').onclick = () => $('import-file').click();
$('import-file').onchange = async (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!f) return;
  let b;
  try { b = JSON.parse(await f.text()); } catch { b = null; }
  if (!b || b.app !== BACKUP_APP || !b.data || typeof b.data !== 'object') {
    alert('This file is not a Reversi Trainer backup.');
    return;
  }
  const stores = REVIEW_STORES();
  if (stores.some(([s]) => !s.loadOk) || ['exactScores', 'evalScores', 'kifuDecisions'].some((k) => blockedKeys.has(k))) {
    alert('The training data on this device could not be read, so nothing is imported into it. Close and reopen the app, then try again.');
    return;
  }
  const parse = (k) => { try { const v = JSON.parse(b.data[k] || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; } };
  const adds = stores.map(([s, k, label]) => {
    const imp = parse(k);
    const keys = Object.keys(imp).filter((key) => !(key in s.items));
    return { s, imp, keys, label, kept: Object.keys(imp).length - keys.length };
  });
  // Saved exact solves: the ones this device does not have are added (the same position always
  // has the same exact scores).
  const impSolves = parse('ot.exactScores');
  const newSolves = Object.keys(impSolves).filter((k) => !(k in savedSolves) && typeof impSolves[k] === 'string');
  // Background evaluations (not exact): added where this device has none, or replaced by a deeper one.
  const impEvals = parse('ot.evalScores');
  const newEvals = Object.keys(impEvals).filter((k) => impEvals[k] && typeof impEvals[k].m === 'string'
    && (!savedEvals[k] || (impEvals[k].lv || 0) > (savedEvals[k].lv || 0)));
  // KifuBox candidate decisions (Added / Not added / My choice): the positions not decided here are added.
  const impDec = parse('ot.kifuDecisions');
  const hereDec = store.get('kifuDecisions', {});
  const newDec = Object.keys(impDec).filter((k) => !(k in hereDec) && impDec[k] && typeof impDec[k].d === 'string');
  // Other entries (settings, answers by move…) only where this device has none.
  const others = Object.keys(b.data).filter((k) => k.startsWith('ot.') && k !== 'ot.lastExport' && k !== POS_MOVED && k !== 'ot.exactScores' && k !== 'ot.evalScores' && k !== 'ot.kifuDecisions'
    && !stores.some(([, sk]) => sk === k) && typeof b.data[k] === 'string' && localStorage.getItem(k) === null);
  const total = adds.reduce((n, a) => n + a.keys.length, 0) + newSolves.length + newEvals.length + newDec.length;
  if (!total && !others.length) {
    alert('Nothing to add: everything in this backup is already on this device.');
    return;
  }
  const when = b.exported ? fmtWhen(b.exported) : 'unknown date';
  const lines = adds.map((a) => `• ${a.keys.length} new ${a.label}${a.kept ? ` (${a.kept} already here, kept as they are)` : ''}`);
  if (newSolves.length) lines.push(`• ${newSolves.length} saved exact solves`);
  if (newEvals.length) lines.push(`• ${newEvals.length} background evaluations (new, or deeper than the ones here)`);
  if (newDec.length) lines.push(`• ${newDec.length} decisions on KifuBox candidate positions`);
  if (!confirm(`Import the backup from ${when}?\n\n${lines.join('\n')}\n\nNothing on this device is changed or deleted; only new positions are added.`)) return;
  let ok = true;
  for (const a of adds) {
    if (!a.keys.length) continue;
    for (const key of a.keys) a.s.items[key] = a.imp[key];
    ok = a.s.save() && ok;
  }
  if (newSolves.length) {
    for (const k of newSolves) savedSolves[k] = impSolves[k];
    try { localStorage.setItem('ot.exactScores', JSON.stringify(savedSolves)); } catch { ok = false; }
  }
  if (newEvals.length) {
    for (const k of newEvals) savedEvals[k] = impEvals[k];
    try { localStorage.setItem('ot.evalScores', JSON.stringify(savedEvals)); } catch { ok = false; }
  }
  if (newDec.length) {
    for (const k of newDec) hereDec[k] = impDec[k];
    try { localStorage.setItem('ot.kifuDecisions', JSON.stringify(hereDec)); } catch { ok = false; }
  }
  for (const k of others) { try { localStorage.setItem(k, b.data[k]); } catch { ok = false; } }
  await posStats.flushed(); // the answer history is written before the reload
  if (storageProblems.save.has('answer history')) ok = false;
  if (!ok) { alert('Could not save everything (storage full or blocked). Nothing already on this device was changed.'); return; }
  alert(`Imported: ${adds.map((a) => `${a.keys.length} ${a.label}`).join(', ')}. The app reloads now.`);
  location.reload();
};

// Ask the browser to keep this data even when space runs low, and show whether it agreed.
async function renderStorageInfo() {
  const el = $('storage-info');
  if (!navigator.storage || !navigator.storage.persisted) {
    el.textContent = 'Storage protection: not offered by this browser. Export backups now and then.';
    return;
  }
  let on = false;
  try { on = await navigator.storage.persisted(); } catch { /* ignore */ }
  if (!on) on = await askPersist();
  el.innerHTML = on
    ? '<span class="good">Storage protected</span>: the browser will not clear it to free space.'
    : '<span class="bad">Storage not protected</span>: the device may clear it when space runs low. Export backups now and then.';
}

// Positions become due as time passes: keep "Reviews due" current (also when the app comes back
// to the front after a pause, as on a phone).
setInterval(() => { if (isTrain()) renderStatsLine(); }, 60e3);
document.addEventListener('visibilitychange', () => { if (!document.hidden && isTrain()) renderStatsLine(); });

// ---------- Most mistakes and review boxes (Train, under the chart) ----------
const fmtWait = (ms) => (ms < 3600e3 ? `${Math.round(ms / 60e3)} min` : ms < 864e5 ? `${Math.round(ms / 3600e3)} hour${ms < 7200e3 ? '' : 's'}`
  : `${Math.round(ms / 864e5)} day${ms < 1728e5 ? '' : 's'}`);
function renderWorst() {
  const list = $('worst-list');
  list.innerHTML = '';
  posStats.worst(prefColors(), 10).forEach((it, i) => {
    const moves = (it.line.match(/.{2}/g) || []);
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.className = 'worst-row';
    btn.title = `${it.line} (${colorName(it.color)} to play)`;
    btn.innerHTML = `<span class="rk">${i + 1}.</span>`
      + `<span class="ln">Move ${moves.length + 1}, ${colorName(it.color)}<small>…${moves.slice(-4).join(' ')}</small></span>`
      + `<span class="cnt"><span class="ok" title="correct">${it.c}</span><span class="wa" title="correct with Umigame warning">${it.w}</span>`
      + `<span class="no" title="wrong">${it.x}</span></span>`;
    btn.onclick = () => openWorst(it.key);
    li.appendChild(btn);
    list.appendChild(li);
  });
}
function renderBoxes() {
  const n = new Array(INTERVALS.length).fill(0);
  for (const it of Object.values(srsBook.items)) if (prefColors().includes(it.color)) n[Math.min(it.box || 0, n.length - 1)]++;
  $('box-counts').innerHTML = n.map((k, b) => `<div title="Due again ${fmtWait(INTERVALS[b])} after an answer">Box ${b}<b>${k}</b>${fmtWait(INTERVALS[b])}</div>`).join('');
}

// A position from "Most mistakes" opened in Analyse: your answers there are shown per move.
let pctKey = null;
// line: transcript to use when the position has no history yet.
function openWorst(key, line = '') {
  const it = posStats.get(key);
  if (!it && !line) return;
  const { states: parsed } = parseTranscript(it ? it.line : line);
  setMode('analyse');
  pctKey = key;
  histAll = false;
  states = parsed;
  cursor = states.length - 1;
  render();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
// "Open position in Analyze" (bottom of Train and Endgame): the position on the board, with the
// moves before and after it, and Edax analysis switched on. The training line is kept as it was
// (also an unanswered move: going back continues there).
function openInAnalyse() {
  const line = states.slice(), at = cursor, st = cur();
  let key = null; // Train: your answers in this position are shown as in "Most mistakes"
  if (mode === 'train' && !st.over) {
    const hit = book && book.find(st.board, st.toMove);
    key = hit ? book.recordKey(hit.index) : exactKey(st);
  }
  setMode('analyse');
  pctKey = key;
  histAll = false;
  states = line;
  cursor = at;
  if (!analysisOn) { analysisOn = true; $('opt-edax').checked = true; store.set('edax', true); }
  render();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
$('btn-open-analyse').onclick = openInAnalyse;
// Each answer in this position, newest first: date and time, move, result.
let histAll = false; // "Show all" pressed
const HIST_SHOWN = 20;
const pad2 = (n) => String(n).padStart(2, '0');
const fmtWhen = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
const OUTCOME = { c: ['ok', 'correct'], w: ['wa', 'correct, Umigame warning'], x: ['no', 'wrong'], a: ['ok', 'wrong, accepted as correct'] };
function historyHtml(it, sym) {
  const h = (it.h || []).slice().reverse();
  const old = posStats.undated(it);
  const oldN = old.c + old.w + old.x;
  if (!h.length && !oldN) return '';
  const rows = (histAll ? h : h.slice(0, HIST_SHOWN)).map(([t, sq, o, saved]) => {
    const [cls, text] = OUTCOME[o] || ['', o];
    return `<tr><td>${fmtWhen(t)}</td><td>${sqName(fromStored(sq, sym))}</td>`
      + `<td class="${cls}">${text}${saved ? ' · saved for review' : ''}</td></tr>`;
  });
  if (oldN && (histAll || h.length <= HIST_SHOWN)) { // after the last dated row
    const parts = [[old.c, 'correct'], [old.w, 'with Umigame warning'], [old.x, 'wrong']].filter(([k]) => k).map(([k, s]) => `${k} ${s}`);
    rows.push(`<tr class="undated"><td colspan="3">${h.length ? 'Earlier, ' : ''}no date saved: ${parts.join(', ')}</td></tr>`);
  }
  const more = !histAll && h.length > HIST_SHOWN
    ? `<button class="link" id="hist-all">Show all ${h.length}</button>` : '';
  return `<table class="hist"><thead><tr><th>When</th><th>Move</th><th>Result</th></tr></thead><tbody>${rows.join('')}</tbody></table>${more}`;
}
$('pos-history').addEventListener('click', (e) => {
  if (e.target.id === 'hist-all') { histAll = true; paintPct(); }
});
// Called after the board is painted in Analyse.
function paintPct() {
  for (const el of boardEl.querySelectorAll('.pct')) el.remove();
  const note = $('pos-history');
  note.hidden = true;
  if (mode !== 'analyse' || !pctKey) return;
  const st = cur();
  let sym = 0; // positions not in the book keep their squares as played
  if (isExactKey(pctKey)) {
    if (st.over || exactKey(st) !== pctKey) return;
  } else {
    if (!book) return;
    const hit = book.find(st.board, st.toMove);
    if (!hit || book.recordKey(hit.index) !== pctKey) return;
    sym = hit.symmetry;
  }
  const hit = { symmetry: sym };
  const it = posStats.get(pctKey) || { c: 0, w: 0, x: 0, mv: {} };
  const total = Object.values(it.mv).reduce((a, b) => a + b, 0);
  note.hidden = false;
  note.innerHTML = `Your answers here: ${it.c} correct, ${it.w} with Umigame warning, ${it.x} wrong.`
    + (total ? ` Moves you played: ${Object.entries(it.mv).sort((a, b) => b[1] - a[1])
      .map(([sq, k]) => `${sqName(fromStored(Number(sq), hit.symmetry))} ${Math.round((100 * k) / total)}%`).join(', ')}.`
      : ' (Which moves you played is counted from now on.)')
    + historyHtml(it, hit.symmetry);
  for (const [sq, k] of Object.entries(it.mv)) {
    const el = document.createElement('span');
    el.className = 'pct';
    el.textContent = `${Math.round((100 * k) / total)}%`;
    // Under the score and Umigame numbers when the square has them, so they never overlap.
    const cell = cells[fromStored(Number(sq), hit.symmetry)];
    const score = cell.querySelector('.score');
    if (score && !score.querySelector('.v')) score.innerHTML = `<span class="v">${score.textContent}</span>`;
    (score || cell).appendChild(el);
  }
}

// ---------- Answers by move number (chart under the board) ----------
// Train: moves 1-40; Train Endgame: moves 40-60.
const mcRange = () => (mode === 'endgame' ? [40, 60] : [1, 40]);
// c: correct (including correct with an Umigame warning), w: correct with warning, t: answers.
const emptyStats = () => ({ c: new Array(61).fill(0), w: new Array(61).fill(0), t: new Array(61).fill(0) });
const moveStats = {
  train: { session: emptyStats(), all: store.get('moveStats', null) || emptyStats(), key: 'moveStats' },
  endgame: { session: emptyStats(), all: store.get('moveStatsEnd', null) || emptyStats(), key: 'moveStatsEnd' },
};
if (!moveStats.train.all.w) moveStats.train.all.w = new Array(61).fill(0); // saved before warnings were counted
const statsNow = () => moveStats[mode === 'endgame' ? 'endgame' : 'train'];
let mcView = store.get('mcView', 'session');

// ply: move number of the user's answer (1..60).
function recordMoveStat(ply, correct, warned = false) {
  const m = statsNow();
  for (const s of [m.session, m.all]) {
    s.t[ply]++;
    if (correct) s.c[ply]++;
    if (correct && warned) s.w[ply]++;
  }
  store.set(m.key, m.all);
}
function acceptMoveStat(ply) { // a wrong answer counted as correct after all
  const m = statsNow();
  for (const s of [m.session, m.all]) if (s.c[ply] < s.t[ply]) s.c[ply]++;
  store.set(m.key, m.all);
}

function renderMoveChart() {
  const s = statsNow()[mcView];
  const [from, to] = mcRange();
  const cols = `repeat(${to - from + 1}, 1fr)`;
  $('mc-session').classList.toggle('active', mcView === 'session');
  $('mc-all').classList.toggle('active', mcView === 'all');
  let max = 1;
  for (let p = from; p <= to; p++) max = Math.max(max, s.t[p]);
  const bars = $('mc-bars');
  bars.innerHTML = '';
  bars.style.gridTemplateColumns = cols;
  const seg = (cls, n) => {
    const el = document.createElement('span');
    el.className = cls;
    el.style.height = `${(100 * n) / max}%`;
    return el;
  };
  for (let p = from; p <= to; p++) {
    const t = s.t[p], c = s.c[p], w = s.w[p];
    const bar = document.createElement('div');
    bar.className = 'mc-bar' + (t ? '' : ' empty');
    bar.title = t
      ? `Move ${p}: ${c}/${t} correct (${Math.round((100 * c) / t)}%)` + (w ? `, ${w} with Umigame warning` : '')
      : `Move ${p}: no answers`;
    if (t) bar.append(seg('ok', c - w), seg('wa', w), seg('no', t - c)); // bottom to top
    // Tooltips need a mouse; show the numbers below the chart on tap or hover too.
    bar.onclick = bar.onmouseenter = () => { $('mc-info').textContent = bar.title; };
    bars.appendChild(bar);
  }
  const axis = $('mc-axis');
  if (axis.dataset.range !== `${from}-${to}`) {
    axis.dataset.range = `${from}-${to}`;
    axis.innerHTML = '';
    axis.style.gridTemplateColumns = cols;
    for (let p = from; p <= to; p++) {
      const l = document.createElement('span');
      l.textContent = p === from || p % 5 === 0 ? String(p) : '';
      axis.appendChild(l);
    }
    $('mc-info').textContent = 'Tap or hover a bar for its numbers.';
  }
}
$('mc-session').onclick = () => { mcView = 'session'; store.set('mcView', mcView); renderMoveChart(); };
$('mc-all').onclick = () => { mcView = 'all'; store.set('mcView', mcView); renderMoveChart(); };

function clearMarks() {
  for (const c of cells) c.classList.remove('wrong', 'right');
  clearBoardScores();
}

// Each tab keeps its own game when you switch away and back: Analyse its board, Train and
// Endgame the line in progress (so a line goes on where it was, without pressing Start).
const tabState = {};
const BUTTONS = ['btn-train-start', 'btn-train-retry', 'btn-train-accept', 'btn-train-best', 'btn-train-next', 'btn-train-copy'];
function saveTab() {
  const s = { states, cursor };
  if (isTrain()) {
    if (T.phase === 'idle' || T.phase === 'waiting' || T.phase === 'preparing') { tabState[mode] = s; return; }
    const fb = $('train-feedback');
    Object.assign(s, {
      phase: T.phase, fb: fb.innerHTML, fbClass: fb.className, buttons: BUTTONS.filter((id) => !$(id).hidden),
      anchor: T.anchor, last: T.last, lastWarn: T.lastWarn, line: T.line, retrying: T.retrying,
      review: T.review, reviewPly: T.reviewPly, lineColor: T.lineColor, oob: T.oob, warnRetry: T.warnRetry,
    });
  }
  tabState[mode] = s;
  T.warnRetry = null; // the other tab has its own
}
// Restore the line saved for the current (training) tab. Returns false if there is none.
function restoreTrainTab() {
  const s = tabState[mode];
  if (!s || !s.phase) return false;
  Object.assign(T, {
    phase: s.phase, anchor: s.anchor, last: s.last, lastWarn: s.lastWarn, line: s.line,
    retrying: s.retrying, review: s.review, reviewPly: s.reviewPly, lineColor: s.lineColor, oob: !!s.oob,
    warnRetry: s.warnRetry || null,
  });
  $('train-feedback').innerHTML = s.fb;
  $('train-feedback').className = s.fbClass;
  showButtons(...s.buttons);
  render();
  // A move that was being checked is asked again; a pending trainer move is played now.
  if (T.phase === 'checking') userTurn();
  else if (T.phase === 'trainer') trainerTurn();
  else if (T.phase === 'user' && exactLine()) scoreAll(cur());
  return true;
}

function setMode(m) {
  if (m === mode) return;
  saveTab();
  mode = m;
  if (tabState[m]) { states = tabState[m].states; cursor = tabState[m].cursor; }
  document.body.classList.toggle('training', isTrain());
  document.body.classList.toggle('endgame', m === 'endgame');
  applyShowScores();
  $('tab-analyse').classList.toggle('active', m === 'analyse');
  $('tab-train').classList.toggle('active', m === 'train');
  $('tab-endgame').classList.toggle('active', m === 'endgame');
  clearTimeout(T.timer);
  T.lineId++;
  T.phase = 'idle';
  T.anchor = null;
  T.last = null;
  clearMarks();
  placeNav();
  syncReviewOpts();
  if (m === 'endgame') prepNext(); // get the next start position ready
  if (isTrain() && restoreTrainTab()) { renderTrainStats(); return; }
  if (m === 'train') {
    if (engine) engine.cancel();
    setFeedback(book ? 'Choose your colour, then press <b>Start</b>.' : 'Open your book (below), then press <b>Start</b>.');
    showButtons('btn-train-start');
    renderTrainStats();
  } else if (m === 'endgame') {
    if (engine) engine.cancel();
    setFeedback(book
      ? 'Tick the start scores you want, then press <b>Start</b>. Games start after move 39 or 40 of a book line and are played to the end with exact Edax scores.'
      : 'Open your book (below): the start positions come from it. Then press <b>Start</b>.');
    showButtons('btn-train-start');
    if (book && !endPos) findEndPositions();
    renderTrainStats();
  }
  render();
}

// On phones the ⏮ ◀ ▶ ⏭ row sits right under the training buttons (it is used when
// playing on), and in its usual place in Analyse.
const navEl = document.querySelector('.nav');
const navHome = navEl.nextElementSibling;
const phone = matchMedia('(max-width: 600px)');
function placeNav() {
  if (isTrain() && phone.matches) $('train-explore').before(navEl);
  else navHome.before(navEl);
}
phone.addEventListener('change', placeNav);
// On phones Home, the tabs and the disc count sit above the board; elsewhere at the top of the panel.
const panelTop = $('panel-top');
function placePanelTop() {
  if (phone.matches) document.querySelector('main.app').prepend(panelTop);
  else document.querySelector('.panel').prepend(panelTop);
}
phone.addEventListener('change', placePanelTop);
placePanelTop();

// ---------- Train Endgame: start positions and exact scores ----------
// endPos: null (not searched), { progress } while searching, { moves, lens, scores, start } when found (see endgame-worker.js).
let endPos = null;
let endWorker = null;
function findEndPositions() {
  if (!book || endPos) return;
  const b = book;
  endPos = { progress: 0 };
  if (endWorker) endWorker.terminate();
  const w = new Worker(new URL('./endgame-worker.js', import.meta.url), { type: 'module' });
  endWorker = w;
  const done = () => { w.terminate(); if (endWorker === w) endWorker = null; };
  w.onmessage = (e) => {
    if (book !== b) { done(); return; }
    const d = e.data;
    if (d.scores) {
      done();
      if (!endPos.scores) useEndPositions(d);
      if (bookRemembered) { b.endSaved = true; dbPut('endpos', { id: b.id, moves: d.moves, lens: d.lens, scores: d.scores }); } // found once per book
    } else if (d.error) {
      endPos = { error: d.error };
      done();
      if (mode === 'endgame') setFeedback('Could not read start positions from the book: ' + d.error, 'bad');
    } else {
      endPos.progress = d.progress;
      if (mode === 'endgame' && T.phase === 'waiting') showEndProgress();
    }
  };
  w.onerror = (e) => { endPos = { error: e.message || 'worker error' }; done(); };
  w.postMessage(b.dv.buffer.slice(0));
}
function useEndPositions(d) {
  const start = new Uint32Array(d.lens.length);
  for (let i = 1; i < d.lens.length; i++) start[i] = start[i - 1] + d.lens[i - 1];
  // byKey: "ply|score" -> indices of the start positions after `ply` moves with that book score
  const byKey = new Map();
  for (let i = 0; i < d.lens.length; i++) {
    const k = `${d.lens[i]}|${d.scores[i]}`;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(i);
  }
  endPos = { moves: d.moves, lens: d.lens, scores: d.scores, start, byKey };
  endNext = null;
  if (mode === 'endgame') {
    prepNext();
    renderTrainStats();
    if (T.phase === 'waiting') startLine();
  }
}
// Start positions saved on this device for book `b`, else searched when Train Endgame opens.
async function loadEndPositions(b) {
  const saved = await dbGet('endpos');
  if (book !== b) return;
  if (saved && saved.id === b.id && saved.scores) {
    if (endWorker) { endWorker.terminate(); endWorker = null; }
    b.endSaved = true;
    if (!endPos || !endPos.scores) useEndPositions(saved);
    return;
  }
  if (saved) dbDelete('endpos'); // for another book
  if (mode === 'endgame') findEndPositions();
}
// Transcript of start position i.
function endLineText(i) {
  let s = '';
  for (let k = endPos.start[i], e = k + endPos.lens[i]; k < e; k++) s += sqName(endPos.moves[k]);
  return s;
}
function showEndProgress() {
  setFeedback(`Finding start positions in the book… ${Math.floor((endPos.progress || 0) * 100)}%`);
}
// ---------- Train Endgame: choosing and preparing start positions ----------
// A game starts after move n (T.endFrom..T.endTo). Book lines reach move 39 or 40; for a later
// start Edax plays the best move for both sides from a move-40 book position up to move n, which
// keeps the exact score. You play the side to move at the start, so when the number of moves
// played is odd, the book position needs the opposite score. Each ticked score is about equally
// likely: first a move n and a score are picked, then a position.
const endBase = (n) => (n <= 40 ? n : 40);
function endPoolFor(n, s) {
  const steps = n - endBase(n);
  return endPos.byKey.get(`${endBase(n)}|${steps % 2 ? -s : s}`) || [];
}
// [{ n, scores: [ticked scores with positions] }] for the start moves in range that have any.
function endChoices() {
  const out = [];
  for (let n = T.endFrom; n <= T.endTo; n++) {
    const scores = T.endScores.filter((s) => endPoolFor(n, s).length);
    if (scores.length) out.push({ n, scores });
  }
  return out;
}
// Number of book positions the current settings can start from (for the stats line).
function endCount() {
  const keys = new Set();
  for (const { n, scores } of endChoices()) for (const s of scores) keys.add(`${endBase(n)}|${(n - endBase(n)) % 2 ? -s : s}`);
  let k = 0;
  for (const key of keys) k += endPos.byKey.get(key).length;
  return k;
}
const endSig = () => `${T.endFrom}-${T.endTo}|${T.endScores.join(',')}|${T.endEqual}`;
// Score for start move n: each ticked score equally likely, or (endEqual off) in proportion to
// how many book positions have it.
function pickScore(n, scores) {
  if (T.endEqual) return pickRandom(scores);
  const sizes = scores.map((s) => endPoolFor(n, s).length);
  let r = Math.random() * sizes.reduce((a, b) => a + b, 0);
  for (let i = 0; i < scores.length; i++) { r -= sizes[i]; if (r < 0) return scores[i]; }
  return scores[scores.length - 1];
}

// The next start position is prepared in a second Edax (less search memory) while you play,
// so Start / Next line can begin at once. endNext: { sig, promise } for the settings in `sig`.
let prepEngine = null;
let prepToken = 0;
let endNext = null;
function prepNext() {
  if (!endPos || !endPos.byKey || T.reviewsOnly) return null;
  const sig = endSig();
  if (!endNext || endNext.sig !== sig) endNext = { sig, promise: prepareStart(++prepToken) };
  return endNext.promise;
}
// Resolves to { line, n, score, board, solved } (solved: exact scores of every move there),
// { none } if the settings allow no position, or { error }.
async function prepareStart(token) {
  if (!prepEngine) prepEngine = new Engine(() => {}, 'engine/edax-worker.js?hash=18');
  const e = prepEngine;
  for (let tries = 0; tries < 6; tries++) {
    const choices = endChoices();
    if (!choices.length) return { none: true };
    const { n, scores } = pickRandom(choices);
    const s = pickScore(n, scores);
    let line = endLineText(pickRandom(endPoolFor(n, s)));
    let st = parseTranscript(line).states.at(-1);
    let ok = true;
    for (let k = endBase(n); k < n; k++) { // best move for both sides up to move n
      const r = await e.analyze(toEdaxBoard(st.board, st.toMove), 60, 1);
      if (token !== prepToken) return { stale: true };
      if (r.stale || r.error || !r.moves || !r.moves.length) return { error: r.error || 'no result' };
      st = playMove(st, moveSq(r.moves[0].move));
      line += r.moves[0].move;
      if (!st || st.over) { ok = false; break; }
    }
    if (!ok) continue;
    const board = toEdaxBoard(st.board, st.toMove);
    const res = await e.analyze(board, 60, 60);
    if (token !== prepToken) return { stale: true };
    if (res.stale || res.error || !res.moves || !res.moves.length) return { error: res.error || 'no result' };
    const solved = solvedFrom(res);
    // A pass on the way, or a book score that is not exact, can change the score: pick again.
    if (solved.moves[0].score !== s) continue;
    return { line, n, score: s, board, solved };
  }
  return { none: true };
}

// Exact scores of every move in `st` (Edax, all moves, solved to the end). The promise is
// shared so the position is only solved once. Resolves to { moves: [{ sq, score }] (best
// first), res } or { stale } / { error }.
const solveCache = new Map();
const solvedFrom = (res) => ({ moves: res.moves.map((m) => ({ sq: moveSq(m.move), score: m.score })).sort((a, b) => b.score - a.score), res });
// Exact scores of answered positions are also saved on the device ('ot.exactScores',
// { edaxBoard: 'sq:score,…' best first }), so a review (Train out of book, or Endgame) needs no
// new solve after the app was closed. Positions no longer in a review list are dropped at start.
const savedSolves = store.get('exactScores', {});
{
  const keep = (b) => srsBook.has('x' + b.replace(' ', '')) || srsEnd.has(b); // see exactKey
  let dropped = false;
  for (const b of Object.keys(savedSolves)) if (!keep(b)) { delete savedSolves[b]; dropped = true; }
  if (dropped) store.set('exactScores', savedSolves);
}
function rememberSolve(st, moves) { rememberBoardSolve(toEdaxBoard(st.board, st.toMove), moves); }
function rememberBoardSolve(board, moves) {
  const v = moves.map((m) => `${m.sq}:${m.score}`).join(',');
  if (savedSolves[board] === v) return;
  savedSolves[board] = v;
  store.set('exactScores', savedSolves);
}
function solve(st) {
  const board = toEdaxBoard(st.board, st.toMove);
  let p = solveCache.get(board);
  if (!p && savedSolves[board]) { // solved before: no engine needed (res: null)
    const moves = savedSolves[board].split(',').map((s) => { const [sq, score] = s.split(':').map(Number); return { sq, score }; });
    p = Promise.resolve({ moves, res: null });
    solveCache.set(board, p);
  }
  if (!p && bgBusy && bgBusy.exact && bgBusy.board === board) { // being solved in the background: wait for it
    p = bgBusy.promise.then((r) => (r.stale || r.error ? (solveCache.delete(board), solve(st)) : r));
    solveCache.set(board, p);
  }
  if (!p) {
    ensureEngine();
    p = engine.analyze(board, 60, 60).then((res) => {
      if (res.stale || res.error || !res.moves) { solveCache.delete(board); return res.stale ? { stale: true } : { error: res.error || 'no result' }; }
      return solvedFrom(res);
    });
    solveCache.set(board, p);
  }
  return p;
}
const movesFrom = (v) => v.split(',').map((s) => { const [sq, score] = s.split(':').map(Number); return { sq, score }; });

// Timed Edax evaluations of saved positions with too many empty squares for an exact solve
// ('ot.evalScores', { edaxBoard: { m: 'sq:score,…' best first, lv: level reached, ms } }). Not
// exact; kept apart from the exact scores. Dropped at start like those.
const savedEvals = store.get('evalScores', {});
{
  const keep = (b) => srsBook.has('x' + b.replace(' ', '')) || srsEnd.has(b);
  let dropped = false;
  for (const b of Object.keys(savedEvals)) if (!keep(b) || !savedEvals[b] || typeof savedEvals[b].m !== 'string') { delete savedEvals[b]; dropped = true; }
  if (dropped) store.set('evalScores', savedEvals);
}
const fmtMin = (ms) => `${Math.max(1, Math.round(ms / 60000))} min`;

// Scores of every move in `st` for a line scored by Edax (Endgame, Train out of book):
// exact (solve) when already solved, in Endgame, or with at most EXACT_LIMIT empty squares;
// otherwise a saved background evaluation, or Edax at your level and time cap now (not exact).
// Resolves to { moves (best first), exact, source } or { stale } / { error }.
const evalCache = new Map(); // board -> promise of a not-exact result made while playing
const exactFor = (st) => {
  const b = toEdaxBoard(st.board, st.toMove);
  return mode === 'endgame' || !!savedSolves[b] || solveCache.has(b) || emptiesOf(b) <= EXACT_LIMIT;
};
function scoreAll(st) {
  const board = toEdaxBoard(st.board, st.toMove);
  if (exactFor(st)) return solve(st).then((r) => (r.moves ? { ...r, exact: true, source: 'Edax exact solve' } : r));
  const ev = savedEvals[board];
  if (ev) return Promise.resolve({ moves: movesFrom(ev.m), exact: false, source: `Edax level ${ev.lv} (background, ${fmtMin(ev.ms)}), not exact` });
  let p = evalCache.get(board);
  if (!p) {
    ensureEngine();
    p = cappedAnalyze(board, level, 60, T.cap * 1000).then((r) => {
      if (r.stale || r.error || !r.res || !r.res.moves || !r.res.moves.length) { evalCache.delete(board); return r.stale ? { stale: true } : { error: r.error || 'no result' }; }
      return { moves: solvedFrom(r.res).moves, exact: false, source: `Edax level ${r.level}${r.capped ? ` (time cap ${T.cap} s)` : ''}, not exact` };
    });
    evalCache.set(board, p);
  }
  return p;
}

// ---------- Background solving ----------
// A second Edax worker solves saved review positions that have no exact scores yet (Train out of
// book, and Endgame), one at a time, fewest empty squares first, so a review needs no wait. Results
// are saved like answered positions ('ot.exactScores'). A solve that is stopped (setting off, or a
// phone putting the app away) starts again from the beginning next time. While a position waits
// for its solve, Train and Endgame leave it out of the reviews (see waitsForSolve). A position can
// be taken out of background solving ("Stop" in the list at the bottom of Train): it is then
// reviewed as before, solved when shown.
const coarse = matchMedia('(pointer: coarse)').matches; // a phone or tablet
let bgOn = store.get('bgSolve', true);
let bgEngine = null;
let bgBusy = null; // { board, started, promise }
const bgFailed = new Set();
const bgStopped = new Set(store.get('bgStopped', [])); // boards taken out with Stop
{ // drop boards no longer in a review list, as for savedSolves
  const n = bgStopped.size;
  for (const b of bgStopped) if (!srsBook.has('x' + b.replace(' ', '')) && !srsEnd.has(b)) bgStopped.delete(b);
  if (bgStopped.size !== n) store.set('bgStopped', [...bgStopped]);
}
const emptiesOf = (b) => { let n = 0; for (let i = 0; i < 64; i++) if (b[i] === '-') n++; return n; };
// The board a review needs exact scores for (Train out of book, Endgame), else null.
const solveBoardOf = (srs, key) => (srs === srsEnd ? key : key[0] === 'x' && key.length === 66 ? key.slice(1, 65) + ' ' + key[65] : null); // see exactKey
// True while Background solve still has this review to solve: it is left out of the reviews until then.
// Not when the setting is off, the solve failed or the position was stopped (those are solved
// when reviewed, as before).
// Background work a position still needs: an exact solve (at most SAVE_EXACT_MAX empty squares)
// or a timed evaluation (more).
const bgExact = (b) => emptiesOf(b) <= SAVE_EXACT_MAX;
const needsBg = (b) => !savedSolves[b] && (bgExact(b) || !savedEvals[b]);
function waitsForSolve(srs, key) {
  const b = bgOn && solveBoardOf(srs, key);
  return !!b && needsBg(b) && !solveCache.has(b) && !bgFailed.has(b) && !bgStopped.has(b);
}
// Every review position that still needs background work: [{ board, srs, key, line }].
function bgPositions() {
  const out = new Map();
  for (const [k, it] of Object.entries(srsBook.items)) {
    const b = solveBoardOf(srsBook, k);
    if (b && needsBg(b)) out.set(b, { board: b, srs: srsBook, key: k, line: it.line });
  }
  for (const [k, it] of Object.entries(srsEnd.items)) if (needsBg(k) && !out.has(k)) out.set(k, { board: k, srs: srsEnd, key: k, line: it.line });
  return [...out.values()];
}
// Rough time a job takes (only its order matters): exact solves about x2.5 per empty square
// (PC ~45 s at 24; a phone ~10x slower), evaluations their time limit. Quickest first.
const bgEstimate = (b) => (bgExact(b) ? 45000 * Math.pow(2.5, emptiesOf(b) - 24) * (coarse ? 10 : 1) : T.evalMin * 60000);
function bgQueue() {
  return bgPositions().map((p) => p.board)
    .filter((b) => !solveCache.has(b) && !bgFailed.has(b) && !bgStopped.has(b) && !(bgBusy && bgBusy.board === b))
    .sort((a, b) => bgEstimate(a) - bgEstimate(b));
}
// Timed evaluation on the background worker: rising levels until the time limit; the deepest
// finished level is kept (the first level always finishes). { moves, lv, ms } | { stale } | { error }.
const EVAL_LEVELS = [8, 12, 16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38, 40];
async function bgEvaluate(board, eng) {
  const capMs = T.evalMin * 60000, t0 = Date.now();
  let best = null;
  for (const lv of EVAL_LEVELS) {
    const left = capMs - (Date.now() - t0);
    if (best && left <= 0) break;
    if (bgEngine !== eng) return { stale: true }; // stopped
    const p = eng.analyze(board, lv, 60);
    const id = eng.lastId();
    let timer = 0;
    const cap = new Promise((r) => { timer = setTimeout(() => r('cap'), Math.max(0, left)); });
    const res = best ? await Promise.race([p, cap]) : await p;
    clearTimeout(timer);
    if (res === 'cap') { eng.abort(id); break; }
    if (res.stale) return { stale: true };
    if (res.error || !res.moves || !res.moves.length) { if (best) break; return { error: res.error || 'no result' }; }
    best = { moves: solvedFrom(res).moves, lv };
  }
  return { ...best, ms: Date.now() - t0 };
}
// Stop: take the position out of background solving (its running solve is stopped). Solve again: undo.
function bgSetStopped(board, stop) {
  if (stop) bgStopped.add(board); else { bgStopped.delete(board); bgFailed.delete(board); }
  store.set('bgStopped', [...bgStopped]);
  if (stop && bgBusy && bgBusy.board === board) bgStop(); // the next one starts when this one ends
  else bgKick();
  renderStatsLine();
}
function bgStop() {
  if (!bgEngine) { renderBgStatus(); return; }
  const e = bgEngine;
  bgEngine = null;
  e.abort(e.lastId()); // the running solve resolves as stale
  e.worker.terminate();
  renderBgStatus();
}
function bgKick() {
  if (!bgOn || bgBusy || (coarse && document.hidden)) { renderBgStatus(); return; }
  const next = bgQueue()[0];
  if (!next) { bgStop(); renderBgStatus(); return; } // nothing to do: free the worker's memory
  if (!bgEngine) bgEngine = new Engine(() => {});
  const board = next;
  const exact = bgExact(board);
  const promise = exact
    ? bgEngine.analyze(board, 60, 60).then((res) => {
      if (res.stale) return { stale: true };
      if (res.error || !res.moves || !res.moves.length) { bgFailed.add(board); return { error: res.error || 'no result' }; }
      const s = solvedFrom(res);
      rememberBoardSolve(board, s.moves);
      return s;
    })
    : bgEvaluate(board, bgEngine).then((r) => {
      if (r.stale) return r;
      if (r.error) { bgFailed.add(board); return r; }
      savedEvals[board] = { m: r.moves.map((m) => `${m.sq}:${m.score}`).join(','), lv: r.lv, ms: r.ms };
      store.set('evalScores', savedEvals);
      return r;
    });
  bgBusy = { board, started: Date.now(), promise, exact };
  renderBgStatus();
  promise.then(() => {
    if (bgBusy && bgBusy.board === board) bgBusy = null;
    renderStatsLine(); // a held-back review may be ready now
    setTimeout(bgKick, 0);
  });
}
let bgTimer = 0;
const fmtClock = (ms) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
// The list at the bottom of Train: every position that needs exact scores and has none yet.
let bgListOpen = false;
function renderBgList() {
  const all = bgPositions();
  $('btn-bg-list').textContent = `${bgListOpen ? 'Hide' : 'Show'} positions being background solved (${all.length})`;
  const el = $('bg-list');
  el.hidden = !bgListOpen;
  if (!bgListOpen) return;
  const rank = (p) => (bgBusy && bgBusy.board === p.board ? 0 : bgStopped.has(p.board) ? 3 : bgFailed.has(p.board) ? 2 : 1);
  all.sort((a, b) => rank(a) - rank(b) || emptiesOf(a.board) - emptiesOf(b.board));
  if (!all.length) { el.innerHTML = '<div class="bg-empty">No saved positions waiting for exact scores.</div>'; return; }
  el.innerHTML = all.map((p) => {
    const r = rank(p), ex = bgExact(p.board);
    const whenReviewed = ex ? 'solved when reviewed' : 'scored when reviewed, not exact';
    const status = r === 0 ? `${ex ? 'solving' : 'evaluating'} <span id="bg-row-clock">${fmtClock(Date.now() - bgBusy.started)}</span>${ex ? '' : ` of max ${T.evalMin} min`}`
      : r === 3 ? `stopped (${whenReviewed})`
      : r === 2 ? `failed (${whenReviewed})`
      : solveCache.has(p.board) ? 'being solved in the review'
      : (ex ? 'waiting (exact solve)' : `waiting (Edax evaluation, max ${T.evalMin} min)`) + (bgOn ? '' : ', Solve in background is off');
    const moveNo = (p.line.match(/[a-h][1-8]/gi) || []).length + 1;
    const side = p.board[65] === 'X' ? 'Black' : 'White';
    const btn = r === 3 || r === 2 ? `<button data-b="${p.board}" data-act="again">Solve again</button>`
      : `<button data-b="${p.board}" data-act="stop">Stop</button>`;
    return `<div class="bg-row"><a href="#" data-b="${p.board}" data-act="open">${p.srs === srsEnd ? 'Endgame' : 'Train'} · move ${moveNo}, ${side} to play · ${emptiesOf(p.board)} empty</a>`
      + `<span class="bg-st">${status}</span>${btn}</div>`;
  }).join('');
}
$('btn-bg-list').onclick = () => { bgListOpen = !bgListOpen; renderBgList(); };
$('bg-list').addEventListener('click', (e) => {
  const t = e.target.closest('[data-act]');
  if (!t) return;
  e.preventDefault();
  const p = bgPositions().find((q) => q.board === t.dataset.b);
  if (!p) { renderBgList(); return; }
  if (t.dataset.act === 'open') openWorst(p.srs === srsBook ? p.key : '', p.line);
  else bgSetStopped(p.board, t.dataset.act === 'stop');
});
function renderBgStatus() {
  renderBgList();
  const el = $('bg-solve');
  if (!el) return;
  clearInterval(bgTimer);
  if (!bgOn) { el.hidden = true; return; }
  const left = bgQueue().length + (bgBusy ? 1 : 0);
  const solved = Object.keys(savedSolves).length, evaluated = Object.keys(savedEvals).filter((b) => !savedSolves[b]).length;
  el.hidden = !bgBusy && !left && !solved && !evaluated;
  if (!bgBusy) {
    el.textContent = left ? `Background solve: ${left} waiting.`
      : `Background solve: all saved positions done (${solved} solved${evaluated ? `, ${evaluated} evaluated, not exact` : ''}).`;
    return;
  }
  const show = () => {
    const clock = fmtClock(Date.now() - bgBusy.started);
    el.textContent = `Background solve: ${left} left · ${bgBusy.exact ? 'solving' : 'evaluating (Edax, not exact)'} one with ${emptiesOf(bgBusy.board)} empty squares (${clock}${bgBusy.exact ? '' : ` of max ${T.evalMin} min`})`;
    const row = $('bg-row-clock');
    if (row) row.textContent = clock;
  };
  show();
  bgTimer = setInterval(() => { if (bgBusy) show(); else clearInterval(bgTimer); }, 1000);
}
// Phones stop a hidden app's work anyway (and may drop the worker without telling), so there
// the solve is stopped when the app is put away and started again when it comes back. On a
// computer it keeps going in a hidden or minimised window.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { if (coarse) bgStop(); } else bgKick();
});
setInterval(bgKick, 15000); // pick up positions saved since
setTimeout(bgKick, 3000);   // after the app has started

// Play a move during training (keeps the move list consistent).
function pushMove(sq) {
  const st = playMove(cur(), sq);
  if (!st) return false;
  states = states.slice(0, cursor + 1);
  states.push(st);
  cursor++;
  render(true);
  return true;
}

const probe = (st) => (book ? book.probe(st.board, st.toMove) : null);
const bestScore = (info) => Math.max(...info.moves.filter((m) => m.sq < 64).map((m) => m.score));
const lineSoFar = () => states.slice(1, cursor + 1).map((s) => sqName(s.move)).join('');

// After a mistake or at the end of a line the user may play on and step through the moves
// ("exploring"). The trained position is kept in T.anchor so Retry / Play best can return to it.
function exploring() { return isTrain() && (T.phase === 'wrong' || T.phase === 'end'); }
function atAnchor() { return !!T.anchor && cur() === T.anchor.states[T.anchor.cursor]; }
function setAnchor(marks = null) { T.anchor = { states: states.slice(), cursor, marks }; }
function restoreAnchor() {
  if (!T.anchor) return;
  states = T.anchor.states.slice();
  cursor = T.anchor.cursor;
  render();
}
function paintAnchorMarks() {
  const m = T.anchor.marks;
  if (!m) return;
  paintScores(m.list, false);
  cells[m.wrong].classList.add('wrong');
  for (const s of m.right) cells[s].classList.add('right');
}
function renderExplore() {
  const on = exploring() && !!T.anchor;
  document.body.classList.toggle('exploring', on);
  const el = $('train-explore');
  if (!on) { el.textContent = ''; return; }
  el.textContent = atAnchor()
    ? (matchMedia('(pointer: coarse)').matches
      ? 'Tap any move to play on from here. Use ◀ ▶ to step through the moves.'
      : 'Click any move to play on from here. Use ◀ ▶ or the arrow keys to step through the moves.')
    : 'Playing on from the trained position.'
      + (T.phase === 'wrong' ? ' Retry, Accept and Play best & continue go back to it.' : '');
}

// Next line on a review that was not answered moves on: that position is passed over for
// SKIP_MS (it stays due, its box does not change). Kept only while the app is open.
const SKIP_MS = 10 * 60 * 1000;
const skippedUntil = new Map(); // review key -> time
function skipUnanswered() {
  const r = T.review;
  if (!r || !r.key) return;
  const now = srsNow().get(r.key);
  if (now && now.last === r.last && now.seen === r.seen) skippedUntil.set(r.key, Date.now() + SKIP_MS);
}
const isSkipped = (key) => (skippedUntil.get(key) || 0) > Date.now();

function startLine() {
  skipUnanswered();
  clearTimeout(T.timer);
  T.phase = 'idle';
  T.anchor = null;
  T.last = null;
  T.warnRetry = null;
  clearMarks();
  T.lineId++;
  if (!book) { setFeedback('Open your book first.', 'bad'); return; }
  T.line = { correct: 0, total: 0 };
  T.retrying = false;
  T.oob = false;
  T.intro = '';
  T.vsBook = false;
  ensureEngine();
  renderTrainStats(); // "Reviews due" counted now, as the review picked below
  if (mode === 'endgame') { startEndgame(); return; }

  let rev = T.vs ? null : nextReview(srsBook, prefColors()); // vs a player: new lines only
  let skipped = 0; // due reviews passed over for a new line
  if (rev && !T.reviewsOnly && T.newPct > 0 && Math.random() * 100 < T.newPct) {
    skipped = srsBook.due(prefColors()).length;
    rev = null;
  }
  if (rev) {
    const { item } = rev;
    const { states: parsed, error } = parseTranscript(item.line);
    if (!error) {
      T.review = item;
      T.lineColor = item.color;
      states = parsed;
      cursor = states.length - 1;
      T.reviewPly = cursor;
      render();
      const b = toEdaxBoard(cur().board, cur().toMove);
      userTurn(`${rev.label}: you play <b>${colorName(item.color)}</b>.`
        + (!isExactKey(item.key) ? ''
          : exactFor(cur()) ? ' Not in the book: exact Edax scores, played to the end.'
          : ` Not in the book: ${savedEvals[b] ? `Edax level ${savedEvals[b].lv} (background evaluation)` : 'Edax at your level and time cap'}, not exact, until ${EXACT_LIMIT} empty squares; played to the end.`));
      return;
    }
  }
  T.review = null;
  if (T.reviewsOnly && !T.vs) { noReviews(srsBook, prefColors()); return; }
  T.lineColor = T.vs ? T.vs.color : T.colorPref === 3 ? (Math.random() < 0.5 ? BLACK : WHITE) : T.colorPref;
  states = [initialState()];
  cursor = 0;
  render();
  const waiting = skipped ? ` (${skipped} review${skipped === 1 ? '' : 's'} due)` : '';
  const vsText = T.vs ? ` vs <b>${T.vs.name.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)}</b> (real games)` : '';
  if (cur().toMove === T.lineColor) userTurn(`New line${vsText}${waiting}: you play <b>${colorName(T.lineColor)}</b>.`);
  else if (T.vs) { T.intro = `New line${vsText}: you play <b>${colorName(T.lineColor)}</b>.`; trainerTurn(); }
  else trainerTurn();
}

// The position to review next: the first due one, or with "Reviews only" and none due, the
// saved position seen longest ago. null if there is none. label: text for the feedback.
// Positions still waiting for Background solve are left out until they are solved.
function nextReview(srs, colors) {
  const all = srs.due(colors);
  const due = all.filter((it) => !waitsForSolve(srs, it.key));
  const held = all.length - due.length;
  const heldNote = held ? `, ${held} more waiting for background solve` : '';
  const dueNow = due.filter((it) => !isSkipped(it.key)); // skipped with Next line: later
  if (dueNow.length) return { item: dueNow[0], label: `Review (${due.length} due${heldNote})` };
  if (!T.reviewsOnly) return null;
  if (due.length) { // Reviews only and every due one passed over: the one passed over longest ago
    const first = [...due].sort((a, b) => skippedUntil.get(a.key) - skippedUntil.get(b.key))[0];
    return { item: first, label: `Review (${due.length} due, all passed over with Next line${heldNote})` };
  }
  const saved = srs.saved(colors).filter((it) => !waitsForSolve(srs, it.key));
  const pick = saved.find((it) => !isSkipped(it.key)) || saved[0]; // all skipped: still review
  const none = held ? `${held} due, all waiting for background solve` : 'none due';
  return pick ? { item: pick, label: `Review (${none}; saved position seen longest ago, ${saved.length} solved and saved)` } : null;
}
function noReviews(srs, colors) {
  const waiting = srs.saved(colors).filter((it) => waitsForSolve(srs, it.key)).length;
  setFeedback(waiting
    ? (waiting === 1 ? 'Your saved position is waiting for background solve; it comes' : `All ${waiting} saved positions are waiting for background solve; they come`)
      + ' up here once solved. Untick <b>Reviews only</b> to train new lines meanwhile.'
    : 'No saved positions to review yet. Untick <b>Reviews only</b> to train new lines.');
  showButtons('btn-train-start');
}

// Train Endgame: a due review, otherwise a random start position with a ticked score.
// You play the side to move in the start position.
async function startEndgame() {
  // intro(you, moveNo) -> text
  const play = (line, intro) => {
    const { states: parsed, error } = parseTranscript(line);
    if (error) return false;
    states = parsed;
    cursor = states.length - 1;
    T.lineColor = cur().toMove;
    render();
    userTurn(intro(`<b>${colorName(T.lineColor)}</b>`, cursor + 1));
    return true;
  };
  const rev = T.endNoReviews && !T.reviewsOnly ? null : nextReview(srsEnd, [BLACK, WHITE]);
  if (rev) {
    T.review = rev.item;
    T.reviewPly = parseTranscript(rev.item.line).states.length - 1;
    if (play(rev.item.line, (you, n) => `${rev.label}: you play ${you}, move ${n}.`)) { prepNext(); return; }
  }
  T.review = null;
  if (T.reviewsOnly) { noReviews(srsEnd, [BLACK, WHITE]); return; }
  if (!endPos) findEndPositions();
  if (endPos.error) { setFeedback('Could not read start positions from the book: ' + endPos.error, 'bad'); showButtons('btn-train-start'); return; }
  if (!endPos.byKey) { T.phase = 'waiting'; showEndProgress(); showButtons(); return; }
  if (!endChoices().length) {
    setFeedback(T.endScores.length ? 'No start positions in the book with the ticked scores. Tick more scores or widen the start moves.' : 'Tick at least one start score.', 'bad');
    showButtons('btn-train-start');
    return;
  }
  // Use the prepared start position (or wait for it).
  const id = T.lineId, sig = endSig();
  const p = prepNext();
  endNext = null; // taken: the next one is prepared once this game starts
  T.phase = 'preparing';
  showButtons();
  const slow = setTimeout(() => { if (T.lineId === id) setFeedback('Preparing the start position…'); }, 150);
  const r = await p;
  clearTimeout(slow);
  if (T.lineId !== id || mode !== 'endgame') { // left meanwhile: keep it for next time
    if (r && r.line) endNext = { sig, promise: Promise.resolve(r) };
    return;
  }
  if (!r || !r.line) {
    T.phase = 'idle';
    setFeedback(r && r.error ? 'Engine error: ' + r.error
      : 'Could not find a start position with the ticked scores in that move range. Tick more scores or widen the start moves.', 'bad');
    showButtons('btn-train-start');
    return;
  }
  solveCache.set(r.board, Promise.resolve(r.solved)); // already solved: your first move is checked at once
  play(r.line, (you, n) => `New endgame from move ${n}: you play ${you}<span class="sc">, score <b>${fmtScore(r.score)}</b></span>.`);
  prepNext();
}

// A book leaf (in the book, no book moves) is still quizzed on its stored best move; the line ends after it.
const OUT_OF_BOOK = 'Out of book.';

// Score of the last move on the line that has a book score, from the trained colour's side.
function lastBookScore() {
  for (let i = cursor; i >= 1; i--) {
    const prev = states[i - 1], info = probe(prev);
    const entry = info && info.moves.find((m) => m.sq === states[i].move);
    if (entry) return { score: prev.toMove === T.lineColor ? entry.score : -entry.score, ply: i, move: sqName(states[i].move) };
  }
  return null;
}

// Result of the user's previous move, kept on screen until the next answer.
function lastHtml() {
  return T.last ? `<span class="last${T.lastWarn ? ' warn' : ''}">${T.last}</span>` : '';
}

function endLine(reason) {
  T.phase = 'end';
  const l = T.line;
  const last = reason === OUT_OF_BOOK ? lastBookScore() : null;
  const lastBook = last
    ? `<br>Last book score: <b>${fmtScore(last.score)}</b> for you (${colorName(T.lineColor)}), after ${last.ply}.${last.move}.`
    : '';
  let result = '';
  if (cur().over) { // final score for the trained side
    const { black, white } = countDiscs(cur().board);
    const d = T.lineColor === BLACK ? black - white : white - black;
    result = ` You (${colorName(T.lineColor)}) ${d > 0 ? 'win' : d < 0 ? 'lose' : 'draw'} ${Math.max(black, white)}–${Math.min(black, white)}`
      + ` (<b>${fmtScore(d)}</b>).`;
  }
  setAnchor();
  const offer = reason === OUT_OF_BOOK && mode === 'train' && !exactLine() ? oobOffer() : '';
  setFeedback(`${lastHtml()}${reason}${result}${lastBook}${offer}<span class="sub">This line: ${l.correct}/${l.total} correct.</span>`, 'end');
  showButtons(...(T.warnRetry ? ['btn-train-retry'] : []), 'btn-train-next', 'btn-train-copy');
  renderTrainStats();
  renderExplore();
  requestAnalysis();
}

// ---------- Train: a line that leaves the book ----------
// "When out of book" (T.oobMode): ask (Continue / Save buttons), save (saved at once), stop.
// Continue: the line goes on scored by Edax (exact up to EXACT_LIMIT empty squares, else not
// exact). Save: the position goes into the review list (Box 0) and is solved (up to
// SAVE_EXACT_MAX empty squares) or evaluated in the background; it comes up once that is done.
const oobPos = () => T.anchor.states[T.anchor.cursor];
const oobLineText = () => T.anchor.states.slice(1, T.anchor.cursor + 1).map((s) => sqName(s.move)).join('');
function oobSave() {
  const st = oobPos(), key = exactKey(st);
  if (srsBook.has(key)) return 'Already in review (kept as it is).';
  srsBook.add(key, oobLineText(), T.lineColor);
  posStats.markSaved(key);
  posStats.flag(key, FLAG_REMOVED, false);
  renderTrainStats();
  bgKick();
  const e = emptiesOf(toEdaxBoard(st.board, st.toMove));
  const job = e <= SAVE_EXACT_MAX ? 'solved' : `evaluated (Edax, up to ${T.evalMin} min, not exact)`;
  return 'Saved for review (Box 0)' + (bgOn ? `: it comes up once ${job} in the background.` : '. Solve in background is off: it comes up as a normal review.');
}
function oobOffer() {
  if (T.oobMode === 'stop') return '';
  if (T.oobMode === 'save') return `<span class="sub oob">${oobSave()}</span>`;
  const st = oobPos(), e = emptiesOf(toEdaxBoard(st.board, st.toMove));
  const exactNow = e <= EXACT_LIMIT;
  const saved = srsBook.has(exactKey(st));
  return `<span class="sub oob">${e} empty squares: `
    + (exactNow ? 'continue with exact Edax scores?' : `continue with Edax scores, not exact until ${EXACT_LIMIT} empty squares, or save it for review?`)
    + `<br><button class="save-review" data-oob="go">${exactNow ? 'Continue this line' : 'Continue (Edax, not exact)'}</button>`
    + (exactNow ? '' : saved ? ' <em class="saved-review">Already in review</em>'
      : ` <button class="save-review" data-oob="save">${e <= SAVE_EXACT_MAX ? 'Save for background solve' : 'Save without exact scores'}</button>`)
    + '</span>';
}
function oobContinue() {
  if (T.phase !== 'end' || !T.anchor) return;
  restoreAnchor();
  clearMarks();
  T.oob = true;
  T.phase = 'idle';
  renderExplore();
  const st = cur();
  const how = exactFor(st) ? 'exact Edax scores' : `Edax scores at your level and time cap (not exact) until ${EXACT_LIMIT} empty squares, then exact`;
  T.last = null;
  userTurn(`Out of book, continuing: ${how}.`); // the trainer moves first if it is its turn
}

function userTurn(intro = '') {
  const st = cur();
  intro = intro || T.intro || ''; // kept over a trainer move first (a saved position with the trainer to move)
  T.intro = '';
  if (st.over) { endLine('Game over.'); return; }
  if (st.toMove !== T.lineColor) { T.intro = intro; if (intro) setFeedback(intro); trainerTurn(); return; }
  if (exactLine()) scoreAll(st); // start solving (or evaluating) while you think
  else {
    const info = probe(st);
    if (!info || !info.moves.some((m) => m.sq < 64)) { endLine(OUT_OF_BOOK); return; }
  }
  const legal = legalMoves(st.board, st.toMove);
  if (legal.length === 1) { // forced move: nothing to train
    T.phase = 'trainer';
    T.timer = setTimeout(() => { pushMove(legal[0]); T.timer = setTimeout(trainerTurn, 450); }, 350);
    return;
  }
  T.phase = 'user';
  setFeedback(lastHtml() + `${intro ? intro + '<br>' : ''}Your move as <b>${colorName(T.lineColor)}</b>: find the best move.`);
  showButtons(...(T.warnRetry ? ['btn-train-retry'] : []), 'btn-train-next');
}

function trainerTurn() {
  const st = cur();
  if (st.over) { endLine('Game over.'); return; }
  if (st.toMove === T.lineColor) { userTurn(); return; }
  // Reviews only: the line ends once the reviewed position is answered (a saved position with
  // the trainer to move: after your answer to its reply).
  const reviewed = T.review && states[T.reviewPly] && states[T.reviewPly].toMove !== T.lineColor ? T.reviewPly + 1 : T.reviewPly;
  if (T.reviewsOnly && T.review && cursor > reviewed) { endLine('Review done.'); return; }
  if (T.vs && mode === 'train' && !exactLine()) { // vs a player: the move from their Thor games, while there are any
    const pick = thorMove(T.vs, states.slice(1, cursor + 1).map((s) => s.move));
    if (pick && legalMoves(st.board, st.toMove).includes(pick.sq)) {
      T.phase = 'trainer';
      const id = T.lineId, before = T.intro;
      T.timer = setTimeout(() => {
        if (T.lineId !== id) return;
        pushMove(pick.sq);
        T.intro = (before ? before + '<br>' : '') + pick.note;
        T.timer = setTimeout(() => (cur().toMove === T.lineColor ? userTurn() : trainerTurn()), 450);
      }, 350);
      return;
    }
    if (!T.vsBook) { // once per line
      T.vsBook = true;
      T.intro = (T.intro ? T.intro + '<br>' : '') + 'No games reach this position: book moves from here on.';
    }
  }
  if (exactLine()) { endTrainerTurn(st); return; }
  const info = probe(st);
  if (!info) { endLine(OUT_OF_BOOK); return; }
  const cands = opponentCandidates(info, T.margin, T.floor);
  if (!cands.length) { endLine(OUT_OF_BOOK); return; } // no book move left for the trainer
  T.phase = 'trainer';
  T.timer = setTimeout(() => {
    pushMove(pickRandom(cands).sq);
    T.timer = setTimeout(() => (cur().toMove === T.lineColor ? userTurn() : trainerTurn()), 450);
  }, 350);
}

// Exact lines: the trainer plays a move within T.endMargin (Endgame) or T.margin (Train,
// "Opponent within") discs of the exact best.
async function endTrainerTurn(st) {
  const id = T.lineId;
  T.phase = 'trainer';
  const t0 = performance.now();
  let r;
  for (let tries = 0; tries < 3; tries++) { // a superseded solve comes back stale: ask again
    const slow = setTimeout(() => { if (T.lineId === id && cur() === st) setFeedback(lastHtml() + 'Trainer is thinking…'); }, 600);
    r = await scoreAll(st);
    clearTimeout(slow);
    if (T.lineId !== id || cur() !== st || !exactLine()) return;
    if (!r.stale) break;
  }
  if (!r.moves || !r.moves.length) { setFeedback('Engine error: ' + (r.error || 'no result'), 'bad'); showButtons('btn-train-next'); return; }
  const pick = pickRandom(withinMargin(r.moves, mode === 'endgame' ? T.endMargin : T.margin));
  T.timer = setTimeout(() => {
    if (T.lineId !== id) return;
    pushMove(pick.sq);
    T.timer = setTimeout(() => (cur().toMove === T.lineColor ? userTurn() : trainerTurn()), 450);
  }, Math.max(0, 350 - (performance.now() - t0)));
}

// Score of `sq` for the side to move in `st`: book first, Edax if the move is not in the book.
async function moveScore(st, info, sq) {
  const entry = info.moves.find((m) => m.sq === sq);
  if (entry) return { score: entry.score, source: entry.inBook ? 'book' : 'book (best non-book move)' };
  const child = playMove(st, sq);
  if (child.over) {
    const { black, white } = countDiscs(child.board);
    const diff = st.toMove === BLACK ? black - white : white - black;
    return { score: diff, source: 'final score' };
  }
  const r = await cappedAnalyze(toEdaxBoard(child.board, child.toMove), level, 1, T.cap * 1000, (step) => {
    if (T.phase === 'checking' && step.level < level) setFeedback(`Checking… (Edax level ${step.level} done)`);
  });
  const res = r.res;
  if (r.stale || r.error || !res || !res.moves || !res.moves.length) return null;
  const s = res.moves[0].score;
  return {
    score: child.toMove === st.toMove ? s : -s,
    source: `Edax level ${r.level}` + (r.capped ? ` (time cap ${T.cap} s; level ${level} not reached)` : ''),
  };
}

// After a correct move `sq` in position `st`: text naming the other best moves that need fewer
// lines to memorise (lower Umigame number for the mover, or equal and higher for the opponent),
// or '' if there are none or the numbers are not computed yet.
function umigameWarning(st, info, sq, best) {
  if (!book || !book.umigameReady()) return '';
  const mineOf = (u) => (st.toMove === BLACK ? u.b : u.w);
  const theirsOf = (u) => (st.toMove === BLACK ? u.w : u.b);
  const entry = info.moves.find((m) => m.sq === sq);
  const own = entry ? umiMove(st, entry) : { b: 1, w: 1 }; // a move outside the book ends its line
  if (!own) return '';
  const better = info.moves
    .filter((m) => m.sq < 64 && m.sq !== sq && m.score === best)
    .map((m) => ({ m, u: umiMove(st, m) }))
    .filter(({ u }) => u && (mineOf(u) < mineOf(own) || (mineOf(u) === mineOf(own) && theirsOf(u) > theirsOf(own))))
    .sort((a, b) => mineOf(a.u) - mineOf(b.u) || theirsOf(b.u) - theirsOf(a.u));
  if (!better.length) return '';
  const fmt = (u) => `${fmtCount(mineOf(u))} · ${fmtCount(theirsOf(u))}`;
  return `Umigame ${fmt(own)}; better Umigame: ${better.map(({ m, u }) => `<b>${sqName(m.sq)}</b> ${fmt(u)}`).join(', ')}.`;
}

async function trainClick(sq) {
  if (T.phase !== 'user') return;
  const st = cur();
  if (!playMove(st, sq)) return;
  if (T.warnRetry) { T.warnRetry = null; showButtons('btn-train-next'); } // Retry after a warning: only until the next answer
  if (exactLine()) { endClick(st, sq); return; }
  const info = probe(st);
  T.phase = 'checking';
  setFeedback('Checking…');
  const r = await moveScore(st, info, sq);
  if (mode !== 'train' || cur() !== st) return;
  if (!r) { T.phase = 'user'; setFeedback('Could not score that move. Try again.', 'bad'); return; }

  const best = bestScore(info);
  // A move the book does not list is never correct: only book moves and the stored best
  // non-book move (* move) are in info.moves. In a position with no book moves, that means
  // only the * move is correct (Edax scores at a lower level are not comparable to it).
  const offBook = !info.moves.some((m) => m.sq === sq);
  const correct = !offBook && r.score >= best;
  const warn = correct ? umigameWarning(st, info, sq, best) : '';
  const key = book.recordKey(info.index);
  const undo = T.retrying ? null : { key, prev: srsBook.get(key) }; // lets Accept revert this record
  if (!T.retrying) {
    const also = reviewAlso(srsBook, key);
    const fixed = recordReview(srsBook, key, lineSoFar(), T.lineColor, correct);
    undo.also = recordAlso(srsBook, also, correct);
    posStats.record(key, lineSoFar(), T.lineColor, !correct ? 'x' : warn ? 'w' : 'c', toStored(sq, info.symmetry));
    if (fixed) posStats.flag(key, FLAG_FIXED);
    T.line.total++; T.session.total++;
    if (correct) { T.line.correct++; T.session.correct++; }
    recordMoveStat(cursor + 1, correct, !!warn);
  }
  renderTrainStats();

  if (correct) {
    T.retrying = false;
    const others = info.moves.filter((m) => m.sq < 64 && m.score === best && m.sq !== sq).map((m) => sqName(m.sq));
    const verdict = warn ? 'correct with warning' : 'correct';
    T.lastWarn = !!warn;
    T.last = `<b>${cursor + 1}.${sqName(sq)}${sc(r.score)}</b>: ${verdict}.`
      + (warn ? ` ${warn}` : others.length ? ` Also best: ${others.join(', ')}.` : '')
      + mistakeCount(key, true, lineSoFar());
    setFeedback(`<b>${sqName(sq)}${sc(r.score)}</b>: ${verdict}.`
      + (warn ? `<span class="sub">${warn}</span>`
        : others.length ? `<span class="sub">Also best: ${others.join(', ')}</span>` : ''), warn ? 'warn' : 'good');
    if (warn) { // Retry plays this position again (until your next answer); the warning stays recorded
      T.warnRetry = { states: states.slice(0, cursor + 1), cursor };
      showButtons('btn-train-retry', 'btn-train-next');
    }
    pushMove(sq);
    T.phase = 'trainer';
    T.timer = setTimeout(trainerTurn, 650);
    return;
  }

  // Wrong: show all scores for this position, mark the chosen square.
  T.phase = 'wrong';
  T.last = null;
  const list = bookList(st, info);
  if (!list.find((m) => m.sq === sq)) list.push({ sq, score: r.score });
  paintScores(list, false);
  cells[sq].classList.add('wrong');
  const bestMoves = info.moves.filter((m) => m.sq < 64 && m.score === best);
  for (const m of bestMoves) cells[m.sq].classList.add('right');
  setAnchor({ list, wrong: sq, right: bestMoves.map((m) => m.sq) });
  T.anchor.undo = undo;
  renderExplore();
  const loss = best - r.score;
  setFeedback(`<b>${sqName(sq)} ${fmtScore(r.score)}</b> `
    + (offBook && loss <= 0 ? 'is not a book move.' : `loses ${loss} disc${loss === 1 ? '' : 's'}${offBook ? ' (not a book move)' : ''}.`)
    + ` Best: <b>${bestMoves.map((m) => sqName(m.sq) + ' ' + fmtScore(m.score)).join(', ')}</b>`
    + `<span class="sub">Score source: ${r.source}. This position is saved for review.</span>`
    + mistakeCount(key), 'bad');
  showButtons('btn-train-retry', 'btn-train-accept', 'btn-train-best', 'btn-train-next', 'btn-train-copy');
}

// "Mistake made N times here", with a link that opens the position in Analyse (as from Most mistakes).
// After a correct move (inline in the result line) the count is shown also when it is 0.
function mistakeCount(key, inline = false, line = '') {
  const it = posStats.get(key);
  const x = it ? it.x : 0;
  const n = it ? it.c + it.w + it.x : 0; // answers counted for this position
  if (!x && !inline) return '';
  const times = (k) => `${k} time${k === 1 ? '' : 's'}`;
  const text = `Mistake made ${times(x)} here. Trained ${times(n)}. `
    + `<button class="link" data-open="${key}" data-line="${line}">Open in Analyse with the moves you played</button>`;
  const btns = reviewButtons({ key, line: line || lineSoFar(), color: T.lineColor, mistake: !inline });
  return inline ? ` ${text}${btns}` : `<span class="sub">${text}${btns}</span>`;
}

// A review saved with the trainer to move (a line that left the book on the trainer's turn, then
// saved) is answered one position later, after the trainer's reply. That first answer is recorded
// on the saved review too, so it moves up a box (or back to Box 0) like any review; otherwise it
// would stay due for ever. Returns the review's key, or null. Call before the answer is played.
function reviewAlso(srs, key) {
  const r = T.review;
  if (!r || !r.key || r.key === key || cursor !== T.reviewPly + 1 || !srs.has(r.key)) return null;
  const at = states[T.reviewPly];
  return at && at.toMove !== T.lineColor ? r.key : null;
}
// Records the answer on that saved review as well (its own line kept). Returns the undo for Accept.
function recordAlso(srs, also, correct) {
  if (!also) return null;
  const prev = srs.get(also);
  recordReview(srs, also, prev.line, prev.color, correct);
  return { key: also, prev };
}

// Records an answer in the review list; true if it moved the position up from Box 0 ("fixed").
function recordReview(srs, key, line, color, correct) {
  const before = srs.get(key);
  srs.record(key, line, color, correct);
  const after = srs.get(key);
  return !!(correct && before && after && (before.box || 0) === 0 && after.box > 0);
}

// Small buttons after an answer: "Save for review" (after a correct answer: Box 0, the answer
// still counts as correct) and "Remove from review" (while the position is in the review list;
// the answer history and counts stay). done: 'saved' | 'removed' after a press.
function reviewButtons({ key, line, color, mistake, done = '' }) {
  const attrs = `data-key="${key}" data-line="${line}" data-color="${color}" data-mistake="${mistake ? 1 : ''}"`;
  let html = '';
  if (!mistake) {
    html += done === 'saved' ? ' <em class="saved-review">Saved for review ✓</em>'
      : ` <button class="save-review" data-rv="save" title="Put this position in Box 0 of the review list (due in 10 min); your answer still counts as correct">Save for review</button>`;
  }
  if (done === 'removed') html += ' <em class="saved-review">Removed from review ✓</em>';
  else if (srsBook.has(key)) {
    html += ` <button class="save-review" data-rv="remove" title="Take this position out of the review list. Your answers and mistake counts stay.">Remove from review</button>`;
  }
  return `<span class="rv" ${attrs}>${html}</span>`;
}
// The links live in the feedback HTML (which is also restored after a tab switch), so listen here.
$('train-feedback').addEventListener('click', (e) => {
  const b = e.target.closest('[data-open]');
  if (b) openWorst(b.dataset.open, b.dataset.line);
  const o = e.target.closest('[data-oob]');
  if (o) {
    if (o.dataset.oob === 'go') oobContinue();
    else if (T.anchor) o.closest('.oob').innerHTML = oobSave();
    return;
  }
  const r = e.target.closest('[data-rv]');
  if (!r) return;
  const box = r.closest('.rv');
  const { key, line } = box.dataset;
  const color = Number(box.dataset.color), mistake = !!box.dataset.mistake;
  let done;
  if (r.dataset.rv === 'save') {
    srsBook.add(key, line, color);
    posStats.markSaved(key);
    posStats.flag(key, FLAG_REMOVED, false);
    done = 'saved';
  } else {
    srsBook.remove(key);
    posStats.flag(key, FLAG_REMOVED);
    if (T.anchor && T.anchor.undo && T.anchor.undo.key === key) T.anchor.undo.removed = true; // for Accept
    done = 'removed';
  }
  const html = reviewButtons({ key, line, color, mistake, done });
  if (T.last) T.last = T.last.replace(new RegExp(`<span class="rv" data-key="${key}"[\\s\\S]*?</span>`), html);
  box.outerHTML = html;
  renderTrainStats();
});

// Train Endgame: a move is correct only if it keeps the exact best result.
async function endClick(st, sq) {
  const id = T.lineId;
  T.phase = 'checking';
  const exact = exactFor(st);
  const slow = setTimeout(() => { if (T.lineId === id && T.phase === 'checking') setFeedback(exact ? 'Solving…' : 'Checking (Edax, not exact)…'); }, 150);
  let r;
  for (let tries = 0; tries < 3; tries++) {
    r = await scoreAll(st);
    if (T.lineId !== id || !exactLine() || cur() !== st) { clearTimeout(slow); return; }
    if (!r.stale) break;
  }
  clearTimeout(slow);
  const mine = r.moves && r.moves.find((m) => m.sq === sq);
  if (!mine) { T.phase = 'user'; setFeedback('Could not score that move. Try again.', 'bad'); return; }
  if (r.exact) rememberSolve(st, r.moves); // kept while the position is in a review list
  const best = r.moves[0].score;
  // Not-exact scores: a move within T.tol discs of the best counts as correct.
  const tolUsed = !r.exact && mine.score < best && mine.score >= best - T.tol;
  const correct = mine.score === best || tolUsed;
  const ply = cursor + 1;
  const train = mode === 'train'; // a Train review of a position not in the book
  const srs = srsNow();
  const key = train ? exactKey(st) : toEdaxBoard(st.board, st.toMove);
  const undo = T.retrying ? null : { key, prev: srs.get(key) };
  if (!T.retrying) {
    undo.also = recordAlso(srs, reviewAlso(srs, key), correct);
    if (train) { // Train's review list and answer history (Most mistakes, Training history)
      const fixed = recordReview(srs, key, lineSoFar(), T.lineColor, correct);
      posStats.record(key, lineSoFar(), T.lineColor, correct ? 'c' : 'x', sq);
      if (fixed) posStats.flag(key, FLAG_FIXED);
    } else srs.record(key, lineSoFar(), T.lineColor, correct);
    const sess = train ? T.session : T.endSession;
    T.line.total++; sess.total++;
    if (correct) { T.line.correct++; sess.correct++; }
    recordMoveStat(ply, correct);
  }
  renderTrainStats();
  const bestMoves = r.moves.filter((m) => m.score === best);

  if (correct) {
    T.retrying = false;
    const others = bestMoves.filter((m) => m.sq !== sq).map((m) => sqName(m.sq));
    T.lastWarn = false;
    const shown = sc(mine.score); // hidden while playing when Show scores is off
    const verdict = tolUsed
      ? `counted as correct, within ${T.tol} disc${T.tol === 1 ? '' : 's'} of the best (${bestMoves.map((m) => sqName(m.sq) + sc(m.score)).join(', ')})`
      : 'correct';
    const note = r.exact ? '' : ` Scores: ${r.source}.`;
    T.last = `<b>${ply}.${sqName(sq)}${shown}</b>: ${verdict}.` + (others.length && !tolUsed ? ` Also best: ${others.join(', ')}.` : '') + note
      + (train ? mistakeCount(key, true, lineSoFar()) : '');
    setFeedback(`<b>${sqName(sq)}${shown}</b>: ${verdict}.`
      + (others.length && !tolUsed ? `<span class="sub">Also best: ${others.join(', ')}</span>` : '')
      + (note ? `<span class="sub">${note.trim()}</span>` : ''), tolUsed ? 'warn' : 'good');
    pushMove(sq);
    T.phase = 'trainer';
    T.timer = setTimeout(trainerTurn, 650);
    return;
  }

  T.phase = 'wrong';
  T.last = null;
  const list = r.moves.slice();
  paintScores(list, false);
  cells[sq].classList.add('wrong');
  for (const m of bestMoves) cells[m.sq].classList.add('right');
  setAnchor({ list, wrong: sq, right: bestMoves.map((m) => m.sq) });
  T.anchor.undo = undo;
  renderExplore();
  const loss = best - mine.score;
  setFeedback(`<b>${sqName(sq)} ${fmtScore(mine.score)}</b> loses ${loss} disc${loss === 1 ? '' : 's'}.`
    + ` Best: <b>${bestMoves.map((m) => sqName(m.sq) + ' ' + fmtScore(m.score)).join(', ')}</b>`
    + `<span class="sub">Score source: ${r.source || 'Edax exact solve'}. This position is saved for review`
    + (train && waitsForSolve(srs, key)
      ? ` (it comes up once ${emptiesOf(toEdaxBoard(st.board, st.toMove)) <= SAVE_EXACT_MAX ? 'solved' : 'evaluated'} in the background)` : '')
    + '.</span>'
    + (train ? mistakeCount(key) : ''), 'bad');
  showButtons('btn-train-retry', 'btn-train-accept', 'btn-train-best', 'btn-train-next', 'btn-train-copy');
}

$('tab-analyse').onclick = () => setMode('analyse');
$('tab-endgame').onclick = () => setMode('endgame');
$('tab-train').onclick = () => setMode('train');
$('opt-train-color').value = String(T.colorPref);
$('opt-train-margin').value = String(T.margin);
$('opt-train-color').onchange = (e) => { T.colorPref = Number(e.target.value); store.set('trainColor', T.colorPref); renderTrainStats(); };
$('opt-train-margin').onchange = (e) => { T.margin = Number(e.target.value); store.set('trainMargin', T.margin); };
$('opt-train-floor').value = T.floor === null ? 'all' : String(T.floor);
$('opt-train-floor').onchange = (e) => {
  T.floor = e.target.value === 'all' ? null : Number(e.target.value);
  store.set('trainFloor', T.floor);
};
$('opt-end-margin').value = String(T.endMargin);
$('opt-end-margin').onchange = (e) => { T.endMargin = Number(e.target.value); store.set('endMargin', T.endMargin); };
for (const v of END_SCORES) {
  const l = document.createElement('label');
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = T.endScores.includes(v);
  box.onchange = () => {
    T.endScores = END_SCORES.filter((x) => (x === v ? box.checked : T.endScores.includes(x)));
    store.set('endScores', T.endScores);
    renderTrainStats();
    if (mode === 'endgame') prepNext();
  };
  l.append(box, fmtScore(v));
  $('end-scores').appendChild(l);
}
// Start move range (games start after a random move in it).
for (const id of ['opt-end-from', 'opt-end-to']) {
  for (let n = 39; n <= 56; n++) $(id).add(new Option(String(n), String(n)));
}
$('opt-end-from').value = String(T.endFrom);
$('opt-end-to').value = String(T.endTo);
const setEndRange = (from, to) => {
  T.endFrom = from; T.endTo = to;
  $('opt-end-from').value = String(from);
  $('opt-end-to').value = String(to);
  store.set('endFrom', from); store.set('endTo', to);
  renderTrainStats();
  if (mode === 'endgame') prepNext();
};
$('opt-end-from').onchange = (e) => { const v = Number(e.target.value); setEndRange(v, Math.max(v, T.endTo)); };
$('opt-end-to').onchange = (e) => { const v = Number(e.target.value); setEndRange(Math.min(v, T.endFrom), v); };
$('opt-end-equal').checked = T.endEqual;
$('opt-end-equal').onchange = (e) => {
  T.endEqual = e.target.checked;
  store.set('endEqual', T.endEqual);
  if (mode === 'endgame') prepNext();
};
// No reviews (Endgame) and Reviews only exclude each other.
$('opt-end-showscores').checked = T.endShowScores;
$('opt-end-showscores').onchange = (e) => { T.endShowScores = e.target.checked; store.set('endShowScores', T.endShowScores); applyShowScores(); };
$('opt-train-showscores').checked = T.trainShowScores;
$('opt-train-showscores').onchange = (e) => { T.trainShowScores = e.target.checked; store.set('trainShowScores', T.trainShowScores); applyShowScores(); };
applyShowScores();
$('opt-end-noreviews').checked = T.endNoReviews;
$('opt-end-noreviews').onchange = (e) => {
  T.endNoReviews = e.target.checked;
  store.set('endNoReviews', T.endNoReviews);
  if (T.endNoReviews && T.reviewsOnly) { $('opt-reviews-only').checked = false; $('opt-reviews-only').onchange({ target: $('opt-reviews-only') }); }
};
// Deadline (date, local midnight): saved positions come up again by then at the latest.
const DEFAULT_DEADLINE = '2026-11-25';
function setDeadline(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text || '');
  const ms = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : null;
  srsBook.deadline = srsEnd.deadline = ms;
}
$('opt-deadline').value = store.get('deadline', DEFAULT_DEADLINE);
setDeadline($('opt-deadline').value);
$('opt-deadline').onchange = (e) => { store.set('deadline', e.target.value); setDeadline(e.target.value); renderTrainStats(); };

// Review times: how long each review box waits (Train and Endgame share them). Saved positions are
// not changed (their due times are worked out from these, see baseDue in train.js). A change that
// makes more positions due now is confirmed first.
const RT_DAY = 864e5;
const RT_PRESETS = {
  tournament: DEFAULT_INTERVALS,
  medium: [10 * 60e3, 3600e3, RT_DAY, 3 * RT_DAY, 7 * RT_DAY],
  long: [10 * 60e3, RT_DAY, 3 * RT_DAY, 7 * RT_DAY, 30 * RT_DAY],
};
const RT_UNITS = [['mo', 30 * RT_DAY], ['w', 7 * RT_DAY], ['d', RT_DAY], ['h', 3600e3], ['m', 60e3]];
const fmtTime = (ms) => { for (const [u, v] of RT_UNITS) if (ms % v === 0) return ms / v + u; return Math.round(ms / 60e3) + 'm'; };
// "10m", "1h", "1.5d", "2w", "1mo" -> ms, or null.
function parseTime(text) {
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*(mo|min|m|h|d|w)\s*$/i.exec(text || '');
  if (!m) return null;
  const unit = m[2].toLowerCase() === 'min' ? 'm' : m[2].toLowerCase();
  const ms = Math.round(Number(m[1].replace(',', '.')) * RT_UNITS.find(([u]) => u === unit)[1] / 60e3) * 60e3;
  return ms > 0 ? ms : null;
}
const presetOf = (times) => Object.keys(RT_PRESETS).find((k) => RT_PRESETS[k].every((t, i) => t === times[i])) || 'custom';
function renderReviewTimes() {
  $('opt-rt-preset').value = presetOf(INTERVALS);
  $('rt-boxes').innerHTML = INTERVALS.map((t, b) => `<label title="Box ${b}">${b}<input type="text" inputmode="text" data-box="${b}" value="${fmtTime(t)}"></label>`).join('');
  $('rt-msg').textContent = '';
}
function applyReviewTimes(times) {
  if (!validIntervals(times)) {
    $('rt-msg').textContent = 'Each box needs at least 1 minute and at least as long as the box before. Nothing was changed.';
    return false;
  }
  const a = srsBook.newlyDue(times), b = srsEnd.newlyDue(times);
  if (a + b > 0 && !confirm(`With these review times ${a + b} more saved position${a + b === 1 ? ' is' : 's are'} due now `
    + `(Train ${a}, Endgame ${b}). Change the review times?`)) { renderReviewTimes(); return false; }
  setIntervals(times);
  store.set('reviewTimes', INTERVALS.slice());
  renderReviewTimes();
  if (isTrain()) renderTrainStats();
  return true;
}
renderReviewTimes();
$('opt-rt-preset').onchange = (e) => { if (RT_PRESETS[e.target.value]) applyReviewTimes(RT_PRESETS[e.target.value].slice()); };
$('btn-rt-reset').onclick = () => applyReviewTimes(DEFAULT_INTERVALS.slice());
$('rt-boxes').addEventListener('change', () => {
  const inputs = [...$('rt-boxes').querySelectorAll('input')];
  const times = inputs.map((el) => parseTime(el.value));
  inputs.forEach((el, i) => el.classList.toggle('bad', times[i] === null));
  if (times.includes(null)) { $('rt-msg').textContent = 'Write times like 10m, 1h, 1d, 1w or 1mo. Nothing was changed.'; return; }
  applyReviewTimes(times);
});
$('opt-reviews-only').checked = T.reviewsOnly;
$('opt-reviews-only').onchange = (e) => {
  T.reviewsOnly = e.target.checked;
  store.set('reviewsOnly', T.reviewsOnly);
  if (T.reviewsOnly && T.endNoReviews) { // the two exclude each other
    T.endNoReviews = false;
    $('opt-end-noreviews').checked = false;
    store.set('endNoReviews', false);
  }
  if (!T.reviewsOnly && mode === 'endgame') prepNext();
  syncReviewOpts();
};
// New lines when reviews due (Train) and Reviews only exclude each other: in Train, whichever
// is on greys out the other.
for (let p = 0; p <= 100; p += 5) $('opt-new-pct').add(new Option(p + '%', String(p)));
$('opt-new-pct').value = String(T.newPct);
$('opt-new-pct').onchange = (e) => { T.newPct = Number(e.target.value); store.set('newPct', T.newPct); syncReviewOpts(); };
function syncReviewOpts() {
  const train = mode === 'train';
  $('opt-new-pct').disabled = T.reviewsOnly;
  $('opt-reviews-only').disabled = train && T.newPct > 0 && !T.reviewsOnly;
  $('opt-reviews-only').closest('label').classList.toggle('disabled', $('opt-reviews-only').disabled);
  $('opt-new-pct').closest('label').classList.toggle('disabled', T.reviewsOnly);
}
syncReviewOpts();
$('opt-bg-solve').checked = bgOn;
$('opt-bg-solve').onchange = (e) => {
  bgOn = e.target.checked;
  store.set('bgSolve', bgOn);
  if (bgOn) bgKick(); else bgStop();
  renderStatsLine(); // held-back reviews count as due again when the setting is off
};
$('opt-oob').value = T.oobMode;
$('opt-oob').onchange = (e) => { T.oobMode = e.target.value; store.set('oobMode', T.oobMode); };
$('opt-eval-min').value = String(T.evalMin);
$('opt-eval-min').onchange = (e) => { T.evalMin = Number(e.target.value); store.set('evalMin', T.evalMin); renderBgStatus(); };
$('opt-tol').value = String(T.tol);
$('opt-tol').onchange = (e) => { T.tol = Number(e.target.value); store.set('notExactTol', T.tol); };
$('opt-train-cap').value = String(T.cap);
$('opt-train-cap').onchange = (e) => { T.cap = Number(e.target.value); store.set('trainCap', T.cap); };
$('btn-train-start').onclick = startLine;
$('btn-train-next').onclick = startLine;
$('btn-train-copy').onclick = async () => {
  const text = `${lineSoFar()} ${colorName(T.lineColor).toLowerCase()}`;
  const btn = $('btn-train-copy');
  try { await navigator.clipboard.writeText(text); btn.textContent = 'Copied'; }
  catch { btn.textContent = 'Copy failed'; }
  setTimeout(() => { btn.textContent = 'Copy transcript with colour'; }, 1500);
};
$('btn-train-retry').onclick = () => {
  if (T.warnRetry && T.phase !== 'wrong' && T.phase !== 'checking') { retryWarning(); return; }
  if (T.phase !== 'wrong') return;
  restoreAnchor();
  clearMarks();
  T.retrying = true;
  T.phase = 'user';
  renderExplore();
  setFeedback('Try again: find the best move.');
  showButtons('btn-train-next');
};
// Retry after an Umigame warning: back to the position you answered (your move and the trainer's
// reply are taken back). The warning stays recorded; the new try is practice only, as after a mistake.
function retryWarning() {
  const w = T.warnRetry;
  T.warnRetry = null;
  clearTimeout(T.timer);
  T.lineId++; // a pending trainer move is dropped
  T.anchor = null;
  clearMarks();
  states = w.states.slice();
  cursor = w.cursor;
  T.retrying = true;
  T.last = null;
  T.lastWarn = false;
  T.phase = 'user';
  render();
  renderExplore();
  setFeedback('Try again: find the best move.<span class="sub">Your first answer stays recorded as correct with warning.</span>');
  showButtons('btn-train-next');
}
// Accept: treat the move as correct after all, undo the review entry and continue the line with it.
$('btn-train-accept').onclick = () => {
  if (T.phase !== 'wrong' || !T.anchor || !T.anchor.marks) return;
  const { wrong: sq } = T.anchor.marks;
  const undo = T.anchor.undo;
  restoreAnchor();
  clearMarks();
  if (undo) {
    // Undo the miss, then record it as a correct answer (moves a due review up a box).
    srsNow().put(undo.key, undo.prev);
    if (undo.also) { // a review saved with the trainer to move, answered here: correct after all
      srsNow().put(undo.also.key, undo.also.prev);
      recordAlso(srsNow(), undo.also.key, true);
    }
    const fixed = recordReview(srsNow(), undo.key, lineSoFar(), T.lineColor, true);
    if (undo.removed) srsNow().remove(undo.key); // "Remove from review" was pressed after the mistake
    if (mode === 'train') {
      posStats.accept(undo.key);
      if (fixed) posStats.flag(undo.key, FLAG_FIXED);
    }
    T.line.correct++; (mode === 'endgame' ? T.endSession : T.session).correct++;
    acceptMoveStat(cursor + 1);
  }
  renderTrainStats();
  T.retrying = false;
  T.phase = 'trainer';
  setFeedback(`<b>${sqName(sq)}</b>: accepted.<span class="sub">Not saved for review.</span>`, 'good');
  T.last = `<b>${cursor + 1}.${sqName(sq)}</b>: accepted (not saved for review).`;
  showButtons('btn-train-next');
  T.lastWarn = false;
  pushMove(sq);
  T.timer = setTimeout(trainerTurn, 650);
};
$('btn-train-best').onclick = () => {
  if (T.phase !== 'wrong') return;
  restoreAnchor();
  clearMarks();
  let pick;
  if (exactLine()) { // exact scores kept with the mistake
    if (!T.anchor || !T.anchor.marks) return;
    pick = T.anchor.marks.list[0];
  } else {
    const info = probe(cur());
    if (!info) return;
    const best = bestScore(info);
    pick = info.moves.find((m) => m.sq < 64 && m.inBook && m.score === best) || info.moves.find((m) => m.sq < 64 && m.score === best);
  }
  T.retrying = false;
  T.phase = 'trainer';
  T.last = `<b>${cursor + 1}.${sqName(pick.sq)}${sc(pick.score)}</b>: best move played.`;
  T.lastWarn = false;
  showButtons('btn-train-next');
  pushMove(pick.sq);
  T.timer = setTimeout(trainerTurn, 450);
};

// ---------- Actions ----------
function onCell(s) {
  if (isTrain() && !exploring()) { trainClick(s); return; }
  const next = states[cursor + 1];
  if (next && next.move === s) { cursor++; render(true); return; }
  const st = playMove(cur(), s);
  if (!st) return;
  states = states.slice(0, cursor + 1);
  states.push(st);
  cursor++;
  render(true);
}

function goTo(i) {
  if (isTrain() && !exploring()) return;
  i = Math.max(0, Math.min(states.length - 1, i));
  if (i === cursor) return;
  const step = i === cursor + 1;
  cursor = i;
  render(step);
}

function setMsg(text, isErr = false) {
  const m = $('msg');
  m.textContent = text;
  m.classList.toggle('err', isErr);
  clearTimeout(setMsg.t);
  setMsg.t = setTimeout(() => { m.textContent = ''; }, 3500);
}

$('btn-first').onclick = () => goTo(0);
$('btn-back').onclick = () => goTo(cursor - 1);
$('btn-fwd').onclick = () => goTo(cursor + 1);
$('btn-last').onclick = () => goTo(states.length - 1);
$('btn-new').onclick = () => { states = [initialState()]; cursor = 0; render(); };

$('opt-hints').onchange = (e) => boardEl.classList.toggle('hints-off', !e.target.checked);

// Disc placement: centred, or a little off-centre in each square like a real board.
function setJitter(v) {
  boardEl.classList.toggle('jit-slight', v === 'slight');
  boardEl.classList.toggle('jit-strong', v === 'strong');
}
$('opt-jitter').value = store.get('discJitter', 'off');
setJitter($('opt-jitter').value);
$('opt-jitter').onchange = (e) => { store.set('discJitter', e.target.value); setJitter(e.target.value); };
$('opt-move-no').checked = showMoveNo;
$('opt-move-no').onchange = (e) => { showMoveNo = e.target.checked; store.set('showMoveNo', showMoveNo); render(); };

$('btn-load').onclick = () => {
  const { states: parsed, error } = parseTranscript($('transcript').value);
  states = parsed;
  cursor = states.length - 1;
  $('transcript').blur();
  render();
  if (error) setMsg(error + '. Loaded up to there.', true);
  else setMsg(`Loaded ${states.length - 1} moves`);
};

// Analyse: "Add to review" puts the position on the board in the Train review list (Box 0),
// with the side to move as the colour. Already saved: kept as is; outside Box 0 it offers to
// put it back in Box 0.
// The message is about one position: render() hides it when another one is shown.
function showAddReview(html) {
  const el = $('add-review');
  el.innerHTML = html;
  el.hidden = !html;
  el.pos = html ? cur() : null;
}
// Not in the book: asks "Still add?" first; such positions are trained with exact Edax scores
// and played to the end (warned below move EXACT_WARN_MOVE, where solving can take minutes).
$('btn-add-review').onclick = () => {
  const st = cur();
  if (!book) { showAddReview('Not added: open your book first.'); return; }
  if (st.over) { showAddReview('Not added: the game is over.'); return; }
  const hit = book.find(st.board, st.toMove);
  if (!hit) {
    const n = cursor + 1; // your move number there
    showAddReview('This position is not in the book. Still add? '
      + `<button class="small" data-exact="1">Yes</button> <button class="small" data-box0="">No</button>`
      + '<span class="sub">In Train it is played to the end with Edax scores: exact from '
      + `${EXACT_LIMIT} empty squares on this device; before that, a background solve (up to ${SAVE_EXACT_MAX} empty squares)`
      + ' or a timed background evaluation (not exact) is used for this position, and the rest of the line is scored by Edax, not exact.'
      + (n < EXACT_WARN_MOVE ? ` <b>Move ${n} is early: a background solve can take hours.</b>` : '') + '</span>');
    return;
  }
  addToReview(book.recordKey(hit.index), st.toMove);
};
function addToReview(key, color, note = '') {
  const side = color === BLACK ? 'Black' : 'White';
  const it = srsBook.get(key);
  if (!it) {
    srsBook.add(key, lineSoFar(), color);
    renderTrainStats();
    showAddReview(`Added to review: you play <b>${side}</b> here, Box 0, due in 10 min.${note}`);
  } else if ((it.box || 0) === 0) {
    showAddReview('Already in review (Box 0).');
  } else {
    showAddReview(`Already in review (Box ${it.box}). Put in Box 0? `
      + `<button class="small" data-box0="${key}" data-color="${color}">Yes</button> `
      + '<button class="small" data-box0="">No</button>');
  }
}
$('add-review').addEventListener('click', (e) => {
  if (e.target.closest('[data-exact]')) {
    const st = cur();
    addToReview(exactKey(st), st.toMove, ' Exact Edax scores, played to the end.');
    return;
  }
  const b = e.target.closest('[data-box0]');
  if (!b) return;
  if (!b.dataset.box0) { showAddReview(''); return; }
  srsBook.add(b.dataset.box0, lineSoFar(), Number(b.dataset.color));
  renderTrainStats();
  showAddReview('Put back in Box 0, due in 10 min.');
});

$('btn-copy').onclick = async () => {
  try { await navigator.clipboard.writeText(transcript()); setMsg('Copied'); }
  catch { setMsg('Copy failed', true); }
};

document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT') return;
  if (e.key === 'ArrowLeft') goTo(cursor - 1);
  else if (e.key === 'ArrowRight') goTo(cursor + 1);
  else if (e.key === 'Home') goTo(0);
  else if (e.key === 'End') goTo(states.length - 1);
  else return;
  e.preventDefault();
});

// KifuBox games (bottom of Train): candidate positions from your own games (see kifu.js).
initKifu({
  $, store,
  getBook: () => book,
  inReview: (key) => { const it = srsBook.get(key); return it ? it.box || 0 : null; },
  addReview: (key, line, color) => { srsBook.add(key, line, color); renderTrainStats(); }, // Box 0, due in 10 min
  openLine: (key, line) => openWorst(key, line),
  onOqGames: () => thor.reload(), // OQ games for Prediction came with the import
});

// ---------- Start screen: Training (the app above) or Prediction (Players, from Thor games) ----------
async function startVs(vs) { // Train vs a player, from Players or In tournament
  await thor.load();
  T.vs = vs;
  thor.showPage(false);
  showHome(false);
  setMode('train');
  renderVs();
  startLine();
}
const thor = initThor({ $, store, startVs });
function showHome(on) {
  document.body.classList.toggle('home-view', on);
  $('home-page').hidden = !on;
  window.scrollTo(0, 0);
}
function renderVs() {
  $('vs-strip').hidden = !T.vs;
  if (T.vs) $('vs-name').textContent = T.vs.name;
}
$('btn-home-train').onclick = () => showHome(false);
// Prediction · In tournament (Flipthedisc events); Train vs a predicted opponent uses Players
const tourney = initTourney({
  $, store,
  findPlayer: (given, surname) => thor.findPlayer(given, surname),
  startVs,
});
$('btn-home-predict').onclick = () => { showHome(false); thor.showPage(true); tourney.show(); };
$('btn-predict-back').onclick = () => { thor.showPage(false); showHome(true); };
$('btn-home').onclick = () => showHome(true);
$('btn-vs-stop').onclick = () => { clearTimeout(T.timer); T.lineId++; T.phase = 'idle'; T.vs = null; renderVs(); setFeedback('Back to the usual trainer: press <b>Next line</b> or <b>Start</b>.'); showButtons('btn-train-start'); };

// Analyse: score graph of the game on the board (see score-graph.js). Its Edax work runs only
// while Analyse is shown (and the app is in view); it carries on when you come back.
scoreGraph = initScoreGraph({
  $, store, sqName,
  getStates: () => states,
  getCursor: () => cursor,
  jump: (i) => { cursor = i; render(); },
  probe: (st) => probe(st),
  bookKey: () => (book ? String(book.id) : ''),
  savedExact: (b) => (savedSolves[b] ? Math.max(...savedSolves[b].split(',').map((s) => Number(s.split(':')[1]))) : null),
  exactLimit: EXACT_LIMIT,
  active: () => mode === 'analyse' && !document.hidden && !document.body.classList.contains('home-view'),
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && mode === 'analyse') scoreGraph.update(); });

render();
setMode('train'); // the app opens on Train
showHome(true);   // behind the start screen
renderBackupInfo();
renderStorageInfo(); // also asks for protected storage on every start
