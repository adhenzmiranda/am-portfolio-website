/*
 * Studio editor kit: the building blocks every builder page uses.
 *
 *   var kit = StudioKit.create({ api: '/studio/api/', onSaved: fn, refresh: fn });
 *
 * - kit.h(tag, props, ...children)   DOM building with textContent, never HTML strings
 * - kit.api(path, {method, body|form}) fetch with the CSRF cookie, JSON in and out
 * - kit.input / select / toggle / segmented / chips / imageField   fields that save themselves
 * - kit.act(path, body, {confirm})    structural changes (add, delete, move), then refresh
 * - kit.dragHandle / arrows / enableDrag   reordering by mouse or buttons
 * - kit.directUpload(signPath, file, onProgress)   browser -> Cloudinary upload, resolves with the signed reference
 * - kit.shrinkImage(file, {maxMb, box}) / shrinkVideo(file, {maxMb, onProgress})   make a file that's over
 *   Cloudinary's free-plan limit fit, in the browser; a file within it comes back as it is
 *
 * A "target" names what a field edits: { path: 'projects/5/', item: obj, locked: false }.
 * Optional: locked can be function(field) for per-field locks; keep: ['questions'] lists fields
 * a save must not overwrite in item.
 * Field edits are merged per target and saved 0.7 s after the last keystroke.
 * Loaded before each page script; see docs/STUDIO_ARCHITECTURE.md.
 */
