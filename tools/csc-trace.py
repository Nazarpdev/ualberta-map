"""Regenerate tools/csc-spaces.json from the CSC Level 1 sign trace.

Usage: python tools/csc-trace.py
Python standard library only. Run tools/build-csc.py afterwards.

How the trace was made (2026-11 retrace, replacing the hand-stretched one):

1. The photo of the Level 1 wayfinding sign was rectified with a homography
   fitted to the four long exterior walls (north wall, south wall under
   1-49/1-47, west wall of 1-67/1-59/1-53, east wall of 1-21/1-25/1-29), mapped
   onto the matching OSM edges in metres. This removes the camera
   perspective; the result was georeferenced and checked against the OSM
   footprint in QGIS.
2. Every white partition and black exterior wall was measured on the
   rectified image ("sign metres", S below) with intensity scans.
3. S is mapped to OSM metres (F) with per-axis piecewise-linear anchors at
   features that exist in both sources (X_MAIN, X_NORTH, Y below), so rooms
   keep their proportions and only drift where the sign is schematic.
4. The exterior outline follows OSM, except where the sign shows a covered
   outdoor area that OSM includes in the footprint (the north entrance
   alcove and the south plaza canopy). There the wall follows the sign, and
   the canopy stays plain OSM building grey. The OSM east block beside
   1-25/1-29 has no rooms on the sign and is also left grey.

Output frame: the OSM footprint's bounding box at 10 units per metre
(x east, y south, origin at the north-west corner), like UComm.
"""
import json
from pathlib import Path

OUT = Path(__file__).with_name('csc-spaces.json')
WIDTH, HEIGHT = 48.64, 46.0          # OSM bbox in metres (BOUNDS in build-csc.py)


def piecewise(anchors):
    def f(v):
        for (s0, d0), (s1, d1) in zip(anchors, anchors[1:]):
            if v <= s1 or (s1, d1) == anchors[-1]:
                return d0 + (v - s0) * (d1 - d0) / (s1 - s0)
    return f


# Sign metres -> OSM metres. Comments name the shared feature.
X_MAIN = piecewise([(0, 0),          # west wall of 1-67/1-59/1-53
                    (1.3, 1.12),     # west wall of 1-05
                    (3.85, 3.77),    # west entrance recess wall
                    (29.65, 29.31),  # east wall of 1-13 / end of the north wall
                    (38.3, 38.58),   # east wall of 1-21/1-25/1-29
                    (47.6, 48.64)])  # east wall of the Athabasca lobby
# The north vestibule is drawn narrower on the sign than OSM's (east wall
# 36.53 m). Only the vestibule and the NE stair strip use this mapping.
X_NORTH = piecewise([(0, 0), (1.3, 1.12), (3.85, 3.77), (29.65, 29.31), (34.3, 36.53)])
Y = piecewise([(0, 0),               # north wall
               (7.48, 8.29),         # south wall of 1-05 = OSM west step
               (10.98, 11.83),       # north wall of 1-21 = OSM east step
               (14.95, 15.81),       # north wall of 1-67 = OSM west step
               (43.57, 43.57)])      # south wall of 1-49/1-47


def r1(v):
    return round(v * 10, 1)


def P(x, y, north=False):
    """Sign point -> SVG point (decimetres)."""
    return [r1((X_NORTH if north else X_MAIN)(x)), r1(Y(y))]


def F(x, y):
    """OSM-metre point -> SVG point, for coordinates fixed directly to OSM."""
    return [r1(x), r1(y)]


def rect(x0, y0, x1, y1, north=False):
    return [P(x0, y0, north), P(x1, y0, north), P(x1, y1, north), P(x0, y1, north)]


def path(*points, north=False):
    return [P(x, y, north) for x, y in points]


def bbox_inset(poly, inset=4):
    xs = [p[0] for p in poly]; ys = [p[1] for p in poly]
    return [round(min(xs) + inset, 1), round(min(ys) + inset, 1),
            round(max(xs) - inset, 1), round(max(ys) - inset, 1)]


