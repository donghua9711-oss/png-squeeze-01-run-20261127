// deflate.ts — a zopfli-style optimal-parse deflate compressor (RFC 1951) with a
// zlib (RFC 1950) wrapper, written for this entry. Pure TypeScript, no imports.
//
// Method: split the input into blocks; for each block, take a first lazy parse to
// gather symbol statistics, build length-limited Huffman codes (boundary
// package-merge), then run a shortest-path (dynamic programming) parse priced in
// bits with those codes, refresh the statistics from that parse, and parse once
// more. Emit whichever is smaller: this stream or the caller's fallback.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Per length (3..258): its litlen code index (0..28 into LEN_BASE) — filled once.
const LEN_CODE = new Int16Array(259);
const LEN_EBITS = new Int16Array(259);
for (let c = 0; c < 29; c++) {
  const lo = LEN_BASE[c];
  const hi = c === 28 ? 258 : LEN_BASE[c + 1] - 1;
  for (let l = lo; l <= hi && l <= 258; l++) {
    LEN_CODE[l] = c;
    LEN_EBITS[l] = LEN_EXTRA[c];
  }
}
// Per distance (1..32768): its code index and extra bits.
const DIST_CODE = new Int16Array(32769);
const DIST_EBITS = new Int16Array(32769);
for (let c = 0; c < 30; c++) {
  const lo = DIST_BASE[c];
  const hi = c === 29 ? 32768 : DIST_BASE[c + 1] - 1;
  for (let d = lo; d <= hi; d++) {
    DIST_CODE[d] = c;
    DIST_EBITS[d] = DIST_EXTRA[c];
  }
}

// ---------------------------------------------------------------------------
// Length-limited Huffman code lengths by boundary package-merge (Katajainen):
// freqs -> lengths in [0, maxBits], exact and optimal under the limit.
// ---------------------------------------------------------------------------

function limitedLengths(freqs: ArrayLike<number>, maxBits: number, lengths: Int32Array): void {
  const n = freqs.length;
  lengths.fill(0);
  const leaves: number[] = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) leaves.push(i);
  if (leaves.length === 0) return;
  if (leaves.length === 1) {
    lengths[leaves[0]] = 1;
    return;
  }
  leaves.sort((a, b) => freqs[a] - freqs[b]);
  // Counting form of boundary package-merge: each level packages the previous
  // level's pairs and merges them back with the leaves by weight; the lightest
  // 2k-2 items of the last level, walked back down, give every leaf's length.
  type Item = { w: number; sym: number };
  const leafItems: Item[] = leaves.map((s) => ({ w: freqs[s], sym: s }));
  let current: Item[] = leafItems;
  const levels: Item[][] = [current];
  for (let level = 1; level < maxBits; level++) {
    const packs: Item[] = [];
    for (let i = 0; i + 1 < current.length; i += 2) {
      packs.push({ w: current[i].w + current[i + 1].w, sym: -1 });
    }
    const merged: Item[] = [];
    let a = 0;
    let b = 0;
    while (a < leafItems.length || b < packs.length) {
      if (b >= packs.length || (a < leafItems.length && leafItems[a].w <= packs[b].w)) merged.push(leafItems[a++]);
      else merged.push(packs[b++]);
    }
    current = merged;
    levels.push(current);
  }
  let take = 2 * leaves.length - 2;
  for (let level = maxBits - 1; level >= 0; level--) {
    const items = levels[level];
    let nextTake = 0;
    for (let i = 0; i < take && i < items.length; i++) {
      if (items[i].sym >= 0) lengths[items[i].sym]++;
      else nextTake += 2;
    }
    take = nextTake;
  }
}

// Canonical codes from lengths.
function lengthsToCodes(lengths: ArrayLike<number>, codes: Int32Array): void {
  let maxBits = 0;
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > maxBits) maxBits = lengths[i];
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) {
      // store bit-reversed for LSB-first emission
      let c = nextCode[lengths[i]]++;
      let rev = 0;
      for (let b = 0; b < lengths[i]; b++) {
        rev = (rev << 1) | (c & 1);
        c >>= 1;
      }
      codes[i] = rev;
    } else codes[i] = 0;
  }
}

