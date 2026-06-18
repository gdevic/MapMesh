/* =============================================================================
 * overlay.js — The screen-space overlay: projection, rendering, interaction.
 *
 * Outlines are FLOATING objects, not pinned Leaflet vectors. So we render them
 * in a single full-area <svg> that sits above one or two map panes, and we
 * delegate projection to whichever Leaflet map a given outline is anchored to.
 * This is what lets an outline be dragged freely — including from one map pane
 * onto another — while every frame re-derives its pixels from the geographic
 * truth (anchor + shapeMetres) held in the Outline model.
 *
 * Per-frame pipeline for one outline (see geo.js / outline.js for the model):
 *   truesize : screen[i] = project( laeaInverse(anchor, shapeMetres[i]) )
 *              -> a fixed real area; Mercator makes it grow toward the poles.
 *   fixedpixel: screen[i] = anchorPx + pixelShape[i]   (pixels are the invariant)
 *              -> we then UNPROJECT those pixels back to lat/lng and write them
 *                 into the model, so the reported real-world area tracks the
 *                 current latitude/zoom. pixelShape lives here (view state),
 *                 never in the persisted model.
 *
 * Performance: shapeMetres (the truth) is cached on the model; we only project
 * to pixels here, throttled to one requestAnimationFrame per map move/zoom/drag,
 * reusing SVG nodes (only the `d`/handle positions change) and skipping hidden
 * outlines.
 * ===========================================================================*/
