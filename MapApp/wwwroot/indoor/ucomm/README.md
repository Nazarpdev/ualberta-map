# University Commons indoor map

Level 1 of University Commons (UComm, formerly the Dentistry/Pharmacy Centre)
was redrawn in QGIS in November 2026 from two photos of the same floor:

- **Fire evacuation plan** ("First Floor, University Commons – 53100"): a CAD
  drawing, used for geometry. The photo was rectified onto the OSM outline
  with a homography fitted to ten exterior points: the NE and SW corners, the
  east step, the SE block, both lecture-theatre blocks and the two north
  entrance recesses. After that, every checked wall is within about 1 m of
  OSM.
- **Wayfinding sign** (drawn with north to the left): schematic, used for room
  names, room ranges and which blocks are coloured (dark) or plain (light).

The footprint and exterior outline are the OSM polygon. Rooms, stairs,
washrooms and elevators follow the rectified fire plan.

Only Level 1 is mapped, so there is no floor switcher. The plan appears at
zoom 19+ over UComm.

## Where the sources disagree

| Place | Choice |
|---|---|
| North-west entrance hall | Both photos show it about 3 m further west and 1.5 m further north than OSM. It is squeezed inside the OSM outline, along with its stairs and side room. |
| North entrances | The fire plan draws the stair block sticking out and the vestibules flush with the wall. OSM has the vestibules recessed. The outline follows OSM, and the vestibule doors sit in the OSM recesses. |
| West entrance | The indoor door is the exit vestibule at the south end of the west hall, 6.6 m south of the OSM node. |
| 1-001 to 1-020 | The sign shows a pink L along the east wall and across the north-east corner, while the fire plan shows it open. It's drawn as one `passage` area, since the east entrance opens straight into it. |
| Glazed screens | The dashed screens on either side of the atrium are not drawn. |

Satellite imagery doesn't help here: the 7-storey north block leans in it and
sits a few metres off OSM.

## Entrances

Ten entrances connect to campus routes, each tied to its OSM entrance node
through `campus`. Emergency-only exits and the level-2 main entrance on the
south face are not used.

## Editing

The editable source is the QGIS layers in `tools/ucomm-qgis/`: `rooms`,
`walls`, `nodes` and `edges`, as GeoJSON in EPSG:4326. Open
`~/Documents/ualberta-map-photos/qgis-ucomm/ucomm.qgz` to edit them with the
rectified fire plan (`ucomm-fireplan-rectified.png` + `.pgw`), the OSM
footprint and satellite imagery underneath.

- Rooms: `node` makes a space routable. It needs a `room` point with the same
  `key` in `nodes`, plus an edge to a corridor node. `destination` points a
  stair box at its `stairs` node. `fill` is `dark` or `light`.
- Edges: set `a` and `b` to node keys, or just snap the line ends onto nodes.
- Walls between neighbouring rooms with the same fill are added by the build.
  Draw only extra walls in `walls`.

```sh
python3 tools/build-ucomm.py        # writes map.json and tools/ucomm-spaces.json
python3 tools/plan-overlay.py ucomm /tmp/ucomm.png
npm test
```
