/* =============================================================================
 * store.js — Single source of application state + persistence + sharing.
 *
 * A tiny observable store. UI subscribes to 'change' and re-renders. The store
 * owns the outline list, selection, comparison pair, settings, and per-pane map
 * views. It also handles: LocalStorage autosave + named sets, JSON file
 * export/import, an undo/redo ring, and the compressed share-URL.
 * No DOM, no Leaflet.
 * ===========================================================================*/
(function (root) {
  'use strict';
  var Outline = root.Outline;
  var LZ = root.LZString; // vendored; used for share-URL compression

  var LS = {
    sets: 'mapmesh.sets.v1',
    autosave: 'mapmesh.autosave.v1',
    settings: 'mapmesh.settings.v1'
  };
  // Conservative cross-browser URL ceiling. Modern browsers allow far more, but
  // some proxies/old IE cap ~2000 and Apache's default LimitRequestLine is 8190.
  // We warn past this and tell the user to use file export instead.
  var URL_WARN = 8000;

  function Store() {
    this._handlers = {};
    this.outlines = [];
    this.selectedId = null;
    this.compare = [null, null];     // two outline ids for ratio comparison
    this.settings = {
      units: 'metric',               // 'metric' | 'imperial'
      defaultMode: 'truesize',       // new-outline default
      basemap: 'osm',
      splitView: true,                // default: split — USA (left) vs Europe (right)
      showHandles: true,
      showGraticuleHint: true
    };
    this.views = {                   // per-pane saved camera (refined by fitBounds on a fresh start)
      a: { center: [37.5, -96], zoom: 3.4 },   // left pane: contiguous USA
      b: { center: [47.5, 10], zoom: 3.4 }     // right pane: Europe
    };
    this._undo = [];
    this._redo = [];
    this._saveTimer = null;
  }

  // --- pub/sub -------------------------------------------------------------
  Store.prototype.on = function (evt, cb) {
    (this._handlers[evt] = this._handlers[evt] || []).push(cb); return this;
  };
  Store.prototype.emit = function (evt, payload) {
    (this._handlers[evt] || []).forEach(function (cb) { cb(payload); });
    if (evt !== 'change') this.emit('change', payload);
  };

  // --- outline CRUD --------------------------------------------------------
  Store.prototype.add = function (outline, opts) {
    opts = opts || {};
    if (!opts.noSnapshot) this.snapshot();
    this.outlines.push(outline);
    this.selectedId = outline.id;
    this.autosave();
    this.emit('outlines');
    return outline;
  };
  Store.prototype.remove = function (id) {
    this.snapshot();
    this.outlines = this.outlines.filter(function (o) { return o.id !== id; });
    if (this.selectedId === id) this.selectedId = this.outlines.length ? this.outlines[this.outlines.length - 1].id : null;
    this.compare = this.compare.map(function (c) { return c === id ? null : c; });
    this.autosave();
    this.emit('outlines');
  };
  Store.prototype.get = function (id) {
    for (var i = 0; i < this.outlines.length; i++) if (this.outlines[i].id === id) return this.outlines[i];
    return null;
  };
  Store.prototype.selected = function () { return this.get(this.selectedId); };
  Store.prototype.select = function (id) { this.selectedId = id; this.emit('selection'); };

  // Call after mutating an outline in place (drag/edit/style) to notify + save.
  Store.prototype.touch = function (opts) {
    opts = opts || {};
    if (!opts.quiet) this.emit('outlines');
    this.autosave();
  };

  Store.prototype.setSetting = function (k, v) { this.settings[k] = v; this.persistSettings(); this.emit('settings'); };

  // --- undo / redo (state snapshots) --------------------------------------
  Store.prototype.snapshot = function () {
    this._undo.push(this._serializeOutlines());
    if (this._undo.length > 60) this._undo.shift();
    this._redo.length = 0;
  };
  Store.prototype.undo = function () {
    if (!this._undo.length) return false;
    this._redo.push(this._serializeOutlines());
    this._restoreOutlines(this._undo.pop());
    this.autosave(); this.emit('outlines'); return true;
  };
  Store.prototype.redo = function () {
    if (!this._redo.length) return false;
    this._undo.push(this._serializeOutlines());
    this._restoreOutlines(this._redo.pop());
    this.autosave(); this.emit('outlines'); return true;
  };
  Store.prototype._serializeOutlines = function () {
    return JSON.stringify({ o: this.outlines.map(function (o) { return o.toJSON(); }), sel: this.selectedId, cmp: this.compare });
  };
  Store.prototype._restoreOutlines = function (json) {
    var d = JSON.parse(json);
    this.outlines = d.o.map(Outline.fromJSON);
    this.selectedId = d.sel; this.compare = d.cmp || [null, null];
  };

  // --- full-state (de)serialization ---------------------------------------
  Store.prototype.toState = function () {
    return {
      v: 1, app: 'mapmesh',
      settings: this.settings,
      views: this.views,
      selectedId: this.selectedId,
      compare: this.compare,
      outlines: this.outlines.map(function (o) { return o.toJSON(); })
    };
  };
  Store.prototype.loadState = function (state, opts) {
    opts = opts || {};
    if (!state || state.app !== 'mapmesh') throw new Error('Not a MapMesh state file.');
    if (state.settings) this.settings = Object.assign(this.settings, state.settings);
    if (state.views) this.views = Object.assign(this.views, state.views);
    this.outlines = (state.outlines || []).map(Outline.fromJSON);
    this.selectedId = state.selectedId || (this.outlines[0] && this.outlines[0].id) || null;
    this.compare = state.compare || [null, null];
    // sanitize dangling references from stale/malformed files or share URLs
    var self = this;
    if (!this.get(this.selectedId)) this.selectedId = (this.outlines[0] && this.outlines[0].id) || null;
    this.compare = this.compare.map(function (id) { return self.get(id) ? id : null; });
    this._undo.length = this._redo.length = 0;
    if (!opts.silent) this.emit('loaded');
  };

  // --- LocalStorage --------------------------------------------------------
  Store.prototype.autosave = function () {
    var self = this;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(function () {
      try { localStorage.setItem(LS.autosave, JSON.stringify(self.toState())); }
      catch (e) {
        // quota exceeded / storage disabled (private mode). Warn once so the
        // user knows the always-on safety net is gone and can Export .json.
        if (!self._autosaveWarned) { self._autosaveWarned = true; self.emit('autosave-failed'); }
      }
    }, 400);
  };
  Store.prototype.restoreAutosave = function () {
    try {
      var raw = localStorage.getItem(LS.autosave);
      if (raw) { this.loadState(JSON.parse(raw), { silent: true }); return true; }
    } catch (e) {}
    return false;
  };
  Store.prototype.persistSettings = function () {
    try { localStorage.setItem(LS.settings, JSON.stringify(this.settings)); } catch (e) {}
  };
  Store.prototype.restoreSettings = function () {
    try { var s = localStorage.getItem(LS.settings); if (s) this.settings = Object.assign(this.settings, JSON.parse(s)); } catch (e) {}
  };
  // Named sets (a small library of saved comparisons).
  Store.prototype._sets = function () { try { return JSON.parse(localStorage.getItem(LS.sets) || '{}'); } catch (e) { return {}; } };
  Store.prototype.saveNamed = function (name) {
    var sets = this._sets(); sets[name] = this.toState();
    try { localStorage.setItem(LS.sets, JSON.stringify(sets)); return true; } catch (e) { return false; }
  };
  Store.prototype.listNamed = function () { return Object.keys(this._sets()); };
  Store.prototype.loadNamed = function (name) { var s = this._sets()[name]; if (s) this.loadState(s); return !!s; };
  Store.prototype.deleteNamed = function (name) {
    var sets = this._sets(); delete sets[name];
    try { localStorage.setItem(LS.sets, JSON.stringify(sets)); } catch (e) {}
  };

  // --- Share URL (compressed) ---------------------------------------------
  // We JSON-encode the full state and compress with lz-string into the URL
  // hash (#s=...). Compression typically gives 5-15x on this JSON. We report
  // the length and refuse silently-truncated links: past URL_WARN chars we tell
  // the caller it's too big so the UI can suggest file export instead.
  Store.prototype.toShareURL = function () {
    var json = JSON.stringify(this.toState());
    var packed = LZ ? LZ.compressToEncodedURIComponent(json) : encodeURIComponent(json);
    var base = location.href.split('#')[0];
    var url = base + '#s=' + packed;
    return { url: url, length: url.length, ok: url.length <= URL_WARN, limit: URL_WARN, rawBytes: json.length, packedBytes: packed.length };
  };
  Store.prototype.applyFromURL = function () {
    var m = (location.hash || '').match(/[#&]s=([^&]+)/);
    if (!m) return false;
    try {
      var json = LZ ? LZ.decompressFromEncodedURIComponent(m[1]) : decodeURIComponent(m[1]);
      if (!json) return false;
      this.loadState(JSON.parse(json), { silent: true });
      return true;
    } catch (e) { console.warn('Bad share URL:', e); return false; }
  };

  Store.prototype.clearAll = function () {
    this.snapshot();
    this.outlines = []; this.selectedId = null; this.compare = [null, null];
    this.autosave(); this.emit('outlines');
  };

  // Wipe ALL of this app's persisted browser data (autosave, named sets,
  // settings) so the next load starts from the clean default state.
  Store.prototype.clearStorage = function () {
    clearTimeout(this._saveTimer);            // cancel any pending autosave
    try {
      var rm = [];
      for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (k && k.indexOf('mapmesh.') === 0) rm.push(k); }
      rm.forEach(function (k) { localStorage.removeItem(k); });
    } catch (e) {}
  };

  root.Store = Store;
}(typeof self !== 'undefined' ? self : this));
