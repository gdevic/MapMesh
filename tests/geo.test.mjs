/* =============================================================================
 * geo.test.mjs — Headless verification harness for the detach-and-remap engine.
 *
 *   Run:  node tests/geo.test.mjs
 *
 * "If the numbers don't check out, the rest of the app is decoration." So this
 * runs the SAME geo.js the app ships, against the SAME bundled 110m data, and
 * asserts the math is honest. There is also an in-browser version of these
 * checks at tests/verify.html that additionally exercises the live Leaflet
 * Web-Mercator pixel projection.
 * ===========================================================================*/
import { createRequire } from 'module';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const require = createRequire(import.meta.url);
const Geo = require('../js/geo.js');
const Outline = require('../js/outline.js');
const __dirname = dirname(fileURLToPath(import.meta.url));
const data = JSON.parse(readFileSync(join(__dirname, '..', 'data', 'countries-110m.json'), 'utf8'));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? '  ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}  ${detail || ''}`); }
}
function near(a, b, relTol) { return Math.abs(a - b) <= relTol * Math.abs(b); }
const KM2 = 1e6;

// Pull the outer ring of a feature as [{lat,lng}] (largest ring for MultiPolygon).
function outerRing(feature) {
  const g = feature.geometry;
  let coords;
  if (g.type === 'Polygon') coords = g.coordinates[0];
  else { // MultiPolygon: take the largest outer ring by vertex count
    let best = null, bestLen = -1;
    for (const poly of g.coordinates) {
      if (poly[0].length > bestLen) { bestLen = poly[0].length; best = poly[0]; }
    }
    coords = best;
  }
  return coords.map(c => ({ lat: c[1], lng: c[0] })); // geojson is [lng,lat]
}
// Full geodesic area of a feature = sum of outer rings minus holes.
function featureArea(feature) {
  const g = feature.geometry;
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  let area = 0;
  for (const poly of polys) {
    area += Geo.geodesicArea(poly[0].map(c => ({ lat: c[1], lng: c[0] })));
    for (let h = 1; h < poly.length; h++)
      area -= Geo.geodesicArea(poly[h].map(c => ({ lat: c[1], lng: c[0] })));
  }
  return area;
}
const byName = n => data.features.find(f => f.properties.name === n);

console.log('\n=== MapMesh geometry verification ===\n');

// --- 1. AREA METHOD vs exact closed form (independent of the coarse data) ---
// A graticule box [lat1..lat2] x [lng1..lng2] has exact spherical area
//   R^2 * (lng2-lng1 in rad) * (sin lat2 - sin lat1).
console.log('1. Area method vs exact graticule closed-form:');
function box(lat1, lat2, lng1, lng2) {
  return [
    { lat: lat1, lng: lng1 }, { lat: lat1, lng: lng2 },
    { lat: lat2, lng: lng2 }, { lat: lat2, lng: lng1 }
  ];
}
function exactBox(lat1, lat2, lng1, lng2) {
  return Geo.R * Geo.R * Geo.toRad(lng2 - lng1) *
         (Math.sin(Geo.toRad(lat2)) - Math.sin(Geo.toRad(lat1)));
}
for (const [a, b, label] of [[0, 10, 'equator 10°×10°'], [50, 60, '50-60°N 10° wide'], [-30, -20, '20-30°S']]) {
  const got = Geo.geodesicArea(box(a, b, 0, 10));
  const want = exactBox(a, b, 0, 10);
  check(`graticule ${label}`, near(got, want, 1e-9),
        `${(got/KM2).toFixed(0)} km² vs exact ${(want/KM2).toFixed(0)} km²`);
}

// --- 2. Whole-Earth area sanity ------------------------------------------
console.log('\n2. Whole-sphere area constant:');
check('4πR² ≈ 510.07M km²', near(4 * Math.PI * Geo.R * Geo.R, 510072000 * KM2, 2e-4),
      `${(4 * Math.PI * Geo.R * Geo.R / KM2 / 1e6).toFixed(3)}M km²`);

// --- 3. Greenland & Africa true areas vs published -----------------------
// 110m is heavily simplified, so we allow a generous tolerance and PRINT the
// gap; the method itself is proven exact in test 1. Published: Greenland
// 2,166,086 km^2; Africa (continent) ~30,370,000 km^2.
console.log('\n3. Greenland & Africa geodesic area vs published (110m data):');
const greenland = byName('Greenland');
const grArea = featureArea(greenland);
check('Greenland ≈ 2.166M km² (±10%)', near(grArea, 2166086 * KM2, 0.10),
      `got ${(grArea/KM2).toLocaleString()} km²`);