(function (root) {
  'use strict';
  var Geo = root.Geo, Outline = root.Outline, L = root.L;
  var SVGNS = 'http://www.w3.org/2000/svg';
  var HANDLE_R = 5.5, MID_R = 4, CLOSE_SNAP = 14, FREEHAND_MIN = 4;

  function el(name, attrs) {
    var e = document.createElementNS(SVGNS, name);
    if (attrs) for (var k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }

  function Overlay(opts) {
    this.svg = opts.svg;
    this.store = opts.store;
    this.panes = {};                 // id -> { map, el }
    this.tool = 'select';            // 'select'|'polygon'|'freehand'|'spline'
    this._views = {};                // outline.id -> { g, path, label }
    // Per-pane clip rectangles so a (split-view) outline anchored to one pane
    // never paints over the other pane when it slides toward the divider.
    var self = this;
    this._defs = el('defs');
    this._clips = {};
    ['a', 'b'].forEach(function (id) {
      var cp = el('clipPath', { id: 'mm-clip-' + id });
      var rect = el('rect', { x: 0, y: 0, width: 0, height: 0 });
      cp.appendChild(rect); self._defs.appendChild(cp); self._clips[id] = rect;
    });
    this.svg.appendChild(this._defs);
    this._handleLayer = el('g', { 'class': 'handles' });
    this._drawLayer = el('g', { 'class': 'draw-preview' });
    this.svg.appendChild(this._handleLayer);
    this.svg.appendChild(this._drawLayer);
    this._handleState = { id: null, n: -1, show: true };
    this._raf = 0;
    this._draft = null;              // in-progress drawing
    this._drag = null;               // active drag/edit gesture
    this._onChange = opts.onChange || function () {};
    this._onRender = opts.onRender || null;
    this._onToolDone = opts.onToolDone || function () {};
    this._bindGlobal();
  }

  // --- pane / projection ---------------------------------------------------
  Overlay.prototype.setPanes = function (panes) {
    var self = this;
    // detach old map listeners
    Object.keys(this.panes).forEach(function (id) {
      var m = self.panes[id].map;
      m.off('move zoom viewreset resize', self._schedule, self);
    });
    this.panes = panes;
    Object.keys(panes).forEach(function (id) {
      panes[id].map.on('move zoom viewreset resize', self._schedule, self);
    });
    // re-assert map-drag for the active tool so a newly added pane (split
    // toggle) matches it instead of keeping Leaflet's default-enabled drag.
    this._setMapDrag(this.tool === 'select');
    this.render();
  };
  Overlay.prototype._svgRect = function () { return this.svg.getBoundingClientRect(); };
  Overlay.prototype._paneOffset = function (paneId, svgRect) {
    var p = this.panes[paneId]; if (!p) return null;
    var r = p.el.getBoundingClientRect();
    return { dx: r.left - svgRect.left, dy: r.top - svgRect.top, r: r };
  };
  // lat/lng (on a given pane) -> overlay pixel coords
  Overlay.prototype.project = function (latlng, paneId, ctx, refLng) {
    ctx = ctx || this._ctx();
    if (!(paneId in this.panes)) paneId = this._anyPane();
    var pane = this.panes[paneId], off = ctx.off[paneId];
    if (!pane || !off) return { x: 0, y: 0 };       // no panes wired yet
    // Unwrap longitude to the world copy nearest `ref` (an outline's anchor, or
    // the view centre) so a shape crossing the ±180° antimeridian projects
    // contiguously instead of smearing across the map (laeaInverse wraps to ±180).
    var ref = (refLng != null) ? refLng : off.refLng, lng = latlng.lng;
    if (ref != null) lng -= 360 * Math.round((lng - ref) / 360);
    var pt = pane.map.latLngToContainerPoint(L.latLng(latlng.lat, lng));
    return { x: pt.x + off.dx, y: pt.y + off.dy };
  };
  // Bring `lng` into the world copy nearest `ref` (±360k).
  function unwrapLng(lng, ref) { return (ref == null) ? lng : lng - 360 * Math.round((lng - ref) / 360); }
  // overlay pixel coords -> lat/lng through a SPECIFIC pane (no per-point pane
  // pick). Used to keep a fixed-pixel outline coherent with its anchor's pane
  // even when its vertices straddle the split-view divider.
  Overlay.prototype.unprojectOn = function (sp, paneId, ctx) {
    ctx = ctx || this._ctx();
    if (!(paneId in this.panes)) paneId = this._anyPane();
    var o = ctx.off[paneId];
    var ll = this.panes[paneId].map.containerPointToLatLng(L.point(sp.x - o.dx, sp.y - o.dy));
    return { lat: ll.lat, lng: ll.lng };
  };
  // overlay pixel coords -> { paneId, latlng } (picks the pane under the point)
  Overlay.prototype.unprojectAt = function (sp, ctx) {
    ctx = ctx || this._ctx();
    var ids = Object.keys(this.panes), chosen = null;
    for (var i = 0; i < ids.length; i++) {
      var off = ctx.off[ids[i]], r = off.r, sr = ctx.svgRect;
      var cx = sp.x + sr.left, cy = sp.y + sr.top; // back to client coords
      if (cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom) { chosen = ids[i]; break; }
    }
    if (!chosen) chosen = this._nearestPane(sp, ctx);
    var o = ctx.off[chosen];
    var ll = this.panes[chosen].map.containerPointToLatLng(L.point(sp.x - o.dx, sp.y - o.dy));
    return { paneId: chosen, latlng: { lat: ll.lat, lng: ll.lng } };
  };
  Overlay.prototype._nearestPane = function (sp, ctx) {
    var ids = Object.keys(this.panes), best = ids[0], bd = Infinity;
    for (var i = 0; i < ids.length; i++) {
      var r = ctx.off[ids[i]].r, sr = ctx.svgRect;
      var cx0 = (r.left + r.right) / 2 - sr.left, cy0 = (r.top + r.bottom) / 2 - sr.top;
      var d = (cx0 - sp.x) * (cx0 - sp.x) + (cy0 - sp.y) * (cy0 - sp.y);
      if (d < bd) { bd = d; best = ids[i]; }
    }
    return best;
  };
  Overlay.prototype._anyPane = function () { return Object.keys(this.panes)[0]; };
  Overlay.prototype._ctx = function () {
    var svgRect = this._svgRect(), off = {}, self = this;
    Object.keys(this.panes).forEach(function (id) {
      off[id] = self._paneOffset(id, svgRect);
      if (off[id]) {                       // unwrapped longitude at the view centre (antimeridian ref)
        var m = self.panes[id].map;
        off[id].refLng = m.containerPointToLatLng(m.getSize().divideBy(2)).lng;
      }
    });
    return { svgRect: svgRect, off: off };
  };
  Overlay.prototype._evtPoint = function (e, svgRect) {
    svgRect = svgRect || this._svgRect();
    return { x: e.clientX - svgRect.left, y: e.clientY - svgRect.top };
  };

  // --- tool selection ------------------------------------------------------
  Overlay.prototype.setTool = function (tool) {
    this._cancelDraft();
    this.tool = tool;
    var capturing = tool !== 'select';
    this.svg.classList.toggle('capturing', capturing);
    this.svg.classList.toggle('tool-draw', capturing);
    // disable map drag while a drawing tool is active so clicks place vertices
    this._setMapDrag(!capturing);
    this._onChange();
  };
  Overlay.prototype._setMapDrag = function (enabled) {
    var self = this;
    Object.keys(this.panes).forEach(function (id) {
      var d = self.panes[id].map.dragging; if (!d) return;
      if (enabled) d.enable(); else d.disable();
    });
  };

  // --- render scheduling ---------------------------------------------------
  Overlay.prototype._schedule = function () {
    if (this._raf) return;
    var self = this;
    this._raf = requestAnimationFrame(function () { self._raf = 0; self.render(); });
  };
  Overlay.prototype.render = function () {
    if (!Object.keys(this.panes).length) return;  // panes not wired yet (startup); a later render draws
    var store = this.store, ctx = this._ctx(), self = this;
    // size each pane's clip rect to the current pane bounds (in overlay px)
    Object.keys(this.panes).forEach(function (id) {
      var off = ctx.off[id], rect = self._clips[id];
      if (off && rect) { rect.setAttribute('x', off.dx); rect.setAttribute('y', off.dy); rect.setAttribute('width', Math.max(0, off.r.width)); rect.setAttribute('height', Math.max(0, off.r.height)); }
    });
    var live = {};
    store.outlines.forEach(function (o) {
      live[o.id] = true;
      var v = self._views[o.id];
      if (!v) v = self._createView(o);
      if (!o.visible) { v.g.style.display = 'none'; return; }
      v.g.style.display = '';
      self._renderOutline(o, v, ctx);
    });
    // drop views for deleted outlines
    Object.keys(this._views).forEach(function (id) {
      if (!live[id]) { var v = self._views[id]; if (v.g.parentNode) v.g.parentNode.removeChild(v.g); delete self._views[id]; }
    });
    this._renderHandles(ctx);
    if (this._draft) this._renderDraft(ctx);
    if (this._onRender) this._onRender();
  };

  Overlay.prototype._createView = function (o) {
    var g = el('g', { 'class': 'outline', 'data-id': o.id });
    var path = el('path', { 'class': 'outline-path' });
    var label = el('text', { 'class': 'outline-label' });
    g.appendChild(path); g.appendChild(label);
    // insert before handle/draw layers so handles stay on top
    this.svg.insertBefore(g, this._handleLayer);
    var v = { g: g, path: path, label: label };
    this._views[o.id] = v;
    this._wireOutlinePointer(o, path);
    return v;
  };

  // Compute the on-screen rings ([{pts:[{x,y}], hole}]) AND keep the model's
  // geographic truth in sync for fixed-pixel mode. Sets o._screenCtrl to the
  // PRIMARY ring's control points (for edit handles) and o._screenRings.
  Overlay.prototype._screenBoundary = function (o, ctx) {
    var self = this, pane = o.paneId in this.panes ? o.paneId : this._anyPane();
    var poff = ctx.off[pane];
    // This outline's reference longitude: its anchor, unwrapped into the world
    // copy nearest the current view. Projecting every vertex relative to oRef
    // keeps a shape crossing the ±180° antimeridian contiguous (no smear).
    var oRef = poff ? unwrapLng(o.anchor.lng, poff.refLng) : o.anchor.lng;
    var rings;
    if (o.mode === 'fixedpixel') {
      // pixels are the invariant. Lazily capture pixel offsets (per ring) from
      // the anchor's screen point the first time we see this outline.
      var anchorPx = this.project(o.anchor, pane, ctx, oRef);
      var ringCount = 1 + o.extraRings.length;
      if (!o._pixelRings || o._pixelRings.length !== ringCount || o._pixelRings[0].length !== o.shapeMetres.length) {
        var allCtrlLL = [o.controlLatLngs()].concat(o.extraRings.map(function (r) {
          return r.m.map(function (m) { return Geo.laeaInverse(o.anchor, m); });
        }));
        o._pixelRings = allCtrlLL.map(function (ringLL) {
          return ringLL.map(function (p) { var sp = self.project(p, pane, ctx, oRef); return [sp.x - anchorPx.x, sp.y - anchorPx.y]; });
        });
      }
      var screenRings = o._pixelRings.map(function (poffsets) {
        return poffsets.map(function (d) { return { x: anchorPx.x + d[0], y: anchorPx.y + d[1] }; });
      });
      // sync model truth from the frozen pixels so reported area tracks lat/zoom.
      // Unproject through the anchor's OWN pane (not a per-point pane pick) so a
      // shape crossing the split divider stays in one coherent geographic frame.
      o.setControlLatLngs(screenRings[0].map(function (sp) { return self.unprojectOn(sp, pane, ctx); }), false);
      for (var i = 0; i < o.extraRings.length; i++) {
        o.setExtraRingLatLngs(i, screenRings[i + 1].map(function (sp) { return self.unprojectOn(sp, pane, ctx); }));
      }
      o._screenCtrl = screenRings[0];
      var prim = (o.curve === 'spline' && screenRings[0].length >= 3)
        ? Geo.catmullRom(screenRings[0].map(function (p) { return [p.x, p.y]; }), 18, true).map(function (a) { return { x: a[0], y: a[1] }; })
        : screenRings[0];
      rings = [{ pts: prim, hole: false }].concat(o.extraRings.map(function (r, j) { return { pts: screenRings[j + 1], hole: r.hole }; }));
    } else {
      // true-size: project the (densified) metre rings through the live map.
      var a = o.anchor;
      o._screenCtrl = o.shapeMetres.map(function (m) { return self.project(Geo.laeaInverse(a, m), pane, ctx, oRef); });
      var bm = o.boundaryMetres();
      var primPts = (bm === o.shapeMetres) ? o._screenCtrl : bm.map(function (m) { return self.project(Geo.laeaInverse(a, m), pane, ctx, oRef); });
      rings = [{ pts: primPts, hole: false }].concat(o.extraRings.map(function (r) {
        return { pts: r.m.map(function (m) { return self.project(Geo.laeaInverse(a, m), pane, ctx, oRef); }), hole: r.hole };
      }));
    }
    // Apply display rotation about the anchor's screen point. Done in screen
    // space AFTER the model is synced, so it's purely visual and area/perimeter
    // (computed from the unrotated geometry) stay constant — rotating a shape
    // doesn't change its size. Editing un-rotates first (see _dragMove).
    if (o.rotation) {
      var rot = rotateAbout(this.project(o.anchor, pane, ctx, oRef), o.rotation);
      o._screenCtrl = o._screenCtrl.map(rot);
      for (var ri = 0; ri < rings.length; ri++) rings[ri].pts = rings[ri].pts.map(rot);
    }
    o._screenRings = rings;
    return rings;
  };

  Overlay.prototype._renderOutline = function (o, v, ctx) {
    var rings = this._screenBoundary(o, ctx);
    var pane = o.paneId in this.panes ? o.paneId : this._anyPane();
    v.g.setAttribute('clip-path', 'url(#mm-clip-' + pane + ')');  // confine to its own pane
    v.path.setAttribute('d', compoundD(rings));
    v.path.setAttribute('fill-rule', 'evenodd');
    var s = o.style;
    v.path.setAttribute('fill', s.fill);
    v.path.setAttribute('fill-opacity', s.fillAlpha);
    v.path.setAttribute('stroke', s.stroke);
    v.path.setAttribute('stroke-width', s.strokeWidth);
    v.g.classList.toggle('selected', o.id === this.store.selectedId);
    var c = centroid(o._screenCtrl);
    v.label.setAttribute('x', c.x); v.label.setAttribute('y', c.y);
    v.label.textContent = o.name;
    v.label.setAttribute('fill', s.stroke);
  };

  // --- edit handles (selected outline only) --------------------------------
  Overlay.prototype._renderHandles = function (ctx) {
    var o = this.store.selected();
    var show = o && o.visible && !o.locked && this.store.settings.showHandles && this.tool === 'select' && !this._draft;
    var n = o ? o.shapeMetres.length : 0;
    if (!show) { this._handleLayer.style.display = 'none'; this._handleState = { id: null, n: -1, show: false }; return; }
    this._handleLayer.style.display = '';
    this._handleLayer.setAttribute('clip-path', 'url(#mm-clip-' + (o.paneId in this.panes ? o.paneId : this._anyPane()) + ')');
    var rebuild = this._handleState.id !== o.id || this._handleState.n !== n || !this._handleState.show;
    if (rebuild) this._buildHandles(o, n);
    // position handles from current screen control points
    var ctrl = o._screenCtrl || [];
    var kids = this._handleLayer.childNodes;
    for (var i = 0; i < n; i++) {
      var h = kids[i]; if (!h) continue;
      h.setAttribute('cx', ctrl[i].x); h.setAttribute('cy', ctrl[i].y);
    }
    // midpoint handles (after the n vertex handles)
    for (var j = 0; j < n; j++) {
      var mh = kids[n + j]; if (!mh) continue;
      var a = ctrl[j], b = ctrl[(j + 1) % n];
      mh.setAttribute('cx', (a.x + b.x) / 2); mh.setAttribute('cy', (a.y + b.y) / 2);
    }
    this._handleState = { id: o.id, n: n, show: true };
  };
  Overlay.prototype._buildHandles = function (o, n) {
    while (this._handleLayer.firstChild) this._handleLayer.removeChild(this._handleLayer.firstChild);
    var self = this, id = o.id, i;              // resolve by id at event time (see _wireOutlinePointer)
    for (i = 0; i < n; i++) {
      (function (idx) {
        var h = el('circle', { 'class': 'handle vertex', r: HANDLE_R });
        h.addEventListener('pointerdown', function (e) { var ol = self.store.get(id); if (ol) self._beginVertexDrag(e, ol, idx); });
        h.addEventListener('dblclick', function (e) { e.preventDefault(); e.stopPropagation(); var ol = self.store.get(id); if (ol) self._deleteVertex(ol, idx); });
        self._handleLayer.appendChild(h);
      }(i));
    }
    for (i = 0; i < n; i++) {
      (function (idx) {
        var mh = el('circle', { 'class': 'handle mid', r: MID_R });
        mh.addEventListener('pointerdown', function (e) { var ol = self.store.get(id); if (ol) self._beginInsertDrag(e, ol, idx); });
        self._handleLayer.appendChild(mh);
      }(i));
    }
  };

  // --- interaction: select / drag whole outline ----------------------------
  Overlay.prototype._wireOutlinePointer = function (o, path) {
    var self = this, id = o.id;                 // resolve by id at event time:
    path.addEventListener('pointerdown', function (e) {
      if (self.tool !== 'select') return;       // drawing tools handle their own
      var ol = self.store.get(id);              // undo/import replace the object instance
      if (!ol) return;
      e.stopPropagation();
      self.store.select(id);
      self._beginBodyDrag(e, ol);
    });
  };
  Overlay.prototype._beginBodyDrag = function (e, o) {
    var ctx = this._ctx(), start = this._evtPoint(e, ctx.svgRect);
    var anchorPx = this.project(o.anchor, o.paneId in this.panes ? o.paneId : this._anyPane(), ctx);
    this._setMapDrag(false);
    // snapshot is deferred to the first actual move (see _dragMove) so a plain
    // select-click doesn't push a no-op undo entry.
    this._drag = {
      type: 'body', o: o, snapped: false, grabDX: start.x - anchorPx.x, grabDY: start.y - anchorPx.y,
      capture: e.target, pointerId: e.pointerId
    };
    try { e.target.setPointerCapture(e.pointerId); } catch (x) {}
  };
  Overlay.prototype._beginVertexDrag = function (e, o, idx) {
    if (this.tool !== 'select' || o.locked) return;
    e.stopPropagation();
    this.store.select(o.id);
    this._setMapDrag(false);
    this._drag = { type: 'vertex', o: o, idx: idx, snapped: false, capture: e.target, pointerId: e.pointerId };
    try { e.target.setPointerCapture(e.pointerId); } catch (x) {}
  };
  Overlay.prototype._beginInsertDrag = function (e, o, idx) {
    if (this.tool !== 'select' || o.locked) return;
    e.stopPropagation();
    this.store.select(o.id);
    this.store.snapshot();
    // insert a new control vertex after idx at the midpoint, then drag it
    var ctx = this._ctx(), sp = this._evtPoint(e, ctx.svgRect);
    var ipane = o.paneId in this.panes ? o.paneId : this._anyPane();
    var iAnchorPx = this.project(o.anchor, ipane, ctx);
    var iusp = o.rotation ? rotatePoint(sp, iAnchorPx, -o.rotation) : sp;  // un-rotate
    var m = Geo.laeaForward(o.anchor, this.unprojectOn(iusp, ipane, ctx));
    o.insertVertexMetres(idx + 1, m);
    o._pixelRings = null; // force re-capture for fixed-pixel
    this._setMapDrag(false);
    this._drag = { type: 'vertex', o: o, idx: idx + 1, snapped: true, capture: null, pointerId: e.pointerId };
    this.render();
  };
  Overlay.prototype._deleteVertex = function (o, idx) {
    if (o.locked) return;
    this.store.snapshot();
    if (o.removeVertex(idx)) { o._pixelRings = null; o.recenter(); this.store.touch(); this.render(); }
  };

  // --- global pointer handling (draft drawing + active drag) ---------------
  Overlay.prototype._bindGlobal = function () {
    var self = this;
    // drawing tools capture on the svg itself (which becomes pointer-events:auto)
    this.svg.addEventListener('pointerdown', function (e) { self._svgPointerDown(e); });
    // Outlines have pointer-events:all (so they're grabbable), which otherwise
    // swallows wheel events before Leaflet's map can zoom. Forward any wheel that
    // bubbles up from a shape to the map under the cursor.
    this.svg.addEventListener('wheel', function (e) { self._forwardWheel(e); }, { passive: false });
    window.addEventListener('pointermove', function (e) { self._pointerMove(e); });
    window.addEventListener('pointerup', function (e) { self._pointerUp(e); });
    // a cancelled pointer (touch/pen interruption, OS gesture, stolen capture)
    // must run the same cleanup as pointerup, or the map stays un-draggable.
    window.addEventListener('pointercancel', function (e) { self._pointerUp(e); });
    this.svg.addEventListener('dblclick', function (e) {
      if (self._draft && (self.tool === 'polygon' || self.tool === 'spline')) { e.preventDefault(); self._finishDraft(); }
    });
  };
  Overlay.prototype._svgPointerDown = function (e) {
    if (this.tool === 'select') return;          // body/handle listeners do the work
    e.preventDefault();
    var ctx = this._ctx(), sp = this._evtPoint(e, ctx.svgRect);
    if (this.tool === 'freehand') {
      this._draft = { tool: 'freehand', pane: this.unprojectAt(sp, ctx).paneId, pts: [sp], active: true };
    } else { // polygon or spline: click to add a point
      if (!this._draft) this._draft = { tool: this.tool, pane: this.unprojectAt(sp, ctx).paneId, pts: [], active: true };
      // close if clicking near the first point
      if (this._draft.pts.length >= 3) {
        var f = this._draft.pts[0];
        if (Math.hypot(f.x - sp.x, f.y - sp.y) <= CLOSE_SNAP) { this._finishDraft(); return; }
      }
      this._draft.pts.push(sp);
      this._draft.cursor = sp;
    }
    this.render();
  };
  Overlay.prototype._pointerMove = function (e) {
    if (this._drag) return this._dragMove(e);
    if (this._draft && this._draft.active) {
      var ctx = this._ctx(), sp = this._evtPoint(e, ctx.svgRect);
      if (this._draft.tool === 'freehand') {
        var last = this._draft.pts[this._draft.pts.length - 1];
        if (Math.hypot(sp.x - last.x, sp.y - last.y) >= FREEHAND_MIN) this._draft.pts.push(sp);
      } else {
        this._draft.cursor = sp;
      }
      this._schedule();
    }
  };
  Overlay.prototype._pointerUp = function (e) {
    if (this._drag) return this._dragEnd(e);
    if (this._draft && this._draft.tool === 'freehand' && this._draft.active) this._finishDraft();
  };
  Overlay.prototype._dragMove = function (e) {
    var d = this._drag, ctx = this._ctx(), sp = this._evtPoint(e, ctx.svgRect);
    if (!d.snapped) { this.store.snapshot(); d.snapped = true; } // one undo entry per gesture
    if (d.type === 'body') {
      var target = { x: sp.x - d.grabDX, y: sp.y - d.grabDY };
      var up = this.unprojectAt(target, ctx);
      up.latlng.lat = Math.max(-85, Math.min(85, up.latlng.lat)); // keep within Web-Mercator range
      d.o.setAnchor(up.latlng, up.paneId);
      // fixed-pixel keeps its pixelShape (constant on-screen size); true-size
      // re-derives from metres and rescales for the new latitude automatically.
    } else if (d.type === 'vertex') {
      var o = d.o, vpane = o.paneId in this.panes ? o.paneId : this._anyPane();
      var anchorPx = this.project(o.anchor, vpane, ctx);
      var usp = o.rotation ? rotatePoint(sp, anchorPx, -o.rotation) : sp;  // un-rotate the handle
      if (o.mode === 'fixedpixel') {
        if (!o._pixelRings) { this.render(); }
        o._pixelRings[0][d.idx] = [usp.x - anchorPx.x, usp.y - anchorPx.y];
      } else {
        o.moveVertexMetres(d.idx, Geo.laeaForward(o.anchor, this.unprojectOn(usp, vpane, ctx)));
      }
    }
    this._schedule();
    this._onChange();
  };
  Overlay.prototype._dragEnd = function () {
    var d = this._drag; this._drag = null;
    if (d) {
      try { d.capture && d.capture.releasePointerCapture(d.pointerId); } catch (x) {}
      if (d.snapped) {                         // only if the gesture actually moved
        if (d.type === 'vertex') { d.o.recenter(); d.o._pixelRings = null; }
        this.store.touch();
      }
    }
    this._setMapDrag(this.tool === 'select');
    this.render();
    this._onChange();
  };

  // --- draft drawing render + finish ---------------------------------------
  Overlay.prototype._renderDraft = function (ctx) {
    while (this._drawLayer.firstChild) this._drawLayer.removeChild(this._drawLayer.firstChild);
    var d = this._draft; if (!d || !d.pts.length) return;
    this._drawLayer.setAttribute('clip-path', 'url(#mm-clip-' + (d.pane in this.panes ? d.pane : this._anyPane()) + ')');
    var pts = d.pts.slice();
    var preview = pts;
    if (d.tool === 'spline' && pts.length >= 3) {
      preview = Geo.catmullRom(pts.map(function (p) { return [p.x, p.y]; }), 16, false).map(function (a) { return { x: a[0], y: a[1] }; });
    }
    var clickTool = (d.tool !== 'freehand');
    // freehand previews as a closed loop; click tools stay open until finished
    this._drawLayer.appendChild(el('path', { 'class': 'draft-path', d: polyline(preview, d.tool === 'freehand') }));
    // rubber-band segment to cursor for click tools
    if (clickTool && d.cursor && pts.length) {
      var lastp = pts[pts.length - 1];
      this._drawLayer.appendChild(el('line', { 'class': 'draft-rubber', x1: lastp.x, y1: lastp.y, x2: d.cursor.x, y2: d.cursor.y }));
    }
    // vertices
    for (var i = 0; i < pts.length; i++) {
      var cls = (i === 0 && pts.length >= 3) ? 'draft-dot first' : 'draft-dot';
      this._drawLayer.appendChild(el('circle', { 'class': cls, cx: pts[i].x, cy: pts[i].y, r: i === 0 ? 6 : 3.5 }));
    }
  };
  Overlay.prototype._finishDraft = function () {
    var d = this._draft; this._draft = null;
    while (this._drawLayer.firstChild) this._drawLayer.removeChild(this._drawLayer.firstChild);
    if (!d) return;
    var pts = d.pts;
    if (d.tool === 'freehand') {
      // Geo.simplify works on [x,y] arrays; our draft points are {x,y} objects.
      pts = Geo.simplify(pts.map(function (p) { return [p.x, p.y]; }), 3.0).map(function (a) { return { x: a[0], y: a[1] }; });
    } else {
      pts = dedupeClose(pts, 3); // drop the coincident vertices a double-click-to-close leaves
    }
    if (pts.length < 3) { this.render(); this._onToolDone(); return; }
    var ctx = this._ctx();
    var pane = d.pane in this.panes ? d.pane : this._anyPane();
    var self = this;
    var latlngs = pts.map(function (p) { return self.unprojectAt(p, ctx).latlng; });
    var n = this.store.outlines.length;
    var o = Outline.fromLatLngs(latlngs, {
      name: defaultName(d.tool, n),
      mode: this.store.settings.defaultMode,
      curve: d.tool === 'spline' ? 'spline' : 'polygon',
      paneId: pane,
      style: { stroke: Outline.nextColor(n), fill: Outline.nextColor(n), strokeWidth: 2, fillAlpha: 0.25 }
    });
    this.store.add(o);
    this.render();
    this._onToolDone();              // ui resets tool to select
  };
  Overlay.prototype._cancelDraft = function () {
    this._draft = null;
    while (this._drawLayer.firstChild) this._drawLayer.removeChild(this._drawLayer.firstChild);
    // also abort any in-flight body/vertex drag so Esc / tool-switch leaves a clean slate
    if (this._drag) {
      try { this._drag.capture && this._drag.capture.releasePointerCapture(this._drag.pointerId); } catch (x) {}
      this._drag = null;
    }
  };

  // Re-dispatch a wheel that landed on an outline to the underlying map so
  // Leaflet's native scroll-zoom (centered on the cursor) runs as usual.
  Overlay.prototype._forwardWheel = function (e) {
    if (!Object.keys(this.panes).length) return;
    // Ctrl + wheel over the selected outline rotates it instead of zooming.
    if (e.ctrlKey) {
      var sel = this.store.selected();
      if (sel && this._overOutline(e.target, sel.id)) {
        e.preventDefault();
        var step = e.shiftKey ? 1 : 4;                       // hold Shift for fine 1° steps
        sel.rotation = (((sel.rotation || 0) + (e.deltaY < 0 ? step : -step)) % 360 + 360) % 360;
        this.store.touch(); this.render(); this._onChange();
        return;
      }
    }
    var ctx = this._ctx(), sp = this._evtPoint(e, ctx.svgRect);
    var pane = this.panes[this.unprojectAt(sp, ctx).paneId];
    if (!pane) return;
    e.preventDefault();
    pane.map.getContainer().dispatchEvent(new WheelEvent('wheel', {
      deltaX: e.deltaX, deltaY: e.deltaY, deltaZ: e.deltaZ, deltaMode: e.deltaMode,
      clientX: e.clientX, clientY: e.clientY, bubbles: false, cancelable: true
    }));
  };

  Overlay.prototype._overOutline = function (target, id) {
    var g = target && target.closest && target.closest('g.outline');
    return !!(g && g.getAttribute('data-id') === id);
  };

  // public helpers used by app/ui
  Overlay.prototype.cancel = function () { this._cancelDraft(); this.render(); };

  // --- small geometry helpers ---------------------------------------------
  // Compound path for multi-ring outlines (holes via fill-rule:evenodd).
  function compoundD(rings) {
    var d = '';
    for (var i = 0; i < rings.length; i++) { if (rings[i].pts.length) d += polyline(rings[i].pts, true); }
    return d;
  }
  function polyline(pts, closed) {
    if (!pts.length) return '';
    var d = 'M' + r1(pts[0].x) + ' ' + r1(pts[0].y);
    for (var i = 1; i < pts.length; i++) d += 'L' + r1(pts[i].x) + ' ' + r1(pts[i].y);
    if (closed !== false) d += 'Z';
    return d;
  }
  function r1(v) { return Math.round(v * 10) / 10; }
  // Rotate a screen point about centre c by `deg` degrees (clockwise on screen).
  function rotatePoint(p, c, deg) {
    var a = deg * Math.PI / 180, cos = Math.cos(a), sin = Math.sin(a), dx = p.x - c.x, dy = p.y - c.y;
    return { x: c.x + dx * cos - dy * sin, y: c.y + dx * sin + dy * cos };
  }
  function rotateAbout(c, deg) { return function (p) { return rotatePoint(p, c, deg); }; }
  function dedupeClose(pts, eps) {
    var out = [];
    for (var i = 0; i < pts.length; i++) {
      var p = pts[i], last = out[out.length - 1];
      if (!last || Math.hypot(p.x - last.x, p.y - last.y) > eps) out.push(p);
    }
    return out;
  }
  function centroid(pts) {
    var x = 0, y = 0, n = pts.length; if (!n) return { x: 0, y: 0 };
    for (var i = 0; i < n; i++) { x += pts[i].x; y += pts[i].y; }
    return { x: x / n, y: y / n };
  }
  function defaultName(tool, n) {
    var base = tool === 'freehand' ? 'Sketch' : tool === 'spline' ? 'Curve' : 'Shape';
    return base + ' ' + (n + 1);
  }

  root.Overlay = Overlay;
}(typeof self !== 'undefined' ? self : this));
