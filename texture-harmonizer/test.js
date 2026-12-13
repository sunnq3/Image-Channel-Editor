// Run with: node texture-harmonizer/test.js
'use strict';
const assert = require('assert');
const T = require('./harmonize.js');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok  ' + name); }

function rng(seed) { let a = seed >>> 0; return () => ((a = (Math.imul(a, 1664525) + 1013904223) >>> 0) / 4294967296); }

function makeImage(w, h, fn) {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = fn(x, y), i = (y * w + x) * 4;
    if (Array.isArray(v)) { d[i] = v[0]; d[i + 1] = v[1]; d[i + 2] = v[2]; d[i + 3] = v.length > 3 ? v[3] : 255; }
    else { d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255; }
  }
  return d;
}

function lag1(field, w, h, dx, dy) {
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0;
  for (let y = 0; y < h - dy; y++) for (let x = 0; x < w - dx; x++) {
    const a = field[y * w + x], b = field[(y + dy) * w + x + dx];
    sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; n++;
  }
  const ma = sa / n, mb = sb / n;
  return (sab / n - ma * mb) / Math.sqrt((saa / n - ma * ma) * (sbb / n - mb * mb));
}

// Half noisy, half smooth: the classic "uneven grain" case.
function unevenImage(w, h) {
  const r = rng(7);
  return makeImage(w, h, (x) => 128 + (x < w / 2 ? (r() - 0.5) * 30 : (r() - 0.5) * 2));
}

test('padding replicates borders and scales to 0..1', () => {
  const src = makeImage(3, 2, (x, y) => (y * 3 + x) * 40);
  const p = T.toPaddedFloat(src, 3, 2, 8), pw = 19;
  assert.strictEqual(p.length, 19 * 18 * 4);
  assert.ok(Math.abs(p[0] - 0) < 1e-6);                                  // far corner = pixel (0,0)
  assert.ok(Math.abs(p[(17 * pw + 18) * 4] - 200 / 255) < 1e-6);         // opposite corner = pixel (2,1)
  assert.ok(Math.abs(p[(8 * pw + 9) * 4] - 40 / 255) < 1e-6);            // interior
  for (const v of p) assert.ok(v >= 0 && v <= 1);
});

test('block statistics match a direct computation', () => {
  const r = rng(3), w = 16, h = 8;
  const src = makeImage(w, h, () => r() * 255);
  const p = T.toPaddedFloat(src, w, h, 8), Y = T.lumaOf(p, (w + 16) * (h + 16));
  const bs = T.blockStats(Y, w + 16, w, h, 8, true);
  let s = 0, ss = 0;
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) { const v = src[(y * w + x) * 4] / 255; s += v; ss += v * v; }
  const m = s / 64;
  assert.ok(Math.abs(bs.mean[0] - m) < 1e-5);
  assert.ok(Math.abs(bs.variance[0] - (ss / 64 - m * m)) < 1e-5);
  assert.ok(Math.abs(bs.corrH[0]) < 0.5);                                // white noise: weak correlation
});

test('percentiles interpolate', () => {
  const a = Float32Array.from([0, 1, 2, 3, 4]);
  assert.strictEqual(T.percentileSorted(a, 0.5), 2);
  assert.strictEqual(T.percentileSorted(a, 0.25), 1);
  assert.strictEqual(T.percentileSorted(a, 0.875), 3.5);
});

test('edge mask is ~0 on a sharp edge and 1 in flat areas', () => {
  const w = 64, h = 32, src = makeImage(w, h, (x) => (x < 32 ? 20 : 230));
  const p = T.toPaddedFloat(src, w, h, 8), Y = T.lumaOf(p, (w + 16) * (h + 16));
  const { weight } = T.edgeWeightMask(Y, w + 16, w, h, 8);
  assert.strictEqual(weight[10 * w + 31], 0);
  assert.strictEqual(weight[10 * w + 32], 0);
  assert.strictEqual(weight[10 * w + 5], 1);
  assert.strictEqual(weight[10 * w + 60], 1);
});

