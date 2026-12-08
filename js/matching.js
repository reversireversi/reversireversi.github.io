// Minimum-cost perfect matching on a general graph (Edmonds' blossom algorithm, the O(n^3)
// primal-dual version as described by Galil, "Efficient algorithms for finding maximum matching
// in graphs", 1986). Used by pairing.js to find the cheapest pairing of a round, as PAPP does.
//
// minCostPerfectMatching(n, cost): cost(i, j) for 0 <= i < j < n (a number, or Infinity when
// i and j may not meet). Returns mate: mate[i] = the vertex paired with i (-1 if no perfect
// matching exists for i). Costs should be integers (exact arithmetic up to 2^53).

export function minCostPerfectMatching(n, cost) {
  // Edges with finite cost; weight = BIG - cost, and a maximum-weight matching of maximum
  // cardinality is then a perfect matching of minimum cost (when one exists).
  const eu = [], ev = [], ew = [];
  let maxc = 0;
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const c = cost(i, j);
    if (Number.isFinite(c)) { eu.push(i); ev.push(j); ew.push(c); if (c > maxc) maxc = c; }
  }
  const big = maxc + 1;
  for (let k = 0; k < ew.length; k++) ew[k] = big - ew[k];
  return maxWeightMatching(n, eu, ev, ew, true);
}