// ---------------------------------------------------------------------------
// Bit writer (LSB-first, as deflate requires).
// ---------------------------------------------------------------------------

class BitWriter {
  bytes: number[] = [];
  acc = 0;
  nbits = 0;
  writeBits(value: number, count: number): void {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  finish(): Uint8Array {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
    return Uint8Array.from(this.bytes);
  }
}

// ---------------------------------------------------------------------------
// LZ77 matching: 3-byte hash chains.
// ---------------------------------------------------------------------------

const HASH_SIZE = 1 << 15;
const HASH_MASK = HASH_SIZE - 1;

function hash3(data: Uint8Array, i: number): number {
  const v = (data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2];
  return (v * 0x9e3779b1 >>> 8) & HASH_MASK;
}

interface MatchIndex {
  head: Int32Array;
  prev: Int32Array;
}

function buildIndex(data: Uint8Array): MatchIndex {
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(data.length).fill(-1);
  for (let i = 0; i + 2 < data.length; i++) {
    const h = hash3(data, i);
    prev[i] = head[h];
    head[h] = i;
  }
  return { head, prev };
}

function matchLength(data: Uint8Array, a: number, b: number, maxLen: number): number {
  let l = 0;
  while (l < maxLen && data[a + l] === data[b + l]) l++;
  return l;
}

// Find good matches at position i over a bounded chain walk. Returns the
// longest match, and also the longest match within a near window: a slightly
// shorter match at a small distance is often cheaper in bits than the longest
// match far away, and an optimal parse needs both options priced. `seedLen` /
// `seedDist` carry a match already known at this position (submatch reuse):
// the walk only needs to beat it.
function findMatch(data: Uint8Array, idx: MatchIndex, i: number, maxChain: number, seedLen = 0, seedDist = 0): { len: number; dist: number; len2: number; dist2: number } {
  const n = data.length;
  const maxLen = Math.min(258, n - i);
  if (maxLen < 3 || i === 0) return { len: 0, dist: 0, len2: 0, dist2: 0 };
  let bestLen = seedLen;
  let bestDist = seedDist;
  let nearLen = 0;
  let nearDist = 0;
  // prev[i] is the nearest earlier position with the same 3-byte hash; the
  // chain from there walks strictly backwards through earlier occurrences.
  let cand = idx.prev[i];
  let walked = 0;
  while (cand !== -1 && walked < maxChain) {
    walked++;
    const dist = i - cand;
    if (dist > 32768) break;
    // cheap rejects, one per track: a candidate can only improve a track when
    // the byte at that track's current best length also matches
    const passMain = bestLen === 0 || data[cand + bestLen] === data[i + bestLen];
    const passNear = dist <= 1024 && (nearLen === 0 || data[cand + nearLen] === data[i + nearLen]);
    if (passMain || passNear) {
      const l = matchLength(data, cand, i, maxLen);
      if (passMain && l > bestLen) {
        bestLen = l;
        bestDist = dist;
      }
      if (passNear && l > nearLen) {
        nearLen = l;
        nearDist = dist;
      }
      if (bestLen >= maxLen) break;
    }
    cand = idx.prev[cand];
  }
  if (bestLen < 3) return { len: 0, dist: 0, len2: 0, dist2: 0 };
  if (nearLen < 3 || nearDist === bestDist) nearLen = 0;
  return { len: bestLen, dist: bestDist, len2: nearLen, dist2: nearDist };
}

// ---------------------------------------------------------------------------
// One block: statistics parse -> Huffman -> optimal parse (x2) -> emit.
// ---------------------------------------------------------------------------

interface Token {
  lit: number; // >=0 literal byte, -1 for a match
  len: number;
  dist: number;
}

function gatherStats(tokens: Token[], litFreq: Float64Array, distFreq: Float64Array): void {
  litFreq.fill(0);
  distFreq.fill(0);
  for (const t of tokens) {
    if (t.lit >= 0) litFreq[t.lit]++;
    else {
      litFreq[257 + LEN_CODE[t.len]]++;
      distFreq[DIST_CODE[t.dist]]++;
    }
  }
  litFreq[256] = 1; // end-of-block
}

// Matches are computed once per block and shared by every parse round: the
// lazy parse and both optimal parses all read the same cache.
interface MatchCache {
  lens: Int32Array;
  dists: Int32Array;
  lens2: Int32Array;
  dists2: Int32Array;
}

function computeMatches(data: Uint8Array, idx: MatchIndex, maxChain: number): MatchCache {
  const lens = new Int32Array(data.length);
  const dists = new Int32Array(data.length);
  const lens2 = new Int32Array(data.length);
  const dists2 = new Int32Array(data.length);
  // Submatch reuse: a match of length L at distance D found at position i-1
  // guarantees a match of at least L-1 at the same distance at position i;
  // seed each position with it (extended exactly) before walking the chain.
  let seedLen = 0;
  let seedDist = 0;
  for (let i = 0; i + 2 < data.length; i++) {
    if (seedLen >= 4 && seedDist > 0 && i + seedLen - 1 <= data.length) {
      const from = i - seedDist;
      if (from >= 0 && data[from + seedLen - 2] === data[i + seedLen - 2]) {
        let l = seedLen - 1;
        const maxLen = Math.min(258, data.length - i);
        while (l < maxLen && data[from + l] === data[i + l]) l++;
        if (l >= 3) {
          lens[i] = l;
          dists[i] = seedDist;
        }
      }
    }
    const m = findMatch(data, idx, i, maxChain, lens[i], dists[i]);
    if (m.len > lens[i]) {
      lens[i] = m.len;
      dists[i] = m.dist;
    }
    if (m.len2 >= 3) {
      lens2[i] = m.len2;
      dists2[i] = m.dist2;
    }
    seedLen = lens[i];
    seedDist = dists[i];
  }
  return { lens, dists, lens2, dists2 };
}

function parseLazy(data: Uint8Array, matches: MatchCache): Token[] {
  const tokens: Token[] = [];
  const n = data.length;
  let i = 0;
  let pending: { len: number; dist: number } | null = null;
  while (i < n) {
    const m = matches.lens[i] >= 3 ? { len: matches.lens[i], dist: matches.dists[i] } : { len: 0, dist: 0 };
    if (pending !== null) {
      // lazy: take the pending match only if today's is not longer
      if (m.len > pending.len) {
        tokens.push({ lit: data[i - 1], len: 0, dist: 0 });
        pending = m.len >= 3 ? m : null;
        i++;
        continue;
      }
      tokens.push({ lit: -1, len: pending.len, dist: pending.dist });
      i += pending.len - 1;
      pending = null;
      continue;
    }
    if (m.len >= 3) {
      pending = m;
      i++;
      continue;
    }
    tokens.push({ lit: data[i], len: 0, dist: 0 });
    i++;
  }
  if (pending !== null) tokens.push({ lit: -1, len: pending.len, dist: pending.dist });
  return tokens;
}

// Lengths of the match lengths worth pricing at a position: a ladder, plus max.
const LEN_LADDER = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 20, 24, 32, 40, 48, 64, 80, 96, 128, 160, 192, 224, 258];
const IS_LADDER = new Array<boolean>(259).fill(false);
for (const l of LEN_LADDER) IS_LADDER[l] = true;

