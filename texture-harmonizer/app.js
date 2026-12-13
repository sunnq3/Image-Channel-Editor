/* UI only. All pixel math lives in harmonize.js (run through worker.js when possible). */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var drop = $('drop'), fileInput = $('file'), statusEl = $('status'), work = $('work');
  var stage = $('stage'), viewer = $('viewer'), handle = $('handle');
  var beforeCv = $('before'), afterCv = $('after');
  var strengthEl = $('strength'), strengthOut = $('strengthOut'), capEl = $('cap');
  var nameEl = $('name'), exportBtn = $('export'), zoomBtn = $('zoom'), statsPanel = document.querySelector('.stats');

  var JPEG_QUALITY = 0.92;
  var imageId = 0;          // increments per loaded image; stale worker replies are ignored
  var ready = false;        // analysis finished for the current image
  var busy = false, dirty = false, reqCounter = 0;
  var hasResult = false;

  /* ---- Engine: Web Worker, with a same-thread fallback --------------------- */

  var engine = createEngine();

  function createEngine() {
    var onMessage = null, worker = null;
    try {
      worker = new Worker('worker.js');
      worker.onmessage = function (e) { onMessage(e.data); };
      worker.onerror = function (e) {
        e.preventDefault();
        if (worker) { worker.terminate(); worker = null; }
        onMessage({ type: 'fallback' });
      };
    } catch (err) { worker = null; }

    var localPlan = null, localId = -1;
    function local(m) {
      setTimeout(function () {
        try {
          if (m.type === 'load') {
            localPlan = null;
            localPlan = TextureHarmonizer.analyze(new Uint8ClampedArray(m.buffer), m.width, m.height, m.options);
            localId = m.id;
            onMessage({ type: 'loaded', id: m.id });
          } else if (localPlan && localId === m.id) {
            var out = TextureHarmonizer.apply(localPlan, Object.assign({}, m.options, { output: 'uint8' }));
            onMessage({ type: 'result', id: m.id, req: m.req, buffer: out.data.buffer, stats: out.stats });
          }
        } catch (err) {
          onMessage({ type: 'error', id: m.id, req: m.req, message: String(err && err.message || err) });
        }
      }, 20);
    }

    return {
      listen: function (fn) { onMessage = fn; },
      usesWorker: function () { return !!worker; },
      send: function (m, transfer) { if (worker) worker.postMessage(m, transfer || []); else local(m); }
    };
  }

  var lastLoad = null;      // kept so a failed worker can be replaced by the fallback

  engine.listen(function (m) {
    if (m.type === 'fallback') {
      if (lastLoad) sendLoad(lastLoad.pixels, lastLoad.width, lastLoad.height);
      return;
    }
    if (m.id !== imageId) return;
    if (m.type === 'loaded') {
      ready = true;
      run();
    } else if (m.type === 'result') {
      busy = false;
      if (m.req === reqCounter || !dirty) paintResult(m);
      if (dirty) { dirty = false; run(); }
    } else if (m.type === 'error') {
      busy = false;
      setStatus('Processing failed: ' + m.message, true);
    }
  });

  function sendLoad(pixels, width, height) {
    lastLoad = { pixels: pixels, width: width, height: height };
    ready = false; busy = false; dirty = false;
    var copy = pixels.slice().buffer;     // the original stays here for the "before" canvas
    engine.send({ type: 'load', id: imageId, width: width, height: height, buffer: copy }, engine.usesWorker() ? [copy] : []);
  }

  function run() {
    if (!ready) return;
    if (busy) { dirty = true; return; }
    busy = true;
    statsPanel.classList.add('busy');
    engine.send({
      type: 'apply', id: imageId, req: ++reqCounter,
      options: { strength: parseFloat(strengthEl.value), capToBaseline: capEl.checked }
    });
  }

  /* ---- Loading an image ---------------------------------------------------- */

  function setStatus(text, isError) {
    statusEl.textContent = text || '';
    statusEl.classList.toggle('error', !!isError);
  }

  function decode(file) {
    if (window.createImageBitmap) {
      return createImageBitmap(file, { imageOrientation: 'from-image' })
        .catch(function () { return createImageBitmap(file); })
        .catch(function () { return decodeWithImg(file); });
    }
    return decodeWithImg(file);
  }

  function decodeWithImg(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file), img = new Image();
      img.onload = function () { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('decode')); };
      img.src = url;
    });
  }

  function loadFile(file) {
    if (!file) return;
    setStatus('Reading ' + file.name + '...');
    exportBtn.disabled = true;
    decode(file).then(function (img) {
      var w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
      if (!w || !h) throw new Error('decode');
      beforeCv.width = afterCv.width = w;
      beforeCv.height = afterCv.height = h;
      var ctx = beforeCv.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#fff';             // JPG has no transparency: flatten onto white up front
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0);
      if (img.close) img.close();
      var pixels;
      try { pixels = ctx.getImageData(0, 0, w, h).data; }
      catch (err) { throw new Error('toolarge'); }
      afterCv.getContext('2d').drawImage(beforeCv, 0, 0);

      imageId++;
      hasResult = false;
      $('dims').textContent = w + ' × ' + h;
      nameEl.value = baseName(file.name) + '_harmonized';
      drop.classList.add('compact');
      work.hidden = false;
      setSplit(50);
      setStatus('Analyzing ' + w + ' × ' + h + ' pixels...');
      sendLoad(pixels, w, h);
    }).catch(function (err) {
      var msg = err && err.message === 'toolarge'
        ? 'That image is too large for this browser to hold in memory.'
        : 'This browser could not decode "' + file.name + '". Try PNG, JPG, WebP, BMP or GIF.';
      setStatus(msg, true);
    });
  }

  function baseName(name) {
    var n = String(name || 'image').replace(/\.[^.\\/]+$/, '');
    return sanitize(n) || 'image';
  }

  /* ---- Showing results ----------------------------------------------------- */

  function sci(v) {
    if (!isFinite(v)) return '-';
    if (v === 0) return '0';
    return v.toExponential(3);
  }

  function paintResult(m) {
    var w = afterCv.width, h = afterCv.height;
    afterCv.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(m.buffer), w, h), 0, 0);
    hasResult = true;
    exportBtn.disabled = false;
    statsPanel.classList.remove('busy');

    var s = m.stats, before = s.avgVarianceBefore, after = s.avgVarianceAfter;
    $('varBefore').textContent = sci(before);
    $('varAfter').textContent = sci(after);
    var pct = before > 0 ? (after - before) / before * 100 : (after > 0 ? Infinity : 0);
    $('varChange').textContent = isFinite(pct) ? (pct >= 0 ? '+' : '') + pct.toFixed(pct < 10 && pct > -10 ? 2 : 1) + '%' : 'new';
    $('sMedian').textContent = sci(s.medianVarianceBefore) + ' → ' + sci(s.medianVarianceAfter);
    $('sQuart').textContent = sci(s.p25Variance) + ' / ' + sci(s.p75Variance);
    $('sCorr').textContent = s.corrH.toFixed(2) + ' / ' + s.corrV.toFixed(2);
    $('sRefined').textContent = (s.refinedFraction * 100).toFixed(1) + '% of ' + s.blocks.toLocaleString();
    $('sMax').textContent = (s.maxAbsDelta * 255).toFixed(2) + ' / 255';
    setStatus(s.maxAbsDelta === 0
      ? 'No change: every patch is already at this image’s texture baseline. Untick the limit to add texture anyway.'
      : 'Done. Drag the handle to compare.');
  }

  /* ---- Before / after split ------------------------------------------------ */

  var split = 50;
  function setSplit(p) {
    split = Math.max(0, Math.min(100, p));
    beforeCv.style.clipPath = 'inset(0 ' + (100 - split) + '% 0 0)';
    handle.style.left = split + '%';
    handle.setAttribute('aria-valuenow', Math.round(split));
  }

  function splitFromEvent(e) {
    var r = viewer.getBoundingClientRect();
    setSplit((e.clientX - r.left) / r.width * 100);
  }

  handle.addEventListener('pointerdown', function (e) {
    handle.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  handle.addEventListener('pointermove', function (e) {
    if (handle.hasPointerCapture(e.pointerId)) splitFromEvent(e);
  });
  handle.addEventListener('keydown', function (e) {
    var step = e.shiftKey ? 10 : 2;
    if (e.key === 'ArrowLeft') { setSplit(split - step); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { setSplit(split + step); e.preventDefault(); }
    else if (e.key === 'Home') { setSplit(0); e.preventDefault(); }
    else if (e.key === 'End') { setSplit(100); e.preventDefault(); }
  });

  zoomBtn.addEventListener('click', function () {
    var on = !stage.classList.contains('native');
    stage.classList.toggle('native', on);
    zoomBtn.setAttribute('aria-pressed', String(on));
    zoomBtn.textContent = on ? 'Fit to screen' : 'View 100%';
    if (on) {                              // bring the split line into the visible part
      var vw = viewer.getBoundingClientRect().width;
      if (vw > stage.clientWidth) setSplit((stage.scrollLeft + stage.clientWidth / 2) / vw * 100);
    }
  });

  /* ---- Controls ------------------------------------------------------------ */

  var timer = 0;
  strengthEl.addEventListener('input', function () {
    strengthOut.textContent = parseFloat(strengthEl.value).toFixed(4).replace(/0$/, '');
    clearTimeout(timer);
    timer = setTimeout(run, 80);
  });
  capEl.addEventListener('change', run);

  /* ---- Export -------------------------------------------------------------- */

  function sanitize(name) {
    return String(name)
      .replace(/\.jpe?g$/i, '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
      .replace(/^[.\s]+|[.\s]+$/g, '')
      .slice(0, 120);
  }

  exportBtn.addEventListener('click', function () {
    if (!hasResult) return;
    var name = (sanitize(nameEl.value) || 'image') + '.jpg';
    exportBtn.disabled = true;
    afterCv.toBlob(function (blob) {
      exportBtn.disabled = false;
      if (!blob) { setStatus('Export failed: the browser could not encode this image.', true); return; }
      var url = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      setStatus('Saved ' + name + ' (' + (blob.size / 1024).toFixed(0) + ' KB).');
    }, 'image/jpeg', JPEG_QUALITY);
  });

  /* ---- File input and drag-and-drop ---------------------------------------- */

  drop.addEventListener('click', function () { fileInput.click(); });
  drop.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
  });
  $('another').addEventListener('click', function () { fileInput.click(); });
  fileInput.addEventListener('change', function () {
    loadFile(fileInput.files[0]);
    fileInput.value = '';
  });

  ['dragenter', 'dragover'].forEach(function (t) {
    document.addEventListener(t, function (e) { e.preventDefault(); drop.classList.add('over'); });
  });
  ['dragleave', 'drop'].forEach(function (t) {
    document.addEventListener(t, function (e) { e.preventDefault(); drop.classList.remove('over'); });
  });
  document.addEventListener('drop', function (e) {
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) loadFile(f);
  });
  document.addEventListener('paste', function (e) {
    var items = (e.clipboardData && e.clipboardData.files) || [];
    if (items.length) loadFile(items[0]);
  });

  strengthOut.textContent = parseFloat(strengthEl.value).toFixed(4).replace(/0$/, '');
})();
