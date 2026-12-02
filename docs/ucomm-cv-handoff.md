# Handoff: Clean-Room CV Extraction for University Commons (UComm) Level 1

You are taking over indoor map generation for **University Commons (UComm) Level 1** in `/Users/nazarp/Projects/ualberta-map`.

Previous LLM + QGIS MCP attempts failed because LLMs cannot eyeball coordinates on complex architectural plans (they collapsed UComm into ~20 chunky rectangles). A blind **computer-vision pipeline (OpenCV + Shapely + NumPy)** just succeeded cleanly on the Computing Science Centre (CSC). Your job is to build a clean-room CV extraction + routing pipeline for **UComm Level 1**, integrate it into the app, pass `RoutingChecks/ucomm.test.mjs`, and visually verify it.

---

## 1. Ground Rules

1. **Start clean from the raw photos + OSM.** Do **not** copy geometry from the existing flawed UComm draft (`tools/ucomm-qgis/*`, `tools/ucomm-spaces.json`, or `MapApp/wwwroot/indoor/ucomm/map.json`). Only use `MapApp/wwwroot/map.geojson`, `docs/indoor-maps.md`, and `RoutingChecks/ucomm.test.mjs` for schema, OSM ground truth, and test contracts.
2. **Do not hand-type room coordinates by eye.** Extract room polygons, walls, curved bays, and the central curved staircase programmatically from the CAD fire plan using OpenCV + Shapely.
3. **Back up before overwriting.** Before replacing `MapApp/wwwroot/indoor/ucomm/map.json`, copy the existing file to a backup path (e.g. `backups/ucomm-prev-map.json`).
4. **Keep it simple and token-efficient.** Aim for a clean, deterministic Python script with 2–3 visual inspection passes max.

---

## 2. Raw Inputs

### Photos (in `/Users/nazarp/Documents/ualberta-map-photos/`)
Convert HEIC → JPEG/PNG with `sips -s format jpeg <in.HEIC> --out <out.jpg> -Z 3000` (note: reading `~/Documents` may require running outside the sandbox).

1. **`/Users/nazarp/Documents/ualberta-map-photos/IMG_0432.HEIC` — Level 1 Emergency Evacuation Plan (`First Floor / University Commons - 53100`)**
   * **Primary geometry source.** North is **UP**.
   * This is a **true-to-scale CAD architectural drawing** printed on paper (slight perspective tilt + minor sheet curl).
   * Features: thick double-lined exterior/interior structural walls, thin single-line door-swing arcs, regular structural column grid (small squares across the atrium), two curved south lecture-theatre bays, curved central atrium staircase, stairwells, washroom stalls, and retail/office partitions.
   * Has **red overlays** (solid red exit zones, red `AED` heart, red `YOU ARE HERE` circle) that must be removed before wall extraction.
   * *(Note: `/Users/nazarp/Documents/ualberta-map-photos/qgis-ucomm/ucomm-fireplan-rectified.png` already exists if you want to compare rectification, or rectify fresh from `IMG_0432.HEIC`.)*

2. **`/Users/nazarp/Documents/ualberta-map-photos/IMG_0431.HEIC` — Level 1 Wayfinding Sign**
   * **Semantic / labeling / suite-grouping source ONLY** (schematic, do not trace geometry from it).
   * **CRITICAL ORIENTATION:** This sign is **rotated 90° counter-clockwise** (North points **LEFT** — see the `N` compass at top-left). Rotate **90° clockwise** so North is UP before reading/matching against `IMG_0432.HEIC`.
   * Contains suite colors, room ranges, and POIs:
     * `1-001 to 1-020` (east/NE pink zone)
     * `Sustainability Council 1-062 to 1-087` (east yellow block)
     * `1-030` (`UASU INFOLINK`, SE-of-atrium small block)
     * `1-085 to 1-090` (north-east purple block)
     * `Computing Science - Student Space 1-130` (east atrium block)
     * `1-480 Student Multi-purpose` (south-east atrium purple block)
     * `Campus Tours 1-330` (south-west atrium blue block)
     * `1-180 to 1-223` (west atrium yellow block)
     * `Decima Robinson Support Centre for Mathematical & Statistical Sciences 1-200 to 1-222` (north-west yellow block)
     * `Retail` and `Daily Grind` (west edge, near SW/middle)
     * Two curved south lecture halls (blue bays along south wall)
     * Washrooms (north core + south-central core behind curved atrium stairs), Elevators (north core + flanking central atrium stairs), Stairs, Water Filling Stations.

