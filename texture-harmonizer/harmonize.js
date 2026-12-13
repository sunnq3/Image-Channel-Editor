/*
 * Texture Harmonizer - pixel math.
 *
 * Pure functions only: no DOM, no canvas, no globals. Runs unchanged in a
 * browser page, a Web Worker (importScripts) and Node (require).
 *
 *   harmonizeTexture(src, width, height, options) -> { data, width, height, stats }
 *
 * or, to re-run cheaply while a strength slider moves:
 *
 *   const plan = analyze(src, width, height, options);   // strength independent
 *   const out  = apply(plan, { strength: 0.015 });       // fast
 *
 * `src` is RGBA, either Uint8 (0..255) or Float32 (0..1), row-major, unpadded.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TextureHarmonizer = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var BLOCK = 8;            // patch size
  var PAD = 8;              // clamped border, so an 8x8 window plus one neighbor never leaves the buffer
  var STRENGTH_MIN = 0.005;
  var STRENGTH_MAX = 0.03;
  var MAX_REF_CORR = 0.6;   // a 3-tap kernel can reach at most ~0.707 lag-1 correlation
  var EPS = 1e-12;

  var DEFAULTS = {
    strength: 0.015,        // residual sigma, in 0..1 units, where the gain is 1
    maxDelta: null,         // per-pixel clamp; null -> 2 * strength
    capToBaseline: true,    // never lift a patch above the image's own median variance
    seed: 1337,             // same seed + same input -> identical output
    output: 'float32'       // 'float32' (0..1) or 'uint8' (0..255)
  };

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

  /* ---- 1. Buffer & padding ------------------------------------------------ */

  /** RGBA (Uint8 0..255 or Float32 0..1) -> Float32 RGBA 0..1 with replicated borders. */
  function toPaddedFloat(src, width, height, pad) {
    var pw = width + 2 * pad, ph = height + 2 * pad;
    var out = new Float32Array(pw * ph * 4);
    var scale = (src instanceof Float32Array || src instanceof Float64Array) ? 1 : 1 / 255;
    for (var py = 0; py < ph; py++) {
      var sy = clamp(py - pad, 0, height - 1);
      for (var px = 0; px < pw; px++) {
        var sx = clamp(px - pad, 0, width - 1);
        var si = (sy * width + sx) * 4, di = (py * pw + px) * 4;
        out[di] = src[si] * scale;
        out[di + 1] = src[si + 1] * scale;
        out[di + 2] = src[si + 2] * scale;
        out[di + 3] = src[si + 3] * scale;
      }
    }
    return out;
  }

  /** Rec. 709 luminance of a padded RGBA buffer. */
  function lumaOf(rgba, count) {
    var y = new Float32Array(count);
    for (var i = 0, j = 0; i < count; i++, j += 4) {
      y[i] = 0.2126 * rgba[j] + 0.7152 * rgba[j + 1] + 0.0722 * rgba[j + 2];
    }
    return y;
  }

  /* ---- 2. Patch statistics ------------------------------------------------ */

  /**
   * Per 8x8 block: mean, variance and lag-1 horizontal/vertical neighbor
   * correlation of luminance (measured after removing the block's best-fit
   * plane). `withCorr = false` skips the correlations. Correlation is NaN
   * where a block is too flat for it to mean anything.
   */
  function blockStats(Y, pw, width, height, pad, withCorr) {
    var nbx = Math.ceil(width / BLOCK), nby = Math.ceil(height / BLOCK), n = nbx * nby;
    var mean = new Float32Array(n), variance = new Float32Array(n);
    var corrH = withCorr ? new Float32Array(n) : null;
    var corrV = withCorr ? new Float32Array(n) : null;
    var N = BLOCK * BLOCK, c = (BLOCK - 1) / 2, buf = new Float64Array(N);
    var sxx = 0;                                   // sum of (x - c)^2 over the block
    for (var k = 0; k < BLOCK; k++) sxx += (k - c) * (k - c) * BLOCK;
    for (var by = 0; by < nby; by++) {
      for (var bx = 0; bx < nbx; bx++) {
        var x0 = pad + bx * BLOCK, y0 = pad + by * BLOCK;
        var s = 0, ss = 0, mx = 0, my = 0, x, y, i = 0;
        for (y = 0; y < BLOCK; y++) {
          var row = (y0 + y) * pw + x0;
          for (x = 0; x < BLOCK; x++, i++) {
            var a = Y[row + x];
            buf[i] = a; s += a; ss += a * a;
            mx += a * (x - c); my += a * (y - c);
          }
        }
        var b = by * nbx + bx, m = s / N, v = ss / N - m * m;
        if (v < 0) v = 0;
        mean[b] = m; variance[b] = v;
        if (withCorr) {
          // Remove the best-fit plane first, so a smooth shading ramp inside the
          // block does not masquerade as correlated grain.
          var gx = mx / sxx, gy = my / sxx, e = 0;
          for (i = 0, y = 0; y < BLOCK; y++) {
            for (x = 0; x < BLOCK; x++, i++) {
              buf[i] -= m + gx * (x - c) + gy * (y - c);
              e += buf[i] * buf[i];
            }
          }
          if (e / N > EPS) {
            var hl = 0, hr = 0, hp = 0, vt = 0, vb = 0, vp = 0;
            for (i = 0, y = 0; y < BLOCK; y++) {
              for (x = 0; x < BLOCK; x++, i++) {
                var r = buf[i];
                if (x < BLOCK - 1) { var q = buf[i + 1]; hl += r * r; hr += q * q; hp += r * q; }
                if (y < BLOCK - 1) { var d = buf[i + BLOCK]; vt += r * r; vb += d * d; vp += r * d; }
              }
            }
            corrH[b] = hl * hr > 0 ? clamp(hp / Math.sqrt(hl * hr), -1, 1) : NaN;
            corrV[b] = vt * vb > 0 ? clamp(vp / Math.sqrt(vt * vb), -1, 1) : NaN;
          } else {
            corrH[b] = NaN; corrV[b] = NaN;
          }
        }
      }
    }
    return { nbx: nbx, nby: nby, mean: mean, variance: variance, corrH: corrH, corrV: corrV };
  }

  /* ---- 3. Adaptive baselines ---------------------------------------------- */

  /** Percentile (p in 0..1) of an ascending-sorted array, linearly interpolated. */
  function percentileSorted(sorted, p) {
    var n = sorted.length;
    if (!n) return 0;
    var pos = clamp(p, 0, 1) * (n - 1), i = Math.floor(pos), f = pos - i;
    return i + 1 < n ? sorted[i] * (1 - f) + sorted[i + 1] * f : sorted[i];
  }

  function sortedCopy(arr) { return Float32Array.from(arr).sort(); }

  function meanOf(arr) {
    var s = 0;
    for (var i = 0; i < arr.length; i++) s += arr[i];
    return arr.length ? s / arr.length : 0;
  }

  function medianOfFinite(values) {
    var keep = [];
    for (var i = 0; i < values.length; i++) if (values[i] === values[i]) keep.push(values[i]);
    if (!keep.length) return 0;
    return percentileSorted(Float32Array.from(keep).sort(), 0.5);
  }

  /**
   * Lag-1 correlation estimated inside a detrended 8x8 block reads low
   * (short series, plane removed). Linear correction fitted on synthetic
   * noise of known correlation between 0 and 0.6.
   */
  function unbiasCorr(r) { return (r + 0.04) / 0.88; }

  /* ---- 4. Sobel edge weight mask ------------------------------------------ */

  /**
   * weight = 1 - min(1, |grad| / p95(|grad|)).
   * Sharp edges -> ~0 (left alone), flat regions -> ~1 (refined).
   */
  function edgeWeightMask(Y, pw, width, height, pad) {
    var w = new Float32Array(width * height), max = 0, i = 0;
    for (var y = 0; y < height; y++) {
      var c = (y + pad) * pw + pad;
      for (var x = 0; x < width; x++, c++, i++) {
        var tl = Y[c - pw - 1], t = Y[c - pw], tr = Y[c - pw + 1];
        var l = Y[c - 1], r = Y[c + 1];
        var bl = Y[c + pw - 1], b = Y[c + pw], br = Y[c + pw + 1];
        var gx = (tr + 2 * r + br) - (tl + 2 * l + bl);
        var gy = (bl + 2 * b + br) - (tl + 2 * t + tr);
        var g = Math.sqrt(gx * gx + gy * gy);
        w[i] = g;
        if (g > max) max = g;
      }
    }
    // 95th percentile from a histogram (exact sort is too slow on large images).
    var p95 = 0;
    if (max > 0) {
      var BINS = 4096, hist = new Uint32Array(BINS), k = (BINS - 1) / max;
      for (i = 0; i < w.length; i++) hist[(w[i] * k) | 0]++;
      var target = 0.95 * w.length, acc = 0, bin = 0;
      for (; bin < BINS; bin++) { acc += hist[bin]; if (acc >= target) break; }
      p95 = bin >= BINS - 1 ? max : ((bin + 1) / (BINS - 1)) * max;
      // Edges on fewer than 5% of pixels: fall back to the peak gradient.
      if (bin === 0 && hist[0] >= target) p95 = max;
    }
    if (p95 > 0) {
      var inv = 1 / p95;
      for (i = 0; i < w.length; i++) { var n = w[i] * inv; w[i] = n >= 1 ? 0 : 1 - n; }
    } else {
      w.fill(1);
    }
    return { weight: w, p95: p95 };
  }

  /* ---- 5. Spatially correlated residual ----------------------------------- */

  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** Tap `a` of the symmetric kernel [a, 1, a] whose output has lag-1 correlation rho. */
  function tapForCorrelation(rho) {
    rho = clamp(rho, 0, MAX_REF_CORR);
    if (rho < 1e-4) return 0;
    return (1 - Math.sqrt(1 - 2 * rho * rho)) / (2 * rho);
  }

  /**
   * Zero-mean, unit-variance noise field (width x height) whose horizontal and
   * vertical lag-1 correlations are rhoH and rhoV. Deterministic for a seed.
   */
  function makeResidual(width, height, rhoH, rhoV, seed) {
    var ew = width + 2, eh = height + 2, white = new Float32Array(ew * eh);
    var rnd = mulberry32(seed), TWO_PI = 2 * Math.PI;
    for (var i = 0; i < white.length; i += 2) {      // Box-Muller, two samples per pair
      var u = rnd(), v = rnd();
      if (u < 1e-12) u = 1e-12;
      var m = Math.sqrt(-2 * Math.log(u));
      white[i] = m * Math.cos(TWO_PI * v);
      if (i + 1 < white.length) white[i + 1] = m * Math.sin(TWO_PI * v);
    }
    var a = tapForCorrelation(rhoH), b = tapForCorrelation(rhoV);
    var na = 1 / Math.sqrt(1 + 2 * a * a), nb = 1 / Math.sqrt(1 + 2 * b * b);
    var tmp = new Float32Array(width * eh);          // horizontal pass
    for (var y = 0; y < eh; y++) {
      var src = y * ew + 1, dst = y * width;
      for (var x = 0; x < width; x++, src++, dst++) {
        tmp[dst] = (white[src] + a * (white[src - 1] + white[src + 1])) * na;
      }
    }
    var out = new Float32Array(width * height);      // vertical pass
    for (y = 0; y < height; y++) {
      var c = (y + 1) * width, o = y * width;
      for (x = 0; x < width; x++, c++, o++) {
        out[o] = (tmp[c] + b * (tmp[c - width] + tmp[c + width])) * nb;
      }
    }
    return out;
  }

  /* ---- Analysis (everything that does not depend on strength) -------------- */

  function analyze(src, width, height, options) {
    width |= 0; height |= 0;
    if (width < 1 || height < 1) throw new Error('Image has no pixels.');
    if (src.length < width * height * 4) throw new Error('Pixel buffer is smaller than width * height * 4.');
    var opts = Object.assign({}, DEFAULTS, options || {});
    var pw = width + 2 * PAD, ph = height + 2 * PAD;

    var rgba = toPaddedFloat(src, width, height, PAD);
    var Y = lumaOf(rgba, pw * ph);
    var bs = blockStats(Y, pw, width, height, PAD, true);

    var sortedVar = sortedCopy(bs.variance);
    var p25 = percentileSorted(sortedVar, 0.25);
    var median = percentileSorted(sortedVar, 0.5);
    var p75 = percentileSorted(sortedVar, 0.75);

    // Reference grain correlation: taken from blocks around the median variance,
    // which is the texture level the flatter patches are being matched to.
    var lo = percentileSorted(sortedVar, 0.4), hi = percentileSorted(sortedVar, 0.6);
    var n = bs.variance.length, refH = [], refV = [], b;
    for (b = 0; b < n; b++) {
      var vb = bs.variance[b];
      if (vb >= lo && vb <= hi) { refH.push(bs.corrH[b]); refV.push(bs.corrV[b]); }
    }
    var rhoH = clamp(unbiasCorr(medianOfFinite(refH)), 0, MAX_REF_CORR);
    var rhoV = clamp(unbiasCorr(medianOfFinite(refV)), 0, MAX_REF_CORR);

    // Per-block gain (0..1) and the sigma that would lift the block to its target.
    var gain = new Float32Array(n), capSigma = new Float32Array(n), refined = 0;
    for (b = 0; b < n; b++) {
      var v = bs.variance[b], g = 0, target = median;
      if (v < median) {
        g = 1 - Math.sqrt(v / median);                       // low-variance patch
      } else if (v < p75) {
        var ch = bs.corrH[b], cv = bs.corrV[b];
        var off = (ch === ch && Math.abs(ch - rhoH) > 0.35) || (cv === cv && Math.abs(cv - rhoV) > 0.35);
        if (off) { g = 0.25; target = p75; }                 // inconsistent patch
      } else if (median === 0 && v === 0) {
        g = 1;                                               // completely flat image
      }
      gain[b] = g;
      capSigma[b] = Math.sqrt(Math.max(0, target - v));
      if (g > 0) refined++;
    }

    var edge = edgeWeightMask(Y, pw, width, height, PAD);
    var residual = makeResidual(width, height, rhoH, rhoV, opts.seed);

    return {
      width: width, height: height, pad: PAD, padded: rgba, scratchLuma: Y,
      nbx: bs.nbx, nby: bs.nby, gain: gain, capSigma: capSigma,
      weight: edge.weight, residual: residual,
      baseline: {
        avgVariance: meanOf(bs.variance), medianVariance: median, p25Variance: p25, p75Variance: p75,
        corrH: rhoH, corrV: rhoV, gradientP95: edge.p95,
        blocks: n, refinedFraction: n ? refined / n : 0
      }
    };
  }

  /* ---- 5/6. Damped refinement pass ---------------------------------------- */

  function apply(plan, options) {
    var opts = Object.assign({}, DEFAULTS, options || {});
    var strength = clamp(+opts.strength || 0, 0, STRENGTH_MAX);
    var maxDelta = opts.maxDelta == null ? 2 * strength : Math.max(0, +opts.maxDelta);
    var width = plan.width, height = plan.height, pad = plan.pad, pw = width + 2 * pad;
    var nbx = plan.nbx, nby = plan.nby, n = nbx * nby;
    var asU8 = opts.output === 'uint8';

    // Per-block residual sigma.
    var amp = new Float32Array(n);
    for (var b = 0; b < n; b++) {
      var a = strength * plan.gain[b];
      if (opts.capToBaseline && a > plan.capSigma[b]) a = plan.capSigma[b];
      amp[b] = a;
    }

    // Bilinear lookup between block centers, so no block seams appear.
    var half = (BLOCK - 1) / 2;
    var ix = new Int32Array(width), fx = new Float32Array(width);
    for (var x = 0; x < width; x++) {
      var gx = clamp((x - half) / BLOCK, 0, nbx - 1), i0 = Math.min(Math.floor(gx), Math.max(0, nbx - 2));
      ix[x] = i0; fx[x] = nbx > 1 ? gx - i0 : 0;
    }

    var src = plan.padded, weight = plan.weight, residual = plan.residual;
    var out = asU8 ? new Uint8ClampedArray(width * height * 4) : new Float32Array(width * height * 4);
    var Y = plan.scratchLuma;                       // reused for the "after" statistics
    var sumAbs = 0, maxAbs = 0, i = 0;

    for (var y = 0; y < height; y++) {
      var gy = clamp((y - half) / BLOCK, 0, nby - 1), j0 = Math.min(Math.floor(gy), Math.max(0, nby - 2));
      var fy = nby > 1 ? gy - j0 : 0;
      var r0 = j0 * nbx, r1 = (nby > 1 ? j0 + 1 : j0) * nbx;
      var s = ((y + pad) * pw + pad) * 4, yo = (y + pad) * pw + pad;
      for (x = 0; x < width; x++, i++, s += 4, yo++) {
        var c0 = ix[x], c1 = nbx > 1 ? c0 + 1 : c0, f = fx[x];
        var top = amp[r0 + c0] + (amp[r0 + c1] - amp[r0 + c0]) * f;
        var bot = amp[r1 + c0] + (amp[r1 + c1] - amp[r1 + c0]) * f;
        var d = (top + (bot - top) * fy) * weight[i] * residual[i];
        if (d > maxDelta) d = maxDelta; else if (d < -maxDelta) d = -maxDelta;
        var ad = d < 0 ? -d : d;
        sumAbs += ad; if (ad > maxAbs) maxAbs = ad;

        // Same delta on R, G and B: luminance-only grain, no color speckle.
        var R = clamp(src[s] + d, 0, 1), G = clamp(src[s + 1] + d, 0, 1), B = clamp(src[s + 2] + d, 0, 1);
        var o = i * 4;
        if (asU8) {
          out[o] = Math.round(R * 255); out[o + 1] = Math.round(G * 255); out[o + 2] = Math.round(B * 255);
          out[o + 3] = Math.round(src[s + 3] * 255);
          R = out[o] / 255; G = out[o + 1] / 255; B = out[o + 2] / 255;   // measure what is exported
        } else {
          out[o] = R; out[o + 1] = G; out[o + 2] = B; out[o + 3] = src[s + 3];
        }
        Y[yo] = 0.2126 * R + 0.7152 * G + 0.0722 * B;
      }
    }

    replicateBorders(Y, width, height, pad);
    var after = blockStats(Y, pw, width, height, pad, false);
    var base = plan.baseline;
    var stats = Object.assign({}, base, {
      strength: strength, maxDelta: maxDelta, capToBaseline: !!opts.capToBaseline,
      avgVarianceBefore: base.avgVariance,
      avgVarianceAfter: meanOf(after.variance),
      medianVarianceBefore: base.medianVariance,
      medianVarianceAfter: percentileSorted(sortedCopy(after.variance), 0.5),
      meanAbsDelta: sumAbs / (width * height), maxAbsDelta: maxAbs
    });
    return { data: out, width: width, height: height, stats: stats };
  }

  function replicateBorders(Y, width, height, pad) {
    var pw = width + 2 * pad, ph = height + 2 * pad, x, y;
    for (y = pad; y < pad + height; y++) {
      var row = y * pw, l = Y[row + pad], r = Y[row + pad + width - 1];
      for (x = 0; x < pad; x++) { Y[row + x] = l; Y[row + pad + width + x] = r; }
    }
    for (y = 0; y < pad; y++) {
      Y.copyWithin(y * pw, pad * pw, (pad + 1) * pw);
      Y.copyWithin((pad + height + y) * pw, (pad + height - 1) * pw, (pad + height) * pw);
    }
    return ph;
  }

  /** One-shot convenience: analyze + apply. */
  function harmonizeTexture(src, width, height, options) {
    return apply(analyze(src, width, height, options), options);
  }

  return {
    harmonizeTexture: harmonizeTexture, analyze: analyze, apply: apply,
    // exposed for tests and reuse
    toPaddedFloat: toPaddedFloat, blockStats: blockStats, percentileSorted: percentileSorted,
    edgeWeightMask: edgeWeightMask, makeResidual: makeResidual, lumaOf: lumaOf,
    BLOCK: BLOCK, PAD: PAD, STRENGTH_MIN: STRENGTH_MIN, STRENGTH_MAX: STRENGTH_MAX, DEFAULTS: DEFAULTS
  };
});
