"""Build the University Commons (UComm) Level 1 vector map and routing graph.

Usage: python tools/build-ucomm.py
Python standard library only.

The editable source is the set of QGIS layers in tools/ucomm-qgis/ (GeoJSON,
EPSG:4326), drawn over the Level 1 fire evacuation plan after it was
rectified onto the OSM building outline:

  rooms.geojson   room / stair / washroom polygons and their attributes
  walls.geojson   extra interior wall lines (room edges are drawn already)
  nodes.geojson   routing nodes: corridor, entrance (with campus_lat/lon),
                  stairs and room (one per routable space, `key` = its node)
  edges.geojson   routing edges between nodes, by `a` / `b` node keys

Open ~/Documents/ualberta-map-photos/qgis-ucomm/ucomm.qgz to edit them with
the rectified fire plan underneath. The footprint and exterior outline come
straight from the OSM polygon in map.geojson; exterior door gaps are cut at
the entrance nodes.

Outputs MapApp/wwwroot/indoor/ucomm/map.json and tools/ucomm-spaces.json
(the same drawing in the SVG frame, for tools/plan-overlay.py). The SVG frame
is the OSM bounding box at 10 units per metre, x east and y south. Plan
conventions match tools/build-csc.py: plan x = svg_y, plan y = flipX - svg_x.
"""
import json
import math
from itertools import accumulate
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = Path(__file__).with_name('ucomm-qgis')
OUT = ROOT / 'MapApp/wwwroot/indoor/ucomm'
OUT.mkdir(parents=True, exist_ok=True)

BUILDING = 'University Commons'
# OSM footprint bounding box of "University Commons" in map.geojson.
BOUNDS = [[53.525102, -113.524207], [53.525749, -113.522509]]
(SOUTH, WEST), (NORTH, EAST) = BOUNDS
FLIP_X = 1124
CROP = [0, 0.3, 720.24, 1124]
WIDTH = CROP[3] - CROP[1]
HEIGHT = CROP[2] - CROP[0]
DOOR_GAP = 16  # exterior door opening, SVG units (1.6 m)


def to_svg(lon, lat):
    """Inverse of IndoorRouter.toGeo for this crop, in the SVG frame."""
    return [round((lon - WEST) / (EAST - WEST) * WIDTH, 2), round((NORTH - lat) / (NORTH - SOUTH) * HEIGHT, 2)]


def plan(point):
    x, y = point
    return [y, FLIP_X - x]


def plan_path(points):
    return [plan(p) for p in points]


def plan_box(box):
    left, top, right, bottom = box
    return [top, FLIP_X - right, bottom, FLIP_X - left]


def features(name):
    return json.loads((SRC / f'{name}.geojson').read_text(encoding='utf-8'))['features']


def ring(geometry):
    coords = geometry['coordinates'][0] if geometry['type'] == 'Polygon' else geometry['coordinates'][0][0]
    points = [to_svg(*c[:2]) for c in coords]
    return points[:-1] if points[0] == points[-1] else points


def line(geometry):
    coords = geometry['coordinates'] if geometry['type'] == 'LineString' else geometry['coordinates'][0]
    return [to_svg(*c[:2]) for c in coords]


def inside(point, polygon):
    x, y = point
    result = False
    for i in range(len(polygon)):
        (ax, ay), (bx, by) = polygon[i], polygon[i - 1]
        if (ay > y) != (by > y) and x < (bx - ax) * (y - ay) / (by - ay) + ax:
            result = not result
    return result


def largest_box(polygon):
    """Largest axis-aligned rectangle spanned by polygon vertex coordinates."""
    xs = sorted({p[0] for p in polygon})
    ys = sorted({p[1] for p in polygon})
    best, area = None, 0
    for i, left in enumerate(xs):
        for right in xs[i + 1:]:
            for j, top in enumerate(ys):
                for bottom in ys[j + 1:]:
                    a = (right - left) * (bottom - top)
                    if a <= area:
                        continue
                    samples = [(left + (right - left) * u, top + (bottom - top) * v)
                               for u in (0.02, 0.5, 0.98) for v in (0.02, 0.5, 0.98)]
                    if all(inside(s, polygon) for s in samples):
                        best, area = [left, top, right, bottom], a
    return best