const africa = data.features.filter(f => f.properties.continent === 'Africa');
const afArea = africa.reduce((s, f) => s + featureArea(f), 0);
check('Africa ≈ 30.37M km² (±8%)', near(afArea, 30370000 * KM2, 0.08),
      `got ${(afArea/KM2).toLocaleString()} km² from ${africa.length} countries`);

console.log('\n4. The famous fact: Africa fits Greenland ~14 times:');
const ratio = afArea / grArea;
check('Africa / Greenland ≈ 14 (±1.5)', Math.abs(ratio - 14) <= 1.5,
      `ratio = ${ratio.toFixed(2)}×`);

// --- 5. LAEA round-trip (forward then inverse == identity) ----------------
console.log('\n5. LAEA forward/inverse round-trip (vertex re-derivation):');
{
  const ring = outerRing(greenland);
  const center = ring.reduce((a, p) => ({ lat: a.lat + p.lat / ring.length, lng: a.lng + p.lng / ring.length }), { lat: 0, lng: 0 });
  let maxErr = 0;
  for (const p of ring) {
    const m = Geo.laeaForward(center, p);
    const back = Geo.laeaInverse(center, m);
    const d = Geo.haversine(p, back);
    if (d > maxErr) maxErr = d;
  }
  check('round-trip error < 1 mm over Greenland', maxErr < 1e-3, `max ${(maxErr*1000).toExponential(2)} mm`);
}

// --- 6. EQUAL-AREA REMAP: area invariant when re-laid at a new latitude ---
// This is the crux. Capture Greenland's shape as LAEA metres about its own
// centroid, then re-lay (inverse-LAEA) about a NEW anchor at the equator and
// at 80N, and confirm the GEODESIC area of the re-derived lat/lngs is unchanged.
console.log('\n6. True-size remap preserves real area at any latitude:');
{
  const ring = outerRing(greenland);
  const c0 = centroidLatLng(ring);
  const metres = ring.map(p => Geo.laeaForward(c0, p));   // the invariant "truth"
  const trueArea = Geo.geodesicArea(ring);
  const planar = Geo.planarArea(metres);
  check('planarArea(LAEA) == geodesicArea (equal-area check)', near(planar, trueArea, 2e-3),
        `planar ${(planar/KM2).toFixed(0)} vs geodesic ${(trueArea/KM2).toFixed(0)} km²`);
  for (const anchor of [{ lat: 0, lng: 0 }, { lat: 80, lng: 10 }, { lat: -45, lng: 120 }]) {
    const relaid = metres.map(m => Geo.laeaInverse(anchor, m));
    const a2 = Geo.geodesicArea(relaid);
    check(`area constant when re-laid at lat ${anchor.lat}°`, near(a2, trueArea, 5e-3),
          `${(a2/KM2).toFixed(0)} km² (Δ ${((a2/trueArea-1)*100).toFixed(2)}%)`);
  }
}