function parseOptimal(
  data: Uint8Array,
  matches: MatchCache,
  litLen: ArrayLike<number>,
  distLen: ArrayLike<number>,
): Token[] {
  const n = data.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const choiceLen = new Int32Array(n + 1); // match length chosen at i (0 = literal)
  const choiceDist = new Int32Array(n + 1);
  cost[0] = 0;
  // literal bit costs per byte value, and per match length the litlen symbol's
  // bits (length code + its extra bits), both fixed for the whole block
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = litLen[b] > 0 ? litLen[b] : 30;
  const matchBits = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const sym = 257 + LEN_CODE[l];
    matchBits[l] = (litLen[sym] > 0 ? litLen[sym] : 30) + LEN_EBITS[l];
  }
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    // literal step
    const lc = ci + litCost[data[i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      choiceLen[i + 1] = 0;
    }
    if (i + 3 > n) continue;
    // Price both match options at this position (longest, and longest-near).
    for (let opt = 0; opt < 2; opt++) {
      const mLen = opt === 0 ? matches.lens[i] : matches.lens2[i];
      const mDist = opt === 0 ? matches.dists[i] : matches.dists2[i];
      if (mLen < 3) continue;
      const dc = DIST_CODE[mDist];
      const base = ci + (distLen[dc] > 0 ? distLen[dc] : 30) + DIST_EBITS[mDist];
      for (let li = 0; li < LEN_LADDER.length; li++) {
        const l = LEN_LADDER[li];
        if (l > mLen) break;
        const nc = base + matchBits[l];
        if (nc < cost[i + l]) {
          cost[i + l] = nc;
          choiceLen[i + l] = l;
          choiceDist[i + l] = mDist;
        }
      }
      if (!IS_LADDER[mLen]) {
        const nc = base + matchBits[mLen];
        if (nc < cost[i + mLen]) {
          cost[i + mLen] = nc;
          choiceLen[i + mLen] = mLen;
          choiceDist[i + mLen] = mDist;
        }
      }
    }
  }
  // walk back
  const tokens: Token[] = [];
  let i = n;
  while (i > 0) {
    const l = choiceLen[i];
    if (l === 0) {
      tokens.push({ lit: data[i - 1], len: 0, dist: 0 });
      i -= 1;
    } else {
      tokens.push({ lit: -1, len: l, dist: choiceDist[i] });
      i -= l;
    }
  }
  tokens.reverse();
  return tokens;
}

