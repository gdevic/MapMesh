# MapMesh — true-size area explorer

**▶ [Live demo](https://baltazarstudios.com/experiments/MapMesh/)** &nbsp;·&nbsp; **[Source on GitHub](https://github.com/gdevic/MapMesh)**

Trace outlines on a world map, **detach** them from their source location, and overlay them
anywhere to compare real-world sizes — correcting for the way the Mercator projection inflates
area toward the poles (the classic *"the true size of…"* effect).

Drag Greenland down to the equator and watch it shrink to its honest size; drop it on Africa and
read off that Africa holds it ~14 times.

![MapMesh — tracing an outline and comparing it across two map views](tests/example.png)

---

## Run it

Try it live (no install): **https://baltazarstudios.com/experiments/MapMesh/**

To run it yourself — no build step, no backend. Any static file server works.

```bash
# from the project root
python -m http.server 8000
# then open http://localhost:8000/
```

For production, copy the folder **unchanged** to an Apache docroot (e.g. `/var/www/html/mapmesh/`)
and browse to it. Every asset is referenced with a **relative path** (`./js/…`, `./vendor/…`,
`./data/…`), so nothing assumes a particular host, port, or sub-path.

What needs the network and what doesn't:

| Works fully offline | Needs network |
| --- | --- |
| App shell, drawing, editing, all geometry/area math, bundled country & US-state presets, save/load, JSON export/import, share-URL encode/decode | Map **tiles** (inherent to a slippy map), **place search**, and the **optional** high-resolution country geometry |

Use the **No basemap** option (each map's **Layers** control, top-right) for a fully-offline blank
canvas with a graticule.

### Verify the math

The entire app rests on the area/remap math being correct, so it ships with two harnesses:

```bash
node tests/geo.test.mjs          # headless, 20 checks, exits non-zero on failure
```
…and an in-browser one at **`tests/verify.html`** (linked from the sidebar footer) that also
exercises the live Leaflet Web-Mercator pixel projection. Both are described under
*Projection math* below.

---

## File layout (and why)

A small number of clean, single-responsibility files — enough to keep concerns separate, not so
many that a no-framework app turns into a framework.

```
index.html              # markup, asset wiring (modules load as plain globals, in dependency order)
css/
  styles.css            # one stylesheet — keeps the no-build footprint small
js/
  geo.js                # PURE projection & area math. No Leaflet, no DOM. Runs in browser AND Node.
  outline.js            # the Outline model: geographic truth + measurements + (de)serialization
  store.js              # observable app state: undo/redo, LocalStorage, JSON, compressed share-URL
  overlay.js            # the SVG overlay: per-frame projection, the 3 drawing tools, editing, dragging
  presets.js            # country presets: bundled 110m + on-demand hi-res, multi-ring
  ui.js                 # all panels & modals (layers, inspector, compare, presets, share, files, help)
  app.js                # bootstrap & glue: maps, base maps, per-map search/layers, graticule, keyboard, HUD, split view
data/
  countries-110m.json   # bundled Natural Earth countries (110m + 50m micro-states), ~225 KB
  us-states-50m.json    # bundled Natural Earth 1:50m US states + DC (public domain), ~205 KB
vendor/
  leaflet/              # Leaflet 1.9.4 (js, css, marker/layers images) — vendored
  lz-string/            # lz-string 1.5.0 — vendored (share-URL compression)
tests/
  geo.test.mjs          # headless verification harness (Node)
  verify.html           # in-browser verification harness (+ live Mercator pixel test)
```

The split that matters most: **`geo.js` is pure and isolated.** Because the whole product lives or
dies on the area/remap math, that math has zero dependencies and is unit-tested in Node with the
*same file* the browser loads. `outline.js` (the model) is also DOM-free; only `overlay.js`/`ui.js`/
`app.js` touch Leaflet and the DOM. So the trustworthy core is testable without a browser.

---

## Libraries & data — vendored vs. CDN

**Decision: everything third-party is vendored locally; nothing is loaded from a CDN at runtime.**

- **Leaflet 1.9.4** and **lz-string 1.5.0** live under `vendor/`.
- **Why vendored, not CDN-with-fallback:** the brief requires the app to "work offline out of the
  box" and to be "copied unchanged to an Apache server." A runtime CDN dependency undercuts both —
  it adds an offline failure mode, a third-party availability/SRI concern, and a privacy hop on
  every load. Vendoring is a few hundred KB and removes all of that. The *only* unavoidable network
  dependencies are map tiles (you can't have a slippy map without them) and the *opt-in* hi-res
  geometry — both degrade gracefully (see below).

**Map tiles.** Each map has its own **Layers** control (top-right) to switch base map independently:
**OpenStreetMap** (standard Mapnik — vivid, Google-roadmap-like colours; **the default**), **Streets**
(Carto Voyager, OSM data — soft), **Satellite** (Esri World Imagery), **Light** (Carto Positron),
**Dark**, and **No basemap** (offline graticule) — so the left and right maps can show different base
maps. Attribution is shown per the tile provider's terms. Edit `BASEMAPS` at the top of `js/app.js` to
add/swap styles.

**Place search.** Each map has a **Search** box (top-left) backed by the **Nominatim** OpenStreetMap
geocoder (`nominatim.openstreetmap.org`, no key). Type ≥3 characters for live suggestions; pick one to
fly the map there. It degrades silently if offline/blocked. Nominatim's usage policy asks for light,
non-bulk use — fine for interactive search; swap the endpoint in `App.geocode` if you self-host.

**Country & US-state data.** Two bundled datasets, both public-domain Natural Earth, so the app is
complete with **zero network**:

- **Countries** (the **Country** button): Natural Earth **1:110m** Admin-0 Countries (177 features),
  augmented with **37 sovereign micro-states merged in from the 1:50m** set (Monaco, Vatican, San
  Marino, Singapore, Maldives, …) that 110m omits — **214 country presets total**. Trimmed to
  `{name, iso, continent, pop}` + geometry and rounded to 1e-3° → `data/countries-110m.json` (~225 KB).
- **US states** (the **States** button): Natural Earth **1:50m** Admin-1 States/Provinces, filtered to
  the **50 states + District of Columbia** (51 features) → `data/us-states-50m.json` (~205 KB).
- **High-res on demand — countries only** (inspector → *Detail ↑*): higher-resolution Natural Earth
  admin-0 geometry for a single country, fetched only when asked:
  - **50m** ("Detailed") via the jsDelivr CDN mirror of `martynafford/natural-earth-geojson`
    (~4.7 MB, cached in memory for the session),
  - **10m** ("Max") via `raw.githubusercontent.com` (~23 MB; opt-in because it's large).

  If the fetch fails, times out, or you're offline, MapMesh **keeps the bundled outline** and shows a
  toast — it never blanks out or fakes detail. (US-state presets are already 50m, with no hi-res step.)

---

## Projection math — the detach-and-remap model (the crux)

This is the part the app exists to get right, so it's spelled out in full (and commented at length
in `js/geo.js`). The short version: **an outline is a real-world shape, stored in an equal-area
frame; the screen polygon is just one projected rendering of it, recomputed every frame.**

### 1. What is the source of truth?

An outline's canonical geometry is **geographic, never pixels.** Concretely we store the shape as
planar offsets **in metres** in a **Lambert Azimuthal Equal-Area (LAEA)** frame centred on the
outline's `anchor` lat/lng:

```
shapeMetres[i] = laeaForward(anchor, vertexLatLng[i])     // [x, y] metres
```

- **Forward (truth → screen)** for a given map centre/zoom:
  `vertexLatLng[i] = laeaInverse(anchor, shapeMetres[i])`, then
  `screen[i] = map.latLngToContainerPoint(vertexLatLng[i])` (Leaflet's Web-Mercator).
- **Inverse (screen → truth)**, e.g. when you drag an edit handle:
  `latLng = map.containerPointToLatLng(screenPoint)`, then
  `shapeMetres[i] = laeaForward(anchor, latLng)`.

LAEA is the right "truth" frame because it is **equal-area at any centre**: the same metre offsets
re-projected about a *new* anchor preserve real area exactly while genuinely re-deriving every
vertex's lat/lng. That is exactly the detach-and-remap operation.

### 2. How real-world area is computed

With the **geodesic spherical-polygon formula** — the closed line-integral form of the spherical
excess (Gauss–Bonnet), the same one used by Google Maps' geometry library, OpenLayers, and Turf:

```
area = | Σ_edges (λ2 − λ1) · (2 + sin φ1 + sin φ2) | · R² / 2
```

evaluated with Earth's **authalic radius** R = 6 371 007.18 m (the sphere with the same surface area
as WGS84), so reported km² match published figures. We also cross-check it against `planarArea()` of
the LAEA metre shape (which is equal-area, hence equals the geodesic area to <0.2% for country-sized
shapes).

**We deliberately do *not* use the naive shoelace formula on raw lat/lng degrees** — a degree of
longitude is not a fixed distance, so that gives a meaningless number. It appears nowhere in the
codebase; area always goes through the geodesic path.

### 3. True-size vs. fixed-pixel — what is preserved on a move

You cannot preserve area *and* shape *and* pixel size at once on a sphere, so each mode states its
invariant explicitly:

- **True-size mode** — `shapeMetres` is invariant. When the anchor moves to a new latitude we
  re-derive every vertex via `laeaInverse` about the new anchor and project through Web-Mercator.
  Because Mercator inflates ground distance by `1/cos(lat)`, a fixed real area occupies `sec²(lat)`
  more *pixels* near the poles — so the outline **grows on screen toward the poles**, matching how
  regions there are themselves inflated. Reported area is constant. The effect falls out of the
  honest pipeline (equal-area truth → geography → Mercator); **no ad-hoc pixel scaling is applied.**

- **Fixed-pixel mode** — the on-screen **pixel** footprint is invariant (`overlay.js` holds the
  pixel offsets per ring in `_pixelRings`). As the anchor moves we hold those pixels and recover
  `shapeMetres` from them at the new location, so the **reported real-world area is the geodesic
  area that footprint covers at the current latitude/zoom** — it shrinks toward the poles (less
  ground per pixel) and grows toward the equator.

### 4. Scale factor, rigid-vs-rederived, and the error budget

True-size uses the **full equal-area round-trip** (`laeaInverse` about the new anchor), which
**genuinely re-derives vertices** — not a rigid `1/cos(lat)` pixel rescale. The benefit: **area
stays exact regardless of shape size.** The only approximation is LAEA's *shape* (not area)
distortion away from its centre: at angular distance `c` from the anchor the radial scale is
`cos(c/2)` and the tangential scale `sec(c/2)` (product 1 ⇒ equal-area). So the *shape* distortion of
an outline of angular radius `c` is roughly `1 − cos(c/2) ≈ c²/8`:

| Outline extent (angular radius) | Shape distortion when re-laid far away | Area error |
| --- | --- | --- |
| Small country (`c ≈ 3°`) | ~0.03% (negligible) | exact |
| Large country (`c ≈ 20°`) | ~1.5% | exact |
| Continent (`c ≈ 35°`) | ~4.6% | exact |

In words: **a small country can be treated as rigid; a shape spanning many degrees of latitude
cannot.** MapMesh keeps area exact for all of them and only the *apparent shape* of very large
outlines shifts slightly when re-laid at a very different latitude. This is stated rather than
silently distorted, and the simpler `1/cos(lat)` Mercator-scale approximation
(`Geo.mercatorAreaScale`) is used only to *explain*/bracket the on-screen effect, never to deform a
shape.

### 5. Performance

`shapeMetres` (the truth) is cached on each outline; per frame we only re-project to pixels. Spline
densification (centripetal Catmull-Rom) and freehand simplification (Douglas–Peucker) are cached
until control points change. The overlay throttles all reprojection to one `requestAnimationFrame`
per map move/zoom/drag, reuses SVG nodes (only the `d` attribute and handle positions change), and
skips hidden outlines. Fixed-pixel mode does an extra per-frame unproject to keep its reported area
honest; that cost is bounded by vertex count and only runs while a fixed-pixel outline is visible.

### 6. The verification harness

`tests/geo.test.mjs` (20 checks) and `tests/verify.html` (13 checks + live pixel test) assert, against
the bundled 110m data:

- the area method matches an **exact closed-form graticule** area to 1e-9 (method proof, independent
  of the coarse data), and `4πR² ≈ 510.07M km²`;
- **Greenland ≈ 2.19M km²** and **Africa ≈ 30.0M km²** (within tolerance of the published 2,166,086
  and 30,370,000 km²; the small gap is the 110m simplification, noted in-test), giving the famous
  **Africa ÷ Greenland ≈ 13.7×**;
- LAEA round-trips to <1e-5 mm and the **equal-area remap preserves area to ±0.04%** at the equator,
  80°N, and 45°S;
- on a live Leaflet map, **Greenland's footprint shrinks ~16× dragging from its true latitude to the
  equator**, correctly bracketed by `sec²(centroidLat)` and `sec²(maxLat)` (the spread is real:
  Mercator's area scale is convex, so a shape spanning 60–84°N inflates more than `sec²` at its
  centroid alone);
- **rotation is a rigid isometry** — a rotated outline reports the same real area & perimeter, and
  rotating by θ then −θ returns to the original to ~1e-10 m.

---

## Features

- **Three drawing tools**, all editable after creation: **Polygon** (click vertices, double-click or
  click-the-first-point to close), **Freehand** (drag to draw, auto-simplified), **Spline**
  (centripetal Catmull-Rom through clicked control points). Edit any outline: drag the body to move,
  drag a white handle to move a vertex, drag a faint mid-handle to insert one, double-click a handle
  to delete it. **Lock** an outline (`L` or the inspector) to hide its handles and reposition the
  whole shape without snagging a vertex; locked outlines still move but can't be vertex-edited.
- **Independent floating outlines** — not pinned to map coordinates; drag one anywhere, including
  (with **Split view**) onto a second, independent map pane to compare against another region.
- **Per-outline** name, visibility, stroke colour, fill colour, fill opacity, and **rotation**
  (inspector slider, **Ctrl + mouse-wheel** over the shape, or Reset to original — area-preserving);
  **per-outline** or global **True-size / Fixed-pixel** mode; polygon↔spline toggle.
- **Country presets** for every country (bundled 110m, hi-res on demand) and **US state presets**
  (all 50 states + DC, bundled 50m) — added from the **Country** and **States** toolbar buttons with
  identical behaviour, **locked by default** (drag and compare freely; unlock to edit vertices). All
  are honest **multi-ring** shapes (archipelagos and holes preserved, so areas don't lie).
- **Measurements**: real-world area, perimeter/edge length, equivalent-square side, compactness
  (Polsby–Popper), centroid, vertex count; plus a **comparison** panel — *"B holds A N times"*, area
  split bar, perimeter ratio, linear-scale (√area) ratio. **Metric/Imperial** toggle with adaptive
  units.
- **Persistence & sharing**, no backend: autosave + named sets in LocalStorage, JSON **export/import**,
  and a **share URL** with the full state lz-string-compressed into the hash. A **Clear data** link
  (sidebar footer) wipes all browser storage and restarts from the clean default state.
- **Per-map controls**: each map (left and right) has its own **place Search** (Nominatim geocoder)
  and **Layers** switcher (OpenStreetMap / Streets / Satellite / Light / Dark / No basemap), set
  independently per pane. On a fresh start the app opens in **split view** with the left map fit to the
  USA and the right to Europe.
- **Rename** any outline from the inspector or by **double-clicking its name** in the layer panel.
- **Design niceties**: real toolbar, layer panel with live areas, inspector, empty state, toasts,
  HUD (cursor lat/lng + scale), graticule, and keyboard shortcuts
  (`V/P/F/S`, `L` lock, `Esc`, `Del`, `Ctrl/⌘+Z`, `Ctrl/⌘+Shift+Z`). Mouse-wheel zoom works even with
  the cursor over an outline.

### Share-URL length

State is JSON-encoded and lz-string-compressed into `#s=…` (typically 5–15× smaller). Browsers
accept very long URLs, but some proxies/old clients cap ~2 000 chars and Apache's default
`LimitRequestLine` is 8 190. MapMesh therefore **warns past ~8 000 chars** and tells you to use
**Export .json** instead — it never produces a silently-truncated link. (A few simple outlines fit
easily; dozens of hi-res country outlines will trip the warning, which is the honest behaviour.)

---

## Known limitations & things deliberately simplified

Flagged honestly rather than faked:

- **Country presets become a multi-ring outline; only the *largest* (primary) ring is
  vertex-editable.** Secondary islands and holes render and count toward area but can't have their
  individual vertices dragged. Whole-outline move and both projection modes apply to all rings.
- **Country coverage**: 214 presets — Natural Earth 110m (177) plus 37 sovereign micro-states merged
  in from 50m (Monaco, Vatican, San Marino, Singapore, Maldives, …). A handful of the very smallest
  states (e.g. Tuvalu) are still absent at these resolutions, and micro-states are represented by
  very coarse blobs (Monaco reads ~12 km² vs. ~2 km² actual). They're included for completeness; the
  app's comparisons are meaningful at country/continent scale, not for sub-10 km² states.
- **Hi-res 10m is a large download** (~23 MB, all countries, fetched then filtered to one). It's
  opt-in for that reason; 50m (~4.7 MB) is the recommended "Detail" level.
- **LAEA shape distortion for very large outlines** (continents) is up to ~4–5% as described above.
  Area stays exact; apparent shape shifts slightly when re-laid at a very different latitude.
- **Fixed-pixel area depends on zoom** as well as latitude (it's the area of a constant *pixel*
  footprint), which is the literal meaning of the mode; the inspector labels it "Area at this
  latitude." For a stable single number as you move across latitudes, keep the zoom fixed (the usual
  workflow) or use True-size.
- **No antimeridian-spanning editing.** Outlines work fine anywhere including near ±180°, but a
  single outline straddling the ±180° seam isn't specially handled (presets that cross it, e.g.
  Russia/Fiji at 110m, use the dataset's own split parts).
- **Tiles and hi-res need a network**; the rest is offline. There is no service worker / installable
  PWA (out of scope).
- **Fixed-pixel + undo/redo**: undo of a *fixed-pixel* outline re-freezes its pixel footprint at the
  current map zoom rather than the zoom at edit time, so an undo performed after changing zoom can
  shift its on-screen size slightly. True-size outlines are unaffected (their serialized truth is
  metres). No data is lost.

---

## Attribution

- Map data © **OpenStreetMap** contributors; tiles © **CARTO** (Streets/Light/Dark) and **Esri**
  World Imagery (Satellite) where selected. Geocoding © **OpenStreetMap / Nominatim**.
- Boundaries: **Natural Earth** (public domain), via the
  [`martynafford/natural-earth-geojson`](https://github.com/martynafford/natural-earth-geojson) mirror
  for high-res.
- **Leaflet** (BSD-2) and **lz-string** (MIT), vendored under `vendor/`.
