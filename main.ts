// png-squeeze-01 entry: re-encode each 1280x720 RGBA screenshot as the smallest lossless PNG.
//
// Pipeline per image (all work-budgeted, no clock reads, fully deterministic):
//   1. decode the stored input PNG to raw RGBA;
//   2. analyse: opacity, greyness, colour count, single transparent key colour;
//   3. build every lossless form (palette by count / by luminance, grey, grey+alpha,
//      RGB, RGBA, tRNS-keyed forms) and screen each form x filter choice by deflating
//      at zlib level 6, exactly the contest's screening idea but with brute-force
//      per-row filter trials included;
//   4. write the winner re-deflated at level 9 (plus a Z_FILTERED variant), keeping
//      whichever stream is smallest.
// Only Node built-ins; erasable TypeScript syntax only (Node strips types natively).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';
import { deflateOptimalZlib } from './deflate.ts';

// ---------------------------------------------------------------------------
// PNG primitives: CRC-32, chunk writer, IHDR.
// ---------------------------------------------------------------------------

const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length + 12);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function ihdr(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d; // compression, filter, interlace all 0
}

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function pngOf(parts: Uint8Array[]): Uint8Array {
  let total = PNG_SIG.length;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  out.set(PNG_SIG, 0);
  let at = PNG_SIG.length;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Decoder: chunks -> inflate -> unfilter. Inputs are stored type-6 PNGs, but
// the unfilter handles every filter type and colour type 6/2/0/4/3 inputs.
// ---------------------------------------------------------------------------

interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function decodePng(bytes: Uint8Array): DecodedImage {
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  let at = 8;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (at < bytes.length) {
    const len = dv.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = dv.getUint32(at + 8);
      height = dv.getUint32(at + 12);
      colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') {
      idat.push(data);
      idatLen += len;
    } else if (type === 'IEND') break;
    at += len + 12;
  }
  const zdata = new Uint8Array(idatLen);
  let zp = 0;
  for (const part of idat) {
    zdata.set(part, zp);
    zp += part.length;
  }
  const channels = colourType === 6 ? 4 : colourType === 2 ? 3 : colourType === 4 ? 2 : 1;
  const bpp = channels; // bit depth 8
  const stride = width * channels;
  const raw = inflateSync(zdata);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x];
      const a = x >= bpp ? samples[dst + x - bpp] : 0;
      const b = y > 0 ? samples[up + x] : 0;
      const c = y > 0 && x >= bpp ? samples[up + x - bpp] : 0;
      let out: number;
      if (f === 0) out = v;
      else if (f === 1) out = v + a;
      else if (f === 2) out = v + b;
      else if (f === 3) out = v + ((a + b) >> 1);
      else out = v + paeth(a, b, c);
      samples[dst + x] = out & 0xff;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, s = 0, d = 0; i < width * height; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[i];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < width * height; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else if (colourType === 3 && palette !== null) {
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const p = samples[i] * 3;
      rgba[d] = palette[p];
      rgba[d + 1] = palette[p + 1];
      rgba[d + 2] = palette[p + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Analysis: what lossless forms can hold this image?
// ---------------------------------------------------------------------------

interface ColourInfo {
  word: number;
  r: number;
  g: number;
  b: number;
  a: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: ColourInfo[] | null; // null when more than 256 distinct colours
  key: number; // single transparent key value (grey level or 0xRRGGBB), -1 when none
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const w = words[i];
      const prev = counts.get(w);
      if (prev === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(w, 1);
      } else counts.set(w, prev + 1);
    }
  }
  let colours: ColourInfo[] | null = null;
  if (!many) {
    colours = [];
    for (const [word, count] of counts) {
      const b = new Uint8Array(Uint32Array.of(word).buffer);
      colours.push({ word, r: b[0], g: b[1], b: b[2], a: b[3], count });
    }
  }
  // A tRNS key exists when every non-opaque pixel shares one exact value at
  // alpha 0 and no opaque pixel uses that value.
  let key = -1;
  if (!opaque) {
    let candidate = -1;
    let ok = true;
    for (let d = 0; d < rgba.length; d += 4) {
      const a = rgba[d + 3];
      if (a === 255) continue;
      if (a !== 0) {
        ok = false;
        break;
      }
      const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (candidate === -1) candidate = v;
      else if (candidate !== v) {
        ok = false;
        break;
      }
    }
    if (ok && candidate !== -1) {
      let clash = false;
      for (let d = 0; d < rgba.length; d += 4) {
        if (rgba[d + 3] !== 255) continue;
        const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
        if (v === candidate) {
          clash = true;
          break;
        }
      }
      if (!clash) key = candidate;
    }
  }
  return { opaque, grey, colours, key };
}

// ---------------------------------------------------------------------------
// Forms: the lossless encodings worth screening for one image.
// ---------------------------------------------------------------------------

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filterChoices: (number | string)[];
}

