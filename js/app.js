/* =============================================================================
 * app.js — Bootstrap & glue. Creates the Leaflet map pane(s), basemaps and a
 * graticule, instantiates the overlay/store/UI, restores state (URL → browser
 * autosave), and wires keyboard, HUD, and split view. Everything below uses
 * relative asset paths so it runs identically under `python -m http.server`
 * and a copied-to-Apache static deploy.
 * ===========================================================================*/
(function (root) {
  'use strict';
  var L = root.L, Geo = root.Geo;

  var BASEMAPS = {
    'osm': { name: 'OpenStreetMap', note: 'Standard OSM · vivid colours', maxZoom: 19, retina: false,
      url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attribution: '© OpenStreetMap contributors',
      swatch: 'background:linear-gradient(135deg,#aadaff 0 38%,#cdebb0 38% 70%,#f2efe9 70%)' },
    'streets': { name: 'Streets', note: 'Carto Voyager · OSM data', subdomains: 'abcd', maxZoom: 20,
      url: 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png', attribution: '© OpenStreetMap contributors © CARTO', swatch: 'background:#eae6dd' },
    'satellite': { name: 'Satellite', note: 'Esri World Imagery', subdomains: '', maxZoom: 19,
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      attribution: 'Imagery © Esri, Maxar, Earthstar Geographics', swatch: 'background:linear-gradient(135deg,#33402f,#6b7f4e,#9fae84)' },
    'light': { name: 'Light', note: 'Carto Positron · OSM data', subdomains: 'abcd', maxZoom: 20,
      url: 'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', attribution: '© OpenStreetMap contributors © CARTO', swatch: 'background:#eef0f2' },
    'dark': { name: 'Dark', note: 'Carto Dark · OSM data', subdomains: 'abcd', maxZoom: 20,
      url: 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', attribution: '© OpenStreetMap contributors © CARTO', swatch: 'background:#20242b' },
    'none': { name: 'No basemap', note: 'Blank canvas + graticule (fully offline)', url: null,
      swatch: 'background:repeating-linear-gradient(45deg,#e7edf3,#e7edf3 6px,#dde6ee 6px,#dde6ee 12px)' }
  };

  function App() {
    this.store = new root.Store();
    this.presets = new root.Presets();
    this.maps = {}; this.panes = {}; this.tileLayers = {}; this.graticule = {};
    this.paneBasemap = {}; this._layersCtl = {};   // per-pane base map + its Layers control
    this.split = false; this.lastPane = 'a';
  }

  App.prototype.start = function () {
    var self = this, store = this.store;
    store.restoreSettings();
    // restore state: shared URL takes precedence over the browser autosave
    var fromURL = false;
    try { fromURL = store.applyFromURL(); } catch (e) {}
    var restored = false;
    if (!fromURL) restored = store.restoreAutosave();
    this._fresh = !fromURL && !restored;   // nothing configured/stored -> apply defaults below
    this.split = !!store.settings.splitView;

    // --- maps -------------------------------------------------------------
    this.maps.a = this._makeMap('map-a', store.views.a);
    this.maps.b = this._makeMap('map-b', store.views.b);
    this.panes = { a: { map: this.maps.a, el: document.getElementById('map-a') },
                   b: { map: this.maps.b, el: document.getElementById('map-b') } };
    // One-time migration to the OpenStreetMap default (clears a previously
    // auto-persisted base map so the new default applies; later explicit
    // per-map choices still persist normally).
    if (store.settings.basemapV !== 2) {
      store.settings.basemapV = 2; store.settings.paneBasemap = null; store.settings.basemap = 'osm';
      store.persistSettings();
    }
    // per-pane base maps (restore independent left/right choices)
    var pb = store.settings.paneBasemap || {};
    this.paneBasemap = { a: pb.a || store.settings.basemap || 'osm', b: pb.b || store.settings.basemap || 'osm' };
    ['a', 'b'].forEach(function (id) {
      self.setPaneBasemap(id, self.paneBasemap[id], true);
      self._addSearchControl(id);                          // top-left: place search
      L.control.zoom({ position: 'topleft' }).addTo(self.maps[id]);
      self._layersCtl[id] = self._addLayersControl(id);    // top-right: Streets / Satellite / …
    });

    // --- overlay ----------------------------------------------------------
    this.overlay = new root.Overlay({
      svg: document.getElementById('overlay'), store: store,
      onChange: function () { self.ui && self.ui.refreshMeasurements(); },
      onRender: function () { self.ui && self.ui.refreshMeasurements(); },
      onToolDone: function () { self.ui && self.ui.setTool('select'); }
    });
    // wire panes synchronously so the very first render (with restored outlines)
    // has valid panes; _applySplit re-wires after layout settles.
    this._syncOverlaySize();
    this.overlay.setPanes(this.split ? { a: this.panes.a, b: this.panes.b } : { a: this.panes.a });
    this._applySplit(this.split, true);   // re-syncs overlay panes + svg size after layout

    // --- ui ---------------------------------------------------------------
    this.ui = new root.UI(store, this.overlay, this.presets, this._api());
    this.ui.init();
    this.ui.setTool('select');
    // preload country index in the background so the picker is instant
    this.presets.load().catch(function () {});

    store.on('autosave-failed', function () { self.toast('Autosave unavailable (storage full or blocked) — export to .json to keep your work', 'err'); });

    this._bindMapEvents();
    this._bindKeyboard();
    this._bindResize();
    this.overlay.render();
    if (fromURL) { this._restoreViews(); history.replaceState(null, '', location.pathname + location.search); }
    if (!store.outlines.length && !fromURL) this._maybeFirstRun();
    // fresh start: once the split layout has settled, fit USA (left) / Europe (right)
    if (this._fresh) { setTimeout(function () { self._fitDefaultViews(); }, 60); }
  };

  // Default empty-state framing: left pane fits the contiguous USA, right Europe.
  App.prototype._fitDefaultViews = function () {
    try { this.maps.a.fitBounds([[24.5, -125], [49.5, -66.5]], { padding: [18, 18], animate: false }); } catch (e) {}
    try { this.maps.b.fitBounds([[34, -12], [61, 32]], { padding: [18, 18], animate: false }); } catch (e) {}
  };

  App.prototype._makeMap = function (id, view) {
    // zoomControl off here; we add it explicitly after the search box so the
    // search sits at the top of the top-left stack.
    return L.map(id, { zoomControl: false, minZoom: 1, maxZoom: 20, worldCopyJump: false,
      zoomSnap: 0.25, wheelPxPerZoomLevel: 90, attributionControl: true })
      .setView(view.center, view.zoom);
  };

  // --- basemaps & graticule ------------------------------------------------
  App.prototype.basemaps = function () { return BASEMAPS; };
  // Set the base map for ONE pane (each map can show Streets/Satellite/etc.
  // independently — driven by the per-map Layers control).
  App.prototype.setPaneBasemap = function (paneId, key, silent) {
    var def = BASEMAPS[key]; if (!def) { key = 'osm'; def = BASEMAPS[key]; }
    var map = this.maps[paneId]; if (!map) return;
    if (this.tileLayers[paneId]) { map.removeLayer(this.tileLayers[paneId]); this.tileLayers[paneId] = null; }
    if (def.url) {
      this.tileLayers[paneId] = L.tileLayer(def.url, { subdomains: def.subdomains || 'abc', maxZoom: def.maxZoom || 19,
        attribution: def.attribution, detectRetina: def.retina !== false, crossOrigin: true }).addTo(map);
    }
    this._setGraticule(paneId, !def.url);   // graticule when there's no basemap
    document.getElementById('map-' + paneId).style.background = (key === 'dark' || key === 'satellite') ? '#22272e' : (def.url ? '#e7edf3' : '#eef2f6');
    this.paneBasemap[paneId] = key;
    this.store.settings.paneBasemap = { a: this.paneBasemap.a, b: this.paneBasemap.b };
    if (this._layersCtl[paneId] && this._layersCtl[paneId].refresh) this._layersCtl[paneId].refresh();
    if (!silent) this.store.persistSettings();
  };
  // Global setter (toolbar base-map button) — applies to both panes.
  App.prototype.setBasemap = function (key, silent) {
    this.setPaneBasemap('a', key, true); this.setPaneBasemap('b', key, true);
    this.store.settings.basemap = key;
    if (!silent) { this.store.persistSettings(); this.ui && this.ui.syncToolbar(); }
  };
  App.prototype._setGraticule = function (id, on) {
    var map = this.maps[id];
    if (on && !this.graticule[id]) this.graticule[id] = buildGraticule().addTo(map);
    else if (!on && this.graticule[id]) { map.removeLayer(this.graticule[id]); this.graticule[id] = null; }
  };

  // --- split view ----------------------------------------------------------
  App.prototype.isSplit = function () { return this.split; };
  App.prototype.toggleSplit = function () { this._applySplit(!this.split); };
  App.prototype._applySplit = function (on, silent) {
    this.split = on;
    document.getElementById('maps').classList.toggle('split', on);
    document.getElementById('map-b').classList.toggle('hidden', !on);
    this.store.settings.splitView = on; if (!silent) this.store.persistSettings();
    var self = this;
    // let layout settle, then tell Leaflet its size changed and rewire panes
    requestAnimationFrame(function () {
      self.maps.a.invalidateSize(false); if (on) self.maps.b.invalidateSize(false);
      self._syncOverlaySize();
      self.overlay.setPanes(on ? { a: self.panes.a, b: self.panes.b } : { a: self.panes.a });
    });
  };

  App.prototype._syncOverlaySize = function () {
    var maps = document.getElementById('maps'), svg = document.getElementById('overlay');
    svg.setAttribute('width', maps.clientWidth); svg.setAttribute('height', maps.clientHeight);
  };

  // --- map events / HUD ----------------------------------------------------
  App.prototype._bindMapEvents = function () {
    var self = this, store = this.store;
    ['a', 'b'].forEach(function (id) {
      var map = self.maps[id];
      map.on('moveend zoomend', function () {
        var c = map.getCenter(); store.views[id] = { center: [r6(c.lat), r6(c.lng)], zoom: map.getZoom() }; store.autosave();
      });
      map.on('mousemove', function (e) { self.lastPane = id; self._hud(e.latlng, map); });
      map.on('mouseover', function () { self.lastPane = id; });
      map.on('click', function () { if (self.overlay.tool === 'select') { store.select(null); self.overlay.render(); } });
    });
  };
  App.prototype._hud = function (latlng, map) {
    var ns = latlng.lat >= 0 ? 'N' : 'S', ew = latlng.lng >= 0 ? 'E' : 'W';
    document.getElementById('hud-coord').textContent =
      Math.abs(latlng.lat).toFixed(3) + '°' + ns + '  ' + Math.abs(((latlng.lng + 540) % 360) - 180).toFixed(3) + '°' + ew;
    var mpp = 40075016.686 * Math.cos(latlng.lat * Math.PI / 180) / Math.pow(2, map.getZoom()) / 256;
    document.getElementById('hud-scale').textContent = 'z' + map.getZoom().toFixed(2).replace(/\.00$/, '') + ' · ' +
      (mpp >= 1000 ? (mpp / 1000).toFixed(1) + ' km/px' : Math.round(mpp) + ' m/px');
  };

  // --- keyboard ------------------------------------------------------------
  App.prototype._bindKeyboard = function () {
    var self = this, store = this.store;
    document.addEventListener('keydown', function (e) {
      var t = e.target;
      if (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable)) {
        if (e.key === 'Escape') t.blur(); return;
      }
      var mod = e.ctrlKey || e.metaKey;
      if (mod && (e.key === 'z' || e.key === 'Z')) { e.preventDefault(); if (e.shiftKey) { if (store.redo()) self.overlay.render(); } else { if (store.undo()) self.overlay.render(); } return; }
      if (mod && (e.key === 'y' || e.key === 'Y')) { e.preventDefault(); if (store.redo()) self.overlay.render(); return; }
      if (mod) return;
      switch (e.key) {
        case 'v': case 'V': self.ui.setTool('select'); break;
        case 'p': case 'P': self.ui.setTool('polygon'); break;
        case 'f': case 'F': self.ui.setTool('freehand'); break;
        case 's': case 'S': self.ui.setTool('spline'); break;
        case 'l': case 'L': self.ui.toggleLock(store.selected()); break;
        case 'Escape':
          if (document.querySelector('.modal-wrap:not([hidden])')) break; // a modal is open; let it close, don't reset the tool
          self.overlay.cancel(); self.ui.setTool('select'); break;
        case 'Delete': case 'Backspace':
          if (store.selectedId) { e.preventDefault(); store.remove(store.selectedId); self.overlay.render(); } break;
      }
    });
  };

  App.prototype._bindResize = function () {
    var self = this;
    var sync = function () { self._syncOverlaySize(); self.maps.a.invalidateSize(false); if (self.split) self.maps.b.invalidateSize(false); self.overlay.render(); };
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(sync).observe(document.getElementById('maps'));
    window.addEventListener('resize', sync);
    this._syncOverlaySize();
  };

  // --- API handed to the UI ------------------------------------------------
  App.prototype._api = function () {
    var self = this;
    return {
      toast: function (m, k) { self.toast(m, k); },
      basemaps: function () { return BASEMAPS; },
      setBasemap: function (k) { self.setBasemap(k); },
      toggleSplit: function () { self.toggleSplit(); },
      isSplit: function () { return self.split; },
      activePane: function () { return self.split ? self.lastPane : 'a'; },
      centerOnOutline: function (o) { self.centerOnOutline(o); },
      afterLoad: function () { self.afterLoad(); }
    };
  };

  App.prototype.centerOnOutline = function (o) {
    var pane = (o.paneId in this.panes) ? o.paneId : 'a';
    if (this.split && pane === 'b') this.lastPane = 'b';
    var map = this.maps[pane];
    var lls = o.boundaryLatLngs().map(function (p) { return L.latLng(p.lat, p.lng); });
    if (!lls.length) return;
    try { map.fitBounds(L.latLngBounds(lls).pad(0.25), { animate: true, maxZoom: 9 }); } catch (e) {}
  };

  App.prototype._restoreViews = function () {
    var v = this.store.views;
    if (v.a) this.maps.a.setView(v.a.center, v.a.zoom);
    if (v.b) this.maps.b.setView(v.b.center, v.b.zoom);
  };
  App.prototype.afterLoad = function () {
    this._restoreViews();
    var pb = this.store.settings.paneBasemap || {};
    this.setPaneBasemap('a', pb.a || this.store.settings.basemap || 'osm', true);
    this.setPaneBasemap('b', pb.b || this.store.settings.basemap || 'osm', true);
    this._applySplit(!!this.store.settings.splitView, true);
    this.ui.renderAll();
    this.overlay.render();
  };

  App.prototype.toast = function (msg, kind) {
    var box = document.getElementById('toasts');
    var t = document.createElement('div'); t.className = 'toast' + (kind ? ' ' + kind : ''); t.textContent = msg;
    box.appendChild(t);
    setTimeout(function () { t.style.transition = 'opacity .3s, transform .3s'; t.style.opacity = '0'; t.style.transform = 'translateY(6px)'; setTimeout(function () { t.remove(); }, 320); }, 2600);
  };

  App.prototype._maybeFirstRun = function () {
    // gentle first-run hint; the empty state in the sidebar already guides users
    this.toast('Tip: add a Country, then drag it north to watch it grow — true size.', '');
  };

  // --- per-map place search (Nominatim / OpenStreetMap geocoder) -----------
  App.prototype.geocode = function (q) {
    return fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&q=' + encodeURIComponent(q), { headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : []; })
      .catch(function () { return []; });
  };
  App.prototype.flyToResult = function (map, r) {
    var bb = r.boundingbox;
    if (bb && bb.length === 4) map.fitBounds([[+bb[0], +bb[2]], [+bb[1], +bb[3]]], { maxZoom: 16, animate: true });
    else map.setView([+r.lat, +r.lon], 12, { animate: true });
  };
  App.prototype._addSearchControl = function (paneId) {
    var App2 = this, map = this.maps[paneId];
    var Ctl = L.Control.extend({ options: { position: 'topleft' }, onAdd: function () {
      var c = L.DomUtil.create('div', 'mm-search');
      c.innerHTML = '<div class="mm-search-box">' +
        '<svg class="mm-search-ic" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2"/><path d="M21 21l-4.3-4.3" stroke="currentColor" stroke-width="2"/></svg>' +
        '<input type="search" placeholder="Search places…" autocomplete="off" spellcheck="false" aria-label="Search this map"/>' +
        '<button class="mm-search-x" type="button" title="Clear">×</button></div><ul class="mm-search-list"></ul>';
      var input = c.querySelector('input'), list = c.querySelector('.mm-search-list'), xbtn = c.querySelector('.mm-search-x');
      var timer = null;
      function clear() { list.innerHTML = ''; list.classList.remove('open'); }
      function renderResults(res) {
        list.innerHTML = '';
        if (!res || !res.length) { list.innerHTML = '<li class="mm-empty">No matches</li>'; list.classList.add('open'); return; }
        res.slice(0, 6).forEach(function (r) {
          var li = L.DomUtil.create('li', '', list);
          var main = String(r.display_name).split(',')[0];
          li.innerHTML = '<b>' + escapeHtml(main) + '</b><span>' + escapeHtml(String(r.display_name).slice(main.length + 1).trim()) + '</span>';
          L.DomEvent.on(li, 'click', function () { App2.flyToResult(map, r); input.value = main; clear(); input.blur(); App2.lastPane = paneId; });
        });
        list.classList.add('open');
      }
      L.DomEvent.on(input, 'input', function () {
        clearTimeout(timer); var q = input.value.trim();
        if (q.length < 3) { clear(); return; }
        timer = setTimeout(function () { App2.geocode(q).then(renderResults); }, 400);
      });
      L.DomEvent.on(input, 'keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); var f = list.querySelector('li:not(.mm-empty)'); if (f) f.click(); }
        else if (e.key === 'Escape') { input.value = ''; clear(); input.blur(); }
      });
      L.DomEvent.on(xbtn, 'click', function () { input.value = ''; clear(); input.focus(); });
      L.DomEvent.disableClickPropagation(c);
      L.DomEvent.disableScrollPropagation(c);
      return c;
    } });
    var ctl = new Ctl(); ctl.addTo(map); return ctl;
  };

  // --- per-map Layers control (Streets / Satellite / …) --------------------
  App.prototype._addLayersControl = function (paneId) {
    var App2 = this, map = this.maps[paneId], keys = ['osm', 'streets', 'satellite', 'light', 'dark', 'none'];
    var ref = {};
    var Ctl = L.Control.extend({ options: { position: 'topright' }, onAdd: function () {
      var c = L.DomUtil.create('div', 'mm-layers leaflet-bar');
      var btn = L.DomUtil.create('a', 'mm-layers-btn', c); btn.href = '#'; btn.title = 'Base map layer';
      btn.setAttribute('role', 'button'); btn.setAttribute('aria-label', 'Base map layer');
      btn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 3l9 5-9 5-9-5 9-5zM3 13l9 5 9-5M3 17l9 5 9-5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>';
      var panel = L.DomUtil.create('div', 'mm-layers-panel', c);
      function render() {
        panel.innerHTML = '<div class="mm-layers-title">Base map</div>' + keys.map(function (k) {
          return '<button data-k="' + k + '" class="' + (App2.paneBasemap[paneId] === k ? 'sel' : '') + '"><span class="sw" style="' + (BASEMAPS[k].swatch || '') + '"></span>' + BASEMAPS[k].name + '</button>';
        }).join('');
        Array.prototype.forEach.call(panel.querySelectorAll('button'), function (b) {
          L.DomEvent.on(b, 'click', function (e) { L.DomEvent.stop(e); App2.setPaneBasemap(paneId, b.dataset.k); c.classList.remove('open'); });
        });
      }
      L.DomEvent.on(btn, 'click', function (e) { L.DomEvent.stop(e); render(); c.classList.toggle('open'); });
      L.DomEvent.disableClickPropagation(c); L.DomEvent.disableScrollPropagation(c);
      ref.render = render; render();
      return c;
    } });
    var ctl = new Ctl(); ctl.refresh = function () { if (ref.render) ref.render(); }; ctl.addTo(map); return ctl;
  };

  function escapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }

  // --- graticule (straight lines in Web-Mercator) --------------------------
  function buildGraticule() {
    var lines = [], lng, lat;
    for (lng = -180; lng <= 180; lng += 20) lines.push([[ -85, lng], [85, lng]]);
    for (lat = -80; lat <= 80; lat += 20) lines.push([[lat, -180], [lat, 180]]);
    var grp = L.layerGroup();
    lines.forEach(function (ln) { L.polyline(ln, { className: 'graticule', color: '#9fb0c4', weight: 1, opacity: 0.4, interactive: false }).addTo(grp); });
    // equator a touch stronger
    L.polyline([[0, -180], [0, 180]], { color: '#7d93ab', weight: 1.3, opacity: 0.55, interactive: false }).addTo(grp);
    return grp;
  }
  function r6(v) { return Math.round(v * 1e6) / 1e6; }

  // go
  window.addEventListener('DOMContentLoaded', function () {
    var app = new App();
    root.MapMesh = app;     // expose for debugging
    try { app.start(); }
    catch (e) { console.error(e); app.toast && app.toast('Startup error: ' + e.message, 'err'); }
  });
}(typeof self !== 'undefined' ? self : this));
