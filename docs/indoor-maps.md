# Adding and fixing indoor floor plans

A guide for agents (or people) who need to add a new building's indoor map,
or improve an existing one. It uses the Computing Science Centre (CSC) Level 1
plan as the worked example. CSC is the newer of the two indoor maps and the
pattern to copy; SUB (`tools/build-sub.py`) is older and keeps its coordinates
directly in Python.

## How the pieces fit

```
photo / PDF of the floor plan          (reference only, never shipped)
        │  traced by hand
        ▼
tools/<key>-spaces.json                 editable drawing: rooms, walls, outline,
        │                               footprint, labels, in "SVG" coordinates
        │  python tools/build-<key>.py  (+ routing graph defined in the .py)
        ▼
MapApp/wwwroot/indoor/<key>/map.json    what the browser loads
        │
        ▼
MapApp/client/<key>-map.mts             registers the building (createIndoorBuilding)
MapApp/client/sub-plan.mts              draws every building's plan (shared renderer)
MapApp/client/indoor-router.mts         plan ↔ lat/lon transform and indoor routing
```

- Plans appear at zoom ≥ 19 when the view overlaps the building's `bounds`.
- `map.json`'s `building` must equal the OSM `name` in
  `MapApp/wwwroot/map.geojson`. That match is how the plan finds its outdoor
  footprint.
- No raster images are used at runtime. Everything is vector.

## Coordinate frames (the part that is easy to get wrong)

**SVG frame** (used in `<key>-spaces.json` and in the node coordinates in
`build-<key>.py`): x grows **east**, y grows **south**. SUB and the original
CSC trace used the reference image's units; CSC (since the November 2026
retrace) and UComm use the OSM footprint's bounding box at 10 units per metre,
which is the recommended frame. Draw and edit in this frame.

**Plan frame** (used in `map.json`): x grows **south**, y grows **west**. The
build script converts each point with `plan_x = svg_y`,
`plan_y = flipX - svg_x` (`frame.flipX` in the spaces file).

**Geography:** `IndoorRouter.toGeo` maps the plan frame linearly onto lat/lon:

```
lat = north - (x - crop.x0) / (crop.x1 - crop.x0) * (north - south)
lon = east  - (y - crop.y0) / (crop.y1 - crop.y0) * (east - west)
```

`crop` comes from `frame.crop` in the spaces file and `bounds` from the build
script; usually you take both from the OSM footprint's bounding box. To convert
an OSM lon/lat into SVG coordinates, use `to_svg` in `tools/plan-overlay.py`.

## The workflow

### 1. Get the reference and the OSM footprint

- Floor plan source: a photo of the wayfinding sign, a PDF, etc. HEIC photos
  convert with `sips -s format jpeg in.heic --out plan.jpg -Z 2000` on macOS.
- OSM footprint: find the feature in `MapApp/wwwroot/map.geojson` by `name`.
  **The OSM outline is the ground truth for the exterior.** The sign is
  schematic and is usually stretched compared with the real building (CSC's
  north half was about 10% too short on the sign).

### 2. Measure the photo and fit it to OSM

Find features that appear in both the photo and the OSM outline, such as
corners, steps in the outer wall and entrances. Then build a **piecewise-linear
mapping** from photo pixels to SVG units, one mapping per axis:

```
photo y  →  svg y        (CSC example)
  370    →  186          top wall
  705    →  371          top of 1-21 = OSM east step
  825    →  433          top of 1-67 = OSM west step
 1745    →  870          south wall
```

Check the mapping against features you did *not* use as anchors (for CSC:
the 1-59, 1-53, 1-25 and 1-29 room boundaries all landed within about 3 units).
Rooms keep their relative sizes because the whole drawing stretches together;
only exterior corners are pinned to OSM.

Entrances: OSM door nodes are the real door positions. Convert their lon/lat
to SVG and put the exterior wall gap there. Indoor entrance nodes carry the
OSM coordinate in `campus=[lat, lon]`.

When the sign and OSM disagree:
- **Exterior shape: OSM wins.** Users compare the plan against the grey
  outdoor building directly underneath it, so any misaligned corner stands out.
- **Interior layout: the sign wins.** Stretch rooms to fit, but keep their
  proportions.
- **Parts of the OSM building with no rooms on the sign** (CSC's east block
  next to 1-25/1-29): leave them out of `footprint` and they show as plain
  building grey.
- **Covered entrances and canopies drawn on the sign:** size them to the OSM
  protrusion, not to the sign.
- Don't draw decorative curves the OSM outline doesn't have.

### 3. Write `tools/<key>-spaces.json`