(function () {
  'use strict';

  function append(el, child) {
    if (child === null || child === undefined || child === false) { return; }
    if (Array.isArray(child)) { child.forEach(function (c) { append(el, c); }); return; }
    el.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }

  function h(tag, props) {
    var el = document.createElement(tag);
    Object.keys(props || {}).forEach(function (key) {
      var value = props[key];
      if (value === null || value === undefined || value === false) { return; }
      if (key === 'class') { el.className = value; }
      else if (key === 'text') { el.textContent = value; }
      else if (key.slice(0, 2) === 'on') { el.addEventListener(key.slice(2), value); }
      else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'selected') { el[key] = value; }
      else { el.setAttribute(key, value === true ? '' : value); }
    });
    for (var i = 2; i < arguments.length; i++) { append(el, arguments[i]); }
    return el;
  }

  function clear(el) { while (el.firstChild) { el.removeChild(el.firstChild); } }

  function csrfToken() {
    var match = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
    return match ? decodeURIComponent(match[1]) : '';
  }

  var uid = 0;
  function nextId() { uid += 1; return 'st-f' + uid; }

  // ---- making big files fit Cloudinary's free plan, in the browser, before they're uploaded

  var MB = 1024 * 1024;
  var MAX_PIXELS = 25000000;   // Cloudinary free plan: 25 megapixels per image
  var LONG_EDGE = 4096;        // images whose field has no box (kept at full size by Cloudinary)
  var VIDEO_EDGE = 1920;       // the site never shows a video bigger than 1080p
  var VIDEO_MAX_BITRATE = 10e6;   // H.264 at 10 Mbps: as good as 1080p gets on the web
  var VIDEO_MIN_BITRATE = 1.5e6;  // below this it would look soft, so ask for a shorter cut instead
  var AUDIO_ALLOWANCE = 320e3;    // room left for the soundtrack
  var AUDIO_BITRATE = 192e3;      // uncompressed sound (PCM from cameras) becomes AAC at this (Windows' own encoder tops out here)
  var COMPRESSED_AUDIO = ['aac', 'mp3', 'opus', 'ac3', 'eac3'];   // copied as it is
  // From <script src="kit.js" data-mediabunny="..." data-aac-encoder="..."> in templates/studio/page.html
  // (hashed in production). Both load only when a video needs them.
  var KIT_DATA = (document.currentScript && document.currentScript.dataset) || {};
  var MEDIABUNNY_SRC = KIT_DATA.mediabunny || '';
  var AAC_ENCODER_SRC = KIT_DATA.aacEncoder || '';

  function sizeText(bytes) { return (bytes / MB).toFixed(1) + ' MB'; }

  function renamed(name, ext) { return (name || 'upload').replace(/\.[^.]*$/, '') + ext; }

  // How much to scale a w x hgt image so it still covers `box` the way the field's Cloudinary
  // transformation will use it: 'fill' crops to the box, so the image must cover it; 'limit' fits inside.
  function shrinkScale(w, hgt, box) {
    var s = !box ? LONG_EDGE / Math.max(w, hgt)
      : box.crop === 'fill' ? Math.max(box.width / w, box.height / hgt)
      : Math.min(box.width / w, box.height / hgt);
    return Math.min(1, s, Math.sqrt(MAX_PIXELS / (w * hgt)));
  }

  function drawn(src, w, hgt, background) {
    var canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = hgt;
    var ctx = canvas.getContext('2d');
    if (background) { ctx.fillStyle = background; ctx.fillRect(0, 0, w, hgt); }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, 0, 0, w, hgt);
    return canvas;
  }

  // Resolves with `file` itself when it's within Cloudinary's limits (o.maxMb, 25 megapixels), or
  // with a resized copy: down to o.box ({width, height, crop}, the size Cloudinary keeps for that
  // field anyway), or 4096 px on the long edge without a box. PNGs stay PNG where they fit; photos
  // become high-quality JPEGs. GIFs, SVGs and anything the browser can't read come back unchanged,
  // so the size check after it still applies.
  function shrinkImage(file, o) {
    o = o || {};
    var maxBytes = (o.maxMb || 10) * MB;
    var type = file.type || '';
    if (type.indexOf('image/') !== 0 || type === 'image/gif' || type === 'image/svg+xml' || typeof createImageBitmap !== 'function') {
      return Promise.resolve(file);
    }
    return createImageBitmap(file, { imageOrientation: 'from-image' }).then(function (bmp) {
      var w = bmp.width, hgt = bmp.height;
      if (file.size <= maxBytes && w * hgt <= MAX_PIXELS) { bmp.close(); return file; }
      var scale = shrinkScale(w, hgt, o.box);
      var tw = Math.max(1, Math.round(w * scale)), th = Math.max(1, Math.round(hgt * scale));
      // Halve in steps first: one big jump down looks soft in some browsers.
      var src = bmp, sw = w, sh = hgt;
      while (sw > tw * 2) { sw = Math.round(sw / 2); sh = Math.round(sh / 2); src = drawn(src, sw, sh); }
      var canvas = drawn(src, tw, th);
      bmp.close();
      var tries = (type === 'image/png' || type === 'image/webp')   // may be transparent
        ? [['image/png'], ['image/webp', 0.95], ['image/jpeg', 0.92, '#fff']]
        : [['image/jpeg', 0.92], ['image/jpeg', 0.85], ['image/jpeg', 0.75]];
      function attempt(i, best) {
        if (i === tries.length) { return best; }
        var t = tries[i];
        var from = t[2] ? drawn(canvas, tw, th, t[2]) : canvas;
        return new Promise(function (resolve) { from.toBlob(resolve, t[0], t[1]); }).then(function (blob) {
          if (blob && (!best || blob.size < best.size)) { best = blob; }
          return blob && blob.size <= maxBytes ? blob : attempt(i + 1, best);
        });
      }
      return attempt(0, null).then(function (blob) {
        if (!blob) { return file; }
        var ext = { 'image/png': '.png', 'image/webp': '.webp' }[blob.type] || '.jpg';
        return new File([blob], renamed(file.name, ext), { type: blob.type, lastModified: Date.now() });
      });
    }).catch(function () { return file; });
  }

  var scripts = {};
  // Loads a vendored script once and resolves with the global it defines.
  function loadScript(src, global) {
    if (window[global]) { return Promise.resolve(window[global]); }
    if (!scripts[src]) {
      scripts[src] = new Promise(function (resolve, reject) {
        var script = document.createElement('script');
        script.src = src;
        script.onload = function () { if (window[global]) { resolve(window[global]); } else { script.onerror(); } };
        script.onerror = function () {
          delete scripts[src];
          reject(new Error('Couldn’t load the video compressor. Check your connection and try again.'));
        };
        document.head.appendChild(script);
      });
    }
    return scripts[src];
  }

  // Uncompressed sound has to become AAC. Most browsers encode AAC themselves; where this one can't
  // for this track, Mediabunny's AAC add-on (FFmpeg's encoder in WASM, 1.1 MB) is loaded and registered once.
  var aacAddOn = null;
  function ensureAac(M, sound) {
    var config = { numberOfChannels: sound.numberOfChannels, sampleRate: sound.sampleRate, bitrate: AUDIO_BITRATE };
    return M.canEncodeAudio('aac', config).then(function (native) {
      if (native || !AAC_ENCODER_SRC) { return; }
      if (!aacAddOn) {
        aacAddOn = loadScript(AAC_ENCODER_SRC, 'MediabunnyAacEncoder').then(function (A) { A.registerAacEncoder(); },
                                                                         function (err) { aacAddOn = null; throw err; });
      }
      return aacAddOn;
    });
  }

  // Resolves with `file` itself when it's within o.maxMb, or with an H.264 MP4 re-encoded in this
  // browser (WebCodecs, through static/vendor/mediabunny) to fit: at most 1920 px on the long
  // edge, at the highest bitrate that fits (up to 10 Mbps). Compressed sound is copied untouched;
  // uncompressed sound (PCM, FLAC) becomes 192 kbps AAC, or it would take the picture's room. o.onProgress(percent) follows the encode. Rejects with a message when
  // the browser can't do it, or the video is too long to fit and still look good.
  function shrinkVideo(file, o) {
    o = o || {};
    var maxBytes = (o.maxMb || 100) * MB;
    var elsewhere = ' Try Chrome or Edge, or compress it first (for example with HandBrake).';
    if (file.size <= maxBytes) { return Promise.resolve(file); }
    if (typeof VideoEncoder === 'undefined' || !MEDIABUNNY_SRC) {
      return Promise.reject(new Error('This browser can’t compress video.' + elsewhere));
    }
    return loadScript(MEDIABUNNY_SRC, 'Mediabunny').then(function (M) {
      var input = new M.Input({ formats: M.ALL_FORMATS, source: new M.BlobSource(file) });
      var output = new M.Output({ format: new M.Mp4OutputFormat({ fastStart: 'in-memory' }), target: new M.BufferTarget() });
      var keepSound = true;
      return Promise.all([input.computeDuration(), input.getPrimaryVideoTrack(), input.getPrimaryAudioTrack()]).then(function (found) {
        keepSound = !found[2] || COMPRESSED_AUDIO.indexOf(found[2].codec) !== -1;
        return keepSound ? found : ensureAac(M, found[2]).then(function () { return found; });
      }).then(function (found) {
        var seconds = found[0], track = found[1];
        if (!track || !seconds) { throw new Error('This browser can’t read that video.' + elsewhere); }
        var bitrate = Math.min(VIDEO_MAX_BITRATE, maxBytes * 0.95 * 8 / seconds - AUDIO_ALLOWANCE);
        if (bitrate < VIDEO_MIN_BITRATE) {
          throw new Error('Too long to fit in ' + (maxBytes / MB) + ' MB and still look sharp (' + Math.max(1, Math.round(seconds / 60)) +
                          ' min). Upload a shorter cut, or put the full video on YouTube and add it as an embed.');
        }
        var video = { codec: 'avc', quality: new M.Quality({ bitrate: Math.round(bitrate) }), forceTranscode: true };
        var w = track.displayWidth, hgt = track.displayHeight, s = VIDEO_EDGE / Math.max(w, hgt);
        if (s < 1) {   // H.264 wants even sizes
          video.width = 2 * Math.round(w * s / 2);
          video.height = 2 * Math.round(hgt * s / 2);
          video.fit = 'fill';
        }
        var audio = keepSound ? {} : { codec: 'aac', quality: new M.Quality({ bitrate: AUDIO_BITRATE }) };
        return M.Conversion.init({ input: input, output: output, tracks: 'primary', video: video, audio: audio, showWarnings: false });
      }).then(function (conversion) {
        var lost = conversion.discardedTracks.filter(function (d) { return d.reason !== 'discarded_by_user'; });
        if (!conversion.isValid || lost.length) {
          var sound = lost.some(function (d) { return d.track.type === 'audio'; });
          throw new Error('This browser can’t compress that video' + (sound ? ' without losing its sound.' : '.') + elsewhere);
        }
        if (o.onProgress) { conversion.onProgress = function (p) { o.onProgress(Math.min(99, Math.round(p * 100))); }; }
        return conversion.execute();
      }).then(function () {
        return new File([output.target.buffer], renamed(file.name, '.mp4'), { type: 'video/mp4', lastModified: Date.now() });
      }).finally(function () { input.dispose(); });
    });
  }

  function create(opts) {
    var API = opts.api;
    var saveEl = document.getElementById('ed-save');
    var queue = {};
    var inFlight = 0;
    var dragging = null;

    function setSave(state, text) {
      if (!saveEl) { return; }
      saveEl.dataset.state = state;
      saveEl.textContent = text;
    }

    function api(path, o) {
      o = o || {};
      var init = { method: o.method || 'POST', credentials: 'same-origin', headers: { 'X-CSRFToken': csrfToken() } };
      if (o.form) { init.body = o.form; }
      else if (init.method !== 'GET') { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(o.body || {}); }
      return fetch(API + path, init).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) { return { ok: res.ok, status: res.status, data: data }; });
      }).catch(function () { return { ok: false, status: 0, data: { error: 'Could not reach the server. Check your connection.' } }; });
    }

    // ---- autosave

    function fieldError(path, field, message) {
      var box = document.querySelector('[data-key="' + CSS.escape(path + ':' + field) + '"]');
      if (!box) { return; }
      var err = box.querySelector('.ed-err');
      if (err) { err.textContent = message; }
      box.classList.toggle('is-invalid', !!message);
    }

    // A target's lock is one flag, or a function(field) for per-field locks (the survey's content lock).
    function isLocked(t, field) { return typeof t.locked === 'function' ? !!t.locked(field) : !!t.locked; }

    // Copy the saved item from the server into ours, except fields the page keeps itself (target.keep),
    // e.g. a survey page's question list, which open question cards still point at.
    function merge(t, fresh) {
      Object.keys(fresh || {}).forEach(function (k) {
        if (!(t.keep && t.keep.indexOf(k) !== -1)) { t.item[k] = fresh[k]; }
      });
    }

    function queueSave(target, field, value, o) {
      o = o || {};
      var path = target.path;
      var entry = queue[path] || (queue[path] = { path: path, target: target, patch: {}, timer: null, rerender: false });
      entry.patch[field] = value;
      entry.rerender = entry.rerender || !!o.rerender;
      clearTimeout(entry.timer);
      entry.timer = setTimeout(function () { flush(path); }, o.now ? 0 : 700);
      setSave('busy', 'Saving…');
    }

    function flush(path) {
      var entry = queue[path];
      if (!entry) { return Promise.resolve(); }
      delete queue[path];
      clearTimeout(entry.timer);
      inFlight += 1;
      return api(path, { body: entry.patch }).then(function (res) {
        inFlight -= 1;
        Object.keys(entry.patch).forEach(function (f) { fieldError(path, f, ''); });
        if (res.ok) {
          if (res.data.item) { merge(entry.target, res.data.item); }
          if (opts.onSaved) { opts.onSaved(entry.target, res.data); }
          if (res.data.redirect) { location.replace(res.data.redirect); return; }   // e.g. the survey's address changed
          if (!Object.keys(queue).length && !inFlight) { setSave('ok', 'Saved'); }
          if (entry.rerender && opts.render) { opts.render(); }
        } else {
          var errors = res.data.errors || {};
          var show = function () {
            Object.keys(errors).forEach(function (f) { fieldError(path, f, errors[f].join(' ')); });
            setSave('error', res.data.error || (Object.keys(errors).length ? 'Not saved: see the message in red.' : 'Couldn’t save.'));
          };
          if (entry.rerender && opts.refresh) { return opts.refresh().then(show); }
          show();
        }
      });
    }

    function flushAll() { return Promise.all(Object.keys(queue).map(flush)); }

    // Structural change: save pending edits, call the API, then reload the page's data.
    function act(path, body, o) {
      o = o || {};
      if (o.confirm && !window.confirm(o.confirm)) { return Promise.resolve(null); }
      return flushAll().then(function () {
        setSave('busy', 'Saving…');
        return api(path, o.form ? { form: o.form } : { body: body || {} });
      }).then(function (res) {
        if (!res.ok) {
          setSave('error', res.data.error || (res.data.errors ? Object.values(res.data.errors)[0].join(' ') : 'Couldn’t save.'));
          return null;
        }
        if (res.data.redirect) { location.assign(res.data.redirect); return null; }
        return (opts.refresh ? opts.refresh() : Promise.resolve()).then(function () { setSave('ok', 'Saved'); return res.data; });
      });
    }

    window.addEventListener('beforeunload', function (e) {
      if (Object.keys(queue).length || inFlight) { e.preventDefault(); e.returnValue = ''; }
    });

    // ---- fields

    function wrap(path, field, labelText, control, hint) {
      return h('div', { class: 'ed-field', 'data-key': path + ':' + field },
        labelText ? h('label', { class: 'ed-label', for: control.id, text: labelText }) : null,
        control,
        hint ? h('p', { class: 'ed-hint', text: hint }) : null,
        h('p', { class: 'ed-err', role: 'alert' }));
    }

    function grow(el) { el.style.height = 'auto'; el.style.height = el.scrollHeight + 2 + 'px'; }

    // Text, number or textarea. o: label, rows, type, number, line, lineClass, placeholder, maxlength, hint, onInput, onChangeOnly, grow (default true for rows)
    function input(t, field, o) {
      o = o || {};
      var cls = o.line ? 'ed-line' + (o.lineClass ? ' ' + o.lineClass : '') : 'ed-input' + (o.inputClass ? ' ' + o.inputClass : '');
      var el = o.rows ? h('textarea', { class: cls, rows: o.rows })
                      : h('input', { class: cls, type: o.type || 'text', inputmode: o.number ? 'numeric' : null });
      el.id = nextId();
      el.value = t.item[field] === null || t.item[field] === undefined ? '' : t.item[field];
      if (o.line) { el.setAttribute('aria-label', o.label); el.placeholder = o.placeholder || o.label; }
      else if (o.placeholder) { el.placeholder = o.placeholder; }
      if (o.maxlength) { el.maxLength = o.maxlength; }
      el.disabled = isLocked(t, field);
      var autoGrow = o.rows && o.grow !== false;
      el.addEventListener(o.onChangeOnly ? 'change' : 'input', function () {
        var value = el.value;
        if (o.number) { value = value.trim() === '' ? null : Number(value); }
        t.item[field] = value;
        if (autoGrow) { grow(el); }
        if (o.onInput) { o.onInput(value); }
        queueSave(t, field, value, { now: !!o.onChangeOnly, rerender: o.rerender });
      });
      if (autoGrow) { requestAnimationFrame(function () { grow(el); }); }
      var box = wrap(t.path, field, o.line ? null : o.label, el, o.hint);
      box.control = el;
      return box;
    }

    function select(t, field, choices, o) {
      o = o || {};
      var el = h('select', { class: 'ed-input ed-select', 'aria-label': o.aria || null, disabled: isLocked(t, field) });
      el.id = nextId();
      (o.empty ? [[o.emptyValue === undefined ? '' : o.emptyValue, o.empty]] : []).concat(choices).forEach(function (c) {
        el.appendChild(h('option', { value: String(c[0]), text: c[1], selected: String(t.item[field]) === String(c[0]) }));
      });
      el.addEventListener('change', function () {
        var value = o.toValue ? o.toValue(el.value) : el.value;
        t.item[field] = value;
        queueSave(t, field, value, { now: true, rerender: o.rerender });
      });
      return wrap(t.path, field, o.label, el, o.hint);
    }

    function toggle(t, field, text, o) {
      o = o || {};
      var el = h('input', { type: 'checkbox', class: 'ed-switch__input', checked: !!t.item[field], disabled: isLocked(t, field) });
      el.id = nextId();
      el.addEventListener('change', function () {
        t.item[field] = el.checked;
        queueSave(t, field, el.checked, { now: true, rerender: o.rerender });
      });
      return h('div', { class: 'ed-field ed-field--inline', 'data-key': t.path + ':' + field },
        h('label', { class: 'ed-switch', for: el.id }, el, h('span', { class: 'ed-switch__track', 'aria-hidden': 'true' }), h('span', { text: text })),
        o.hint ? h('p', { class: 'ed-hint', text: o.hint }) : null,
        h('p', { class: 'ed-err', role: 'alert' }));
    }

    function segmented(t, field, choices, o) {
      o = o || {};
      var group = h('div', { class: 'ed-seg', role: 'group', 'aria-label': o.label });
      choices.forEach(function (c) {
        var btn = h('button', { type: 'button', class: 'ed-seg__btn', 'aria-pressed': String(t.item[field] === c[0]), text: c[1], disabled: isLocked(t, field) });
        btn.addEventListener('click', function () {
          t.item[field] = c[0];
          group.querySelectorAll('.ed-seg__btn').forEach(function (b) { b.setAttribute('aria-pressed', String(b === btn)); });
          queueSave(t, field, c[0], { now: true, rerender: o.rerender });
        });
        group.appendChild(btn);
      });
      return h('div', { class: 'ed-field', 'data-key': t.path + ':' + field },
        o.label ? h('span', { class: 'ed-label', text: o.label }) : null, group,
        o.hint ? h('p', { class: 'ed-hint', text: o.hint }) : null,
        h('p', { class: 'ed-err', role: 'alert' }));
    }

    // Multi-select chips, optionally grouped: groups = [[groupName, [[value, label], ...]], ...]
    function chips(t, field, groups, o) {
      o = o || {};
      var selected = (t.item[field] || []).slice();
      var box = h('div', { class: 'ed-field st-chips', 'data-key': t.path + ':' + field },
        o.label ? h('span', { class: 'ed-label', text: o.label }) : null);
      groups.forEach(function (g) {
        var row = h('div', { class: 'st-chips__row' });
        g[1].forEach(function (c) {
          var on = selected.indexOf(c[0]) !== -1;
          var btn = h('button', { type: 'button', class: 'st-chip', 'aria-pressed': String(on), text: c[1], disabled: isLocked(t, field) });
          btn.addEventListener('click', function () {
            var i = selected.indexOf(c[0]);
            if (i === -1) { selected.push(c[0]); } else { selected.splice(i, 1); }
            btn.setAttribute('aria-pressed', String(i === -1));
            t.item[field] = selected.slice();
            queueSave(t, field, selected.slice(), { now: false });
          });
          row.appendChild(btn);
        });
        box.appendChild(h('div', { class: 'st-chips__group' }, g[0] ? h('span', { class: 'st-chips__name', text: g[0] }) : null, row));
      });
      box.appendChild(h('p', { class: 'ed-err', role: 'alert' }));
      return box;
    }

    function button(text, onClick, o) {
      o = o || {};
      return h('button', { type: 'button', class: o.class || 'btn btn--ghost ed-btn', onclick: onClick, disabled: !!o.disabled,
                           title: o.title || null, 'aria-label': o.aria || null, text: text });
    }

    function iconButton(symbol, aria, onClick, disabled) {
      return h('button', { type: 'button', class: 'ed-icon', 'aria-label': aria, title: aria, onclick: onClick, disabled: !!disabled, text: symbol });
    }

    function note(text) { return h('p', { class: 'ed-note', text: text }); }

    // Image through the server (10 MB or less): POST <path>upload/<field>/
    // o: maxMb, box (resize a bigger image to this first; see shrinkImage), wide, hint.
    function imageField(t, field, labelText, o) {
      o = o || {};
      var status = h('span', { class: 'ed-upload__status', role: 'status' });
      var file = h('input', { type: 'file', accept: 'image/*', class: 'ed-upload__file', disabled: isLocked(t, field) });
      file.id = nextId();
      var preview = t.item[field]
        ? h('img', { class: 'ed-upload__img' + (o.wide ? ' st-img--wide' : ''), src: t.item[field], alt: '' })
        : h('span', { class: 'ed-upload__empty' + (o.wide ? ' st-img--wide' : ''), text: 'No image' });
      function send(form) {
        status.textContent = form.has('clear') ? 'Removing…' : 'Uploading…';
        setSave('busy', 'Uploading…');
        return api(t.path + 'upload/' + field + '/', { form: form }).then(function (res) {
          if (!res.ok) { status.textContent = res.data.error || 'Upload failed.'; setSave('error', 'Upload failed.'); return; }
          if (res.data.item) { merge(t, res.data.item); }
          if (opts.onSaved) { opts.onSaved(t, res.data); }
          setSave('ok', 'Saved');
          if (opts.render) { opts.render(); }
        });
      }
      file.addEventListener('change', function () {
        var chosen = file.files && file.files[0];
        if (!chosen) { return; }
        var max = o.maxMb || 10;
        // With o.box (the size Cloudinary keeps for this field), an image over the limit is resized first.
        var ready = o.box ? shrinkImage(chosen, { maxMb: max, box: o.box }) : Promise.resolve(chosen);
        if (o.box && chosen.size > max * MB) { status.textContent = 'Resizing…'; }
        ready.then(function (upload) {
          if (upload.size > max * MB) {
            status.textContent = 'Too big: images can be up to ' + max + ' MB.' + (o.box ? ' This one couldn’t be resized here, so export it smaller.' : '');
            file.value = '';
            return;
          }
          var form = new FormData();
          form.append('file', upload, upload.name);
          send(form);
          if (upload !== chosen) { status.textContent = 'Resized ' + sizeText(chosen.size) + ' → ' + sizeText(upload.size) + '. Uploading…'; }
        });
      });
      var remove = t.item[field] && !isLocked(t, field) ? button('Remove', function () {
        var form = new FormData();
        form.append('clear', '1');
        send(form);
      }, { class: 'ed-link' }) : null;
      return h('div', { class: 'ed-field ed-upload' },
        labelText ? h('span', { class: 'ed-label', text: labelText }) : null,
        h('div', { class: 'ed-upload__row' }, preview,
          h('div', { class: 'ed-upload__actions' },
            h('label', { class: 'btn btn--ghost ed-btn' + (isLocked(t, field) ? ' is-disabled' : ''), for: file.id, text: t.item[field] ? 'Replace' : 'Upload image' }),
            file, remove, status)),
        o.hint ? h('p', { class: 'ed-hint', text: o.hint }) : null);
    }

    // ---- direct uploads (browser -> Cloudinary; see projects/direct_upload.py)

    var uploading = 0;

    // Asks `signPath` for a signature, sends the file straight to Cloudinary and resolves with
    // Cloudinary's signed reference, which the server verifies before saving it.
    // onProgress(percent) is called while the file goes up.
    function directUpload(signPath, file, onProgress) {
      uploading += 1;
      return api(signPath, { body: {} }).then(function (res) {
        if (!res.ok) { throw new Error(res.data.error || 'Couldn’t start the upload.'); }
        var sig = res.data;
        return new Promise(function (resolve, reject) {
          var body = new FormData();
          Object.keys(sig.params).forEach(function (k) { body.append(k, sig.params[k]); });
          body.append('api_key', sig.api_key);
          body.append('file', file);
          var xhr = new XMLHttpRequest();
          xhr.open('POST', sig.upload_url);
          xhr.upload.addEventListener('progress', function (e) {
            if (e.lengthComputable && onProgress) { onProgress(Math.round(e.loaded / e.total * 100)); }
          });
          xhr.addEventListener('load', function () {
            var data = {};
            try { data = JSON.parse(xhr.responseText); } catch (err) { /* handled below */ }
            if (xhr.status >= 200 && xhr.status < 300 && data.public_id) {
              resolve(data.resource_type + '/' + data.type + '/v' + data.version + '/' + data.public_id + '.' + data.format + '#' + data.signature);
            } else {
              reject(new Error((data.error && data.error.message) || 'Cloudinary refused the upload (' + xhr.status + ').'));
            }
          });
          xhr.addEventListener('error', function () { reject(new Error('Network error while uploading. Check your connection and try again.')); });
          xhr.send(body);
        });
      }).then(function (ref) { uploading -= 1; return ref; }, function (err) { uploading -= 1; throw err; });
    }

    // Compressing counts as uploading, so leaving mid-way asks first (a video can take minutes).
    function busyWhile(shrink) {
      return function (file, o) {
        uploading += 1;
        return shrink(file, o).then(function (out) { uploading -= 1; return out; }, function (err) { uploading -= 1; throw err; });
      };
    }

    window.addEventListener('beforeunload', function (e) {
      if (uploading) { e.preventDefault(); e.returnValue = ''; }
    });

    // ---- reordering

    function dragHandle(kind, locked) {
      return h('span', { class: 'ed-handle', 'aria-hidden': 'true', title: 'Drag to move', 'data-handle': kind,
                         draggable: locked ? null : 'true', text: '⠇⠇⠇' });
    }

    // onMove(newIds) is called with the list's ids in their new order.
    function arrows(ids, index, noun, onMove, locked) {
      function move(delta) {
        var next = ids.slice();
        var j = index + delta;
        var tmp = next[index]; next[index] = next[j]; next[j] = tmp;
        onMove(next);
      }
      return [
        iconButton('↑', 'Move ' + noun + ' up', function () { move(-1); }, locked || index === 0),
        iconButton('↓', 'Move ' + noun + ' down', function () { move(1); }, locked || index === ids.length - 1)
      ];
    }

    // Children marked data-drag="<kind>" data-id="<id>" can be dragged by their [data-handle="<kind>"].
    // onDrop(ids, list) gets the list's ids in their new order. o.across: cards can also move to another
    // list of the same kind that has o.across (e.g. survey questions between pages); the list a card
    // lands in reports the drop. o.locked: no dragging at all.
    function enableDrag(list, kind, onDrop, o) {
      o = o || {};
      if (o.locked) { return; }
      list.studioDrop = { onDrop: onDrop, across: !!o.across };
      list.addEventListener('dragstart', function (e) {
        var handle = e.target.closest && e.target.closest('[data-handle="' + kind + '"]');
        var card = handle && handle.closest('[data-drag="' + kind + '"]');
        if (!card || dragging) { return; }
        dragging = { card: card, kind: kind, list: list, onDrop: onDrop, across: !!o.across };
        card.classList.add('is-dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', card.dataset.id);
        if (e.dataTransfer.setDragImage) { e.dataTransfer.setDragImage(card, 24, 24); }
      });
      list.addEventListener('dragover', function (e) {
        if (!dragging || dragging.kind !== kind) { return; }
        if (dragging.list !== list && !(dragging.across && o.across)) { return; }
        e.preventDefault();
        var cards = Array.prototype.filter.call(list.children, function (c) { return c.dataset.drag === kind && c !== dragging.card; });
        var after = cards.filter(function (c) { var b = c.getBoundingClientRect(); return e.clientY < b.top + b.height / 2; })[0];
        if (after) { list.insertBefore(dragging.card, after); } else { list.appendChild(dragging.card); }
      });
      list.addEventListener('drop', function (e) { if (dragging) { e.preventDefault(); } });
    }

    document.addEventListener('dragend', function () {
      if (!dragging) { return; }
      var d = dragging;
      dragging = null;
      d.card.classList.remove('is-dragging');
      var list = d.card.parentElement;
      var drop = list && list.studioDrop ? list.studioDrop.onDrop : d.onDrop;
      var ids = Array.prototype.filter.call(list.children, function (c) { return c.dataset.drag === d.kind; })
        .map(function (c) { return Number(c.dataset.id); });
      drop(ids, list);
    });

    return {
      h: h, clear: clear, api: api, setSave: setSave, queueSave: queueSave, flush: flush, flushAll: flushAll, act: act,
      input: input, select: select, toggle: toggle, segmented: segmented, chips: chips, imageField: imageField,
      button: button, iconButton: iconButton, note: note, wrap: wrap, grow: grow, fieldError: fieldError,
      dragHandle: dragHandle, arrows: arrows, enableDrag: enableDrag, directUpload: directUpload,
      shrinkImage: busyWhile(shrinkImage), shrinkVideo: busyWhile(shrinkVideo), sizeText: sizeText
    };
  }

  window.StudioKit = { create: create, h: h, shrinkImage: shrinkImage, shrinkVideo: shrinkVideo };
})();
