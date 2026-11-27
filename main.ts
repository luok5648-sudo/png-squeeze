// PNG Squeeze — lossless PNG re-encoder for make.fun png-squeeze-01-run-20261127.
//
// What it does, in order, for every 1280x720 RGBA screenshot in the set:
//   1. Decode the stored RGBA input PNG (inflate + unfilter; all 5 filters).
//   2. Reduce the colour type to the cheapest exact representation:
//      - <= 256 distinct RGBA colours -> palette (type 3) + tRNS when any
//        alpha < 255. Palette entries are ordered by a greedy nearest-
//        neighbour walk in RGBA space so neighbouring pixels get neighbouring
//        indices, which makes the filters produce small residuals.
//        (On grey images the walk orders by luminance, which is what makes
//        it beat a frequency ordering by a wide margin.)
//      - grey (R == G == B everywhere) -> type 0 if opaque, type 4 otherwise.
//        A grey image with <= 256 colours is tried BOTH as palette and as
//        grey; the smaller wins.
//      - opaque non-grey -> RGB (type 2); otherwise RGBA (type 6).
//      Fully transparent pixels keep their exact RGB throughout: nothing is
//      ever zeroed, quantised or discarded.
//   3. Filter search: six filter strategies are tried over the whole image —
//      MSAD (smallest sum of |signed residual| per row), all-Paeth, all-Sub,
//      entropy (per-row choice by -log2 frequency under a global table built
//      from a first MSAD pass), all-None (no filtering) and all-Up.
//      Each filtered image is deflated with zlib level 9 under both the
//      default and the filtered strategy, and the smallest result wins.
//      Trying several filters matters: on the practice set all-None wins the
//      flat, rich and flat-alpha images (raw bytes repeat better than
//      residuals there), all-Paeth the rich-alpha one, all-Up and entropy
//      the grey ones. (All-Avg was tried and never won; per-row fewest-
//      nonzero never won either, so both are left out.)
//   4. Emit a minimal PNG: only IHDR, PLTE, tRNS, IDAT, IEND, bit depth 8,
//      no interlacing, one zlib stream.
//
// Everything is deterministic (fixed candidate sets, no clock, no random,
// no network, Node stdlib only), so two runs write identical bytes.
// A full set of 8 takes ~30 s locally against a 60 s wall budget.
//
// Input : $MAKEFUN_INPUT_DIR/<id>/image.png  (default /input)
// Output: $MAKEFUN_OUTPUT_DIR/<id>/image.png (default /output), <= 4 MiB.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const WIDTH = 1280;
const HEIGHT = 720;

// ---- CRC32 (PNG polynomial, table driven) ----
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcBuf = new Uint8Array(4 + data.length);
  crcBuf.set(out.subarray(4, 8 + data.length));
  dv.setUint32(8 + data.length, crc32(crcBuf));
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ---- PNG decode (input is stored RGBA, but unfilter all types) ----
function decodePng(bytes: Uint8Array): Uint8Array {
  if (
    bytes.length < 8 ||
    bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d || bytes[5] !== 0x0a || bytes[6] !== 0x1a || bytes[7] !== 0x0a
  ) {
    throw new Error('not a PNG');
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat: Uint8Array[] = [];
  while (pos + 8 <= bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + pos, 4).getUint32(0);
    const type = String.fromCharCode(
      bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7],
    );
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colorType = data[9];
      if (data[8] !== 8 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) {
        throw new Error('unsupported IHDR');
      }
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (width !== WIDTH || height !== HEIGHT || colorType !== 6) {
    throw new Error(`unexpected input: ${width}x${height} type ${colorType}`);
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = WIDTH * 4;
  const expected = HEIGHT * (1 + stride);
  if (raw.length !== expected) throw new Error(`bad inflate length ${raw.length}`);
  const rgba = new Uint8Array(HEIGHT * stride);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < HEIGHT; y++) {
    const filter = raw[y * (1 + stride)];
    const row = raw.subarray(y * (1 + stride) + 1, (y + 1) * (1 + stride));
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= 4 ? out[i - 4] : 0;
      const b = prev[i];
      const c = i >= 4 ? prev[i - 4] : 0;
      let v = row[i];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 0xff;
      else if (filter !== 0) throw new Error(`bad filter ${filter}`);
      out[i] = v;
    }
    prev = out.slice();
  }
  return rgba;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// ---- Analysis ----
interface Analysis {
  distinct: number; // capped at 257
  opaque: boolean;
  grey: boolean;
  palette: number[]; // packed RGBA ints, nearest-neighbour ordered
  indexOf: Map<number, number>;
}