### OSM Ground Truth (`MapApp/wwwroot/map.geojson`)
* Feature `name == "University Commons"`: **57-vertex polygon**
  * Bounding box: `BOUNDS = [[53.525102, -113.524207], [53.525749, -113.522509]]` (~112.4 m E–W × ~72.0 m N–S).
* **Non-emergency Level 1 / unleveled OSM entrance nodes around UComm** (from `map.geojson` — `ucomm.test.mjs` requires every indoor `entrance` node's `campus: [lat, lon]` to match one of these exact coordinates; skip `entrance=emergency` and skip `node/3121572915` which is `level=2`):
  * East: `node/651267478` `[-113.522511, 53.52538]` (`level=1`, wheelchair)
  * West: `node/13395922175` `[-113.524226, 53.525304]` (`level=1`, wheelchair)
  * North (west-to-east):
    * `node/13395981802` `[-113.524098, 53.525748]`
    * `node/7741569927` `[-113.523584, 53.525725]`
    * `node/13027510896` `[-113.52326, 53.525724]`
    * `node/13395922176` `[-113.522853, 53.525744]`
  * South (west-to-east):
    * `node/13395922194` `[-113.523938, 53.525159]` (`level=1`)
    * `node/13395922193` `[-113.52358, 53.525158]` (`level=1`, wheelchair)
    * `node/13395981824` `[-113.52327, 53.525156]` (`level=1`, wheelchair)
    * `node/13395981804` `[-113.522917, 53.525155]` (`level=1`)

---

## 3. Recommended CV Pipeline (Adapted for CAD Line Art)

An existing Python venv with `opencv-python-headless`, `numpy`, `pillow`, `shapely`, and `scipy` is already installed at:
`/Users/nazarp/.gemini/antigravity-cli/brain/95198870-37a6-44b1-b499-3859b7e1816b/scratch/csc-attempt/.venv/bin/python`
*(See `extract_csc.py` and `to_app_map.py` in that same folder for reference—but note that CSC was flat-colored, whereas UComm is thin CAD line art.)*

### Step 1: Rectify `IMG_0432.HEIC` onto OSM (Do NOT over-stretch!)
* Because `IMG_0432.HEIC` is a **true-to-scale CAD drawing**, its interior proportions are accurate.
* Fit a **homography (or gentle Thin-Plate Spline if paper curl is >0.5 m)** using **8–12 perimeter anchor points distributed across all 4 sides** (NW corner, north recesses, NE corner, east notch, SE corner, both south curved bay shoulders, SW corner).
* **Stretch vs. Cavity rule:** Never non-uniformly stretch interior rooms to fill thick exterior masonry walls, recessed entrance vestibules, or small OSM roof-trace offsets. Keep walls/rooms faithful to the CAD drawing inside the OSM footprint; any thick wall cavity or inaccessible pocket naturally shows as dark/grey structure.

### Step 2: Clean CAD Line Art & Extract Walls/Rooms
1. **Remove red ink first:** Convert to HSV, mask high-saturation red pixels (exit rectangles, `AED`, `YOU ARE HERE`), and inpaint (`cv2.inpaint`) or whiten them—taking care to preserve black wall lines passing along the edges of red exit rectangles.
2. **Separate structural walls from clutter:**
   * Notice in `IMG_0432.HEIC` that **walls are thicker/double-lined** while door swing arcs, furniture/plumbing fixtures, and stair hatch lines are **thin single lines**.
   * Use adaptive thresholding + morphological closing/opening (and/or distance-transform stroke-width filtering + small connected-component removal) to isolate the structural wall mask while dropping door-swing arcs, isolated column squares, and stall clutter.
3. **Vectorize & Polygonize:**
   * Close small door gaps morphologically on a copy of the wall mask (or bridge detected doorway gaps) so every enclosed room/suite becomes a closed connected component.
   * Extract contours → simplify (`approxPolyDP` / Shapely `simplify` with small tolerance ~0.15–0.25 m) → snap near-horizontal/near-vertical edges while **preserving true curves** on the two south lecture-hall bays and the curved central atrium staircase!
   * Group/classify rooms & suites using the rotated `IMG_0431.HEIC` wayfinding sign (`fill: "dark"` for main rooms/suites/washrooms/theatres, `fill: "light"` for stair halls, elevators, and secondary/utility/atrium blocks—match the CSC/UComm visual style in `docs/indoor-maps.md`).
   * Keep neighbouring room polygons on **shared edges** (no thin slivers) and emit partition wall lines between touching rooms of the same fill.
4. **Exterior `outline`:**
   * **Lesson learned from CSC:** Do **not** rely on raw CV exterior black-pixel segments for `floor.outline` (glare/red-exit cutouts cause ugly missing outline chunks under the app's 3.5 px black stroke).
   * Instead, derive `floor.outline` cleanly from the `footprint` polygon with door gaps (`~1.6 m`) cut at each entrance node (see `perimeter_with_gaps` in `tools/build-ucomm.py`).

### Step 3: Auto-Generate a Clean Indoor Routing Graph
* Compute `walkable = footprint.difference(unary_union(non_passage_rooms)).difference(walls.buffer(0.2))`.
* **Lesson learned from CSC:** Raw Zhang-Suen pixel thinning creates ugly little triangular loops in wide open lobbies—and UComm has a **massive open central atrium**.
* Prefer a **visibility graph** (connecting convex reflex corners of obstacles + door portals + stair/elevator/entrance nodes whose straight segment stays strictly inside `walkable` and never intersects `walls`) or a **pruned corridor skeleton** simplified with Douglas-Peucker + short-loop contraction.
* Ensure **every** room (`kind: "room"`), stair (`kind: "stairs"`), and OSM entrance (`kind: "entrance"`) connects into **1 single connected component**, and programmatically assert **zero wall crossings** and **zero non-destination room entries** before exporting.

---

## 4. App Output Format & Contract

Write the final output to **`MapApp/wwwroot/indoor/ucomm/map.json`** (and save your reproducible pipeline script under `tools/` e.g. `tools/extract-ucomm.py`).

### Coordinate Frame (`MapApp/client/indoor-router.mts`)
* `bounds`: `[[53.525102, -113.524207], [53.525749, -113.522509]]` (`[[SOUTH, WEST], [NORTH, EAST]]`)
* `crop`: `[0, 0.3, 720.24, 1124]` (or `[0, 0, HEIGHT, WIDTH]` at 10 units/m; `x` grows **south**, `y` grows **west**):
  ```python
  plan_x = (NORTH - lat) / (NORTH - SOUTH) * (crop_x1 - crop_x0) + crop_x0
  plan_y = (EAST  - lon) / (EAST  - WEST)  * (crop_y1 - crop_y0) + crop_y0
  ```
* `labelBox`: `[min_plan_x, min_plan_y, max_plan_x, max_plan_y]` inset modestly (`2–4` units, capped at `25%` of width/height so narrow rooms don't lose their labels!).

### Required Tests (`RoutingChecks/ucomm.test.mjs`)
Run `node --test RoutingChecks/ucomm.test.mjs` and verify **all tests pass**. Specifically check these invariants enforced by the test file:
* Every `kind: "room"` node is reachable from every `kind: "entrance"` node (all on floor 1).
* Specific destination node IDs exist and are routable from `1:entry-north`:
  * `1:entry-north` (an `entrance` node on the north side)
  * `1:atrium-stairs` (the central curved atrium staircase)
  * `1:theatre-w` and `1:theatre-e` (the two curved south lecture halls)
  * `1:daily-grind` (Daily Grind café on the west/SW side)
* No corridor leg enters a non-destination room polygon (unless `passage: true` or `category === 'Corridors'`).
* No corridor leg intersects any segment in `floor.walls`.
* Every `kind: "entrance"` node has `campus: [lat, lon]` matching an exact non-emergency OSM entrance in `MapApp/wwwroot/map.geojson`.
* `floor.footprint` matches the 57-vertex OSM `University Commons` polygon (within `2e-6` deg per vertex), and all polygons lie inside `floor.crop`.
* Vector-only (`floor.image` must be `undefined`).

---

## 5. Verification Checklist

1. Render a high-res 2-panel debug PNG (left: extracted rooms/walls/outline/labels over blue-dashed OSM + translucent rectified fire plan; right: routing graph + walkable area) and visually inspect it with `read_file`.
2. Run `node --test RoutingChecks/ucomm.test.mjs` — all tests green.
3. Also write `tools/ucomm-spaces.json` (SVG frame) if convenient so `python3 tools/plan-overlay.py ucomm /tmp/ucomm-overlay.png` works.
4. Check in the live app (`DOTNET_ROLL_FORWARD=Major dotnet run --no-build --project MapApp` → `http://localhost:5005`, zoom 19+ over University Commons; note `dotnet run --no-build` avoids a local NuGet config quirk).