test('residual is unit variance with the requested correlation', () => {
  const w = 400, h = 400, f = T.makeResidual(w, h, 0.45, 0.2, 99);
  let s = 0, ss = 0;
  for (const v of f) { s += v; ss += v * v; }
  const mean = s / f.length, variance = ss / f.length - mean * mean;
  assert.ok(Math.abs(mean) < 0.02, 'mean ' + mean);
  assert.ok(Math.abs(variance - 1) < 0.03, 'variance ' + variance);
  assert.ok(Math.abs(lag1(f, w, h, 1, 0) - 0.45) < 0.02, 'H ' + lag1(f, w, h, 1, 0));
  assert.ok(Math.abs(lag1(f, w, h, 0, 1) - 0.2) < 0.02, 'V ' + lag1(f, w, h, 0, 1));
});

test('grain correlation is measured through a shading ramp', () => {
  const w = 320, h = 240, f = T.makeResidual(w, h, 0.4, 0.15, 5);
  const src = Float32Array.from({ length: w * h * 4 }, (_, k) => {
    const i = k >> 2, x = i % w, y = (i / w) | 0;
    return (k & 3) === 3 ? 1 : 0.2 + 0.5 * x / w + 0.1 * y / h + 0.01 * f[i];
  });
  const b = T.analyze(src, w, h).baseline;
  assert.ok(Math.abs(b.corrH - 0.4) < 0.08, 'H ' + b.corrH);
  assert.ok(Math.abs(b.corrV - 0.15) < 0.08, 'V ' + b.corrV);
});

test('flat image gains texture when the baseline cap is off', () => {
  const w = 96, h = 64, src = makeImage(w, h, () => 128);
  const out = T.harmonizeTexture(src, w, h, { strength: 0.02, capToBaseline: false });
  assert.strictEqual(out.stats.avgVarianceBefore, 0);
  assert.ok(out.stats.avgVarianceAfter > 1e-4, 'after ' + out.stats.avgVarianceAfter);
});

test('flat image is left untouched when capped to its own baseline', () => {
  const w = 96, h = 64, src = makeImage(w, h, () => 128);
  const out = T.harmonizeTexture(src, w, h, { strength: 0.03, output: 'uint8' });
  assert.deepStrictEqual(Array.from(out.data), Array.from(src));
});

test('no pixel moves further than the clamp', () => {
  const w = 128, h = 96, src = unevenImage(w, h);
  const f = T.toPaddedFloat(src, w, h, 0);
  for (const strength of [0.005, 0.015, 0.03]) {
    const out = T.harmonizeTexture(src, w, h, { strength, capToBaseline: false });
    let max = 0;
    for (let i = 0; i < f.length; i++) max = Math.max(max, Math.abs(out.data[i] - f[i]));
    assert.ok(max <= 2 * strength + 1e-6, 'max ' + max);
    assert.ok(out.stats.maxAbsDelta <= 2 * strength + 1e-6);
  }
  const tight = T.harmonizeTexture(src, w, h, { strength: 0.03, maxDelta: 0.004, capToBaseline: false });
  assert.ok(tight.stats.maxAbsDelta <= 0.004 + 1e-9);
});

test('smooth half is lifted toward the noisy half, noisy half barely changes', () => {
  const w = 256, h = 128, src = unevenImage(w, h);
  const out = T.harmonizeTexture(src, w, h, { strength: 0.03 });
  const f = T.toPaddedFloat(src, w, h, 0);
  let dl = 0, dr = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4, d = Math.abs(out.data[i] - f[i]);
    if (x < 96) dl += d; else if (x >= 160) dr += d;
  }
  assert.ok(dr > 20 * dl, 'smooth side should receive most of the change: ' + dl + ' vs ' + dr);
  assert.ok(out.stats.avgVarianceAfter > out.stats.avgVarianceBefore);
  assert.ok(out.stats.medianVarianceAfter <= out.stats.p75Variance * 1.5);
});

