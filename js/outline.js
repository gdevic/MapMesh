/* =============================================================================
 * outline.js — The Outline model: a floating, editable, real-world shape.
 *
 * SOURCE OF TRUTH is geographic, held as LAEA equal-area metres about an
 * `anchor` lat/lng (see geo.js header for the full model). Screen pixels are
 * NEVER stored here — the overlay derives them per frame. This class owns the
 * truth, the measurements computed from it, and (de)serialization. It knows
 * nothing about Leaflet/SVG/the DOM.
 *
 * MULTI-RING. A user-drawn outline is a single ring. A country preset can be
 * multi-part (archipelagos) or have holes (e.g. South Africa/Lesotho). So the
 * geometry is:
 *     shapeMetres : the PRIMARY, vertex-editable outer ring (the largest part)
 *     extraRings  : additional rings { m:[[x,y]…], hole:bool }, in metres about
 *                   the same anchor. They render and count toward area/length
 *                   and move/scale with the outline, but are not vertex-edited.
 * Storing parts honestly is what keeps preset areas truthful — representing
 * Indonesia as just Borneo would lie about its size, which this app exists to
 * get right.
 *
 * Two display modes share this representation (see overlay.js):
 *   - truesize : metres are invariant; real area constant; pixels vary by lat.
 *   - fixedpixel: the overlay holds pixels constant and writes re-derived
 *                 lat/lngs back; the reported area then changes with lat/zoom.
 * Every measurement below is therefore a pure function of the geographic truth.
 * ===========================================================================*/
