# CSC indoor map

Level 1 of the Computing Science Centre is a vector map traced from the
Level 1 wayfinding sign. `map.json` holds room polygons, room-interior label
areas, interior walls, the exterior outline and the connected
corridor/room/stair routing graph. No raster images are used at runtime.

Only Level 1 is mapped, so there is no floor switcher. The plan appears when
zoomed to level 19+ over CSC. Clicking a room, room label or amenity badge
selects it. Clicking an open indoor area places a pin on Level 1 and connects
it to a corridor without crossing room walls.

## How it was traced (November 2026 retrace)

1. The sign photo was rectified with a homography fitted to the four long
   exterior walls and mapped onto the matching OSM edges in metres. This
   removes the camera's keystone distortion.
2. Every partition and exterior wall was measured on the rectified image with
   intensity scans, not by eye.
3. Sign metres are mapped onto OSM metres with per-axis piecewise-linear
   anchors at features both sources share (`tools/csc-trace.py`). Rooms keep
   their proportions. The sign's north half is about 0.85 m short, and its
   north vestibule is drawn narrower than OSM's.
4. The rectified sign, the plan and the OSM footprint were overlaid in QGIS to
   check the fit.

Where the sign and OSM disagree:

| Place | Choice |
|---|---|
| Most of the exterior | Follows OSM |
| North entrance | Door wall follows the sign. The sign shows a covered outdoor alcove that OSM includes in the footprint, so it stays plain OSM grey. |
| South plaza / SE lobby | Same reason: the vestibule and lobby walls follow the sign, and OSM's south bulge is the canopy. |
| East block beside 1-25/1-29 | No rooms on the sign, so it's left as building grey. |
| 1-49 west wall | The sign insets it 2.4 m, but OSM is straight, so 1-49 stretches to OSM. |
| Doors | Gaps are drawn where the sign has them. Entrance nodes carry the OSM door node in `campus`. The south and west doors are within 0.6 m of OSM; the north door is about 1 m west of OSM's. |

Routes join campus legs through the three entrances (west, south and north).
The "Access to basement lecture theatres" stair and the "Athabasca Hall
Access" opening are routable destinations that stop at CSC's edge. Room 1-49
opens off the corridor notch at the south-east corner of 1-53.

## Data and implementation

- `tools/csc-trace.py`: sign measurements and the sign→OSM mapping. It writes
  `tools/csc-spaces.json`.
- `tools/csc-spaces.json`: the drawing, in an SVG frame that is the OSM
  bounding box at 10 units per metre (like UComm).
- `tools/build-csc.py`: the routing graph (same frame). It writes `map.json`.

The pre-retrace version is kept in `backups/csc-overlay-2026-11-19/`
(git-ignored).

```sh
python3 tools/csc-trace.py      # only after changing measurements/anchors
python3 tools/build-csc.py
python3 tools/plan-overlay.py csc /tmp/csc.png
```