```jsonc
{
  "frame": { "viewBox": [0,0,816,1056], "crop": [185,26,908,724], "flipX": 816 },
  "footprint": [[x,y], ...],          // light floor plate; follow OSM
  "outline":   [[[x,y], ...], ...],   // black exterior wall polylines, open at doors
  "walls":     [[[x,y], ...], ...],   // grey interior walls; leave gaps at doors
  "spaces": [
    { "name": "Room 1-05", "code": "1-05", "category": "Services",
      "fill": "dark",                  // "dark" | "light" (CSC look)
      "polygon": [[x,y], ...],
      "labelBox": [left, top, right, bottom],   // usually polygon bbox inset 6
      "node": "1:1-05" },              // routing node id, created by the build
    { "name": "Men's washroom", "code": "WC-M", "icon": "washroom",
      "iconPoint": [x,y], "shortLabel": "Men's", ... },
    { "name": "Access to Athabasca Hall", "code": "Athabasca",
      "destination": "1:Athabasca", "icon": "pedway", "arrow": "→",
      "iconPoint": [x,y] }             // icon only, no text label
  ]
}
```

Useful space flags:
- `passage: true`: a suite that routes are allowed to cross (one that only
  leads to another room).
- `labelOnly`: text with no polygon.
- `label` / `shortLabel`: override the displayed text.
- Leave out `labelBox` to show no text at all.

Keep neighbouring rooms on exactly shared edges; tests check for thin gaps.

### 4. Routing graph in `tools/build-<key>.py`

Copy `tools/build-csc.py`. Node coordinates there are in the **SVG frame**.

- `node(floor, key, x, y, kind, name, ...)` adds a single node. Kinds:
  `corridor`, `room`, `entrance` (needs `campus=[lat, lon]`), `stairs`, `door`.
- `chain(floor, [(key, x, y), ...])` adds a corridor polyline. Re-using a key
  joins chains together.
- `ROOM_VIA` links each room's centre node to the corridor node outside its door.
  The renderer cuts a small door opening where that link meets the room edge.
- Corridor edges must not cross a `walls` segment or pass through a room that
  isn't the destination. Route them through wall gaps, adding a node in the
  gap if needed (CSC `n-vg` in the north vestibule wall, `w-in` for the west
  stairs).
- Every node must connect to the rest of the graph. An isolated pair of nodes
  is easy to miss: the CSC west stairs were unreachable until we fixed this.

### 5. Register a new building (one-time per building)

1. `MapApp/client/<key>-map.mts`: copy `csc-map.mts`, then change `key`,
   `dataUrl`, the pane names and `titlePrefix`.
2. `MapApp/client/map.ts`: add it to the `[createSubMap, createCscMap, createUcommMap]` loop.
3. Add a `RoutingChecks/<key>.test.mjs` modelled on `csc.test.mjs`, and add it to
   the `test` script in `package.json`.
4. Write a short `MapApp/wwwroot/indoor/<key>/README.md` describing the source and
   what's left out.

### 6. Build, check, look

```sh
python3 tools/build-<key>.py                 # regenerate map.json
npm run build                                # TypeScript → MapApp/wwwroot
npm test                                     # routing + geometry checks
python3 tools/plan-overlay.py <key> /tmp/<key>.png   # visual check vs OSM
```

Open the PNG and check that the black outline sits on the blue dashed OSM
line. The ruler gives SVG coordinates, so you can read the exact numbers to
fix.

Then run the app (`dotnet run --project MapApp`, open http://localhost:5005,
zoom in to the building) and look at it for real. Static files are served
with `no-cache`, so a page reload is enough after `npm run build`; no server
restart is needed. On this machine only the .NET 11 runtime is installed while
the app targets net10.0, so start it with `DOTNET_ROLL_FORWARD=Major`.

The full suite should pass.

## Alternative: a CAD plan rectified onto OSM and drawn in QGIS (UComm)

When one of the sources is an accurate CAD drawing (fire evacuation plans
usually are), you can skip the hand-made piecewise mapping. UComm was redrawn
this way in November 2026, and its QGIS layers are the editable source:

1. Use an SVG frame equal to the OSM footprint's bounding box at 10 units per
   metre. The footprint is then the OSM polygon itself, and
   `crop = [0, flipX - width, height, flipX]`. In this frame the plan maps
   linearly onto lon/lat, so EPSG:4326 layers convert exactly.
2. Fit a homography from about ten photo points to the matching OSM corners.
   Spread them around the whole outline: with only southern points the north
   end extrapolates badly. Then warp the photo into that frame. Write it out
   as a PNG plus a world file (`.pgw`, EPSG:4326) so QGIS places it on OSM.
