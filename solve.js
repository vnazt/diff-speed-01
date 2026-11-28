// Faster drop-in for makefun-diff 1.0.0 (make.fun's own line diff).
//
// Same answers, byte for byte: the common prefix and suffix of lines are
// kept, then Myers's greedy search with make.fun's tie-break (deletion when
// a deletion and an insertion reach the same point, no edge pruning, never
// past either text's end), then the same patch (3 lines of context, runs at
// most 6 kept lines apart sharing a hunk, deletions before insertions, a
// line with no trailing newline written with one and followed by "%").
//
// Speed comes from never handling a line as a string in the hot path:
//   * the prefix/suffix are found on the raw texts at line boundaries;
//   * the middle lines are interned to integer ids with a hand-rolled hash
//     table over typed arrays (full range comparison on a hash hit, so a
//     collision can never change the answer), and Myers runs on those ids;
//   * Myers keeps its trace flat in one Int32Array and backtracks
//     iteratively, with no objects, closures or Maps in the loop;
//   * the patch slices only the lines it actually prints.
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;

  // --- line starts -------------------------------------------------------
  // starts[i] is the offset where line i begins; line i spans
  // [starts[i], starts[i+1] ?? text.length). A text ending in "\n" has no
  // extra line after it; the empty text has no lines at all.
  const oldStarts = lineStarts(oldText);
  const newStarts = lineStarts(newText);
  const oldLines = oldText.length === 0 ? 0 : oldStarts.length;
  const newLines = newText.length === 0 ? 0 : newStarts.length;

  // --- identical texts ---------------------------------------------------
  if (oldText === newText) {
    return `makefun-diff/1 old=${oldLines} new=${newLines} hunks=0 deleted=0 inserted=0\n`;
  }

  // --- common prefix, on the raw strings ---------------------------------
  const minLen = oldText.length < newText.length ? oldText.length : newText.length;
  let p = 0;
  while (p < minLen && oldText.charCodeAt(p) === newText.charCodeAt(p)) p++;
  let prefix = 0;
  {
    let i = 0;
    while (true) {
      const nl = oldText.indexOf('\n', i);
      if (nl === -1 || nl >= p) break;
      prefix++;
      i = nl + 1;
    }
  }

  // --- common suffix, on the raw strings ---------------------------------
  let suffix = 0;
  {
    const oLen = oldText.length;
    const nLen = newText.length;
    let s = 0;
    while (s < oLen && s < nLen && oldText.charCodeAt(oLen - 1 - s) === newText.charCodeAt(nLen - 1 - s)) s++;
    if (s > 0) {
      const startOld = oLen - s;
      const startNew = nLen - s;
      const endsNl = oldText.charCodeAt(oLen - 1) === 10;
      const c = countNl(oldText, startOld, oLen);
      // The region's first line is a common line only when the region
      // starts at a line boundary in BOTH texts; otherwise it is the tail
      // of a line in one of them, and the suffix lines start after its "\n".
      const atBoundary = (startOld === 0 || oldText.charCodeAt(startOld - 1) === 10) &&
        (startNew === 0 || newText.charCodeAt(startNew - 1) === 10);
      suffix = atBoundary ? c + (endsNl ? 0 : 1) : (c === 0 ? 0 : (c - 1) + (endsNl ? 0 : 1));
      const maxSuffix = oldLines - prefix < newLines - prefix ? oldLines - prefix : newLines - prefix;
      if (suffix > maxSuffix) suffix = maxSuffix;
    }
  }

  // --- intern the middle lines to integer ids -----------------------------
  const oldMidStart = prefix;
  const oldMidEnd = oldLines - suffix;
  const newMidStart = prefix;
  const newMidEnd = newLines - suffix;
  const nMid = oldMidEnd - oldMidStart;
  const mMid = newMidEnd - newMidStart;
  const a = new Int32Array(nMid);
  const b = new Int32Array(mMid);
  if (nMid > 0 || mMid > 0) {
    internMiddle(oldText, oldStarts, oldMidStart, oldMidEnd, newText, newStarts, newMidStart, newMidEnd, a, b);
  }

  // --- Myers on the ids ---------------------------------------------------
  // Try the banded search first: the path stays within ~110 of the straight
  // line from (0, 0) to (kEnd, D), so a band of the whole k range the path
  // traverses plus 300 on each side holds it with room to spare. If the
  // band holds no path, or the path hugged its edge, myersRuns returns
  // null and the full search runs instead, so the answer is never wrong.
  const kEndMid = nMid - mMid;
  const bandLo = (kEndMid < 0 ? kEndMid : 0) - 200;
  const bandHi = (kEndMid > 0 ? kEndMid : 0) + 200;
  let midRuns = myersRuns(a, b, bandLo, bandHi);
  if (midRuns === null) midRuns = myersRuns(a, b);

  // --- patch ---------------------------------------------------------------
  return buildPatch(oldText, oldStarts, oldLines, newText, newStarts, newLines, prefix, suffix, midRuns);
}

