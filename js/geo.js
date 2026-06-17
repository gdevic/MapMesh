/* =============================================================================
 * geo.js  —  The geometry & projection engine (the heart of MapMesh)
 * -----------------------------------------------------------------------------
 * Pure, dependency-free math. No Leaflet, no DOM. This file runs unchanged in
 * the browser (as the global `Geo`) and in Node (module.exports) so the same
 * code that ships is the code the headless verification harness tests.
 *
 * ---------------------------------------------------------------------------
 * THE MODEL — read this before touching anything (this is the contract).
 * ---------------------------------------------------------------------------
 *
 * 1. SOURCE OF TRUTH.
 *    An outline's canonical representation is GEOGRAPHIC, never screen pixels.
 *    Concretely we store the shape as planar offsets **in metres** in a
 *    Lambert Azimuthal Equal-Area (LAEA) frame centred on the outline's anchor:
 *
 *        shapeMetres[i] = laeaForward(anchorLatLng, vertexLatLng[i])   // [x,y] m
 *
 *    Pixels are *derived per frame* from this truth, never the other way round:
 *
 *        vertexLatLng[i] = laeaInverse(anchorLatLng, shapeMetres[i])   // forward
 *        screen[i]       = map.latLngToContainerPoint(vertexLatLng[i]) // project
 *
 *    The inverse path (editing a vertex by dragging a screen handle) is:
 *
 *        latLng        = map.containerPointToLatLng(screenPoint)       // unproject
 *        shapeMetres[i]= laeaForward(anchorLatLng, latLng)             // back to truth
 *
 *    Why LAEA metres and not raw lat/lng as the truth? Because the remap
 *    operation (detach from source latitude, re-lay at a new latitude) needs a
 *    representation in which "the shape" is a rigid, projection-independent
 *    object whose AREA is exact. LAEA is equal-area at *any* centre, so the
 *    same metre-offsets re-projected about a new anchor preserve real area
 *    exactly while genuinely re-deriving every vertex's lat/lng.
 *
 * 2. REAL-WORLD AREA — geodesic, NOT shoelace-on-lat/lng.
 *    Shoelace on raw (lng,lat) degrees is meaningless for area (a degree of
 *    longitude is not a fixed distance). We compute the true area of the
 *    spherical polygon with the standard spherical line-integral formula
 *    (equivalent to summing spherical excess; see geodesicArea below), using
 *    the Earth's AUTHALIC radius (the radius of the sphere with the same
 *    surface area as the WGS84 ellipsoid) so reported km^2 match published
 *    figures. We cross-check it against planarArea() of the LAEA metre shape;
 *    the two agree to <1e-4 relative for country-sized shapes (see tests).
 *
 * 3. TRUE-SIZE vs FIXED-PIXEL (what is preserved on a move — you cannot
 *    preserve everything on a sphere, so we state it explicitly):
 *
 *    TRUE-SIZE: shapeMetres is invariant. When the anchor moves to a new
 *    latitude we re-derive every vertex lat/lng via laeaInverse about the new
 *    anchor, then project through the map's Web-Mercator. Because Mercator
 *    inflates ground distance by 1/cos(lat), a fixed real area occupies
 *    sec^2(lat) more *pixels* near the poles — so the outline GROWS on screen
 *    toward the poles, reproducing the classic "true size of…" effect. The
 *    reported area is constant (the intrinsic true area).
 *
 *    FIXED-PIXEL: the screen pixel footprint is invariant. As the anchor moves
 *    we hold the pixel offsets and recover shapeMetres from them at the new
 *    location; the reported real-world area is the geodesic area that footprint
 *    covers at the current latitude/zoom — it SHRINKS toward the poles (each
 *    pixel covers less ground) and grows toward the equator.
 *
 * 4. SCALE FACTOR & APPROXIMATION BUDGET.
 *    We do NOT use a crude rigid 1/cos(lat) pixel rescale for true-size; we do
 *    a full equal-area round-trip (laeaInverse about the new anchor), which
 *    re-derives vertices and keeps area EXACT regardless of shape size. The
 *    only approximation is LAEA's shape (not area) distortion away from its
 *    centre: at angular distance c from the anchor the radial scale is
 *    cos(c/2) and the tangential scale sec(c/2) (their product = 1, hence
 *    equal-area). So a shape of angular "radius" c is distorted in *shape* by
 *    ~(1 - cos(c/2)) ≈ c^2/8:
 *        - a small country (c ≈ 3°)  -> ~0.03% shape distortion (negligible),
 *        - a large country (c ≈ 20°) -> ~1.5%,
 *        - a continent   (c ≈ 35°)  -> ~4.6%.
 *    Area stays exact in all cases; only the apparent *shape* of very large
 *    outlines changes slightly when re-laid at a very different latitude. This
 *    is honest and documented rather than silently distorting.
 *
 * 5. PERFORMANCE.
 *    shapeMetres (the truth) is cached on the outline; only projection to
 *    pixels is redone per frame. Spline densification and simplification are
 *    cached until control points change. The view layer throttles reprojection
 *    to requestAnimationFrame and only reprojects visible outlines. None of
 *    that lives here (this file is pure), but the functions are written to be
 *    cheap and allocation-light so the per-frame path stays fast.
 * ===========================================================================*/
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Geo = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // --- Constants -----------------------------------------------------------
  // Authalic radius of WGS84 (sphere of equal surface area). Using this makes
  // geodesic areas match published country figures; 4*pi*R^2 = 5.10072e14 m^2.
  var R = 6371007.1809;           // metres (authalic)
  var R_MEAN = 6371008.7714;      // mean radius (for distances; ~same)
  var D2R = Math.PI / 180;
  var R2D = 180 / Math.PI;

  function toRad(d) { return d * D2R; }
  function toDeg(r) { return r * R2D; }

  // Accept either {lat,lng} (Leaflet-style) or [lat,lng] arrays, normalise to
  // a flat {lat,lng}. Keeps call sites tidy and the math testable from Node.
  function ll(p) {
    if (Array.isArray(p)) return { lat: p[0], lng: p[1] };
    return p;
  }

  // --- Distance (haversine) ------------------------------------------------
  // Great-circle distance in metres. Used for perimeter/edge lengths.
  function haversine(a, b) {
    a = ll(a); b = ll(b);
    var dLat = toRad(b.lat - a.lat);
    var dLng = toRad(b.lng - a.lng);
    var la1 = toRad(a.lat), la2 = toRad(b.lat);
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R_MEAN * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  // --- Geodesic polygon area (m^2) -----------------------------------------
  // Standard spherical polygon area: area = R^2 * | sum over edges of
  //   (lng2 - lng1) * (2 + sin lat1 + sin lat2) | / 2.
  // This is the closed line-integral form of the spherical excess (Gauss-
  // Bonnet) and is what Google Maps' geometry lib, OpenLayers, and Turf use.
  // It is the CORRECT real-world area; it is *not* planar shoelace on degrees.
  // `ring`: array of {lat,lng}/[lat,lng]; closure is implicit (wraps i -> i+1).
  function geodesicArea(ring) {
    var n = ring.length;
    if (n < 3) return 0;
    var total = 0;
    for (var i = 0; i < n; i++) {
      var p1 = ll(ring[i]);
      var p2 = ll(ring[(i + 1) % n]);
      total += toRad(p2.lng - p1.lng) *
               (2 + Math.sin(toRad(p1.lat)) + Math.sin(toRad(p2.lat)));
    }
    return Math.abs(total * R * R / 2);
  }

  // Perimeter / total edge length in metres (great-circle edges).
  function geodesicPerimeter(ring, closed) {
    if (closed === undefined) closed = true;
    var n = ring.length, sum = 0;
    if (n < 2) return 0;
    var last = closed ? n : n - 1;
    for (var i = 0; i < last; i++) sum += haversine(ring[i], ring[(i + 1) % n]);
    return sum;
  }

  // ===========================================================================
  // Lambert Azimuthal Equal-Area (spherical) — the equal-area "truth" frame.
  // Snyder, Map Projections: A Working Manual, eqns (24-2)..(24-4),(20-14..18).
  // Centre is the outline's anchor; output/input are planar metres.
  // Equal-area at any centre => re-projecting the same metres about a new
  // anchor preserves area exactly. This is the remap engine's backbone.
  // ===========================================================================
  function laeaForward(center, p) {
    center = ll(center); p = ll(p);
    var phi1 = toRad(center.lat), lam0 = toRad(center.lng);
    var phi = toRad(p.lat), lam = toRad(p.lng);
    var dl = lam - lam0;
    var cosc = Math.sin(phi1) * Math.sin(phi) +
               Math.cos(phi1) * Math.cos(phi) * Math.cos(dl);
    // k' = sqrt(2 / (1 + cos c)). Guard the antipode (1+cosc -> 0).
    var kp = Math.sqrt(2 / Math.max(1 + cosc, 1e-12));
    var x = R * kp * Math.cos(phi) * Math.sin(dl);
    var y = R * kp * (Math.cos(phi1) * Math.sin(phi) -
                      Math.sin(phi1) * Math.cos(phi) * Math.cos(dl));
    return [x, y];
  }

  function laeaInverse(center, xy) {
    center = ll(center);
    var phi1 = toRad(center.lat), lam0 = toRad(center.lng);
    var x = xy[0], y = xy[1];
    var rho = Math.sqrt(x * x + y * y);
    if (rho < 1e-9) return { lat: center.lat, lng: center.lng };
    var c = 2 * Math.asin(Math.min(1, rho / (2 * R)));
    var sinc = Math.sin(c), cosc = Math.cos(c);
    var phi = Math.asin(cosc * Math.sin(phi1) + (y * sinc * Math.cos(phi1)) / rho);
    var lam = lam0 + Math.atan2(x * sinc,
                rho * Math.cos(phi1) * cosc - y * Math.sin(phi1) * sinc);
    // Wrap longitude to [-180, 180].
    var lng = toDeg(lam);
    lng = ((lng + 540) % 360) - 180;
    return { lat: toDeg(phi), lng: lng };
  }

  // --- Planar polygon helpers (operate on [x,y] metre arrays) --------------
  // Shoelace area. On an LAEA metre shape this equals the geodesic area; we
  // use it as the fast, frame-to-frame area of the invariant true-size shape.
  function planarArea(pts) {
    var n = pts.length, s = 0;
    if (n < 3) return 0;
    for (var i = 0; i < n; i++) {
      var a = pts[i], b = pts[(i + 1) % n];
      s += a[0] * b[1] - b[0] * a[1];
    }
    return Math.abs(s) / 2;
  }
  function planarPerimeter(pts, closed) {
    if (closed === undefined) closed = true;
    var n = pts.length, s = 0;
    var last = closed ? n : n - 1;
    for (var i = 0; i < last; i++) {
      var a = pts[i], b = pts[(i + 1) % n];
      s += Math.hypot(b[0] - a[0], b[1] - a[1]);
    }
    return s;
  }
  // Area-weighted centroid of a planar polygon ([x,y] metres).
  function planarCentroid(pts) {
    var n = pts.length;
    if (n === 0) return [0, 0];
    if (n < 3) { // degenerate: average
      var sx = 0, sy = 0;
      for (var k = 0; k < n; k++) { sx += pts[k][0]; sy += pts[k][1]; }
      return [sx / n, sy / n];
    }
    var a = 0, cx = 0, cy = 0;
    for (var i = 0; i < n; i++) {
      var p0 = pts[i], p1 = pts[(i + 1) % n];
      var cross = p0[0] * p1[1] - p1[0] * p0[1];
      a += cross; cx += (p0[0] + p1[0]) * cross; cy += (p0[1] + p1[1]) * cross;
    }
    if (Math.abs(a) < 1e-9) { // near-zero area, fall back to mean
      var mx = 0, my = 0; for (var j = 0; j < n; j++) { mx += pts[j][0]; my += pts[j][1]; }
      return [mx / n, my / n];
    }
    a *= 0.5;
    return [cx / (6 * a), cy / (6 * a)];
  }

  // --- Mercator area scale -------------------------------------------------
  // Web-Mercator inflates *area* by sec^2(lat). This is exactly why true-size
  // outlines grow toward the poles and why fixed-pixel reported areas shrink.
  function mercatorAreaScale(lat) {
    var c = Math.cos(toRad(lat));
    return 1 / (c * c);
  }

  // ===========================================================================
  // Curve sampling — Centripetal Catmull-Rom (alpha = 0.5).
  // Centripetal CR avoids the cusps/self-intersections plain (uniform) CR can
  // produce, giving smooth, well-behaved outlines. Works on any [a,b] points
  // (we feed it LAEA metres so the smooth boundary is itself equal-area-true).
  // Returns a densified point list; area/perimeter are measured on THIS.
  // ===========================================================================
  function catmullRom(points, samplesPerSeg, closed, alpha) {
    if (samplesPerSeg === undefined) samplesPerSeg = 16;
    if (alpha === undefined) alpha = 0.5;
    var n = points.length;
    if (n < 3) return points.slice();
    var out = [];
    var segCount = closed ? n : n - 1;
    function tj(ti, pa, pb) {
      var dx = pb[0] - pa[0], dy = pb[1] - pa[1];
      return Math.pow(Math.sqrt(dx * dx + dy * dy), alpha) + ti;
    }
    for (var i = 0; i < segCount; i++) {
      var p0 = points[closed ? (i - 1 + n) % n : Math.max(0, i - 1)];
      var p1 = points[i];
      var p2 = points[(i + 1) % n];
      var p3 = points[closed ? (i + 2) % n : Math.min(n - 1, i + 2)];
      var t0 = 0, t1 = tj(t0, p0, p1), t2 = tj(t1, p1, p2), t3 = tj(t2, p2, p3);
      if (t1 === t0) t1 = t0 + 1e-6;
      if (t2 === t1) t2 = t1 + 1e-6;
      if (t3 === t2) t3 = t2 + 1e-6;
      for (var s = 0; s < samplesPerSeg; s++) {
        var t = t1 + (t2 - t1) * (s / samplesPerSeg);
        var a1 = lerpT(p0, p1, t0, t1, t);
        var a2 = lerpT(p1, p2, t1, t2, t);
        var a3 = lerpT(p2, p3, t2, t3, t);
        var b1 = lerpT(a1, a2, t0, t2, t);
        var b2 = lerpT(a2, a3, t1, t3, t);
        out.push(lerpT(b1, b2, t1, t2, t));
      }
    }
    if (!closed) out.push(points[n - 1]);
    return out;
  }
  function lerpT(a, b, ta, tb, t) {
    var d = (tb - ta) || 1e-9, f = (t - ta) / d;
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  }

  // --- Douglas-Peucker simplification (for freehand) -----------------------
  // Operates on [x,y] (px or metres). `eps` in the same units.
  function simplify(points, eps) {
    if (points.length < 3) return points.slice();
    var keep = new Array(points.length); keep[0] = keep[points.length - 1] = true;
    var stack = [[0, points.length - 1]];
    while (stack.length) {
      var range = stack.pop(), first = range[0], last = range[1];
      var maxD = -1, idx = -1;
      for (var i = first + 1; i < last; i++) {
        var d = perpDist(points[i], points[first], points[last]);
        if (d > maxD) { maxD = d; idx = i; }
      }
      if (maxD > eps && idx !== -1) {
        keep[idx] = true;
        stack.push([first, idx]); stack.push([idx, last]);
      }
    }
    var out = [];
    for (var k = 0; k < points.length; k++) if (keep[k]) out.push(points[k]);
    return out;
  }
  function perpDist(p, a, b) {
    var dx = b[0] - a[0], dy = b[1] - a[1];
    var len2 = dx * dx + dy * dy;
    if (len2 === 0) return Math.hypot(p[0] - a[0], p[1] - a[1]);
    var t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
  }

  // --- Unit conversion -----------------------------------------------------
  // Areas stored internally in m^2, lengths in m. These render to a chosen
  // unit system with an adaptive unit so small and huge outlines both read well.
  function formatArea(m2, system) {
    if (!isFinite(m2)) return '—';
    if (system === 'imperial') {
      var sqmi = m2 / 2589988.110336;
      if (sqmi < 0.05) return fmt(m2 * 10.7639104, 0) + ' ft²';
      if (sqmi < 1) return fmt(m2 / 4046.8564224, 2) + ' ac';
      return fmt(sqmi, sqmi < 100 ? 2 : 0) + ' mi²';
    }
    var km2 = m2 / 1e6;
    if (km2 < 0.01) return fmt(m2, 0) + ' m²';
    if (km2 < 1) return fmt(km2, 3) + ' km²';
    return fmt(km2, km2 < 1000 ? 1 : 0) + ' km²';
  }
  function formatLength(m, system) {
    if (!isFinite(m)) return '—';
    if (system === 'imperial') {
      var mi = m / 1609.344;
      if (mi < 0.1) return fmt(m * 3.280839895, 0) + ' ft';
      return fmt(mi, mi < 100 ? 2 : 0) + ' mi';
    }
    if (m < 1000) return fmt(m, 0) + ' m';
    return fmt(m / 1000, (m / 1000) < 100 ? 2 : 0) + ' km';
  }
  function fmt(v, dp) {
    return v.toLocaleString(undefined, { minimumFractionDigits: dp, maximumFractionDigits: dp });
  }

  return {
    R: R, R_MEAN: R_MEAN, toRad: toRad, toDeg: toDeg, ll: ll,
    haversine: haversine,
    geodesicArea: geodesicArea, geodesicPerimeter: geodesicPerimeter,
    laeaForward: laeaForward, laeaInverse: laeaInverse,
    planarArea: planarArea, planarPerimeter: planarPerimeter, planarCentroid: planarCentroid,
    mercatorAreaScale: mercatorAreaScale,
    catmullRom: catmullRom, simplify: simplify,
    formatArea: formatArea, formatLength: formatLength
  };
}));