test('sharp edges are preserved', () => {
  const w = 128, h = 64, r = rng(5);
  const src = makeImage(w, h, (x) => (x < 64 ? 40 : 210) + (r() - 0.5) * 2);
  const out = T.harmonizeTexture(src, w, h, { strength: 0.03, capToBaseline: false, output: 'uint8' });
  for (let y = 0; y < h; y++) for (const x of [63, 64]) {
    const i = (y * w + x) * 4;
    assert.ok(Math.abs(out.data[i] - src[i]) <= 1, 'edge pixel moved at ' + x + ',' + y);
  }
});

test('same seed is reproducible, different seed differs', () => {
  const w = 80, h = 60, src = unevenImage(w, h), o = { strength: 0.02, capToBaseline: false, output: 'uint8' };
  const a = T.harmonizeTexture(src, w, h, o), b = T.harmonizeTexture(src, w, h, o);
  const c = T.harmonizeTexture(src, w, h, Object.assign({ seed: 2 }, o));
  assert.deepStrictEqual(Array.from(a.data), Array.from(b.data));
  assert.notDeepStrictEqual(Array.from(a.data), Array.from(c.data));
});

test('grain is luminance only and alpha is untouched', () => {
  const w = 64, h = 64, r = rng(11);
  const src = makeImage(w, h, (x, y) => [200, 90 + (r() - 0.5) * 2, 40, (x + y) % 256]);
  const out = T.harmonizeTexture(src, w, h, { strength: 0.03, capToBaseline: false });
  for (let i = 0; i < w * h * 4; i += 4) {
    const dR = out.data[i] - src[i] / 255, dG = out.data[i + 1] - src[i + 1] / 255, dB = out.data[i + 2] - src[i + 2] / 255;
    assert.ok(Math.abs(dR - dG) < 1e-6 && Math.abs(dG - dB) < 1e-6);
    assert.ok(Math.abs(out.data[i + 3] - src[i + 3] / 255) < 1e-6);
  }
});

test('odd and tiny sizes never read out of bounds', () => {
  for (const [w, h] of [[1, 1], [1, 9], [7, 3], [13, 7], [17, 33], [8, 8], [9, 16]]) {
    const r = rng(w * 31 + h), src = makeImage(w, h, () => r() * 255);
    const out = T.harmonizeTexture(src, w, h, { strength: 0.03, capToBaseline: false });
    assert.strictEqual(out.data.length, w * h * 4);
    for (const v of out.data) assert.ok(v === v && v >= 0 && v <= 1, 'bad value at ' + w + 'x' + h);
    for (const k of ['avgVarianceBefore', 'avgVarianceAfter', 'corrH', 'corrV']) assert.ok(Number.isFinite(out.stats[k]), k);
  }
});

test('analyze + apply matches the one-shot call and can be reused', () => {
  const w = 100, h = 70, src = unevenImage(w, h), plan = T.analyze(src, w, h);
  for (const strength of [0.01, 0.03, 0.01]) {
    const a = T.apply(plan, { strength, output: 'uint8' });
    const b = T.harmonizeTexture(src, w, h, { strength, output: 'uint8' });
    assert.deepStrictEqual(Array.from(a.data), Array.from(b.data));
    assert.strictEqual(a.stats.avgVarianceAfter, b.stats.avgVarianceAfter);
  }
});

test('Float32 input gives the same result as Uint8 input', () => {
  const w = 48, h = 40, src = unevenImage(w, h), f = Float32Array.from(src, (v) => v / 255);
  const a = T.harmonizeTexture(src, w, h, { output: 'uint8' }), b = T.harmonizeTexture(f, w, h, { output: 'uint8' });
  assert.deepStrictEqual(Array.from(a.data), Array.from(b.data));
});

console.log('\n' + passed + ' tests passed');
