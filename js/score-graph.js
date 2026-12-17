// Score graph (Analyse): the score after each move of the game on the board, from Black's point of
// view, coloured by where it comes from:
//   in book     - the position is in the book (its book value);
//   leaf        - the move is the book's stored best non-book move (its score from the book);
//   out of book - Edax, in the background (a worker of its own): at the graph level, exact from
//                 exactLimit empty squares on (exact scores already saved on the device are used).
// The whole game is shown, the current move is marked, and clicking a point jumps to that move.
import { BLACK, countDiscs } from './reversi.js';
import { Engine, toEdaxBoard } from './engine.js';

const COLORS = { book: '#2fbf7a', leaf: '#f0a030', oob: '#ff6f61' };
const KIND_TEXT = { book: 'in book', leaf: 'leaf (book)', oob: 'Edax', end: 'game over' };
const LEVELS = [8, 12, 16, 18, 20, 24];
const H = 150, PADL = 26, PADR = 8, PADT = 8, PADB = 18;
let W = 600; // the graph's width in pixels (drawn 1:1 so the text is not stretched)

// deps: { $, store, getStates, getCursor, jump(i), probe(st), bookKey(), savedExact(board) -> score | null,
//         exactLimit, active() -> bool, sqName }
export function initScoreGraph(deps) {
  const { $, store } = deps;
  const svg = $('sg-svg'), status = $('sg-status'), sel = $('opt-graph-level');
  let level = store.get('graphLevel', 16);
  if (!LEVELS.includes(level)) level = 16;
  sel.innerHTML = LEVELS.map((l) => `<option${l === level ? ' selected' : ''}>${l}</option>`).join('');
  sel.onchange = () => { level = Number(sel.value); store.set('graphLevel', level); gameKey = null; update(); };

  let engine = null;
  const cache = new Map(); // "board|level" -> score (side to move)
  let gameKey = null, points = [], token = 0, runningToken = null;

  const emptiesOf = (st) => st.board.filter((v) => v === 0).length;
  const lvFor = (st) => (emptiesOf(st) <= deps.exactLimit ? 60 : level);
  const pov = (score, toMove) => (toMove === BLACK ? score : -score);

  // One point per position (index = moves played): { kind, score (Black), board, lv } ; score null = to compute.
  function build(states) {
    const pts = [];
    let prevInfo = null;
    states.forEach((st, i) => {
      if (st.over) {
        const { black, white } = countDiscs(st.board);
        const e = 64 - black - white, d = black - white;
        pts.push({ kind: 'end', score: d > 0 ? d + e : d < 0 ? d - e : 0 });
        prevInfo = null;
        return;
      }
      const info = deps.probe(st);
      const board = toEdaxBoard(st.board, st.toMove);
      if (info) pts.push({ kind: 'book', score: pov(info.value, st.toMove) });
      else {
        const m = i > 0 && prevInfo && prevInfo.moves.find((x) => x.sq === st.move);
        if (m) pts.push({ kind: m.inBook ? 'book' : 'leaf', score: pov(m.score, st.mover) });
        else {
          const exact = deps.savedExact(board);
          const lv = lvFor(st);
          const c = exact !== null ? exact : cache.get(`${board}|${lv}`);
          pts.push({ kind: 'oob', score: c === undefined ? null : pov(c, st.toMove), board, lv, toMove: st.toMove });
        }
      }
      prevInfo = info;
    });
    return pts;
  }

  // Edax jobs: graph-level ones in game order first (quick), then exact ones from the end (cheapest first).
  function nextJob() {
    const todo = points.map((p, i) => ({ p, i })).filter(({ p }) => p.kind === 'oob' && p.score === null);
    return todo.find(({ p }) => p.lv !== 60) || todo.filter(({ p }) => p.lv === 60).pop() || null;
  }

  async function run(t) {
    while (t === token && deps.active()) {
      const job = nextJob();
      if (!job) break;
      if (!engine) engine = new Engine(() => {}, 'engine/edax-worker.js?hash=18');
      draw();
      const res = await engine.analyze(job.p.board, job.p.lv, 1);
      if (t !== token) break;
      if (res.stale) continue;
      const best = res.error || !res.moves || !res.moves.length ? null : Math.max(...res.moves.map((m) => m.score));
      if (best === null) { job.p.kind = 'end'; job.p.score = null; job.p.failed = true; continue; }
      cache.set(`${job.p.board}|${job.p.lv}`, best);
      job.p.score = pov(best, job.p.toMove);
    }
    draw();
  }
  function kick() {
    if (runningToken === token || !deps.active()) return;
    const t = token;
    runningToken = t;
    run(t).finally(() => { if (runningToken === t) runningToken = null; });
  }

  // Call after every render: rebuilds when the game changed, redraws the cursor otherwise.
  function update() {
    const states = deps.getStates();
    const key = `${level}|${deps.bookKey()}|${states.map((s) => s.move).join(',')}`; // a new book changes the colours
    if (key !== gameKey) {
      gameKey = key;
      token++;
      points = build(states);
      if (engine && !nextJob()) engine.cancel();
    }
    draw();
    kick();
  }

  function draw() {
    W = Math.round(svg.clientWidth) || W;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const n = points.length - 1, cursor = deps.getCursor();
    const known = points.filter((p) => p.score !== null && p.score !== undefined);
    const maxAbs = Math.max(10, ...known.map((p) => Math.abs(p.score)));
    const R = Math.min(64, Math.ceil(maxAbs / 10) * 10);
    const xMax = Math.max(60, n);
    const x = (i) => PADL + (i / xMax) * (W - PADL - PADR);
    const y = (s) => PADT + ((R - s) / (2 * R)) * (H - PADT - PADB);
    let g = `<rect class="sg-black" x="${PADL}" y="${PADT}" width="${W - PADL - PADR}" height="${y(0) - PADT}"/>`
      + `<rect class="sg-white" x="${PADL}" y="${y(0)}" width="${W - PADL - PADR}" height="${H - PADB - y(0)}"/>`;
    const step = R > 30 ? 20 : 10, ticks = [0];
    for (let s = step; s <= R; s += step) ticks.push(s, -s);
    for (const s of ticks) {
      g += `<line class="sg-grid${s === 0 ? ' zero' : ''}" x1="${PADL}" x2="${W - PADR}" y1="${y(s)}" y2="${y(s)}"/>`
        + `<text class="sg-ax" x="${PADL - 4}" y="${y(s) + 3}" text-anchor="end">${s > 0 ? '+' + s : s}</text>`;
    }
    for (let i = 0; i <= xMax; i += 10) {
      g += `<line class="sg-grid" x1="${x(i)}" x2="${x(i)}" y1="${PADT}" y2="${H - PADB}"/>`
        + `<text class="sg-ax" x="${x(i)}" y="${H - 5}" text-anchor="middle">${i}</text>`;
    }
    g += `<line class="sg-cur" x1="${x(cursor)}" x2="${x(cursor)}" y1="${PADT}" y2="${H - PADB}"/>`;
    for (let i = 1; i <= n; i++) {
      const a = points[i - 1], b = points[i];
      if (a.score === null || a.score === undefined || b.score === null || b.score === undefined) continue;
      g += `<line class="sg-line" stroke="${COLORS[b.kind] || COLORS.oob}" x1="${x(i - 1)}" y1="${y(a.score)}" x2="${x(i)}" y2="${y(b.score)}"/>`;
    }
    const states = deps.getStates();
    points.forEach((p, i) => {
      if (p.score === null || p.score === undefined) return;
      const mv = i > 0 ? `${i} ${deps.sqName(states[i].move)}` : 'start';
      const exact = p.kind === 'oob' && p.lv === 60 ? ', exact' : p.kind === 'oob' ? `, level ${p.lv}` : '';
      const tip = `Move ${mv}: ${p.score > 0 ? '+' : ''}${p.score} (${KIND_TEXT[p.kind]}${exact})`;
      g += `<circle class="sg-pt${i === cursor ? ' cur' : ''}" data-i="${i}" cx="${x(i)}" cy="${y(p.score)}" r="${i === cursor ? 4.5 : 3}" fill="${COLORS[p.kind] || COLORS.oob}"><title>${tip}</title></circle>`;
    });
    g += `<rect class="sg-hit" x="${PADL}" y="0" width="${W - PADL - PADR}" height="${H}"/>`;
    svg.innerHTML = g;
    svg.dataset.xmax = xMax;
    const left = points.filter((p) => p.kind === 'oob' && p.score === null).length;
    const failed = points.some((p) => p.failed);
    const c = points[cursor];
    const here = c && c.score !== null && c.score !== undefined ? `Move ${cursor}: ${c.score > 0 ? '+' : ''}${c.score} (${KIND_TEXT[c.kind]}). ` : '';
    status.textContent = here + (left ? `Edax: ${left} move${left === 1 ? '' : 's'} left${deps.active() ? '…' : ' (paused)'}` : failed ? 'Some moves could not be scored.' : '');
  }

  let lastW = 0;
  new ResizeObserver(() => { const w = Math.round(svg.clientWidth); if (w && w !== lastW) { lastW = w; draw(); } }).observe(svg);

  // Click / tap: the nearest move.
  svg.addEventListener('click', (e) => {
    const r = svg.getBoundingClientRect();
    const xs = ((e.clientX - r.left) / r.width) * W;
    const xMax = Number(svg.dataset.xmax) || 60;
    const i = Math.round(((xs - PADL) / (W - PADL - PADR)) * xMax);
    const n = deps.getStates().length - 1;
    deps.jump(Math.max(0, Math.min(n, i)));
  });

  return { update };
}