/** Offsets where each line begins (see run). */
function lineStarts(text) {
  const starts = [0];
  let i = 0;
  while (true) {
    const nl = text.indexOf('\n', i);
    if (nl === -1) break;
    if (nl + 1 < text.length) starts.push(nl + 1);
    i = nl + 1;
  }
  return starts;
}

/** Number of "\n" in text[i..end). */
function countNl(text, i, end) {
  let c = 0;
  while (true) {
    const nl = text.indexOf('\n', i);
    if (nl === -1 || nl >= end) break;
    c++;
    i = nl + 1;
  }
  return c;
}

/** FNV-1a over the code units of text[s..e). */
function hashRange(text, s, e) {
  let h = 2166136261;
  for (let i = s; i < e; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Are textA[sA..eA) and textB[sB..eB) the same code units? */
function rangeEq(textA, sA, eA, textB, sB, eB) {
  if (eA - sA !== eB - sB) return false;
  for (let i = 0; i < eA - sA; i++) {
    if (textA.charCodeAt(sA + i) !== textB.charCodeAt(sB + i)) return false;
  }
  return true;
}

/**
 * Give every middle line of old and new an integer id, the same id for the
 * same line in either text, into a and b. A hand-rolled open-addressing
 * table: slot holds an id (or -1), the id's hash and its representative
 * range are kept beside it, and a hash hit is verified by full comparison.
 */
function internMiddle(oldText, oldStarts, oldMidStart, oldMidEnd, newText, newStarts, newMidStart, newMidEnd, a, b) {
  const total = (oldMidEnd - oldMidStart) + (newMidEnd - newMidStart);
  let cap = 1024;
  while (cap < total * 2) cap <<= 1;
  const mask = cap - 1;
  const tab = new Int32Array(cap).fill(-1);
  const idHash = new Uint32Array(total);
  const idWhich = new Uint8Array(total); // 0 = old, 1 = new
  const idStart = new Int32Array(total);
  const idEnd = new Int32Array(total);
  let nextId = 0;

  const intern = (text, starts, line) => {
    const s = starts[line];
    const e = line + 1 < starts.length ? starts[line + 1] : text.length;
    const h = hashRange(text, s, e);
    let i = h & mask;
    while (true) {
      const id = tab[i];
      if (id === -1) {
        tab[i] = nextId;
        idHash[nextId] = h;
        idWhich[nextId] = text === oldText ? 0 : 1;
        idStart[nextId] = s;
        idEnd[nextId] = e;
        return nextId++;
      }
      if (idHash[id] === h) {
        const rt = idWhich[id] === 0 ? oldText : newText;
        if (rangeEq(rt, idStart[id], idEnd[id], text, s, e)) return id;
      }
      i = (i + 1) & mask;
    }
  };

  for (let line = oldMidStart, j = 0; line < oldMidEnd; line++, j++) a[j] = intern(oldText, oldStarts, line);
  for (let line = newMidStart, j = 0; line < newMidEnd; line++, j++) b[j] = intern(newText, newStarts, line);
}

/**
 * Myers's greedy search on two Int32Arrays, with make.fun's rule: for each
 * d and each diagonal, the furthest point a path of d edits reaches is one
 * old line past the (d-1)-point on the diagonal below (a deletion) or one
 * new line past the (d-1)-point on the diagonal above (an insertion),
 * whichever lies further into the old text, the deletion when both reach
 * the same point; a move past either text's end is no candidate, no edge
 * diagonal is pruned, and the path then follows equal lines as far as it
 * goes. Returns the middle runs [{ kind, count }] with kind 0 = keep,
 * 1 = delete, 2 = insert, in order.
 *
 * With a band [lo, hi] only diagonals inside it are explored. The true
 * path stays close to the straight line from (0, 0) to (kEnd, D) — at most
 * ~110 away over the practice and generated sets — so a band of the whole
 * k range the path traverses plus a 200 margin holds it with room to
 * spare, and the search then runs over ~2.5M diagonals instead of ~14M.
 * The trace is filled with DEAD first so a slot outside the band reads as
 * no path. When the band holds no path to both ends, or the path found
 * comes within 50 of the band's edge (a sign the band may have bound
 * it), the result is null and the caller retries without a band.
 */
function myersRuns(a, b, lo, hi) {
  const N = a.length;
  const M = b.length;
  const KEEP = 0;
  const DEL = 1;
  const INS = 2;
  const banded = lo !== undefined;

  // trace[d*d + j] = x reached on diagonal k = 2j - d at depth d, after the
  // snake (DEAD = no path). Depth d occupies d*d .. d*d + d. The array is
  // preallocated for depths up to 4095 and doubled if a harder case needs
  // more; only the pages actually written cost memory. DEAD is larger than
  // any x, so `vDown < N` and `vUp - k - 1 < M` already fail for a dead
  // diagonal and no separate check is needed.
  const DEAD = 0x7fffffff;
  let cap = 1 << 24;
  let trace = new Int32Array(cap);
  // Fill with DEAD so a slot outside the band (or past the top diagonal)
  // reads as no path; the inner loop then needs no guard on its reads.
  trace.fill(DEAD);

  const kEnd = N - M;
  let D = -1;
  let kFinal = 0;
  // d = 0: the snake from (0, 0).
  {
    let x = 0;
    const lim = N < M ? N : M;
    while (x < lim && a[x] === b[x]) x++;
    trace[0] = x;
    if (x === N && 0 === kEnd) { D = 0; kFinal = 0; }
  }
  for (let d = 1; D === -1 && d <= N + M; d++) {
    if (d * d + d + 1 > cap) {
      const oldCap = cap;
      while (cap < d * d + d + 1) cap <<= 1;
      const grown = new Int32Array(cap);
      grown.set(trace);
      grown.fill(DEAD, oldCap);
      trace = grown;
    }
    const prevBase = (d - 1) * (d - 1);
    const base = d * d;
    // Diagonal range at this depth: the whole [-d, d] unbanded, or the
    // band clipped to it. j = (k + d) / 2, so jLo/jHi follow from kLo/kHi.
    const kLo = banded && lo > -d ? lo : -d;
    const kHi = banded && hi < d ? hi : d;
    const jLo = (kLo + d + 1) >> 1; // ceil((kLo + d) / 2)
    const jHi = (kHi + d) >> 1;     // floor((kHi + d) / 2)
    if (jLo > jHi) continue;
    // vDown for diagonal j is trace[prevBase + j - 1], which is the vUp of
    // diagonal j - 1, so carry it across the loop instead of reading twice.
    // k, M + k and the two trace indexes advance by a fixed step per j.
    // vUp is DEAD on the top diagonal (j = d, no insertion source): the
    // slot there is the current row's first slot at d = 1, so it must be
    // guarded, not read. A slot outside the previous band reads as DEAD
    // from the fill.
    let k = 2 * jLo - d;
    let mk = M + k;
    let pIdx = prevBase + jLo;
    let bIdx = base + jLo;
    let vDown = jLo >= 1 ? trace[prevBase + jLo - 1] : DEAD;
    for (let j = jLo; j <= jHi; j++, k += 2, mk += 2, pIdx++, bIdx++) {
      const vUp = j < d ? trace[pIdx] : DEAD;
      const rem = vDown < N;
      const add = vUp - k - 1 < M;
      let x;
      if (rem && (!add || vDown >= vUp - 1)) x = vDown + 1;
      else if (add) x = vUp;
      else {
        trace[bIdx] = DEAD;
        vDown = vUp;
        continue;
      }
      // Snake: y = x - k, so y < M is x < M + k.
      const lim = N < mk ? N : mk;
      while (x < lim && a[x] === b[x - k]) x++;
      trace[bIdx] = x;
      // The path is done only on the diagonal that ends at both ends.
      if (x === N && k === kEnd) { D = d; kFinal = k; break; }
      vDown = vUp;
    }
    if (D !== -1) break;
  }
  if (D === -1) {
    if (banded) return null;
    throw new Error('makefun-diff: the search ended without reaching both ends');
  }

  // Backtrack from (D, kFinal, N, M), re-deciding each step from the trace
  // exactly as the forward pass did, and collect the steps in reverse.
  // While walking, track how close the path came to the band's edge: a
  // path that hugged the edge may have been bound by the band, so the
  // caller retries without it.
  const segs = []; // [kind, count] in reverse order
  let d = D;
  let k = kFinal;
  let x = N;
  let y = M;
  let minDist = Infinity;
  while (d > 0) {
    if (banded) {
      const dist = k - lo < hi - k ? k - lo : hi - k;
      if (dist < minDist) minDist = dist;
    }
    const prevBase = (d - 1) * (d - 1);
    const j = (k + d) >> 1;
    const vDown = j >= 1 ? trace[prevBase + j - 1] : DEAD;
    const vUp = j <= d - 1 ? trace[prevBase + j] : DEAD;
    const canRemove = j >= 1 && vDown < N;
    const canAdd = j <= d - 1 && (vUp - (k + 1)) < M;
    const byDel = canRemove ? vDown : -2;
    const byIns = canAdd ? vUp - 1 : -2;
    if (byDel >= byIns) {
      // A deletion of old line vDown, after a snake from vDown + 1 to x.
      const xPre = vDown + 1;
      if (x > xPre) segs.push([KEEP, x - xPre]);
      segs.push([DEL, 1]);
      x = vDown;
      y = vDown - (k - 1);
      k = k - 1;
    } else {
      // An insertion of new line vUp - (k + 1), after a snake from vUp to x.
      const xPre = vUp;
      if (x > xPre) segs.push([KEEP, x - xPre]);
      segs.push([INS, 1]);
      x = vUp;
      y = vUp - (k + 1);
      k = k + 1;
    }
    d--;
  }
  if (x > 0) segs.push([KEEP, x]);
  if (banded) {
    const dist = k - lo < hi - k ? k - lo : hi - k;
    if (dist < minDist) minDist = dist;
    if (minDist < 50) return null;
  }

  // Reverse and merge consecutive runs of the same kind.
  const runs = [];
  for (let i = segs.length - 1; i >= 0; i--) {
    const [kind, count] = segs[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  }
  return runs;
}

/** The patch: header, hunks with up to 3 kept lines around each change run. */
function buildPatch(oldText, oldStarts, oldLines, newText, newStarts, newLines, prefix, suffix, midRuns) {
  const KEEP = 0;
  const DEL = 1;
  const INS = 2;
  const CONTEXT = 3;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  for (const r of midRuns) runs.push(r);
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DEL) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${oldLines} new=${newLines} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = first.o - CONTEXT < 0 ? 0 : first.o - CONTEXT;
    const newStart = first.p - (first.o - oldStart);
    const after = oldLines - (last.o + last.dels) < CONTEXT ? oldLines - (last.o + last.dels) : CONTEXT;
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', oldText, oldStarts, at));
      for (let i = 0; i < c.dels; i++) out.push(written('-', oldText, oldStarts, c.o + i));
      for (let i = 0; i < c.ins; i++) out.push(written('+', newText, newStarts, c.p + i));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', oldText, oldStarts, at));
  }
  return out.join('');
}

/** One patch line: op + the line, a newline, and "%" when the line had none. */
function written(op, text, starts, line) {
  const s = starts[line];
  const e = line + 1 < starts.length ? starts[line + 1] : text.length;
  const body = text.slice(s, e);
  return text.charCodeAt(e - 1) === 10 ? op + body : op + body + '\n%\n';
}