def inset(box, d=6):
    left, top, right, bottom = box
    d = min(d, (right - left) / 4, (bottom - top) / 4)
    return [round(left + d, 1), round(top + d, 1), round(right - d, 1), round(bottom - d, 1)]


# --- Footprint and outline (OSM) ---------------------------------------------
geo = json.loads((ROOT / 'MapApp/wwwroot/map.geojson').read_text(encoding='utf-8'))
osm = next(f for f in geo['features'] if f.get('properties', {}).get('name') == BUILDING)
footprint = [to_svg(*c) for c in osm['geometry']['coordinates'][0][:-1]]

node_features = features('nodes')
entrances = [to_svg(*f['geometry']['coordinates']) for f in node_features if f['properties']['kind'] == 'entrance']


def perimeter_with_gaps(polygon, doors, gap):
    closed = polygon + [polygon[0]]
    lengths = [math.dist(a, b) for a, b in zip(closed, closed[1:])]
    total = sum(lengths)

    def project(p):
        best, s, at = None, 0, 0
        for (a, b), length in zip(zip(closed, closed[1:]), lengths):
            t = 0 if length == 0 else max(0, min(1, ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / length ** 2))
            q = (a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]))
            d = math.dist(p, q)
            if best is None or d < best:
                best, at = d, s + t * length
            s += length
        return at

    def point_at(s):
        s %= total
        for (a, b), length in zip(zip(closed, closed[1:]), lengths):
            if s <= length:
                t = 0 if length == 0 else s / length
                return [round(a[0] + t * (b[0] - a[0]), 2), round(a[1] + t * (b[1] - a[1]), 2)]
            s -= length
        return list(closed[-1])

    cuts = sorted(project(d) for d in doors)
    pieces = []
    for i, c in enumerate(cuts):
        nxt = cuts[(i + 1) % len(cuts)] + (total if i + 1 == len(cuts) else 0)
        a, b = c + gap / 2, nxt - gap / 2
        if b <= a:
            continue
        inner = sorted(v for s in accumulate(lengths) for v in (s, s + total) if a < v < b)
        pieces.append([point_at(a), *(point_at(v) for v in inner), point_at(b)])
    return pieces


outline = perimeter_with_gaps(footprint, entrances, DOOR_GAP)

# --- Spaces --------------------------------------------------------------------
spaces = []
room_meta = {}
for f in features('rooms'):
    p = {k: v for k, v in f['properties'].items() if v not in (None, '', 0)}
    polygon = ring(f['geometry'])
    box = largest_box(polygon) or [min(q[0] for q in polygon), min(q[1] for q in polygon),
                                   max(q[0] for q in polygon), max(q[1] for q in polygon)]
    space = {k: p[k] for k in ('name', 'category', 'fill', 'code', 'label', 'shortLabel', 'note', 'icon') if k in p}
    if p.get('node'):
        space['node'] = f"1:{p['node']}"
        room_meta[p['node']] = p
    if p.get('destination'):
        space['destination'] = f"1:{p['destination']}"
    if p.get('passage'):
        space['passage'] = True
    if p.get('labelOnly'):
        space['labelOnly'] = True
        space['labelBox'] = box
    else:
        space['polygon'] = polygon
        if p.get('fill') == 'dark' and (p.get('code') or p.get('label')) and not p.get('icon'):
            space['labelBox'] = inset(box)
    if p.get('icon'):
        space['iconPoint'] = [round((box[0] + box[2]) / 2, 1), round((box[1] + box[3]) / 2, 1)]
    spaces.append(space)

walls = [line(f['geometry']) for f in features('walls')]


