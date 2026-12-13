/* Runs the pixel math off the main thread. Keeps one analysis cached per image. */
'use strict';
importScripts('harmonize.js');

var plan = null, planId = -1;

self.onmessage = function (e) {
  var m = e.data;
  try {
    if (m.type === 'load') {
      plan = null;
      plan = self.TextureHarmonizer.analyze(new Uint8ClampedArray(m.buffer), m.width, m.height, m.options);
      planId = m.id;
      self.postMessage({ type: 'loaded', id: m.id });
    } else if (m.type === 'apply') {
      if (!plan || planId !== m.id) return;
      var out = self.TextureHarmonizer.apply(plan, Object.assign({}, m.options, { output: 'uint8' }));
      self.postMessage({ type: 'result', id: m.id, req: m.req, buffer: out.data.buffer, stats: out.stats }, [out.data.buffer]);
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: m.id, req: m.req, message: String(err && err.message || err) });
  }
};