// ---------------------------------------------------------------------------
// Block emission: one dynamic-Huffman deflate block.
// ---------------------------------------------------------------------------

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function ensureComplete(lengths: Int32Array, usedSymbols: number): void {
  // A Huffman tree with a single used symbol is incomplete; decoders reject it.
  // Give the first unused symbol a length of 1 as a dummy (never emitted).
  let used = 0;
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) used++;
  if (used === 1) {
    for (let i = 0; i < lengths.length; i++) {
      if (lengths[i] === 0) {
        lengths[i] = 1;
        break;
      }
    }
  }
  void usedSymbols;
}

function emitBlock(
  w: BitWriter,
  tokens: Token[],
  litLen: Int32Array,
  distLen: Int32Array,
  last: boolean,
): void {
  const litCodes = new Int32Array(288);
  const distCodes = new Int32Array(32);
  lengthsToCodes(litLen, litCodes);
  lengthsToCodes(distLen, distCodes);
  // Trim trailing zero lengths for HLIT / HDIST.
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  // Run-length encode the two length arrays as one sequence.
  const seq: number[] = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  interface RleSym {
    sym: number;
    extra: number;
    extraBits: number;
  }
  const rle: RleSym[] = [];
  const clFreq = new Float64Array(19);
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    let left = run;
    if (v === 0) {
      while (left >= 11) {
        const take = Math.min(left, 138);
        rle.push({ sym: 18, extra: take - 11, extraBits: 7 });
        clFreq[18]++;
        left -= take;
      }
      if (left >= 3) {
        rle.push({ sym: 17, extra: left - 3, extraBits: 3 });
        clFreq[17]++;
        left = 0;
      }
      while (left > 0) {
        rle.push({ sym: 0, extra: 0, extraBits: 0 });
        clFreq[0]++;
        left--;
      }
    } else {
      rle.push({ sym: v, extra: 0, extraBits: 0 });
      clFreq[v]++;
      left--;
      while (left >= 3) {
        const take = Math.min(left, 6);
        rle.push({ sym: 16, extra: take - 3, extraBits: 2 });
        clFreq[16]++;
        left -= take;
      }
      while (left > 0) {
        rle.push({ sym: v, extra: 0, extraBits: 0 });
        clFreq[v]++;
        left--;
      }
    }
    i += run;
  }
  const clLen = new Int32Array(19);
  limitedLengths(clFreq, 7, clLen);
  ensureComplete(clLen, 19);
  const clCodes = new Int32Array(19);
  lengthsToCodes(clLen, clCodes);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  // Header.
  w.writeBits(last ? 1 : 0, 1);
  w.writeBits(2, 2); // dynamic Huffman block
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.writeBits(clLen[CL_ORDER[k]], 3);
  for (const r of rle) {
    w.writeBits(clCodes[r.sym], clLen[r.sym]);
    if (r.extraBits > 0) w.writeBits(r.extra, r.extraBits);
  }
  // Data.
  for (const t of tokens) {
    if (t.lit >= 0) {
      w.writeBits(litCodes[t.lit], litLen[t.lit]);
    } else {
      const sym = 257 + LEN_CODE[t.len];
      w.writeBits(litCodes[sym], litLen[sym]);
      if (LEN_EBITS[t.len] > 0) w.writeBits(t.len - LEN_BASE[LEN_CODE[t.len]], LEN_EBITS[t.len]);
      const dc = DIST_CODE[t.dist];
      w.writeBits(distCodes[dc], distLen[dc]);
      if (DIST_EBITS[t.dist] > 0) w.writeBits(t.dist - DIST_BASE[dc], DIST_EBITS[t.dist]);
    }
  }
  w.writeBits(litCodes[256], litLen[256]);
}

