/* =============================================================================
 * presets.js — Country preset outlines.
 *
 * DATA. Bundled offline: Natural Earth 1:110m Admin-0 Countries (public domain)
 * augmented with 37 micro-states from 1:50m, stripped to {name,iso,continent,pop}
 * + geometry and rounded to 1e-3°, ~225 KB (data/countries-110m.json). US states
 * load from 1:50m Admin-1 (data/us-states-50m.json). Both work with zero network.
 *
 * HIGH-RES ON DEMAND. When the user asks for detail we fetch a higher-resolution
 * Natural Earth admin-0 file and swap in just the requested country's geometry:
 *   - 50m ("Detailed")  via jsDelivr CDN (verified, ~4.7 MB, cached in memory)
 *   - 10m ("Maximum")   via raw.githubusercontent (~23 MB; opt-in)
 * Both keep the same property schema (ADM0_A3 / NAME). If the fetch fails or
 * times out we DEGRADE GRACEFULLY: keep the bundled 110m outline and report it.
 *
 * Presets become multi-ring Outlines (see outline.js): outer parts + holes are
 * preserved so reported areas are honest for archipelagos and enclaved states.
 * ===========================================================================*/
(function (root) {
  'use strict';
  var Outline = root.Outline;

  var HIRES = {
    '50m': 'https://cdn.jsdelivr.net/gh/martynafford/natural-earth-geojson@master/50m/cultural/ne_50m_admin_0_countries.json',
    '10m': 'https://raw.githubusercontent.com/martynafford/natural-earth-geojson/master/10m/cultural/ne_10m_admin_0_countries.json'
  };

  function Presets() {
    this.index = []; this._byIso = {}; this._hires = {}; this._hiresP = {}; this._loaded = false;
    this.statesIndex = []; this._statesLoaded = false;   // US states collection
  }

  Presets.prototype.load = function () {
    var self = this;
    return fetch('./data/countries-110m.json').then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (gj) {
      self.index = gj.features.map(function (f) {
        return {
          name: f.properties.name, long: f.properties.long || f.properties.name,
          iso: f.properties.iso, continent: f.properties.continent,
          pop: f.properties.pop, feature: f
        };
      }).sort(function (a, b) { return a.name.localeCompare(b.name); });
      self.index.forEach(function (e) { if (e.iso) self._byIso[e.iso] = e; });
      self._loaded = true;
      return self.index;
    });
  };

  Presets.prototype.list = function () { return this.index; };
  Presets.prototype.search = function (q) {
    q = (q || '').trim().toLowerCase();
    if (!q) return this.index;
    return this.index.filter(function (e) {
      return e.name.toLowerCase().indexOf(q) >= 0 ||
             (e.long && e.long.toLowerCase().indexOf(q) >= 0) ||
             (e.iso && e.iso.toLowerCase() === q) ||
             (e.continent && e.continent.toLowerCase().indexOf(q) >= 0);
    });
  };

  // GeoJSON Polygon/MultiPolygon -> [{latlngs:[{lat,lng}], hole:bool}].
  function ringsFromGeometry(geom) {
    var polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
    var rings = [];
    polys.forEach(function (poly) {
      poly.forEach(function (ring, ri) {
        // drop the GeoJSON closing duplicate vertex; our rings close implicitly
        var coords = ring.slice();
        if (coords.length > 1) {
          var a = coords[0], b = coords[coords.length - 1];
          if (a[0] === b[0] && a[1] === b[1]) coords = coords.slice(0, -1);
        }
        if (coords.length >= 3) rings.push({ latlngs: coords.map(function (c) { return { lat: c[1], lng: c[0] }; }), hole: ri > 0 });
      });
    });
    return rings;
  }
  Presets.prototype.ringsForEntry = function (entry) { return ringsFromGeometry(entry.feature.geometry); };

  // --- US states (bundled Natural Earth 1:50m admin-1, US only) -----------
  Presets.prototype.loadStates = function () {
    var self = this;
    return fetch('./data/us-states-50m.json').then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status); return r.json();
    }).then(function (gj) {
      self.statesIndex = gj.features.map(function (f) {
        return { name: f.properties.name, postal: f.properties.postal, code: f.properties.code,
          region: f.properties.region, continent: 'North America', feature: f };
      }).sort(function (a, b) { return a.name.localeCompare(b.name); });
      self._statesLoaded = true;
      return self.statesIndex;
    });
  };
  Presets.prototype.searchStates = function (q) {
    q = (q || '').trim().toLowerCase();
    if (!q) return this.statesIndex;
    return this.statesIndex.filter(function (e) {
      return e.name.toLowerCase().indexOf(q) >= 0 ||
             (e.postal && e.postal.toLowerCase() === q) ||
             (e.region && e.region.toLowerCase().indexOf(q) >= 0);
    });
  };
  Presets.prototype.stateToOutline = function (entry, opts) {
    opts = opts || {};
    return Outline.fromRings(this.ringsForEntry(entry),
      Object.assign({ name: entry.name, meta: { stateCode: entry.postal, stateName: entry.name } }, opts));
  };

  // Create an Outline for a country at low (bundled) resolution.
  Presets.prototype.toOutline = function (entry, opts) {
    opts = opts || {};
    var rings = this.ringsForEntry(entry);
    return Outline.fromRings(rings, Object.assign({ name: entry.name, meta: { presetIso: entry.iso, presetName: entry.name, res: '110m' } }, opts));
  };

  // Fetch higher-resolution rings for a country. Resolves to rings array, or
  // null if unavailable (caller keeps the bundled geometry).
  Presets.prototype.fetchHiRes = function (entry, resolution, timeoutMs) {
    var self = this, url = HIRES[resolution]; if (!url) return Promise.resolve(null);
    var getFC;
    if (this._hires[resolution]) getFC = Promise.resolve(this._hires[resolution]);
    else if (this._hiresP[resolution]) getFC = this._hiresP[resolution];   // share an in-flight fetch
    else {
      getFC = fetchWithTimeout(url, timeoutMs || 20000).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status); return r.json();
      }).then(function (fc) { self._hires[resolution] = fc; self._hiresP[resolution] = null; return fc; },
        function (e) { self._hiresP[resolution] = null; throw e; });
      this._hiresP[resolution] = getFC;
    }
    return getFC.then(function (fc) {
      var match = null;
      for (var i = 0; i < fc.features.length; i++) {
        var p = fc.features[i].properties;
        var iso = p.ADM0_A3 || p.iso, nm = p.NAME || p.name;
        if ((entry.iso && iso === entry.iso) || (nm && nm === entry.name)) { match = fc.features[i]; break; }
      }
      return match ? ringsFromGeometry(match.geometry) : null;
    }).catch(function (e) { console.warn('hi-res fetch failed:', e); return null; });
  };

  // Replace an existing outline's geometry (keeping its anchor/position, style,
  // name, mode) with a new set of rings — used when upgrading to hi-res in place.
  // Equal-area metres are position-independent, so we keep the outline's current
  // anchor and just transplant the new centroid-centred metre shape onto it.
  Presets.prototype.applyGeometry = function (outline, rings) {
    var tmp = Outline.fromRings(rings, {});
    outline.shapeMetres = tmp.shapeMetres;
    outline.extraRings = tmp.extraRings;
    outline._cache = null; outline._pixelRings = null;   // anchor unchanged: shape stays put
    return outline;
  };

  function fetchWithTimeout(url, ms) {
    if (typeof AbortController === 'undefined') {
      // can't abort, but still bound the wait so the UI never hangs in 'busy'
      return Promise.race([fetch(url), new Promise(function (_, rej) { setTimeout(function () { rej(new Error('timeout')); }, ms); })]);
    }
    var ctrl = new AbortController(), t = setTimeout(function () { ctrl.abort(); }, ms);
    return fetch(url, { signal: ctrl.signal }).then(function (r) { clearTimeout(t); return r; },
      function (e) { clearTimeout(t); throw e; });
  }

  root.Presets = Presets;
}(typeof self !== 'undefined' ? self : this));
