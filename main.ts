// Tiny PNG Squeezer: re-encodes each 1280x720 RGBA screenshot as the smallest
// lossless PNG it can find, inside one 60-second run over a set of eight.
//
// What it does, per instance:
//   1. Decode the input PNG to RGBA with a small built-in decoder (inflate via
//      node:zlib, then unfilter; colour types 0/2/3/4/6, bit depth 8).
//   2. Work out which lossless forms can hold the pixels exactly: a palette
//      (colour type 3 + tRNS) when there are at most 256 colours, grey (type 0)
//      or grey+alpha (type 4) when R == G == B everywhere, RGB (type 2) with a
//      tRNS key when exactly one colour is ever transparent, else RGBA (type 6).
//   3. For every form, try several per-row filterings: each fixed filter, the
//      minimum-sum heuristic, the fewest-distinct-pairs heuristic, and a
//      brute-force choice that weighs each row's five filters by actually
//      deflating the row against the 32 KiB written before it. Each candidate
//      is weighed by zlib at level 9, plus the chunk overhead of its PLTE/tRNS.
//   4. Write the winner, re-deflated once more at level 9 with a couple of
//      zlib strategies, keeping whichever stream is smallest.
//
// Everything is a fixed amount of work per image: no clock, no randomness, so
// two runs write identical bytes. Only node:fs, node:path and node:zlib are used.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

// ---------------------------------------------------------------- CRC32 ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data) {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ------------------------------------------------------------ PNG writing ----

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function ihdr(width, height, colourType) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8; // bit depth
  data[9] = colourType;
  data[10] = 0; // compression
  data[11] = 0; // filter
  data[12] = 0; // not interlaced
  return chunk('IHDR', data);
}

function pngOf(width, height, colourType, plte, trns, idat) {
  const parts = [ihdr(width, height, colourType)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let size = 8; // the PNG signature
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  let at = 8;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ------------------------------------------------------------ PNG reading ----

function paeth(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upLeft;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// Decode a bit-depth-8, non-interlaced PNG to { width, height, rgba }.
function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50) {
    throw new Error('not a PNG');
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let interlace = 0;
  let plte = null;
  let trns = null;
  const idat = [];
  while (pos + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + pos, 8);
    const len = view.getUint32(0);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.length);
      width = v.getUint32(0);
      height = v.getUint32(4);
      if (data[8] !== 8) throw new Error('only bit depth 8 is supported');
      colourType = data[9];
      interlace = data[12];
      if (interlace !== 0) throw new Error('interlaced PNGs are not supported');
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  const total = idat.reduce((s, d) => s + d.length, 0);
  const compressed = new Uint8Array(total);
  let at = 0;
  for (const d of idat) {
    compressed.set(d, at);
    at += d.length;
  }
  const raw = inflateSync(compressed);
  const bpp = CHANNELS[colourType];
  if (bpp === undefined) throw new Error(`unsupported colour type ${colourType}`);
  const stride = width * bpp;
  const samples = new Uint8Array(height * stride);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const row = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x];
      const a = x >= bpp ? row[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      let recon;
      if (filter === 0) recon = v;
      else if (filter === 1) recon = v + a;
      else if (filter === 2) recon = v + b;
      else if (filter === 3) recon = v + ((a + b) >> 1);
      else if (filter === 4) recon = v + paeth(a, b, c);
      else throw new Error(`unknown filter ${filter}`);
      row[x] = recon & 0xff;
    }
    src += stride;
  }
  // Expand the samples to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      if (trns && samples[s] === trns[1] && samples[s + 1] === trns[3] && samples[s + 2] === trns[5]) {
        rgba[d] = samples[s];
        rgba[d + 1] = samples[s + 1];
        rgba[d + 2] = samples[s + 2];
        rgba[d + 3] = 0;
      } else {
        rgba[d] = samples[s];
        rgba[d + 1] = samples[s + 1];
        rgba[d + 2] = samples[s + 2];
        rgba[d + 3] = 255;
      }
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = trns && g === trns[1] ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else if (colourType === 3) {
    if (!plte) throw new Error('palette PNG without PLTE');
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i];
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}

// --------------------------------------------------------------- analysis ----