// Maximum-weight matching (maxCard: among maximum-cardinality matchings). Weights >= 0.
export function maxWeightMatching(nvertex, eu, ev, ew, maxCard) {
  const nedge = eu.length;
  const mate = new Array(nvertex).fill(-1);
  if (!nedge) return mate;
  let maxweight = 0;
  for (const w of ew) if (w > maxweight) maxweight = w;

  // endpoint[p]: vertex of endpoint p; edge k has endpoints 2k (eu) and 2k+1 (ev)
  const endpoint = new Array(2 * nedge);
  for (let k = 0; k < nedge; k++) { endpoint[2 * k] = eu[k]; endpoint[2 * k + 1] = ev[k]; }
  // neighbend[v]: remote endpoints of edges at v
  const neighbend = Array.from({ length: nvertex }, () => []);
  for (let k = 0; k < nedge; k++) { neighbend[eu[k]].push(2 * k + 1); neighbend[ev[k]].push(2 * k); }

  const mateEp = new Array(nvertex).fill(-1); // remote endpoint of the matched edge, or -1
  const n2 = 2 * nvertex;
  const label = new Array(n2).fill(0);       // 0 free, 1 S, 2 T (top-level blossoms and vertices)
  const labelend = new Array(n2).fill(-1);
  const inblossom = Array.from({ length: nvertex }, (_, i) => i);
  const blossomparent = new Array(n2).fill(-1);
  const blossomchilds = new Array(n2).fill(null);
  const blossombase = new Array(n2).fill(-1);
  for (let i = 0; i < nvertex; i++) blossombase[i] = i;
  const blossomendps = new Array(n2).fill(null);
  const bestedge = new Array(n2).fill(-1);
  const blossombestedges = new Array(n2).fill(null);
  const unusedblossoms = [];
  for (let b = nvertex; b < n2; b++) unusedblossoms.push(b);
  const dualvar = new Array(n2).fill(0);
  for (let i = 0; i < nvertex; i++) dualvar[i] = maxweight;
  const allowedge = new Array(nedge).fill(false);
  let queue = [];

  const slack = (k) => dualvar[eu[k]] + dualvar[ev[k]] - 2 * ew[k];

  function blossomLeaves(b, out) {
    if (b < nvertex) { out.push(b); return out; }
    for (const t of blossomchilds[b]) blossomLeaves(t, out);
    return out;
  }

  function assignLabel(w, t, p) {
    const b = inblossom[w];
    label[w] = label[b] = t;
    labelend[w] = labelend[b] = p;
    bestedge[w] = bestedge[b] = -1;
    if (t === 1) {
      for (const v of blossomLeaves(b, [])) queue.push(v);
    } else if (t === 2) {
      const base = blossombase[b];
      assignLabel(endpoint[mateEp[base]], 1, mateEp[base] ^ 1);
    }
  }

  // Trace back from v and w to find a new blossom's base, or -1 for an augmenting path.
  function scanBlossom(v, w) {
    const path = [];
    let base = -1;
    while (v !== -1 || w !== -1) {
      let b = inblossom[v];
      if (label[b] & 4) { base = blossombase[b]; break; }
      path.push(b);
      label[b] = 5;
      if (labelend[b] === -1) v = -1;
      else {
        v = endpoint[labelend[b]];
        b = inblossom[v];
        v = endpoint[labelend[b]];
      }
      if (w !== -1) { const t = v; v = w; w = t; }
    }
    for (const b of path) label[b] = 1;
    return base;
  }

  function addBlossom(base, k) {
    let v = eu[k], w = ev[k];
    const bb = inblossom[base];
    let bv = inblossom[v], bw = inblossom[w];
    const b = unusedblossoms.pop();
    blossombase[b] = base;
    blossomparent[b] = -1;
    blossomparent[bb] = b;
    const path = [], endps = [];
    blossomchilds[b] = path; blossomendps[b] = endps;
    while (bv !== bb) {
      blossomparent[bv] = b;
      path.push(bv);
      endps.push(labelend[bv]);
      v = endpoint[labelend[bv]];
      bv = inblossom[v];
    }
    path.push(bb);
    path.reverse(); endps.reverse();
    endps.push(2 * k);
    while (bw !== bb) {
      blossomparent[bw] = b;
      path.push(bw);
      endps.push(labelend[bw] ^ 1);
      w = endpoint[labelend[bw]];
      bw = inblossom[w];
    }
    label[b] = 1;
    labelend[b] = labelend[bb];
    dualvar[b] = 0;
    for (const x of blossomLeaves(b, [])) {
      if (label[inblossom[x]] === 2) queue.push(x);
      inblossom[x] = b;
    }
    // best edges from the new blossom to other S-blossoms
    const bestedgeto = new Array(n2).fill(-1);
    for (const c of path) {
      let nblists;
      if (blossombestedges[c] === null) {
        nblists = [];
        for (const x of blossomLeaves(c, [])) nblists.push(neighbend[x].map((p) => p >> 1));
      } else nblists = [blossombestedges[c]];
      for (const nblist of nblists) for (const kk of nblist) {
        let i = eu[kk], j = ev[kk];
        if (inblossom[j] === b) { const t = i; i = j; j = t; }
        const bj = inblossom[j];
        if (bj !== b && label[bj] === 1 && (bestedgeto[bj] === -1 || slack(kk) < slack(bestedgeto[bj]))) bestedgeto[bj] = kk;
      }
      blossombestedges[c] = null;
      bestedge[c] = -1;
    }
    blossombestedges[b] = bestedgeto.filter((kk) => kk !== -1);
    bestedge[b] = -1;
    for (const kk of blossombestedges[b]) if (bestedge[b] === -1 || slack(kk) < slack(bestedge[b])) bestedge[b] = kk;
  }

  function expandBlossom(b, endstage) {
    for (const s of blossomchilds[b]) {
      blossomparent[s] = -1;
      if (s < nvertex) inblossom[s] = s;
      else if (endstage && dualvar[s] === 0) expandBlossom(s, endstage);
      else for (const x of blossomLeaves(s, [])) inblossom[x] = s;
    }
    if (!endstage && label[b] === 2) {
      const entrychild = inblossom[endpoint[labelend[b] ^ 1]];
      const childs = blossomchilds[b], endps = blossomendps[b];
      const L = childs.length;
      let j = childs.indexOf(entrychild);
      let jstep, endptrick;
      if (j & 1) { j -= L; jstep = 1; endptrick = 0; } else { jstep = -1; endptrick = 1; }
      const at = (arr, i) => arr[((i % L) + L) % L];
      let p = labelend[b];
      while (j !== 0) {
        label[endpoint[p ^ 1]] = 0;
        label[endpoint[at(endps, j - endptrick) ^ endptrick ^ 1]] = 0;
        assignLabel(endpoint[p ^ 1], 2, p);
        allowedge[at(endps, j - endptrick) >> 1] = true;
        j += jstep;
        p = at(endps, j - endptrick) ^ endptrick;
        allowedge[p >> 1] = true;
        j += jstep;
      }
      const bv = at(childs, j);
      label[endpoint[p ^ 1]] = label[bv] = 2;
      labelend[endpoint[p ^ 1]] = labelend[bv] = p;
      bestedge[bv] = -1;
      j += jstep;
      while (at(childs, j) !== entrychild) {
        const bvv = at(childs, j);
        if (label[bvv] === 1) { j += jstep; continue; }
        let v = -1;
        for (const x of blossomLeaves(bvv, [])) { if (label[x] !== 0) { v = x; break; } }
        if (v !== -1) {
          label[v] = 0;
          label[endpoint[mateEp[blossombase[bvv]]]] = 0;
          assignLabel(v, 2, labelend[v]);
        }
        j += jstep;
      }
    }
    label[b] = labelend[b] = -1;
    blossomchilds[b] = blossomendps[b] = null;
    blossombase[b] = -1;
    blossombestedges[b] = null;
    bestedge[b] = -1;
    unusedblossoms.push(b);
  }

  function augmentBlossom(b, v) {
    let t = v;
    while (blossomparent[t] !== b) t = blossomparent[t];
    if (t >= nvertex) augmentBlossom(t, v);
    const childs = blossomchilds[b], endps = blossomendps[b];
    const L = childs.length;
    const i = childs.indexOf(t);
    let j = i, jstep, endptrick;
    if (i & 1) { j -= L; jstep = 1; endptrick = 0; } else { jstep = -1; endptrick = 1; }
    const at = (arr, x) => arr[((x % L) + L) % L];
    while (j !== 0) {
      j += jstep;
      t = at(childs, j);
      const p = at(endps, j - endptrick) ^ endptrick;
      if (t >= nvertex) augmentBlossom(t, endpoint[p]);
      j += jstep;
      t = at(childs, j);
      if (t >= nvertex) augmentBlossom(t, endpoint[p ^ 1]);
      mateEp[endpoint[p]] = p ^ 1;
      mateEp[endpoint[p ^ 1]] = p;
    }
    // rotate so that the new base is first
    const k = ((i % L) + L) % L;
    blossomchilds[b] = childs.slice(k).concat(childs.slice(0, k));
    blossomendps[b] = endps.slice(k).concat(endps.slice(0, k));
    blossombase[b] = blossombase[blossomchilds[b][0]];
  }

  function augmentMatching(k) {
    for (const [s0, p0] of [[eu[k], 2 * k + 1], [ev[k], 2 * k]]) {
      let s = s0, p = p0;
      for (;;) {
        const bs = inblossom[s];
        if (bs >= nvertex) augmentBlossom(bs, s);
        mateEp[s] = p;
        if (labelend[bs] === -1) break;
        const t = endpoint[labelend[bs]];
        const bt = inblossom[t];
        s = endpoint[labelend[bt]];
        const j = endpoint[labelend[bt] ^ 1];
        if (bt >= nvertex) augmentBlossom(bt, j);
        mateEp[j] = labelend[bt];
        p = labelend[bt] ^ 1;
      }
    }
  }

  for (let stage = 0; stage < nvertex; stage++) {
    label.fill(0);
    bestedge.fill(-1);
    for (let b = nvertex; b < n2; b++) blossombestedges[b] = null;
    allowedge.fill(false);
    queue = [];
    for (let v = 0; v < nvertex; v++) if (mateEp[v] === -1 && label[inblossom[v]] === 0) assignLabel(v, 1, -1);
    let augmented = false;
    for (;;) {
      while (queue.length && !augmented) {
        const v = queue.pop();
        for (const p of neighbend[v]) {
          const k = p >> 1;
          const w = endpoint[p];
          if (inblossom[v] === inblossom[w]) continue;
          let kslack = 0;
          if (!allowedge[k]) {
            kslack = slack(k);
            if (kslack <= 0) allowedge[k] = true;
          }
          if (allowedge[k]) {
            if (label[inblossom[w]] === 0) assignLabel(w, 2, p ^ 1);
            else if (label[inblossom[w]] === 1) {
              const base = scanBlossom(v, w);
              if (base >= 0) addBlossom(base, k);
              else { augmentMatching(k); augmented = true; break; }
            } else if (label[w] === 0) {
              label[w] = 2;
              labelend[w] = p ^ 1;
            }
          } else if (label[inblossom[w]] === 1) {
            const b = inblossom[v];
            if (bestedge[b] === -1 || kslack < slack(bestedge[b])) bestedge[b] = k;
          } else if (label[w] === 0) {
            if (bestedge[w] === -1 || kslack < slack(bestedge[w])) bestedge[w] = k;
          }
        }
      }
      if (augmented) break;

      // No augmenting path: change the duals
      let deltatype = -1, delta = 0, deltaedge = -1, deltablossom = -1;
      if (!maxCard) { deltatype = 1; delta = Math.min(...dualvar.slice(0, nvertex)); }
      for (let v = 0; v < nvertex; v++) {
        if (label[inblossom[v]] === 0 && bestedge[v] !== -1) {
          const d = slack(bestedge[v]);
          if (deltatype === -1 || d < delta) { delta = d; deltatype = 2; deltaedge = bestedge[v]; }
        }
      }
      for (let b = 0; b < n2; b++) {
        if (blossomparent[b] === -1 && label[b] === 1 && bestedge[b] !== -1) {
          const d = slack(bestedge[b]) / 2;
          if (deltatype === -1 || d < delta) { delta = d; deltatype = 3; deltaedge = bestedge[b]; }
        }
      }
      for (let b = nvertex; b < n2; b++) {
        if (blossombase[b] >= 0 && blossomparent[b] === -1 && label[b] === 2 && (deltatype === -1 || dualvar[b] < delta)) {
          delta = dualvar[b]; deltatype = 4; deltablossom = b;
        }
      }
      if (deltatype === -1) { deltatype = 1; delta = Math.max(0, Math.min(...dualvar.slice(0, nvertex))); }

      for (let v = 0; v < nvertex; v++) {
        const l = label[inblossom[v]];
        if (l === 1) dualvar[v] -= delta; else if (l === 2) dualvar[v] += delta;
      }
      for (let b = nvertex; b < n2; b++) {
        if (blossombase[b] >= 0 && blossomparent[b] === -1) {
          if (label[b] === 1) dualvar[b] += delta; else if (label[b] === 2) dualvar[b] -= delta;
        }
      }

      if (deltatype === 1) break; // optimum reached
      else if (deltatype === 2) {
        allowedge[deltaedge] = true;
        let i = eu[deltaedge], j = ev[deltaedge];
        if (label[inblossom[i]] === 0) { const t = i; i = j; j = t; }
        queue.push(i);
      } else if (deltatype === 3) {
        allowedge[deltaedge] = true;
        queue.push(eu[deltaedge]);
      } else if (deltatype === 4) {
        expandBlossom(deltablossom, false);
      }
    }
    if (!augmented) break;

    // End of stage: expand S-blossoms with zero dual
    for (let b = nvertex; b < n2; b++) {
      if (blossomparent[b] === -1 && blossombase[b] >= 0 && label[b] === 1 && dualvar[b] === 0) expandBlossom(b, true);
    }
  }
  for (let v = 0; v < nvertex; v++) if (mateEp[v] >= 0) mate[v] = endpoint[mateEp[v]];
  return mate;
}
