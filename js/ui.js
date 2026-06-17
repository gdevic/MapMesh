/* =============================================================================
 * ui.js — All panel/modal DOM: layers, inspector, comparison, presets, share,
 * files, basemap, help. Subscribes to the store and re-renders; pushes user
 * edits back into the store/overlay. The `app` object provides map-level hooks
 * (toast, centerOn, split). No geometry math lives here.
 * ===========================================================================*/
(function (root) {
  'use strict';
  var Geo = root.Geo, Outline = root.Outline;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var lastFocus = null;   // element focused before a modal opened (restored on close)

  function UI(store, overlay, presets, app) {
    this.store = store; this.overlay = overlay; this.presets = presets; this.app = app;
    this.tool = 'select';
    this._collection = 'countries';   // active preset picker collection: 'countries' | 'states'
  }

  UI.prototype.init = function () {
    var self = this, store = this.store;
    this._bindToolbar();
    this._bindModals();
    this._bindEmpty();
    store.on('outlines', function () { self.renderLayers(); self.renderInspector(); self.renderCompare(); });
    store.on('selection', function () { self.renderLayers(); self.renderInspector(); self.syncToolbar(); });
    store.on('settings', function () { self.syncToolbar(); self.refreshMeasurements(); });
    store.on('loaded', function () { self.renderAll(); });
    this.renderAll();
  };
  UI.prototype.renderAll = function () { this.renderLayers(); this.renderInspector(); this.renderCompare(); this.syncToolbar(); this.updateStorageNote(); };

  // ----------------------------------------------------------- toolbar -----
  UI.prototype._bindToolbar = function () {
    var self = this, store = this.store;
    $$('.tool').forEach(function (b) { b.addEventListener('click', function () { self.setTool(b.dataset.tool); }); });
    $$('#mode-toggle button').forEach(function (b) {
      b.addEventListener('click', function () {
        var mode = b.dataset.mode;
        store.setSetting('defaultMode', mode);
        var o = store.selected();
        if (o && o.mode !== mode) { store.snapshot(); o.mode = mode; o._pixelRings = null; store.touch(); }
        self.overlay.render(); self.syncToolbar(); self.renderInspector();
      });
    });
    $$('#units-toggle button').forEach(function (b) {
      b.addEventListener('click', function () { store.setSetting('units', b.dataset.units); });
    });
    $('#btn-presets').addEventListener('click', function () { self.openPresets(); });
    $('#btn-states').addEventListener('click', function () { self.openStates(); });
    $('#btn-split').addEventListener('click', function () { self.app.toggleSplit(); self.syncToolbar(); });
    $('#btn-share').addEventListener('click', function () { self.openShare(); });
    $('#btn-menu').addEventListener('click', function () { self.openMenu(); });
    $('#btn-help').addEventListener('click', function () { self.openHelp(); });
    $('#btn-clear').addEventListener('click', function () {
      if (!store.outlines.length) return;
      if (confirm('Remove all ' + store.outlines.length + ' outline(s)?')) { store.clearAll(); self.overlay.render(); }
    });
    $('#btn-undo').addEventListener('click', function () { if (store.undo()) self.overlay.render(); });
    $('#open-verify').addEventListener('click', function (e) { e.preventDefault(); window.open('./tests/verify.html', '_blank'); });
    $('#clear-storage').addEventListener('click', function (e) {
      e.preventDefault();
      if (!confirm('Erase all MapMesh data saved in this browser — outlines, saved sets and settings — and restart with the default split USA / Europe view?\n\nThis cannot be undone.')) return;
      self.store.clearStorage();
      location.replace(location.pathname + location.search); // drop any #share hash and reload clean
    });
  };

  UI.prototype.setTool = function (tool) {
    this.tool = tool;
    this.overlay.setTool(tool);
    $$('.tool').forEach(function (b) { b.classList.toggle('active', b.dataset.tool === tool); });
    var names = { select: 'Select / edit', polygon: 'Polygon — click vertices, double-click to close',
      freehand: 'Freehand — drag to draw', spline: 'Spline — click control points, double-click to close' };
    $('#hud-tool').textContent = tool === 'select' ? '' : names[tool];
  };

  UI.prototype.syncToolbar = function () {
    var store = this.store, o = store.selected();
    var mode = o ? o.mode : store.settings.defaultMode;
    $$('#mode-toggle button').forEach(function (b) { b.classList.toggle('active', b.dataset.mode === mode); });
    $$('#units-toggle button').forEach(function (b) { b.classList.toggle('active', b.dataset.units === store.settings.units); });
    $('#btn-split').classList.toggle('active', this.app.isSplit());
    $$('.tool').forEach(function (b) { b.classList.toggle('active', b.dataset.tool === this.tool); }, this);
  };

  // ----------------------------------------------------------- layers ------
  UI.prototype.renderLayers = function () {
    var store = this.store, list = $('#layer-list'), self = this;
    var st = list.scrollTop;                 // preserve scroll across the rebuild
    list.innerHTML = '';
    $('#layers-empty').hidden = store.outlines.length > 0;
    // newest on top
    store.outlines.slice().reverse().forEach(function (o) {
      var li = document.createElement('li');
      li.className = 'layer-row' + (o.id === store.selectedId ? ' sel' : '');
      li.dataset.id = o.id;
      li.innerHTML =
        '<button class="vis" title="Toggle visibility" aria-pressed="' + o.visible + '" aria-label="' + (o.visible ? 'Hide ' : 'Show ') + esc(o.name) + '">' + eye(o.visible) + '</button>' +
        '<span class="swatch" style="background:' + esc(o.style.fill) + '"></span>' +
        '<span class="lname"><b>' + esc(o.name) + '</b><small>' + (o.curve === 'spline' ? 'spline · ' : '') + o.vertexCount() + ' pts' + (o.locked ? ' · <span class="lk">locked</span>' : '') + '</small></span>' +
        '<span class="lmeta"><span class="badge ' + (o.mode === 'fixedpixel' ? 'fp">FIX' : 'tp">TRUE') + '</span><br>' + Geo.formatArea(o.reportedArea(), store.settings.units) + '</span>';
      li.addEventListener('click', function (e) { if (e.target.closest('.vis')) return; store.select(o.id); });
      li.querySelector('.vis').addEventListener('click', function (e) {
        e.stopPropagation(); o.visible = !o.visible; store.touch(); self.overlay.render();
      });
      li.addEventListener('dblclick', function () { self.app.centerOnOutline(o); });
      var nb = li.querySelector('.lname b');
      if (nb) { nb.title = 'Double-click to rename'; nb.addEventListener('dblclick', function (e) { e.stopPropagation(); self.startRename(li, o); }); }
      list.appendChild(li);
    });
    list.scrollTop = st;
  };

  // Inline rename from the layer list (double-click the name).
  UI.prototype.startRename = function (li, o) {
    var self = this, nameEl = li.querySelector('.lname b'); if (!nameEl) return;
    var input = document.createElement('input');
    input.className = 'rename-input'; input.value = o.name; input.setAttribute('aria-label', 'Rename outline');
    nameEl.replaceWith(input);
    input.focus(); input.select();
    var done = false;
    function finish(commit) {
      if (done) return; done = true;
      var v = (input.value || '').trim();
      if (commit && v && v !== o.name) { self.store.snapshot(); o.name = v; self.store.touch(); }
      self.renderLayers(); self.renderInspector(); self.updateCompareLabels(); self.overlay.render();
    }
    input.addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', function () { finish(true); });
    input.addEventListener('click', function (e) { e.stopPropagation(); });
  };

  // ----------------------------------------------------------- inspector ---
  UI.prototype.renderInspector = function () {
    var store = this.store, o = store.selected(), sec = $('#inspector');
    if (!o) { sec.hidden = true; return; }
    sec.hidden = false;
    var u = store.settings.units, self = this;
    var body = $('#inspector-body');
    var isPreset = o.meta && o.meta.presetIso;
    body.innerHTML =
      '<div class="field"><input class="input" id="ins-name" value="' + esc(o.name) + '" /></div>' +
      '<div class="field row">' +
        '<div><label>Stroke</label><input type="color" id="ins-stroke" value="' + hex(o.style.stroke) + '"></div>' +
        '<div><label>Fill</label><input type="color" id="ins-fill" value="' + hex(o.style.fill) + '"></div>' +
        '<div class="flex"><label>Fill opacity</label><input type="range" id="ins-alpha" min="0" max="1" step="0.05" value="' + o.style.fillAlpha + '"></div>' +
      '</div>' +
      '<div class="field"><label>Rotation <span class="muted" style="font-weight:400">— Ctrl + wheel over the shape</span></label>' +
        '<div class="row rot-row">' +
          '<input type="range" id="ins-rot" min="0" max="360" step="1" value="' + Math.round(o.rotation || 0) + '">' +
          '<span class="rot-val" id="ins-rotval">' + Math.round(o.rotation || 0) + '°</span>' +
          '<button class="chip sm" id="ins-rotreset" title="Reset to the original orientation">Reset</button>' +
        '</div>' +
      '</div>' +
      '<div class="field row">' +
        '<div class="flex"><label>Mode</label><div class="seg mini" id="ins-mode">' +
          '<button data-mode="truesize"' + (o.mode === 'truesize' ? ' class="active"' : '') + '>True-size</button>' +
          '<button data-mode="fixedpixel"' + (o.mode === 'fixedpixel' ? ' class="active"' : '') + '>Fixed-pixel</button></div></div>' +
        '<div class="flex"><label>Shape</label><div class="seg mini" id="ins-curve">' +
          '<button data-curve="polygon"' + (o.curve === 'polygon' ? ' class="active"' : '') + '>Polygon</button>' +
          '<button data-curve="spline"' + (o.curve === 'spline' ? ' class="active"' : '') + '>Spline</button></div></div>' +
      '</div>' +
      metricsHTML(o, u) +
      '<p class="note tip" id="ins-modenote">' + modeNote(o) + '</p>' +
      (o.locked ? '<p class="note locked-note">Locked — handles hidden and vertex editing off. Drag the body to move it; unlock to edit points.</p>' : '') +
      '<div class="btn-row">' +
        '<button class="chip' + (o.locked ? ' on' : '') + '" id="ins-lock" aria-pressed="' + o.locked + '" title="Hide handles so you can drag the whole outline without snagging a vertex (L)">' + lockSvg(o.locked) + (o.locked ? 'Unlock outline' : 'Lock outline') + '</button>' +
        '<button class="chip" id="ins-center">Center map</button>' +
        (isPreset ? '<button class="chip" id="ins-detail50" data-res="50m">Detail ↑ (50m)</button><button class="chip" id="ins-detail10" data-res="10m">Max (10m)</button>' : '') +
      '</div>';

    // snapshot the pre-edit state ONCE per focus gesture (not per keystroke) so
    // recolor/rename/opacity are undoable without flooding the undo ring.
    var armed = false, arm = function () { armed = true; }, snap = function () { if (armed) { store.snapshot(); armed = false; } };
    ['#ins-name', '#ins-stroke', '#ins-fill', '#ins-alpha', '#ins-rot'].forEach(function (s) {
      var c = $(s, body); if (c) { c.addEventListener('focus', arm); c.addEventListener('blur', function () { armed = false; }); }
    });
    $('#ins-rot', body).addEventListener('input', function () { snap(); o.rotation = parseFloat(this.value) || 0; $('#ins-rotval', body).textContent = Math.round(o.rotation) + '°'; store.touch({ quiet: true }); self.overlay.render(); });
    $('#ins-rotreset', body).addEventListener('click', function () { if (!o.rotation) return; store.snapshot(); o.rotation = 0; store.touch(); self.renderInspector(); self.overlay.render(); });
    $('#ins-name', body).addEventListener('input', function () { snap(); o.name = this.value || 'Outline'; store.touch({ quiet: true }); self.renderLayers(); self.updateCompareLabels(); self.overlay.render(); });
    $('#ins-stroke', body).addEventListener('input', function () { snap(); o.style.stroke = this.value; store.touch({ quiet: true }); self.overlay.render(); self.renderLayers(); });
    $('#ins-fill', body).addEventListener('input', function () { snap(); o.style.fill = this.value; store.touch({ quiet: true }); self.overlay.render(); self.renderLayers(); });
    $('#ins-alpha', body).addEventListener('input', function () { snap(); o.style.fillAlpha = parseFloat(this.value); store.touch({ quiet: true }); self.overlay.render(); });
    $$('#ins-mode button', body).forEach(function (b) { b.addEventListener('click', function () {
      if (o.mode === b.dataset.mode) return;
      store.snapshot(); o.mode = b.dataset.mode; o._pixelRings = null; store.touch();
      self.overlay.render(); self.renderInspector(); self.syncToolbar();
    }); });
    $$('#ins-curve button', body).forEach(function (b) { b.addEventListener('click', function () {
      if (o.curve === b.dataset.curve) return;
      store.snapshot(); o.curve = b.dataset.curve; o._cache = null; o._pixelRings = null; store.touch();
      self.overlay.render(); self.renderInspector();
    }); });
    $('#ins-lock', body).addEventListener('click', function () { self.toggleLock(o); });
    $('#ins-center', body).addEventListener('click', function () { self.app.centerOnOutline(o); });
    if (isPreset) {
      $$('#inspector-body .chip[data-res]').forEach(function (b) { b.addEventListener('click', function () { self.upgradeDetail(o, b); }); });
    }
    $('#ins-duplicate').onclick = function () { self.duplicate(o); };
    $('#ins-delete').onclick = function () { store.remove(o.id); self.overlay.render(); };
  };

  function metricsHTML(o, u) {
    var areaLabel = o.mode === 'fixedpixel' ? 'Area at this latitude' : 'Real-world area';
    return '<div class="metrics">' +
      '<div class="metric wide"><div class="k">' + areaLabel + '</div><div class="v" data-m="area">' + Geo.formatArea(o.reportedArea(), u) + '</div></div>' +
      '<div class="metric"><div class="k">Perimeter</div><div class="v" data-m="perim">' + Geo.formatLength(o.perimeter(), u) + '</div></div>' +
      '<div class="metric"><div class="k">≈ Square side</div><div class="v" data-m="side">' + Geo.formatLength(o.equivalentSquareSide(), u) + '</div></div>' +
      '<div class="metric"><div class="k">Compactness</div><div class="v" data-m="cmp">' + o.compactness().toFixed(2) + '</div></div>' +
      '<div class="metric"><div class="k">Centroid</div><div class="v" data-m="cen" style="font-size:12px">' + fmtLatLng(o.anchor) + '</div></div>' +
    '</div>';
  }
  function modeNote(o) {
    return o.mode === 'truesize'
      ? 'True-size: real area is held constant. Drag toward the poles and the outline grows on screen — the honest “true size of…” effect.'
      : 'Fixed-pixel: on-screen size is held constant. The area above is the real-world area this footprint covers at its current latitude &amp; zoom.';
  }

  // live-update just the numbers (called every overlay frame; cheap text writes)
  UI.prototype.refreshMeasurements = function () {
    var store = this.store, u = store.settings.units, o = store.selected();
    if (o && !$('#inspector').hidden) {
      var b = $('#inspector-body');
      set(b, '[data-m=area]', Geo.formatArea(o.reportedArea(), u));
      set(b, '[data-m=perim]', Geo.formatLength(o.perimeter(), u));
      set(b, '[data-m=side]', Geo.formatLength(o.equivalentSquareSide(), u));
      set(b, '[data-m=cmp]', o.compactness().toFixed(2));
      set(b, '[data-m=cen]', fmtLatLng(o.anchor));
      var rs = b.querySelector('#ins-rot');                 // reflect Ctrl+wheel rotation in the slider
      if (rs && document.activeElement !== rs) rs.value = Math.round(o.rotation || 0);
      set(b, '#ins-rotval', Math.round(o.rotation || 0) + '°');
    }
    // layer metas
    $$('#layer-list .layer-row').forEach(function (row) {
      var ol = store.get(row.dataset.id); if (!ol) return;
      var meta = row.querySelector('.lmeta');
      if (meta) meta.innerHTML = '<span class="badge ' + (ol.mode === 'fixedpixel' ? 'fp">FIX' : 'tp">TRUE') + '</span><br>' + Geo.formatArea(ol.reportedArea(), u);
    });
    this.refreshCompareNumbers();
  };

  UI.prototype.toggleLock = function (o) {
    if (!o) return;
    this.store.snapshot();
    o.locked = !o.locked;
    this.store.touch();
    this.overlay.render(); this.renderInspector(); this.renderLayers();
    this.app.toast(o.locked ? '“' + o.name + '” locked — handles hidden, drag the body to move it' : '“' + o.name + '” unlocked', '');
  };

  UI.prototype.duplicate = function (o) {
    var store = this.store;
    var copy = Outline.fromJSON(o.toJSON());
    copy.id = 'o' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36);
    copy.name = o.name + ' copy';
    copy.anchor = { lat: o.anchor.lat - 4, lng: o.anchor.lng + 4 };
    store.add(copy); this.overlay.render();
  };

  UI.prototype.upgradeDetail = function (o, btn) {
    var self = this, store = this.store, res = btn.dataset.res;
    var entry = this.presets._byIso[o.meta.presetIso];
    if (!entry) { this.app.toast('Preset source not found', 'err'); return; }
    btn.classList.add('busy'); btn.textContent = (res === '10m' ? 'Max…' : 'Detail…');
    this.presets.fetchHiRes(entry, res).then(function (rings) {
      btn.classList.remove('busy');
      if (!rings) { btn.textContent = (res === '10m' ? 'Max (10m)' : 'Detail ↑ (50m)'); self.app.toast('High-res unavailable — kept bundled 110m outline', 'err'); return; }
      store.snapshot();
      self.presets.applyGeometry(o, rings);
      o.meta.res = res;
      store.touch(); self.overlay.render(); self.renderInspector();
      self.app.toast('Upgraded ' + o.name + ' to ' + res + ' geometry', 'ok');
    });
  };

  // ----------------------------------------------------------- compare -----
  UI.prototype.renderCompare = function () {
    var store = this.store, body = $('#compare-body');
    if (store.outlines.length < 2) { body.innerHTML = '<p class="muted">Draw or add at least two outlines to compare their real sizes.</p>'; return; }
    var opts = store.outlines.map(function (o) { return { id: o.id, name: o.name }; });
    if (!store.get(store.compare[0])) store.compare[0] = store.selectedId || (opts[0] && opts[0].id);
    if (!store.get(store.compare[1])) store.compare[1] = pickOther(opts, store.compare[0]);
    body.innerHTML =
      '<div class="cmp-pickers">' +
        '<div><label class="muted" style="font-size:11px">This</label>' + sel('cmp-a', opts, store.compare[0]) + '</div>' +
        '<div><label class="muted" style="font-size:11px">fits inside</label>' + sel('cmp-b', opts, store.compare[1]) + '</div>' +
      '</div><div class="cmp-result" id="cmp-result"></div>';
    var self = this;
    $('#cmp-a', body).addEventListener('change', function () { store.compare[0] = this.value; self.renderCompareResult(); });
    $('#cmp-b', body).addEventListener('change', function () { store.compare[1] = this.value; self.renderCompareResult(); });
    this.renderCompareResult();
  };
  UI.prototype.renderCompareResult = function () {
    var store = this.store, u = store.settings.units;
    var a = store.get(store.compare[0]), b = store.get(store.compare[1]), box = $('#cmp-result');
    if (!box) return;
    if (!a || !b || a === b) { box.innerHTML = '<p class="muted">Pick two different outlines.</p>'; return; }
    var aA = a.reportedArea(), bA = b.reportedArea();
    var times = aA > 0 ? bA / aA : 0;
    var pa = aA + bA > 0 ? 100 * aA / (aA + bA) : 50;
    box.innerHTML =
      '<div class="cmp-big"><b>' + esc(b.name) + '</b> holds <b data-c="times">' + fmtTimes(times) + '×</b> <span class="muted">' + esc(a.name) + '</span></div>' +
      '<div class="cmp-bar"><i style="width:' + pa.toFixed(1) + '%;background:' + esc(a.style.fill) + '"></i><i style="width:' + (100 - pa).toFixed(1) + '%;background:' + esc(b.style.fill) + '"></i></div>' +
      '<div class="cmp-row"><span>' + esc(a.name) + ' <b data-c="aa">' + Geo.formatArea(aA, u) + '</b></span><span><b data-c="ba">' + Geo.formatArea(bA, u) + '</b> ' + esc(b.name) + '</span></div>' +
      '<div class="cmp-row"><span>Perimeter ratio</span><b data-c="pr">' + fmtTimes(b.perimeter() / (a.perimeter() || 1)) + '×</b></div>' +
      '<div class="cmp-row"><span>Linear scale (√area)</span><b data-c="ls">' + fmtTimes(Math.sqrt(times)) + '×</b></div>';
  };
  UI.prototype.refreshCompareNumbers = function () {
    var store = this.store, u = store.settings.units;
    var a = store.get(store.compare[0]), b = store.get(store.compare[1]); if (!a || !b || a === b) return;
    var box = $('#cmp-result'); if (!box) return;
    var aA = a.reportedArea(), bA = b.reportedArea(), times = aA > 0 ? bA / aA : 0;
    set(box, '[data-c=times]', fmtTimes(times) + '×'); set(box, '[data-c=aa]', Geo.formatArea(aA, u));
    set(box, '[data-c=ba]', Geo.formatArea(bA, u)); set(box, '[data-c=pr]', fmtTimes(b.perimeter() / (a.perimeter() || 1)) + '×');
    set(box, '[data-c=ls]', fmtTimes(Math.sqrt(times)) + '×');
    var bar = box.querySelector('.cmp-bar'); if (bar) { var pa = aA + bA > 0 ? 100 * aA / (aA + bA) : 50; bar.children[0].style.width = pa.toFixed(1) + '%'; bar.children[1].style.width = (100 - pa).toFixed(1) + '%'; }
  };
  // Patch the compare <option> labels + result in place (used on rename) so the
  // native <select>s aren't torn down on every keystroke.
  UI.prototype.updateCompareLabels = function () {
    var store = this.store;
    ['#cmp-a', '#cmp-b'].forEach(function (s) {
      var selEl = document.querySelector(s); if (!selEl) return;
      Array.prototype.forEach.call(selEl.options, function (opt) { var o = store.get(opt.value); if (o) opt.textContent = o.name; });
    });
    if (document.querySelector('#cmp-result')) this.renderCompareResult();
  };

  // ----------------------------------------------------------- modals ------
  UI.prototype._bindModals = function () {
    var self = this;
    $$('.modal-wrap').forEach(function (w) {
      w.addEventListener('click', function (e) { if (e.target === w || e.target.closest('[data-close]')) self.closeModals(); });
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') self.closeModals(); });
    // keep Tab focus within an open modal (lightweight focus trap)
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Tab') return;
      var modal = document.querySelector('.modal-wrap:not([hidden]) .modal'); if (!modal) return;
      var f = modal.querySelectorAll('input,select,textarea,button,a[href],[tabindex]:not([tabindex="-1"])');
      if (!f.length) return;
      var first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
    // share
    $('#share-copy').addEventListener('click', function () {
      var ta = $('#share-url'); ta.select();
      copyText(ta.value).then(function () { self.app.toast('Link copied', 'ok'); }, function () { self.app.toast('Press Ctrl+C to copy', ''); });
    });
    // menu / files
    $('#save-go').addEventListener('click', function () { self.saveNamed(); });
    $('#export-json').addEventListener('click', function () { self.exportJSON(); });
    $('#import-json').addEventListener('click', function () { $('#import-file').click(); });
    $('#import-file').addEventListener('change', function (e) { self.importJSON(e.target.files[0]); });
    // presets search
    $('#preset-search').addEventListener('input', function () { self.fillPresetList(this.value); });
  };
  UI.prototype.closeModals = function () {
    var any = $$('.modal-wrap').some(function (w) { return !w.hidden; });
    $$('.modal-wrap').forEach(function (w) { w.hidden = true; });
    if (any && lastFocus && lastFocus.focus) { try { lastFocus.focus(); } catch (e) {} lastFocus = null; }
  };
  function openModal(id) {
    lastFocus = document.activeElement;                 // remember opener to restore on close
    $$('.modal-wrap').forEach(function (w) { w.hidden = true; });
    var w = $(id); w.hidden = false;
    var f = w.querySelector('input,select,textarea,a[href],button:not([data-close])') || w.querySelector('.x');
    if (f) try { f.focus(); } catch (e) {}
  }

  UI.prototype.openPresets = function () { this.openPicker('countries'); };
  UI.prototype.openStates = function () { this.openPicker('states'); };
  UI.prototype.openPicker = function (collection) {
    var self = this; this._collection = collection;
    var isStates = collection === 'states';
    openModal('#modal-presets');
    var titleEl = document.querySelector('#modal-presets h3'); if (titleEl) titleEl.textContent = isStates ? 'Add a US state' : 'Add a country';
    var footEl = document.querySelector('#modal-presets .modal-foot small');
    if (footEl) footEl.textContent = isStates
      ? 'Bundled Natural Earth 1:50m US states & DC (50 states + District of Columbia).'
      : 'Bundled Natural Earth 1:110m + 50m micro-states. Upgrade any country to detailed geometry from the inspector.';
    var loaded = isStates ? this.presets._statesLoaded : this.presets._loaded;
    var loader = isStates ? this.presets.loadStates.bind(this.presets) : this.presets.load.bind(this.presets);
    var doFill = function () {
      var n = isStates ? self.presets.statesIndex.length : self.presets.index.length;
      $('#preset-search').placeholder = isStates
        ? 'Search ' + n + ' US states (e.g. Texas, CA)…'
        : 'Search ' + n + ' countries (e.g. Greenland, BRA, Africa)…';
      self.fillPresetList($('#preset-search').value); $('#preset-search').focus();
    };
    if (!loaded) {
      $('#preset-list').innerHTML = '<li class="muted">Loading…</li>';
      loader().then(doFill).catch(function () { $('#preset-list').innerHTML = '<li class="muted">Could not load data.</li>'; });
    } else doFill();
  };
  UI.prototype.fillPresetList = function (q) {
    var self = this, isStates = this._collection === 'states';
    var results = (isStates ? this.presets.searchStates(q) : this.presets.search(q)).slice(0, 300), list = $('#preset-list');
    list.innerHTML = '';
    results.forEach(function (e) {
      var li = document.createElement('li');
      var sub = isStates ? (e.region ? e.region + ' US' : 'United States') : (e.continent || '');
      var code = isStates ? (e.postal || '') : (e.iso || '');
      li.innerHTML = '<span class="pname">' + esc(e.name) + '</span><span class="pcont">' + esc(sub) + '</span><span class="pmeta">' + esc(code) + '</span>';
      li.addEventListener('click', function () { self.addPreset(e); });
      list.appendChild(li);
    });
    if (!results.length) list.innerHTML = '<li class="muted">No matches.</li>';
  };
  UI.prototype.addPreset = function (entry) {
    var store = this.store, n = store.outlines.length, isStates = this._collection === 'states';
    var opts = { mode: store.settings.defaultMode, paneId: this.app.activePane(),
      locked: true,   // presets are locked by default: drag/compare freely, no accidental vertex edits
      style: { stroke: Outline.nextColor(n), fill: Outline.nextColor(n), strokeWidth: 2, fillAlpha: 0.28 } };
    var o = isStates ? this.presets.stateToOutline(entry, opts) : this.presets.toOutline(entry, opts);
    store.add(o);
    this.app.centerOnOutline(o);
    this.overlay.render();
    this.closeModals();
    this.app.toast('Added ' + entry.name + ' (locked) — drag to compare; unlock to edit points', '');
  };

  UI.prototype.openShare = function () {
    var r = this.store.toShareURL();
    openModal('#modal-share');
    $('#share-url').value = r.url;
    $('#share-stat').textContent = r.packedBytes + ' B compressed (' + Math.round(r.rawBytes / r.packedBytes * 10) / 10 + '× from ' + r.rawBytes + ' B) · URL ' + r.length + ' chars';
    var warn = $('#share-warn');
    if (!r.ok) { warn.hidden = false; warn.textContent = 'This link is ' + r.length + ' chars, beyond the ~' + r.limit + '-char safe limit (some servers/proxies, e.g. Apache LimitRequestLine 8190, may reject it). It will still work in most modern browsers, but prefer Export .json for large sets.'; }
    else warn.hidden = true;
  };

  UI.prototype.openMenu = function () { openModal('#modal-menu'); this.fillSavedList(); };
  UI.prototype.fillSavedList = function () {
    var self = this, store = this.store, names = store.listNamed(), list = $('#saved-list');
    list.innerHTML = '';
    if (!names.length) { list.innerHTML = '<li class="muted">No saved sets yet.</li>'; return; }
    names.forEach(function (name) {
      var li = document.createElement('li');
      li.innerHTML = '<span class="pname">' + esc(name) + '</span><button class="link del">Delete</button>';
      li.querySelector('.pname').addEventListener('click', function () { store.loadNamed(name); self.overlay.render(); self.closeModals(); self.app.afterLoad(); self.app.toast('Loaded “' + name + '”', 'ok'); });
      li.querySelector('.del').addEventListener('click', function (e) { e.stopPropagation(); store.deleteNamed(name); self.fillSavedList(); });
      list.appendChild(li);
    });
  };
  UI.prototype.saveNamed = function () {
    var name = ($('#save-name').value || '').trim();
    if (!name) { this.app.toast('Enter a name', 'err'); return; }
    if (this.store.saveNamed(name)) { $('#save-name').value = ''; this.fillSavedList(); this.app.toast('Saved “' + name + '”', 'ok'); this.updateStorageNote(); }
    else this.app.toast('Save failed (storage full?)', 'err');
  };
  UI.prototype.exportJSON = function () {
    var blob = new Blob([JSON.stringify(this.store.toState(), null, 0)], { type: 'application/json' });
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob);
    a.download = 'mapmesh-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
    this.app.toast('Exported .json', 'ok');
  };
  UI.prototype.importJSON = function (file) {
    if (!file) return; var self = this, reader = new FileReader();
    reader.onload = function () {
      try { self.store.loadState(JSON.parse(reader.result)); self.overlay.render(); self.closeModals(); self.app.afterLoad(); self.app.toast('Imported ' + file.name, 'ok'); }
      catch (e) { self.app.toast('Import failed: ' + e.message, 'err'); }
    };
    reader.readAsText(file);
  };

  UI.prototype.openHelp = function () {
    openModal('#modal-help');
    $('#help-body').innerHTML = helpHTML();
  };

  UI.prototype._bindEmpty = function () {
    var self = this;
    $('#empty-country').addEventListener('click', function (e) { e.preventDefault(); self.openPresets(); });
  };

  UI.prototype.updateStorageNote = function () {
    var n = this.store.listNamed().length;
    $('#storage-note').textContent = n ? n + ' saved set' + (n > 1 ? 's' : '') : 'autosaved';
  };

  // ----------------------------------------------------------- helpers -----
  function set(root, sel, txt) { var e = root && root.querySelector(sel); if (e) e.textContent = txt; }
  function sel(id, opts, val) {
    return '<select id="' + id + '" class="input">' + opts.map(function (o) {
      return '<option value="' + o.id + '"' + (o.id === val ? ' selected' : '') + '>' + esc(o.name) + '</option>';
    }).join('') + '</select>';
  }
  function pickOther(opts, id) { for (var i = 0; i < opts.length; i++) if (opts[i].id !== id) return opts[i].id; return id; }
  function eye(v) {
    return v
      ? '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>'
      : '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3l18 18M10.6 10.7a3 3 0 004 4M9.9 5.2A9.7 9.7 0 0112 5c6 0 10 7 10 7a17 17 0 01-3.2 3.8M6.1 6.2A17 17 0 002 12s4 7 10 7a9.6 9.6 0 003.9-.8"/></svg>';
  }
  function lockSvg(locked) {
    var body = '<rect x="5" y="11" width="14" height="9" rx="2"/>';
    var shackle = locked ? '<path d="M8 11V8a4 4 0 018 0v3"/>' : '<path d="M8 11V7.5A4 4 0 0115 5.3"/>';
    return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + body + shackle + '</svg>';
  }
  function fmtLatLng(p) {
    var ns = p.lat >= 0 ? 'N' : 'S', ew = p.lng >= 0 ? 'E' : 'W';
    return Math.abs(p.lat).toFixed(2) + '°' + ns + ' ' + Math.abs(p.lng).toFixed(2) + '°' + ew;
  }
  function fmtTimes(x) { if (!isFinite(x)) return '∞'; if (x >= 100) return Math.round(x).toLocaleString(); if (x >= 10) return x.toFixed(1); return x.toFixed(2); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
  function hex(c) { return /^#([0-9a-f]{6})$/i.test(c) ? c : '#2563eb'; }
  function copyText(t) {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(t);
    return new Promise(function (res, rej) { try { document.execCommand('copy'); res(); } catch (e) { rej(e); } });
  }
  function helpHTML() {
    return '<p>MapMesh lets you trace outlines, <b>detach</b> them from their location, and overlay them anywhere to compare <b>real-world</b> sizes — correcting for the way Mercator inflates area toward the poles.</p>' +
      '<h4>Drawing</h4><div class="kb">' +
      '<kbd>V</kbd><span>Select &amp; edit. Drag an outline to move it; drag a white handle to move a vertex; drag a faint mid-handle to add one; double-click a handle to delete it.</span>' +
      '<kbd>P</kbd><span>Polygon — click to place vertices, double-click (or click the first point) to close.</span>' +
      '<kbd>F</kbd><span>Freehand — press and drag to draw, release to finish.</span>' +
      '<kbd>S</kbd><span>Spline — click control points for a smooth Catmull-Rom curve.</span></div>' +
      '<h4>Presets</h4><p>Add any <b>Country</b> or US <b>State</b> from the toolbar (real Natural Earth outlines). Presets come in <b>locked</b> so you can drag and compare them without snagging a vertex — unlock from the inspector (or <kbd>L</kbd>) to edit points; upgrade a country to detailed geometry with <b>Detail ↑</b>.</p>' +
      '<h4>The two projection modes</h4>' +
      '<p><b>True-size</b> keeps the real area fixed and rescales the outline on screen as you drag it to a new latitude — so dragging Greenland to the equator visibly shrinks it. <b>Fixed-pixel</b> keeps the on-screen size fixed and instead reports the latitude-corrected real area of that footprint.</p>' +
      '<h4>Compare</h4><p>Use the Compare panel to see how many times one outline fits inside another, with area, perimeter and linear-scale ratios.</p>' +
      '<h4>Rotate</h4><p>With an outline selected, use the <b>Rotation</b> slider in the inspector (or <b>Ctrl + mouse-wheel</b> while the cursor is over the shape — hold Shift for 1° steps) to spin it; <b>Reset</b> returns it to its original orientation. Rotation is area-preserving, so the measurements don’t change.</p>' +
      '<h4>Maps</h4><p>Each map has its own <b>Search</b> box (top-left, place geocoding) and <b>Layers</b> switcher (top-right) for <b>OpenStreetMap</b>, <b>Streets</b>, <b>Satellite</b>, <b>Light</b>, <b>Dark</b> or <b>No basemap</b> — set independently for the left and right views. <b>Rename</b> an outline from the inspector or by double-clicking its name in the Outlines panel.</p>' +
      '<h4>Save &amp; share</h4><p>Everything autosaves to your browser. Save named sets, export/import <code>.json</code>, or copy a <b>Share</b> link with the whole state compressed into the URL (no server).</p>' +
      '<div class="kb"><kbd>L</kbd><span>Lock / unlock the selected outline — hides its handles so you can drag the whole shape without snagging a vertex</span><kbd>Ctrl/⌘ Z</kbd><span>Undo</span><kbd>Del</kbd><span>Delete selected</span><kbd>Esc</kbd><span>Cancel drawing / close dialog</span></div>' +
      '<p class="muted" style="margin-top:14px">Area uses geodesic spherical-excess math, not the wrong shoelace-on-lat/lng. <a href="./tests/verify.html" target="_blank">Open the verification harness ↗</a></p>' +
      '<p class="muted">Open source at <a href="https://github.com/gdevic/MapMesh" target="_blank" rel="noopener">github.com/gdevic/MapMesh ↗</a> · live demo at <a href="https://baltazarstudios.com/experiments/MapMesh/" target="_blank" rel="noopener">baltazarstudios.com ↗</a></p>';
  }

  root.UI = UI;
}(typeof self !== 'undefined' ? self : this));
