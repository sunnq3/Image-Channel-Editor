# Texture Harmonizer

Single-page browser app for local micro-texture and variance harmonization: it evens out
uneven sensor grain or upscaling smoothness across an image. Vanilla HTML, CSS and JS, no
build step, no dependencies. Images never leave the browser.

Open `index.html` through GitHub Pages (or any static server) at `texture-harmonizer/`.

## What it does

1. **Buffer and padding** - pixels become a `Float32Array` RGBA buffer (0..1) with an 8 px
   replicated border, so sliding windows never read out of bounds.
2. **Patch statistics** - per 8x8 block of luminance: mean, variance, and horizontal and
   vertical neighbor correlation (measured after removing the block's best-fit plane).
3. **Adaptive baselines** - median, 25th and 75th percentile of the block variances.
4. **Edge mask** - Sobel gradient magnitude, normalized by its 95th percentile and inverted:
   about 0 on sharp edges, about 1 in flat regions.
5. **Refinement** - a seeded noise field, filtered so its H/V correlation matches the image's
   own grain, is added where a patch is below the median variance (or has out-of-family
   correlation). Per pixel: `gain x edge weight x strength x residual`, clamped to
   `+/- 2 x strength`, identical on R, G and B. Gains are interpolated between block centers.
6. **Export** - before/after split view, live patch-variance stats, custom filename,
   JPG at quality 0.92.

"Limit to this image's own median texture level" (on by default) stops any patch from being
lifted above the image's median variance. Turn it off to add texture to an image that is
uniformly smooth.

## Files

| File | Role |
| --- | --- |
| `harmonize.js` | All pixel math. Pure functions, no DOM. Works in a page, a worker and Node. |
| `worker.js` | Runs `harmonize.js` off the main thread. |
| `app.js`, `index.html`, `style.css` | UI only. |
| `test.js` | `node texture-harmonizer/test.js` |

```js
const { harmonizeTexture } = require('./harmonize.js');
const { data, stats } = harmonizeTexture(rgba, width, height, { strength: 0.015, output: 'uint8' });
```

## Limits

- Input is whatever the browser can decode (PNG, JPG, WebP, BMP, GIF, AVIF). DICOM,
  16-bit TIFF and RAW need converting first.
- Output is 8-bit JPG with synthetic texture added. Use it for presentation images, and
  keep the originals for anything that depends on measured pixel intensities.
- Transparent pixels are flattened onto white.