# Exterior wall, clockwise from the north-west corner, in OSM metres. Gaps
# are the three entrances and the Athabasca Hall opening.
NY = Y(4.3)             # north entrance door wall (sign; OSM's 1.22 m step is the canopy)
SY = Y(43.0)            # south vestibule door wall (sign; OSM's south edge is the canopy)
LY = Y(40.9)            # lobby south wall east of the vestibule (sign)
TY = Y(35.0)            # lobby north wall (sign)
RY = Y(41.9)            # recessed facade south of 1-39 and the basement stairs
VW, VE = X_MAIN(34.8), X_MAIN(40.6)   # south vestibule west/east walls
RX = X_MAIN(25.62)      # east wall of 1-41
outline_m = [
    # north entrance (door 31.9-34.3, OSM door node at 34.21)
    [(31.9, NY), (29.31, NY), (29.31, 0), (1.12, 0), (1.12, 8.29), (3.77, 8.29),
     (3.77, 10.7)],
    # west entrance (OSM door node at 12.05)
    [(3.77, 12.5), (3.77, 15.81), (0, 15.81), (0, 43.57), (RX, 43.57), (RX, RY),
     (VW, RY), (VW, SY), (36.7, SY)],
    # south entrance (OSM door node at 38.45)
    [(39.3, SY), (VE, SY), (VE, LY), (48.64, LY), (48.64, Y(40.56))],
    # Athabasca Hall opening, then round the north-east back to the north door
    [(48.64, Y(39.4)), (48.64, TY), (38.58, TY), (38.58, 11.83), (36.59, 11.83),
     (36.59, 7.74), (39.11, 7.74), (39.11, 5.75), (36.53, 5.75), (36.53, NY), (34.3, NY)],
]
outline = [[F(x, y) for x, y in line] for line in outline_m]
footprint = []
for line in outline_m:
    for p in line:
        if not footprint or footprint[-1] != F(*p):
            footprint.append(F(*p))