function samplesOf(rgba: Uint8Array, colourType: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (colourType === 0) out[s] = rgba[d];
    else if (colourType === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteForm(rgba: Uint8Array, colours: ColourInfo[], order: 'count' | 'luminance'): Form {
  const lum = (c: ColourInfo) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty; // transparent entries first, so tRNS stays a short prefix
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.word, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(words[i]) as number;
  return {
    colourType: 3,
    bpp: 1,
    samples: indices,
    plte,
    trns,
    filterChoices: order === 'count' ? [0] : [0, 'minsum', 'brute'],
  };
}

function formsOf(rgba: Uint8Array, a: Analysis): Form[] {
  const forms: Form[] = [];
  if (a.colours !== null) {
    forms.push(paletteForm(rgba, a.colours, 'count'));
    forms.push(paletteForm(rgba, a.colours, 'luminance'));
    if (!a.grey) return forms; // a palette already holds a non-grey image in a byte a pixel
  }
  let colourType: number;
  let trns: Uint8Array | null = null;
  if (a.grey) {
    colourType = a.opaque || a.key !== -1 ? 0 : 4;
    if (a.key !== -1) trns = Uint8Array.of(0, a.key);
  } else {
    colourType = a.opaque || a.key !== -1 ? 2 : 6;
    if (a.key !== -1) trns = Uint8Array.of(0, a.key >>> 16, 0, (a.key >>> 8) & 0xff, 0, a.key & 0xff);
  }
  const bpp = colourType === 0 ? 1 : colourType === 4 ? 2 : colourType === 2 ? 3 : 4;
  forms.push({
    colourType,
    bpp,
    samples: samplesOf(rgba, colourType),
    plte: null,
    trns,
    // Filter diversity is kept on purpose: a uniform fixed-filter stream can
    // beat per-row brute data once a strong deflater exploits its regularity
    // (seen on the alpha screenshots), so every choice is screened.
    filterChoices: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------------------
// Row filters and the filtered-stream builders (fixed, heuristic, brute).
// ---------------------------------------------------------------------------

function filterRowInto(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const stride = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let x = 0; x < stride; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev !== null ? prev[x] : 0;
    const c = prev !== null && x >= bpp ? prev[x - bpp] : 0;
    let v: number;
    if (type === 1) v = cur[x] - a;
    else if (type === 2) v = cur[x] - b;
    else if (type === 3) v = cur[x] - ((a + b) >> 1);
    else v = cur[x] - paeth(a, b, c);
    out[x] = v & 0xff;
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const b = row[i];
    s += b < 128 ? b : 256 - b;
  }
  return s;
}

const BRUTE_CONTEXT = 32768;

function filteredData(samples: Uint8Array, width: number, height: number, bpp: number, choice: number | string): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride + 1));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRowInto(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      trials[t][0] = t;
      filterRowInto(t, cur, prev, bpp, trials[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') {
        cost = signedSum(trials[t].subarray(1));
      } else if (choice === 'pairs') {
        stamp++;
        let pairs = 0;
        const row = trials[t];
        for (let i = 2; i < row.length; i++) {
          const p = (row[i - 1] << 8) | row[i];
          if (seen[p] !== stamp) {
            seen[p] = stamp;
            pairs++;
          }
        }
        cost = pairs;
      } else {
        // brute: weigh the trial row by deflating it after the stream written so far
        const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
        cost = before.length === 0
          ? deflateSync(trials[t], { level: 4, memLevel: 9 }).length
          : deflateSync(trials[t], { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trials[type], at);
  }
  return raw;
}

// The same builder, but keeping each chosen row: banded mixes (below) need
// the rows of several strategies side by side. The assembled stream is built
// identically, so the concatenation of the returned rows equals filteredData.
function filteredRows(samples: Uint8Array, width: number, height: number, bpp: number, choice: number | string): Uint8Array[] {
  const stride = width * bpp;
  const rows: Uint8Array[] = [];
  const assembled = new Uint8Array(height * (stride + 1));
  const trials: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride + 1));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let type: number;
    if (typeof choice === 'number') {
      type = choice;
      trials[type][0] = type;
      filterRowInto(type, cur, prev, bpp, trials[type].subarray(1));
    } else {
      type = 0;
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        trials[t][0] = t;
        filterRowInto(t, cur, prev, bpp, trials[t].subarray(1));
        let cost: number;
        if (choice === 'minsum') {
          cost = signedSum(trials[t].subarray(1));
        } else if (choice === 'pairs') {
          stamp++;
          let pairs = 0;
          const row = trials[t];
          for (let i = 2; i < row.length; i++) {
            const p = (row[i - 1] << 8) | row[i];
            if (seen[p] !== stamp) {
              seen[p] = stamp;
              pairs++;
            }
          }
          cost = pairs;
        } else {
          const before = assembled.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
          cost = before.length === 0
            ? deflateSync(trials[t], { level: 4, memLevel: 9 }).length
            : deflateSync(trials[t], { level: 4, memLevel: 9, dictionary: before }).length;
        }
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
    }
    assembled.set(trials[type], at);
    rows.push(Uint8Array.from(trials[type]));
  }
  return rows;
}

function concatRows(rows: Uint8Array[], y0: number, y1: number): Uint8Array {
  const rowLen = rows[0].length;
  const out = new Uint8Array((y1 - y0) * rowLen);
  for (let y = y0; y < y1; y++) out.set(rows[y], (y - y0) * rowLen);
  return out;
}

// Banded mix: no single filter strategy wins an entire screenshot — flat
// panels, gradients and photo patches each favour a different one. Split the
// rows into horizontal bands and, per band, keep the rows of whichever of the
// form's best strategies deflates smallest there (trialled against the tail
// of the stream assembled so far, like the brute row trials).
const BAND_ROWS = 90;

function bandedData(rowsPerChoice: Uint8Array[][], height: number): Uint8Array {
  const assembled: Uint8Array[] = [];
  let tail: Uint8Array = new Uint8Array(0);
  for (let y0 = 0; y0 < height; y0 += BAND_ROWS) {
    const y1 = Math.min(height, y0 + BAND_ROWS);
    let bestRows: Uint8Array[] | null = null;
    let bestLen = Infinity;
    for (const rows of rowsPerChoice) {
      const band = concatRows(rows, y0, y1);
      const len = tail.length === 0
        ? deflateSync(band, SCREEN_OPTS).length
        : deflateSync(band, { ...SCREEN_OPTS, dictionary: tail }).length;
      if (len < bestLen) {
        bestLen = len;
        bestRows = rows;
      }
    }
    const chosen = bestRows as Uint8Array[];
    for (let y = y0; y < y1; y++) assembled.push(chosen[y]);
    const bandBytes = concatRows(chosen, y0, y1);
    const joined = new Uint8Array(tail.length + bandBytes.length);
    joined.set(tail, 0);
    joined.set(bandBytes, tail.length);
    tail = joined.subarray(Math.max(0, joined.length - BRUTE_CONTEXT));
  }
  return concatRows(assembled, 0, height);
}

// ---------------------------------------------------------------------------
// Screening and writing: pick the smallest complete PNG for one image.
// ---------------------------------------------------------------------------

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function chunkOverhead(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function squeeze(image: DecodedImage): Uint8Array {
  const { width, height, rgba } = image;
  const analysis = analyse(rgba);
  let bestForm: Form | null = null;
  let bestData: Uint8Array | null = null;
  let bestBytes = Infinity;
  for (const form of formsOf(rgba, analysis)) {
    const overhead = chunkOverhead(form);
    const multi = form.filterChoices.length > 1;
    const screened: { bytes: number; rows: Uint8Array[] }[] = [];
    for (const choice of form.filterChoices) {
      let data: Uint8Array;
      let rows: Uint8Array[] | null = null;
      if (multi) {
        rows = filteredRows(form.samples, width, height, form.bpp, choice);
        data = concatRows(rows, 0, height);
      } else {
        data = filteredData(form.samples, width, height, form.bpp, choice);
      }
      const stream = deflateSync(data, SCREEN_OPTS);
      const bytes = stream.length + overhead;
      if (rows !== null) screened.push({ bytes, rows });
      if (bytes < bestBytes) {
        bestBytes = bytes;
        bestForm = form;
        bestData = data;
      }
    }
    if (multi) {
      // Extra candidate: a banded mix of this form's four best strategies.
      screened.sort((x, y) => x.bytes - y.bytes);
      const banded = bandedData(
        screened.slice(0, 4).map((s) => s.rows),
        height,
      );
      const bytes = deflateSync(banded, SCREEN_OPTS).length + overhead;
      if (bytes < bestBytes) {
        bestBytes = bytes;
        bestForm = form;
        bestData = banded;
      }
    }
  }
  // Re-deflate the winning filtered data two ways and keep the smallest
  // stream: zlib at level 9, and this entry's own optimal-parse deflater
  // (deep hash chains, wide blocks, two parse rounds).
  const form = bestForm as Form;
  const data = bestData as Uint8Array;
  let stream: Uint8Array = deflateSync(data, { level: 9, memLevel: 9 });
  const strong = deflateOptimalZlib(data, { maxChain: 128, blockSize: 524288, rounds: 2 });
  if (strong.length < stream.length) stream = strong;
  const parts: Uint8Array[] = [chunk('IHDR', ihdr(width, height, form.colourType))];
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', stream));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return pngOf(parts);
}

// ---------------------------------------------------------------------------
// Main: every instance under the input dir, answered under the output dir.
// ---------------------------------------------------------------------------

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const bytes = new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png')));
  const image = decodePng(bytes);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), squeeze(image));
}