// One 32-bit key per pixel, built from the bytes so it is the same on any host.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, k + 1);
      }
    }
  }
  const colours = many
    ? null
    : [...counts.entries()].map(([key, count]) => ({
        r: (key >>> 24) & 0xff,
        g: (key >>> 16) & 0xff,
        b: (key >>> 8) & 0xff,
        a: key & 0xff,
        key,
        count,
      }));
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every non-opaque pixel is exactly that value at alpha 0, and
// no opaque pixel uses the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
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

// --------------------------------------------------------------- palettes ----

function paletteOrder(colours, order) {
  const luminance = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    // Transparent entries first, so the tRNS chunk is short.
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminance(x) - luminance(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns =
    transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(key);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// ---------------------------------------------------------------- filters ----

// Filter one row of `cur` (against `prev`, null on the first row) with filter
// `type` into `out`, which holds exactly one row of samples.
function filterRow(type, cur, prev, bpp, out) {
  const stride = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let x = 0; x < stride; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev ? prev[x] : 0;
    const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
    let pred;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else pred = paeth(left, up, upLeft);
    out[x] = (cur[x] - pred) & 0xff;
  }
}

// Sum of the absolute values of the filtered bytes, read as signed bytes:
// the PNG specification's minimum-sum heuristic for picking a filter.
function signedSum(row) {
  let sum = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    sum += v < 128 ? v : 256 - v;
  }
  return sum;
}

// How many distinct neighbouring byte pairs a filtered row holds.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768; // bytes written before a row that brute force looks back over
const BRUTE_LEVEL = 4; // zlib level brute force weighs a row's trials at

// Filter `samples` (height rows of width * bpp) by `choice` into `raw`:
// a fixed filter 0..4 for every row, or 'minsum', 'pairs' or 'brute' per row.
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  const size = height * (stride + 1);
  if (!raw || raw.length !== size) raw = new Uint8Array(size);
  if (typeof choice === 'number') {
    for (let y = 0; y < height; y++) {
      const cur = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      const at = y * (stride + 1);
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
    }
    return raw;
  }
  // Adaptive choices: compute all five filtered rows once per row, then keep
  // the one each choice's cost function prefers.
  const trials = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trials[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trials[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trials[t].subarray(1), seen, ++stamp);
      else {
        const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
        cost = deflateSync(
          trials[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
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

// --------------------------------------------------------------- screening ----

const ZLIB9 = { level: 9, memLevel: 9 };

// The filter choices each form is screened with.
const FILTERS = {
  paletteCount: [0],
  paletteLuminance: [0, 'minsum', 'brute'],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
};

function chunkBytes(form) {
  return (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
}

// Every form the image can take exactly, with its filter choices.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ ...paletteForm(rgba, colours, 'count'), filters: FILTERS.paletteCount });
    forms.push({ ...paletteForm(rgba, colours, 'luminance'), filters: FILTERS.paletteLuminance });
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let colourType;
  let trns = null;
  if (grey) {
    colourType = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType];
  forms.push({
    colourType,
    bpp,
    samples: samplesOf(rgba, colourType),
    plte: null,
    trns,
    filters: FILTERS.channels,
  });
  return forms;
}

// Screen every form and filter choice by zlib level 9, keep the smallest,
// then re-deflate the winner's filtered data with a couple more zlib
// strategies and keep the smallest stream of those too.
function squeeze(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const overhead = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(
        form.samples,
        width,
        height,
        form.bpp,
        choice,
        spare !== null && spare.length === size ? spare : undefined,
      );
      spare = null;
      const zlib = deflateSync(data, ZLIB9);
      const bytes = zlib.length + overhead;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, data, zlib, bytes };
      } else {
        spare = data;
      }
    }
  }
  // A few more zlib settings on the winning filtered data; each is one
  // extra deflate of data already in hand. Level 9 is usually smallest, but
  // on some images level 6 wins (its shorter match chains pick differently),
  // so both are tried and the smallest stream kept.
  for (const opts of [
    { level: 6, memLevel: 8 },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
    { level: 9, memLevel: 9, strategy: constants.Z_FIXED },
  ]) {
    const zlib = deflateSync(best.data, opts);
    if (zlib.length < best.zlib.length) best.zlib = zlib;
  }
  return pngOf(width, height, best.form.colourType, best.form.plte, best.form.trns, best.zlib);
}

// -------------------------------------------------------------------- main ----

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}