walls = [
    # north row: 1-05 | WC-M | WC-W | 1-13, and their door gaps
    path((13.02, 0), (13.02, 7.48)), path((17.14, 0), (17.14, 7.48)),
    path((22.28, 0), (22.28, 7.48)), path((22.28, 3.24), (29.65, 3.24)),
    path((4.08, 7.48), (11.96, 7.48)), path((14.65, 7.48), (20.6, 7.48)),
    path((22.2, 7.48), (25.72, 7.48)),
    path((13.02, 4.9), (14.5, 4.9)), path((14.65, 5.9), (14.65, 7.48)),      # men's entry baffle
    path((20.5, 4.5), (22.28, 4.5)), path((20.6, 5.4), (20.6, 7.48)),        # women's entry baffle
    # north vestibule and NE stair strip
    path((29.72, 4.64), (29.72, 7.04), north=True),
    path((29.72, 8.64), (29.72, 9.38), north=True),
    path((32.42, 7.56), (32.42, 8.36), north=True),
    path((25.6, 9.38), (31.24, 9.38), north=True),
    # west stair room
    path((4.12, 12.0), (9.4, 12.0)), path((10.28, 12.0), (13.0, 12.0)),
    path((9.92, 14.95), (13.0, 14.95)), path((12.6, 12.9), (12.6, 13.9)),
    # west rooms 1-67 / 1-59 / 1-53 and the notch leading to 1-49
    path((9.92, 14.95), (9.92, 16.08)), path((9.92, 16.8), (9.92, 23.09)),
    path((0, 23.09), (12.72, 23.09)), path((12.72, 23.09), (12.72, 30.32)),
    path((12.72, 31.08), (12.72, 36.28)), path((0, 31.83), (12.72, 31.83)),
    path((12.72, 37.16), (12.72, 37.94), (9.85, 37.94), (9.85, 39.12)),
    path((11.4, 17.5), (12.6, 17.5), (12.6, 20.3), (11.4, 20.3), (11.4, 17.5)),  # display case
    # centre block
    path((15.72, 12.44), (17.6, 12.44), (18.3, 13.0), (20.4, 13.0), (21.1, 12.44), (22.63, 12.44)),
    path((15.72, 12.44), (15.72, 17.88)), path((15.72, 18.68), (15.72, 19.96)),
    path((15.72, 20.88), (15.72, 25.68)), path((15.72, 26.44), (15.72, 36.56), (21.6, 36.56)),
    path((22.63, 12.44), (22.63, 17.96)), path((22.63, 18.68), (22.63, 19.96)),
    path((22.63, 20.88), (22.63, 25.68)), path((22.63, 26.44), (22.63, 29.6)),
    path((22.63, 30.36), (22.63, 36.56)),
    path((15.72, 15.06), (22.63, 15.06)), path((15.72, 18.75), (22.63, 18.75)),
    path((15.72, 21.98), (22.63, 21.98)), path((15.72, 29.44), (22.63, 29.44)),
    path((15.72, 32.4), (22.63, 32.4)), path((19.31, 15.06), (19.31, 21.98)),
    # east rooms 1-21 / 1-25 / 1-29 and the 1-33..1-37 row
    path((25.6, 9.38), (25.6, 12.8)), path((25.6, 13.6), (25.6, 18.48)),
    path((25.6, 19.28), (25.6, 25.16)), path((25.6, 25.96), (25.6, 35.38)),
    path((25.6, 16.36), (38.3, 16.36)), path((25.6, 23.82), (38.3, 23.82)),
    path((25.6, 31.75), (38.3, 31.75)),
    path((26.98, 16.36), (26.98, 18.1), (25.6, 18.1)),
    path((28.22, 31.75), (28.22, 35.38)), path((30.82, 31.75), (30.82, 35.38)),
    path((25.6, 35.38), (25.72, 35.38)), path((26.48, 35.38), (28.32, 35.38)),
    path((29.2, 35.38), (33.2, 35.38)), path((34.16, 35.38), (34.62, 35.38)),
    path((34.62, 35.0), (38.3, 35.0)),
    path((34.62, 31.75), (34.62, 37.08)), path((34.62, 38.64), (34.62, 41.9)),
    # south row 1-49 / 1-47 / 1-41 / 1-39 and the basement stair alcove
    path((0, 39.12), (10.36, 39.12)), path((11.28, 39.12), (13.12, 39.12)),
    path((14.0, 39.12), (19.84, 39.12)), path((20.76, 39.12), (23.2, 39.12)),
    path((24.96, 39.12), (28.12, 39.12)), path((29.04, 39.12), (33.28, 39.12)),
    path((11.4, 39.12), (11.4, 43.57)), path((21.92, 39.12), (21.92, 43.57)),
    path((25.62, 39.12), (25.62, 41.9)), path((29.14, 39.12), (29.14, 41.9)),
    # south vestibule door frame
    path((34.62, 40.75), (36.0, 40.75)), path((39.48, 40.75), (40.6, 40.75)),
]


def space(name, code, poly, fill='dark', category='Offices', **extra):
    s = dict(name=name, category=category, fill=fill)
    if code:
        s['code'] = code
        s['node'] = f'1:{code}'
    s.update(extra)
    s['polygon'] = poly
    s['labelBox'] = bbox_inset(poly)
    return s