(function (root) {
  'use strict';
  var Geo = root.Geo || (typeof require === 'function' && require('./geo.js'));

  var SPLINE_SAMPLES = 18;
  var _seq = 0;
  function uid() { return 'o' + Date.now().toString(36) + (_seq++).toString(36) + Math.floor(Math.random() * 1296).toString(36); }

  var PALETTE = ['#2563eb', '#dc2626', '#059669', '#d97706', '#7c3aed', '#0891b2', '#db2777', '#65a30d'];

  function Outline(opts) {
    opts = opts || {};
    this.id = opts.id || uid();
    this.name = opts.name || 'Outline';
    this.visible = opts.visible !== false;
    this.locked = !!opts.locked;                   // hide handles & block vertex edits; body still drags
    this.rotation = +opts.rotation || 0;           // display rotation in degrees (about the anchor); area-preserving
    this.mode = opts.mode || 'truesize';          // 'truesize' | 'fixedpixel'
    this.curve = opts.curve || 'polygon';          // 'polygon' | 'spline'
    this.paneId = opts.paneId || 'a';
    this.anchor = opts.anchor || { lat: 0, lng: 0 };
    this.shapeMetres = cloneRing(opts.shapeMetres);
    this.extraRings = (opts.extraRings || []).map(function (r) { return { m: cloneRing(r.m), hole: !!r.hole }; });
    this.style = Object.assign({ stroke: PALETTE[0], strokeWidth: 2, fill: PALETTE[0], fillAlpha: 0.25 }, opts.style || {});
    this.meta = opts.meta || {};                   // e.g. { presetIso, presetName } for hi-res upgrades
    this._cache = null;
  }

  Outline.PALETTE = PALETTE;
  Outline.nextColor = function (n) { return PALETTE[n % PALETTE.length]; };

  // --- Construction --------------------------------------------------------
  Outline.fromLatLngs = function (latlngs, opts) {
    var o = new Outline(opts || {});
    o.setControlLatLngs(latlngs, true);
    return o;
  };
  // rings: [{ latlngs:[{lat,lng}…], hole:bool }]. The largest outer ring becomes
  // the editable primary; the rest become extraRings.
  Outline.fromRings = function (rings, opts) {
    var o = new Outline(opts || {});
    var outers = rings.filter(function (r) { return !r.hole; });
    if (!outers.length) outers = rings;
    var primary = outers[0], pa = -Infinity;
    outers.forEach(function (r) {
      var avg = avgLatLng(r.latlngs);
      var m = r.latlngs.map(function (p) { return Geo.laeaForward(avg, p); });
      var a = Geo.planarArea(m);
      if (a > pa) { pa = a; primary = r; }
    });
    o.setControlLatLngs(primary.latlngs, true);
    o.extraRings = [];
    rings.forEach(function (r) {
      if (r === primary) return;
      o.extraRings.push({ m: r.latlngs.map(function (p) { return Geo.laeaForward(o.anchor, p); }), hole: !!r.hole });
    });
    return o;
  };

  // Replace primary control vertices from lat/lngs, recomputing metre truth
  // about a (re)centred anchor when requested.
  Outline.prototype.setControlLatLngs = function (latlngs, recenterAnchor) {
    if (recenterAnchor) {
      var avg = avgLatLng(latlngs);
      var m0 = latlngs.map(function (p) { return Geo.laeaForward(avg, p); });
      this.anchor = Geo.laeaInverse(avg, Geo.planarCentroid(m0));
    }
    var a = this.anchor;
    this.shapeMetres = latlngs.map(function (p) { return Geo.laeaForward(a, p); });
    this._cache = null;
    return this;
  };
  Outline.prototype.setExtraRingLatLngs = function (i, latlngs) {
    var a = this.anchor;
    if (this.extraRings[i]) this.extraRings[i].m = latlngs.map(function (p) { return Geo.laeaForward(a, p); });
  };

  // --- Derivations ---------------------------------------------------------
  Outline.prototype.controlLatLngs = function () {
    var a = this.anchor;
    return this.shapeMetres.map(function (m) { return Geo.laeaInverse(a, m); });
  };
  // Primary boundary in metres: control points, or densified spline.
  Outline.prototype.boundaryMetres = function () {
    if (this._cache) return this._cache;
    this._cache = (this.curve === 'spline' && this.shapeMetres.length >= 3)
      ? Geo.catmullRom(this.shapeMetres, SPLINE_SAMPLES, true)
      : this.shapeMetres;
    return this._cache;
  };
  Outline.prototype.boundaryLatLngs = function () {
    var a = this.anchor;
    return this.boundaryMetres().map(function (m) { return Geo.laeaInverse(a, m); });
  };
  // All rings (primary densified + extras) as metre arrays with hole flags.
  Outline.prototype.allRingsMetres = function () {
    var out = [{ metres: this.boundaryMetres(), hole: false }];
    this.extraRings.forEach(function (r) { out.push({ metres: r.m, hole: r.hole }); });
    return out;
  };
  Outline.prototype.allRingsLatLngs = function () {
    var a = this.anchor;
    return this.allRingsMetres().map(function (r) {
      return { latlngs: r.metres.map(function (m) { return Geo.laeaInverse(a, m); }), hole: r.hole };
    });
  };

  // --- Moves & edits -------------------------------------------------------
  Outline.prototype.setAnchor = function (latlng, paneId) {
    this.anchor = { lat: latlng.lat, lng: latlng.lng };  // extras ride along (metres unchanged)
    if (paneId) this.paneId = paneId;
    this._cache = null;
    return this;
  };
  // Re-seat anchor at the primary centroid without moving anything on the globe.
  Outline.prototype.recenter = function () {
    if (this.shapeMetres.length < 3) return this;
    var newAnchor = Geo.laeaInverse(this.anchor, Geo.planarCentroid(this.shapeMetres));
    var primLL = this.controlLatLngs();
    var extrasLL = this.extraRings.map(function (r) {
      return { ll: r.m.map(function (m) { return Geo.laeaInverse(this.anchor, m); }, this), hole: r.hole };
    }, this);
    this.anchor = newAnchor;
    this.shapeMetres = primLL.map(function (p) { return Geo.laeaForward(newAnchor, p); });
    this.extraRings = extrasLL.map(function (e) { return { m: e.ll.map(function (p) { return Geo.laeaForward(newAnchor, p); }), hole: e.hole }; });
    this._cache = null;
    return this;
  };
  Outline.prototype.moveVertexMetres = function (i, xy) {
    if (i < 0 || i >= this.shapeMetres.length) return;
    this.shapeMetres[i] = [xy[0], xy[1]]; this._cache = null;
  };
  Outline.prototype.insertVertexMetres = function (i, xy) { this.shapeMetres.splice(i, 0, [xy[0], xy[1]]); this._cache = null; };
  Outline.prototype.removeVertex = function (i) {
    if (this.shapeMetres.length <= 3) return false;
    this.shapeMetres.splice(i, 1); this._cache = null; return true;
  };

  // --- Measurements --------------------------------------------------------
  // Real area in the equal-area metre frame (exact, projection-independent);
  // sums outer rings and subtracts holes. THE true area in true-size mode.
  Outline.prototype.intrinsicArea = function () { return ringSum(this.allRingsMetres(), Geo.planarArea); };
  // Geodesic area of the current on-globe footprint (drives fixed-pixel mode).
  Outline.prototype.footprintArea = function () {
    var a = 0;
    this.allRingsLatLngs().forEach(function (r) { a += (r.hole ? -1 : 1) * Geo.geodesicArea(r.latlngs); });
    return a;
  };
  Outline.prototype.reportedArea = function () { return this.mode === 'fixedpixel' ? this.footprintArea() : this.intrinsicArea(); };
  Outline.prototype.perimeter = function () {
    var p = 0; this.allRingsLatLngs().forEach(function (r) { p += Geo.geodesicPerimeter(r.latlngs, true); }); return p;
  };
  Outline.prototype.equivalentSquareSide = function () { return Math.sqrt(Math.max(0, this.reportedArea())); };
  Outline.prototype.compactness = function () {
    var p = this.perimeter(); if (p <= 0) return 0;
    return Math.min(1, 4 * Math.PI * this.reportedArea() / (p * p));
  };
  Outline.prototype.vertexCount = function () {
    return this.shapeMetres.length + this.extraRings.reduce(function (s, r) { return s + r.m.length; }, 0);
  };

  // --- Serialization -------------------------------------------------------
  Outline.prototype.toJSON = function () {
    var j = {
      id: this.id, name: this.name, visible: this.visible, locked: this.locked, mode: this.mode, curve: this.curve, paneId: this.paneId,
      anchor: [round(this.anchor.lat, 6), round(this.anchor.lng, 6)],
      m: this.shapeMetres.map(roundPt), style: this.style
    };
    if (this.extraRings.length) j.x = this.extraRings.map(function (r) { return { m: r.m.map(roundPt), hole: r.hole }; });
    if (this.meta && Object.keys(this.meta).length) j.meta = this.meta;
    if (this.rotation) j.rotation = Math.round(this.rotation * 100) / 100;
    return j;
  };
  Outline.fromJSON = function (j) {
    return new Outline({
      id: j.id, name: j.name, visible: j.visible, locked: j.locked, rotation: j.rotation, mode: j.mode, curve: j.curve, paneId: j.paneId,
      anchor: { lat: j.anchor[0], lng: j.anchor[1] }, shapeMetres: j.m, extraRings: j.x || [], style: j.style, meta: j.meta || {}
    });
  };

  // --- helpers -------------------------------------------------------------
  function ringSum(rings, fn) { var s = 0; rings.forEach(function (r) { s += (r.hole ? -1 : 1) * fn(r.metres); }); return s; }
  function cloneRing(r) { return (r || []).map(function (p) { return [p[0], p[1]]; }); }
  function avgLatLng(latlngs) {
    var lat = 0, lng = 0, n = latlngs.length;
    for (var i = 0; i < n; i++) { var p = Geo.ll(latlngs[i]); lat += p.lat; lng += p.lng; }
    return { lat: lat / n, lng: lng / n };
  }
  function round(v, dp) { var f = Math.pow(10, dp); return Math.round(v * f) / f; }
  function roundPt(p) { return [Math.round(p[0]), Math.round(p[1])]; }

  if (typeof module === 'object' && module.exports) module.exports = Outline;
  else root.Outline = Outline;
}(typeof self !== 'undefined' ? self : this));