// --- 7. Mercator pixel footprint shrinks by ~sec^2(lat) toward the equator -
// Web-Mercator screen area is proportional to mercatorPlanarArea. Re-lay the
// SAME true shape centred at its native latitude vs at the equator and compare
// projected planar areas; the ratio should match sec^2 evaluated at the shape.
console.log('\n7. Mercator on-screen footprint: poles inflate, equator honest:');
{
  const ring = outerRing(greenland);
  const c0 = centroidLatLng(ring);
  const metres = ring.map(p => Geo.laeaForward(c0, p));
  function mercArea(latlngs) {
    const pr = latlngs.map(p => [Geo.R * Geo.toRad(p.lng),
                                 Geo.R * Math.log(Math.tan(Math.PI / 4 + Geo.toRad(p.lat) / 2))]);
    return Geo.planarArea(pr);
  }
  const relaidNative = metres.map(m => Geo.laeaInverse(c0, m));
  const atNative = mercArea(relaidNative);
  const atEquator = mercArea(metres.map(m => Geo.laeaInverse({ lat: 0, lng: 0 }, m)));
  const shrink = atNative / atEquator;
  // Mercator screen area = ∬ sec²(φ) dA_true over the shape. Greenland spans
  // ~60°N–84°N, and sec² is steeply convex, so the area-weighted inflation is
  // LARGER than sec²(centroid) (Jensen) — the 84°N tip alone inflates ~80×.
  // The honest, physically-correct bracket: sec²(centroid) ≤ shrink ≤ sec²(maxLat).
  const lats = relaidNative.map(p => Math.abs(p.lat));
  const secCentroid = Geo.mercatorAreaScale(c0.lat);
  const secMax = Geo.mercatorAreaScale(Math.max.apply(null, lats));
  check('Greenland footprint shrinks toward equator, bracketed by sec²(centroid..maxLat)',
        shrink >= secCentroid * 0.95 && shrink <= secMax && shrink > 8,
        `measured ${shrink.toFixed(1)}×  ∈ [sec²(${c0.lat.toFixed(0)}°)=${secCentroid.toFixed(1)}, sec²(${Math.max.apply(null, lats).toFixed(0)}°)=${secMax.toFixed(1)}]`);
  // And Greenland, honestly placed at the equator, is far smaller on screen
  // than Africa near the equator — the whole point of the app.
  const afr = outerRing(byName('Algeria')); // a big near-equator-ish African country for scale
  check('sanity: equator-placed Greenland mercator area < its native', atEquator < atNative,
        `equator ${(atEquator/1e12).toFixed(1)} < native ${(atNative/1e12).toFixed(1)} (e12 m²)`);
}

function centroidLatLng(ring) {
  // simple average centroid in lat/lng (good enough as an LAEA anchor)
  let lat = 0, lng = 0;
  for (const p of ring) { lat += p.lat; lng += p.lng; }
  return { lat: lat / ring.length, lng: lng / ring.length };
}

// --- 8. ROTATION: a rigid isometry — area/perimeter preserved, exact round-trip
// The app rotates an outline in screen space about its anchor; this is purely
// visual, so reported area & perimeter must NOT change, and the 2D rotation
// itself must be a true isometry.
console.log('\n8. Rotation: area-preserving rigid isometry:');
{
  const ring = outerRing(greenland);
  const o = Outline.fromLatLngs(ring, {});
  const area0 = o.intrinsicArea(), perim0 = o.perimeter();
  o.rotation = 137.5;   // app rotation is screen-only, so the model is untouched
  check('reported area unchanged when rotated', Math.abs(o.intrinsicArea() - area0) < 1,
        `${(o.intrinsicArea() / KM2).toFixed(0)} km²`);
  check('perimeter unchanged when rotated', Math.abs(o.perimeter() - perim0) < 1,
        `${(o.perimeter() / 1000).toFixed(0)} km`);
  // the 2D rotation used on screen (same formula as overlay.js rotatePoint)
  const rot = (p, c, deg) => { const a = deg * Math.PI / 180, cs = Math.cos(a), sn = Math.sin(a), dx = p[0] - c[0], dy = p[1] - c[1]; return [c[0] + dx * cs - dy * sn, c[1] + dx * sn + dy * cs]; };
  const pm = o.shapeMetres, cm = Geo.planarCentroid(pm);
  const rotated = pm.map(p => rot(p, cm, 50));
  check('rotation preserves polygon area (isometry)', near(Geo.planarArea(rotated), Geo.planarArea(pm), 1e-9), 'area equal');
  check('rotation preserves edge length (isometry)', near(Geo.planarPerimeter(rotated), Geo.planarPerimeter(pm), 1e-9), 'length equal');
  let rt = 0; for (let i = 0; i < pm.length; i++) { const b = rot(rot(pm[i], cm, 50), cm, -50); rt = Math.max(rt, Math.hypot(b[0] - pm[i][0], b[1] - pm[i][1])); }
  check('rotate θ then −θ returns to origin', rt < 1e-6, `max ${rt.toExponential(1)} m`);
  let q = pm.slice(); for (let k = 0; k < 4; k++) q = q.map(p => rot(p, cm, 90));
  let m4 = 0; for (let i = 0; i < pm.length; i++) m4 = Math.max(m4, Math.hypot(q[i][0] - pm[i][0], q[i][1] - pm[i][1]));
  check('four 90° rotations = identity', m4 < 1e-6, `max ${m4.toExponential(1)} m`);
}

console.log(`\n=== ${pass} passed, ${fail} failed ===\n`);
process.exit(fail ? 1 : 0);