W49 = 0  # 1-49's west wall: the sign insets it 2.4 m, OSM is straight; OSM wins
spaces = [
    space('Room 1-05', '1-05', rect(1.3, 0, 13.02, 7.48), category='Services'),
    space("Men's washroom", 'WC-M', rect(13.02, 0, 17.14, 7.48), icon='washroom',
          iconPoint=P(15.05, 2.6), note="Men's washroom", shortLabel="Men's"),
    space("Women's washroom", 'WC-W', rect(17.14, 0, 22.28, 7.48), icon='washroom',
          iconPoint=P(19.7, 2.6), note="Women's washroom", shortLabel="Women's"),
    space('Room 1-13', '1-13', rect(22.28, 0, 29.65, 3.24), category='Services'),
    space('Room 1-67', '1-67', rect(0, 14.95, 9.92, 23.09), category='Services'),
    space('Room 1-59', '1-59', rect(0, 23.09, 12.72, 31.83), category='Services'),
    space('Room 1-53', '1-53', path((0, 31.83), (12.72, 31.83), (12.72, 37.94), (9.85, 37.94),
                                    (9.85, 39.12), (0, 39.12)), category='Services'),
    dict(name='Lift', category='Corridors', fill='light', code='LIFT', icon='lift',
         iconPoint=P(19.2, 13.9),
         polygon=path((15.72, 12.44), (17.6, 12.44), (18.3, 13.0), (20.4, 13.0), (21.1, 12.44),
                      (22.63, 12.44), (22.63, 15.06), (15.72, 15.06))),
    space('Room 1-66', '1-66', rect(15.72, 15.06, 19.31, 18.75)),
    space('Room 1-24', '1-24', rect(19.31, 15.06, 22.63, 18.75)),
    space('Room 1-64', '1-64', rect(15.72, 18.75, 19.31, 21.98), fill='light'),
    space('Room 1-26', '1-26', rect(19.31, 18.75, 22.63, 21.98), fill='light'),
    space('Room 1-28', '1-28', rect(15.72, 21.98, 22.63, 29.44), fill='light', category='Services'),
    space('Room 1-32', '1-32', rect(15.72, 29.44, 22.63, 32.4)),
    space('Room 1-40', '1-40', rect(15.72, 32.4, 22.63, 36.56)),
    space('Room 1-21', '1-21', rect(25.6, 10.98, 38.3, 16.36), category='Services'),
    space('Room 1-25', '1-25', rect(25.6, 16.36, 38.3, 23.82), category='Services'),
    space('Room 1-29', '1-29', rect(25.6, 23.82, 38.3, 31.75), category='Services'),
    space('Room 1-33', '1-33', rect(25.6, 31.75, 28.22, 35.38)),
    space('Room 1-35', '1-35', rect(28.22, 31.75, 30.82, 35.38)),
    space('Room 1-37', '1-37', rect(30.82, 31.75, 34.62, 35.38)),
    dict(name='Utility room', category='Offices', fill='dark',
         polygon=rect(34.62, 31.75, 38.3, 35.0)),
    space('Room 1-49', '1-49', [F(W49, Y(39.12)), P(11.4, 39.12), P(11.4, 43.57), F(W49, 43.57)]),
    space('Room 1-47', '1-47', rect(11.4, 39.12, 21.92, 43.57), category='Services'),
    space('Room 1-41', '1-41', rect(21.92, 39.12, 25.62, 43.57)),
    space('Room 1-39', '1-39', rect(25.62, 39.12, 29.14, 41.9)),
    dict(name='Access to Athabasca Hall', code='Athabasca', category='Corridors', fill='light',
         destination='1:Athabasca', icon='pedway', iconPoint=[r1(47.4), r1(Y(39.98))], arrow='→'),
]
# The utility room has no door or label on the sign, so no node or labelBox.
lift = next(s for s in spaces if s['name'] == 'Lift')
lift['labelBox'] = bbox_inset([P(15.72, 13.0), P(22.63, 15.06)], inset=2)

data = dict(
    frame=dict(viewBox=[0, 0, r1(WIDTH), r1(HEIGHT)], crop=[0, 0, r1(HEIGHT), r1(WIDTH)],
               flipX=r1(WIDTH),
               convention='SVG plan coordinates, 10 units per metre over the OSM bounding box; '
                          'build-csc.py converts to x=south, y=west. Generated by tools/csc-trace.py.'),
    footprint=footprint, outline=outline, walls=walls, spaces=spaces)
OUT.write_text(json.dumps(data, indent=1, ensure_ascii=False), encoding='utf-8')
print(f'Wrote {OUT}: {len(spaces)} spaces, {len(walls)} walls')

if __name__ == '__main__':
    # Routing node coordinates for build-csc.py, converted from sign metres.
    import sys
    for arg in sys.argv[1:]:
        k, x, y, *n = arg.split(',')
        print(k, P(float(x), float(y), north=bool(n)))