3. In QGIS (the `qgis` MCP server; start the plugin's server inside QGIS
   first), draw `rooms`, `walls`, `nodes` and `edges` layers over the warped
   image and save them as GeoJSON in `tools/<key>-qgis/`. Take names and
   colours from the wayfinding sign.
4. `tools/build-ucomm.py` reads those layers. It cuts exterior door gaps at
   the entrance nodes by perimeter distance (if you cut per edge, a door on an
   OSM vertex only gets half a gap). It also adds partition walls between
   neighbouring rooms of the same fill, and writes both `map.json` and the
   SVG-frame `tools/ucomm-spaces.json` that `plan-overlay.py` reads.

Satellite imagery (Esri World Imagery as an XYZ layer) is worth a look, but
roofs of tall blocks lean and sit metres off OSM. Use it for shape, not for
exact positions.

Stair halls can be light boxes with `destination` set to their stairs node.
Give them a non-`Corridors` category so route shortening goes around them.

## Alternative: a wayfinding sign rectified onto OSM (CSC)

Wayfinding signs are schematic, but their walls are straight and parallel.
This is how CSC was retraced in November 2026 (`tools/csc-trace.py`):

1. Measure the outer edge of four long exterior walls in the photo, two per
   axis. Intersect the lines and fit a homography from those four virtual
   corners to the matching OSM corners in metres. This removes the camera's
   keystone distortion, and every straight wall on the sign stays straight
   and axis-aligned.
2. Warp the photo into that metre frame (25 px/m works) and measure each wall
   with intensity scans along it. White partitions are about 235 on a
   0–255 grey scale, corridors about 175 and rooms about 90. Scanning along a
   wall line gives its solid runs, and the gaps between them are the doors.
3. Check the homography against corners you didn't fit. Then map sign metres
   to OSM metres with per-axis piecewise-linear anchors at shared features,
   which fixes schematic drift (CSC's north half was 0.85 m short). Use a
   separate anchor set for a local region when only that part is drawn
   narrower (CSC's north vestibule).
4. Look out for covered outdoor areas: the sign shades them like plazas, while
   OSM, traced from roofs, includes them in the footprint. Follow the sign's
   wall there and leave the canopy as plain OSM grey.
5. Write the georeferenced rectified image (PNG + world file) and the plan as
   GeoJSON, and overlay them on OSM in QGIS to review. The CSC set is in
   `~/Documents/ualberta-map-photos/qgis-csc/`.

## Reshaping an existing plan without retracing it

When an existing drawing is close but misaligned, write a throwaway script
(keep it in a scratch directory, not the repo) that:

1. Defines per-axis piecewise-linear anchors from old SVG coords to new ones.
2. Runs every polygon, wall, label box and icon point in the spaces JSON through
   them.
3. Rewrites the node tuples in `build-<key>.py` with the same mapping (regex on
   `('key', x, y)`, `node(1, 'key', x, y,` and `('key', ..., (x, y)`), with
   per-node overrides for entrances.
4. Replaces `footprint` and `outline` by hand with OSM-derived coordinates.

Then build, test and overlay. This is how CSC was fitted to OSM in one pass
while keeping the room shapes the user already liked.

## Style notes for the CSC look

- Rooms: `#4a4c49` (dark) / `#a7a6a1` (light); floor plate `#f2f1ed`.
- Interior walls: mid-grey `#8b8f8a`, 2 px (at zoom 19.5). White walls were invisible
  against the pale floor. Only CSC uses the `walls` layer, so changing it
  doesn't affect SUB.
- Exterior outline: `#232422`, 3.5 px (at zoom 19.5), square caps.
- The plan's SVG renderer uses `padding: 0.5` so a one-level zoom-out never
  reveals an undrawn slice.
- Line widths in `sub-plan.mts` are given as drawn at zoom 19.5 and scale
  ×2 per zoom level (`applyWeights`), so they match Leaflet's zoom-animation
  stretch and don't snap when the zoom ends. Labels and icons are re-laid out
  for the *target* zoom on `zoomanim`, not after `moveend`.
- Label text colour follows the room fill: `.sub-label-inverse` on dark rooms,
  `.sub-label-on-light` on light ones. Don't give `.sub-code-only` its own
  colour; it previously turned room numbers grey-green on dark rooms.
- Keep text minimal. The user asked for the "Basement lecture theatres" and
  "Athabasca Hall Access" labels to be removed; destinations stay routable
  and use an icon instead.