function analyze(rgba: Uint8Array): Analysis {
  const counts = new Map<number, number>();
  let opaque = true;
  let grey = true;
  const n = WIDTH * HEIGHT;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    if (counts.size <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const distinct = counts.size;
  const palette: number[] = [];
  const indexOf = new Map<number, number>();
  if (distinct <= 256) {
    // Greedy nearest-neighbour ordering in RGBA space, starting from the
    // most frequent colour, so index deltas between neighbours stay small.
    const entries = [...counts.entries()];
    entries.sort((x, y) => y[1] - x[1]);
    const used = new Uint8Array(entries.length);
    let cur = 0;
    used[0] = 1;
    palette.push(entries[0][0]);
    const dist = (x: number, y: number): number => {
      const dx = ((x >>> 24) & 0xff) - ((y >>> 24) & 0xff);
      const dy = ((x >>> 16) & 0xff) - ((y >>> 16) & 0xff);
      const dz = ((x >>> 8) & 0xff) - ((y >>> 8) & 0xff);
      const dw = (x & 0xff) - (y & 0xff);
      return dx * dx + dy * dy + dz * dz + dw * dw * 2;
    };
    for (let placed = 1; placed < entries.length; placed++) {
      let best = -1;
      let bestD = Infinity;
      for (let j = 0; j < entries.length; j++) {
        if (used[j]) continue;
        const d = dist(entries[cur][0], entries[j][0]);
        if (d < bestD) {
          bestD = d;
          best = j;
        }
      }
      used[best] = 1;
      palette.push(entries[best][0]);
      cur = best;
    }
    for (let i = 0; i < palette.length; i++) indexOf.set(palette[i], i);
  }
  return { distinct, opaque, grey, palette, indexOf };
}

// ---- Colour-type encodings ----
interface Encoding {
  colorType: number;
  bpp: number;
  channels: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

function buildEncoding(rgba: Uint8Array, a: Analysis, kind: string): Encoding {
  const n = WIDTH * HEIGHT;
  if (kind === 'palette') {
    const channels = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const key =
        (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
      channels[i] = a.indexOf.get(key)!;
    }
    const plte = new Uint8Array(a.palette.length * 3);
    for (let i = 0; i < a.palette.length; i++) {
      plte[i * 3] = (a.palette[i] >>> 24) & 0xff;
      plte[i * 3 + 1] = (a.palette[i] >>> 16) & 0xff;
      plte[i * 3 + 2] = (a.palette[i] >>> 8) & 0xff;
    }
    let trns: Uint8Array | null = null;
    if (!a.opaque) {
      let last = -1;
      for (let i = 0; i < a.palette.length; i++) {
        if ((a.palette[i] & 0xff) !== 255) last = i;
      }
      trns = new Uint8Array(last + 1);
      for (let i = 0; i <= last; i++) trns[i] = a.palette[i] & 0xff;
    }
    return { colorType: 3, bpp: 1, channels, plte, trns };
  }
  if (kind === 'grey') {
    const channels = new Uint8Array(n);
    for (let i = 0; i < n; i++) channels[i] = rgba[i * 4];
    return { colorType: 0, bpp: 1, channels, plte: null, trns: null };
  }
  if (kind === 'greyAlpha') {
    const channels = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) {
      channels[i * 2] = rgba[i * 4];
      channels[i * 2 + 1] = rgba[i * 4 + 3];
    }
    return { colorType: 4, bpp: 2, channels, plte: null, trns: null };
  }
  if (kind === 'rgb') {
    const channels = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      channels[i * 3] = rgba[i * 4];
      channels[i * 3 + 1] = rgba[i * 4 + 1];
      channels[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return { colorType: 2, bpp: 3, channels, plte: null, trns: null };
  }
  return { colorType: 6, bpp: 4, channels: rgba, plte: null, trns: null };
}

function candidateKinds(a: Analysis): string[] {
  if (a.distinct <= 256) {
    // Grey images are tried both ways; the smaller wins.
    return a.grey && a.opaque ? ['palette', 'grey'] : ['palette'];
  }
  if (a.grey) return a.opaque ? ['grey'] : ['greyAlpha'];
  return a.opaque ? ['rgb'] : ['rgba'];
}

// ---- Filtering ----
function filterOne(
  row: Uint8Array, prev: Uint8Array, bpp: number, f: number, out: Uint8Array,
): void {
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    let pred = 0;
    if (f === 1) pred = a;
    else if (f === 2) pred = b;
    else if (f === 3) pred = (a + b) >> 1;
    else if (f === 4) pred = paeth(a, b, c);
    out[i] = (row[i] - pred) & 0xff;
  }
}

type FilterMode = 'msad' | 'paeth' | 'sub' | 'entropy' | 'none' | 'up';

function filterImage(ch: Uint8Array, bpp: number, mode: FilterMode): Uint8Array {
  const rowBytes = WIDTH * bpp;
  const filtered = new Uint8Array(HEIGHT * (1 + rowBytes));
  const cand = new Uint8Array(rowBytes);
  let prev = new Uint8Array(rowBytes);
  // Entropy mode needs a global byte-frequency table first (MSAD pass).
  let freq: Float64Array | null = null;
  if (mode === 'entropy') {
    freq = new Float64Array(256);
    let p2 = new Uint8Array(rowBytes);
    for (let y = 0; y < HEIGHT; y++) {
      const row = ch.subarray(y * rowBytes, (y + 1) * rowBytes);
      let bestCost = Infinity;
      const best = new Uint8Array(rowBytes);
      for (let f = 0; f <= 4; f++) {
        filterOne(row, p2, bpp, f, cand);
        let cost = 0;
        for (let i = 0; i < rowBytes; i++) {
          const v = cand[i];
          cost += v < 128 ? v : 256 - v;
        }
        if (cost < bestCost) {
          bestCost = cost;
          best.set(cand);
        }
      }
      for (let i = 0; i < rowBytes; i++) freq[best[i]]++;
      p2 = row;
    }
    for (let i = 0; i < 256; i++) freq[i] = (freq[i] + 1) / (HEIGHT * rowBytes + 256);
  }
  for (let y = 0; y < HEIGHT; y++) {
    const row = ch.subarray(y * rowBytes, (y + 1) * rowBytes);
    let f = 0;
    if (mode === 'paeth') f = 4;
    else if (mode === 'sub') f = 1;
    else if (mode === 'none') f = 0;
    else if (mode === 'up') f = 2;
    else {
      let bestF = 0;
      let bestCost = Infinity;
      for (let cf = 0; cf <= 4; cf++) {
        filterOne(row, prev, bpp, cf, cand);
        let cost = 0;
        if (mode === 'entropy') {
          const fr = freq!;
          for (let i = 0; i < rowBytes; i++) cost -= Math.log2(fr[cand[i]]);
        } else {
          for (let i = 0; i < rowBytes; i++) {
            const v = cand[i];
            cost += v < 128 ? v : 256 - v;
          }
        }
        if (cost < bestCost) {
          bestCost = cost;
          bestF = cf;
        }
      }
      f = bestF;
    }
    const dst = filtered.subarray(y * (1 + rowBytes), (y + 1) * (1 + rowBytes));
    dst[0] = f;
    filterOne(row, prev, bpp, f, cand);
    dst.set(cand, 1);
    prev = row;
  }
  return filtered;
}

// ---- PNG assembly ----
function assemble(enc: Encoding, idat: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, WIDTH);
  dv.setUint32(4, HEIGHT);
  ihdr[8] = 8;
  ihdr[9] = enc.colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts: Uint8Array[] = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
  ];
  if (enc.plte) parts.push(chunk('PLTE', enc.plte));
  if (enc.trns) parts.push(chunk('tRNS', enc.trns));
  parts.push(chunk('IDAT', new Uint8Array(idat)));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return concat(parts);
}

// ---- Encode one image: try every encoding x filter mode x zlib strategy ----
const FILTER_MODES: FilterMode[] = ['msad', 'paeth', 'sub', 'entropy', 'none', 'up'];
const ZLIB_STRATEGIES = [0, 1]; // Z_DEFAULT_STRATEGY, Z_FILTERED

function encodePng(rgba: Uint8Array): Uint8Array {
  const a = analyze(rgba);
  let best: Uint8Array | null = null;
  for (const kind of candidateKinds(a)) {
    const enc = buildEncoding(rgba, a, kind);
    for (const mode of FILTER_MODES) {
      const filtered = filterImage(enc.channels, enc.bpp, mode);
      for (const strategy of ZLIB_STRATEGIES) {
        const idat = deflateSync(filtered, { level: 9, strategy });
        const png = assemble(enc, idat);
        if (best === null || png.length < best.length) best = png;
      }
    }
  }
  return best!;
}

// ---- Main: one run over the whole set ----
for (const id of readdirSync(INPUT_DIR).sort()) {
  const rgba = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), encodePng(rgba));
}