// ---------------------------------------------------------------------------
// Whole-stream driver: blocks, two statistics rounds, zlib wrapper.
// ---------------------------------------------------------------------------

const BLOCK_SIZE = 262144;

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

export interface DeflateOpts {
  maxChain: number;
  blockSize: number;
  rounds: number; // optimal-parse rounds after the lazy statistics parse
}

export function deflateOptimalZlib(data: Uint8Array, opts: DeflateOpts): Uint8Array {
  const w = new BitWriter();
  // zlib header: 32K window, default algorithm flags (0x78 0x9c is fine anywhere).
  w.bytes.push(0x78, 0x9c);
  if (data.length === 0) {
    // one final fixed block holding only the end-of-block symbol is overkill;
    // a final stored block of length 0 is the smallest legal empty stream body.
    w.writeBits(1, 1);
    w.writeBits(0, 2);
    // align to byte for the stored block
    if (w.nbits > 0) {
      w.bytes.push(w.acc & 0xff);
      w.acc = 0;
      w.nbits = 0;
    }
    w.bytes.push(0, 0, 0xff, 0xff);
  } else {
    let start = 0;
    while (start < data.length) {
      const end = Math.min(data.length, start + opts.blockSize);
      const block = data.subarray(start, end);
      const idx = buildIndex(block);
      const matches = computeMatches(block, idx, opts.maxChain);
      const litFreq = new Float64Array(288);
      const distFreq = new Float64Array(32);
      let tokens = parseLazy(block, matches);
      let litLen = new Int32Array(288);
      let distLen = new Int32Array(32);
      for (let round = 0; round < opts.rounds; round++) {
        gatherStats(tokens, litFreq, distFreq);
        litLen = new Int32Array(288);
        distLen = new Int32Array(32);
        limitedLengths(litFreq, 15, litLen);
        limitedLengths(distFreq, 15, distLen);
        if (distFreq.every((f) => f === 0)) distLen[0] = 1;
        if (round === opts.rounds - 1) {
          ensureComplete(litLen, 288);
          ensureComplete(distLen, 32);
        }
        tokens = parseOptimal(block, matches, litLen, distLen);
      }
      emitBlock(w, tokens, litLen, distLen, end === data.length);
      start = end;
    }
  }
  const body = w.finish();
  const out = new Uint8Array(body.length + 4);
  out.set(body, 0);
  const ad = adler32(data);
  out[body.length] = (ad >>> 24) & 0xff;
  out[body.length + 1] = (ad >>> 16) & 0xff;
  out[body.length + 2] = (ad >>> 8) & 0xff;
  out[body.length + 3] = ad & 0xff;
  return out;
}