def shared_edges(a, b, tol=0.6):
    """Collinear overlaps between the edges of two polygons."""
    out = []
    for p1, p2 in zip(a, a[1:] + a[:1]):
        for q1, q2 in zip(b, b[1:] + b[:1]):
            for axis in (0, 1):
                o = 1 - axis
                if (abs(p1[o] - p2[o]) < tol and abs(q1[o] - q2[o]) < tol and abs(p1[o] - q1[o]) < tol):
                    lo = max(min(p1[axis], p2[axis]), min(q1[axis], q2[axis]))
                    hi = min(max(p1[axis], p2[axis]), max(q1[axis], q2[axis]))
                    if hi - lo > 2:
                        c = p1[o]
                        out.append([[lo, c], [hi, c]] if axis == 0 else [[c, lo], [c, hi]])
    return out


# Partitions between neighbouring rooms of the same fill, which would
# otherwise read as one block.
drawn = [s for s in spaces if 'polygon' in s]
for i, a in enumerate(drawn):
    for b in drawn[i + 1:]:
        if a.get('fill') == b.get('fill'):
            walls.extend(shared_edges(a['polygon'], b['polygon']))

# --- Routing graph -------------------------------------------------------------
nodes = []
positions = {}
for f in node_features:
    p = f['properties']
    xy = to_svg(*f['geometry']['coordinates'])
    positions[p['key']] = xy
    px, py = plan(xy)
    n = dict(id=f"1:{p['key']}", floor=1, x=px, y=py, kind=p['kind'], name=p.get('name'), code=p.get('code'))
    if p['kind'] == 'entrance':
        n['campus'] = [float(p['campus_lat']), float(p['campus_lon'])]
    if p['kind'] == 'room':
        meta = room_meta[p['key']]
        n['category'] = meta['category']
        if meta.get('icon'):
            n['amenity'] = meta['icon']
    nodes.append(n)


def nearest(xy):
    key = min(positions, key=lambda k: math.dist(positions[k], xy))
    if math.dist(positions[key], xy) > 3:
        raise SystemExit(f'edge end {xy} is not on a node')
    return key


edges = []
for f in features('edges'):
    p = f['properties']
    pts = line(f['geometry'])
    a = p.get('a') or nearest(pts[0])
    b = p.get('b') or nearest(pts[-1])
    edges.append([f'1:{a}', f'1:{b}'])

missing = {e for edge in edges for e in edge} - {n['id'] for n in nodes}
if missing:
    raise SystemExit(f'edges reference unknown nodes: {sorted(missing)}')

# --- Write -----------------------------------------------------------------------
frame = dict(viewBox=[0, 0, FLIP_X, 721], crop=CROP, flipX=FLIP_X,
             convention='SVG plan coordinates, 10 units per metre. Generated by build-ucomm.py from tools/ucomm-qgis/.')
(Path(__file__).with_name('ucomm-spaces.json')).write_text(json.dumps(
    dict(frame=frame, footprint=footprint, outline=outline, walls=walls, spaces=spaces), indent=1), encoding='utf-8')


def to_plan(space):
    s = {k: v for k, v in space.items() if k not in ('polygon', 'labelBox', 'iconPoint')}
    if 'polygon' in space:
        s['polygon'] = plan_path(space['polygon'])
    if 'labelBox' in space:
        s['labelBox'] = plan_box(space['labelBox'])
    if 'iconPoint' in space:
        s['iconPoint'] = plan(space['iconPoint'])
    return s


floor = dict(id=1, name='Level 1', crop=CROP, footprint=plan_path(footprint),
             walls=[plan_path(w) for w in walls], outline=[plan_path(o) for o in outline],
             background='#f2f1ed', spaces=[to_plan(s) for s in spaces])
data = dict(building=BUILDING, bounds=BOUNDS,
            source='UComm Level 1 fire evacuation plan (geometry) and wayfinding sign (names), traced in QGIS',
            floors=[floor], nodes=nodes, edges=edges)
(OUT / 'map.json').write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding='utf-8')
print(f'Wrote {len(nodes)} routing nodes, {len(edges)} edges and {len(spaces)} vector spaces to {OUT}')
