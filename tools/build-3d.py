"""Build the 3D campus building meshes for the MapLibre 3D view.

Usage: python3 tools/build-3d.py [--gdb PATH] [--report]

Needs GDAL's Python bindings (osgeo), numpy and shapely. QGIS ships all three,
so when they are not importable the script re-runs itself with the Python
bundled in /Applications/QGIS*.app (setting PYTHONHOME, PYTHONPATH,
PROJ_DATA and GDAL_DATA for it). The equivalent manual command is

  Q=/Applications/QGIS-final-4_2_3.app/Contents; P=$Q/Resources/python3.12
  PYTHONHOME=$Q/Resources PYTHONPATH=$P:$P/lib-dynload:$P/site-packages \
  PROJ_DATA=$Q/Resources/qgis/proj GDAL_DATA=$Q/Resources/qgis/gdal \
  $Q/MacOS/python3.12 -P -s tools/build-3d.py

Source: City of Edmonton "3D Buildings" ESRI FileGDB (default
~/Downloads/3dBuildings.gdb), layer Building_MP_Merge. Each feature is a
GEOMETRYCOLLECTION Z of TIN Z: walls and roofs as triangles, in NAD83 3TM
(central meridian -114, scale 0.9999, false E/N 0, ~EPSG:3776) with Z as
absolute elevation above sea level. BASEELEV (m ASL) is usually the mesh's
minimum Z; BLDGHEIGHT and ROOFFORM are not used.

Campus filter: the building outlines of MapApp/wwwroot/map.geojson, with
routing-overrides.geojson features replacing those with the same @id (the
same merge and isBuildingOutline filter as MapApp/client/map.ts). Only meshes
inside the outlines' bounding box are read. Outlines lying inside another
outline (building parts, OSM duplicates) are folded into it. Each mesh is
assigned to the outline its 2D footprint overlaps most, and kept only when
that overlap covers at least MIN_SHARE of the mesh footprint or of the
outline. The city merges some complexes into one mesh (e.g. CAB, CCIS,
Chemistry and Biological Sciences), so a mesh that also covers MIN_SHARE of
other outlines is split between them triangle by triangle. All triangles
assigned to one outline become one building; unmatched meshes are dropped.
The city meshes' bases follow the terrain, so a building's lowest vertex can
sit a few metres below parts of its walls.

Output MapApp/wwwroot/3d/campus-buildings.json (compact JSON):
  {version: 2, source, origin: [lon, lat],
   buildings: [{id: outline @id, name, center: [lon, lat], height, levels,
                category, positions, ao}],
   pedways: [{id, name, points: [[x, y], ...], width, zBottom, zTop}]}
positions is a base64 little-endian Float32Array of a flat, non-indexed
triangle list (x, y, z per vertex, 9 floats per triangle) in metres:
x east and y north of origin, as Web-Mercator metre deltas scaled by
cos(origin latitude) so they line up with MapLibre's mercator basemap, and z
up from the building's ground (its lowest vertex). height is the max z.
Outward CCW winding is normalized for all GDB meshes, unmatched campus
outlines are extruded as fallback buildings, and ao is a base64 Uint8Array
(1 byte per vertex, 3 * triangles bytes) of baked vertex ambient occlusion.
Real elevated pedestrian skybridges (pedways) are extracted from merged OSM
LineStrings into local metre polylines with endpoint wall anchoring; ground
building=bridge polygons overlapping those pedways are kept during mesh
splitting and then suppressed before extrusion and AO baking.
"""
import argparse
import base64
import glob
import json
import math
import os
import re
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WWW = ROOT / 'MapApp/wwwroot'
OUT = WWW / '3d/campus-buildings.json'
DEFAULT_GDB = Path.home() / 'Downloads/3dBuildings.gdb'
LAYER = 'Building_MP_Merge'
SOURCE = 'City of Edmonton 3D Buildings (Building_MP_Merge)'
MARGIN_DEG = 0.001     # clip box margin around the campus outlines (~70-110 m)
MIN_SHARE = 0.4        # overlap needed, as a share of the mesh or outline footprint
MIN_TRI_AREA = 1e-4    # m^2; smaller triangles (after cm rounding) are degenerate
WALL_PROBE = 1.0       # m; how far inside a wall to look when splitting a mesh
AO_RAYS = 16           # cosine-weighted hemisphere samples per unique vertex
AO_MAX_DIST = 28.0     # m; max occlusion ray distance
AO_OFFSET = 0.08       # m; ray origin offset along vertex normal
AO_T_MIN = 0.05        # m; min ray hit distance to avoid self-intersection
AO_CREASE_DEG = 30.0   # deg; crease angle threshold for vertex normal smoothing
R = 6378137.0


def ensure_gdal():
    """Re-run under QGIS's bundled Python when osgeo/numpy/shapely are missing."""
    try:
        import numpy, shapely  # noqa: F401
        from osgeo import ogr  # noqa: F401
        return
    except ImportError:
        if os.environ.get('BUILD3D_REEXEC'):
            raise
    apps = sorted(glob.glob('/Applications/QGIS*.app/Contents'))
    if not apps:
        raise SystemExit('Needs GDAL Python bindings (osgeo), numpy and shapely; install QGIS or run with a Python that has them.')
    q = apps[-1]
    py = glob.glob(f'{q}/Resources/python3.*/site-packages/osgeo')
    if not py:
        raise SystemExit(f'No osgeo package found inside {q}')
    lib = str(Path(py[0]).parents[1])
    exe = f'{q}/MacOS/{Path(lib).name}'
    env = dict(os.environ, BUILD3D_REEXEC='1', PYTHONHOME=f'{q}/Resources',
               PYTHONPATH=os.pathsep.join([lib, f'{lib}/lib-dynload', f'{lib}/site-packages']),
               PROJ_DATA=f'{q}/Resources/qgis/proj', GDAL_DATA=f'{q}/Resources/qgis/gdal')
    os.execve(exe, [exe, '-P', '-s', str(Path(__file__).resolve()), *sys.argv[1:]], env)


def campus_features():
    """Load map.geojson merged with routing-overrides.geojson (matching @id replaced)."""
    data = json.loads((WWW / 'map.geojson').read_text(encoding='utf-8'))
    corrections = json.loads((WWW / 'routing-overrides.geojson').read_text(encoding='utf-8'))
    replaced = {(f.get('properties') or {}).get('@id') for f in corrections['features']} - {None}
    return [f for f in data['features']
            if (f.get('properties') or {}).get('@id') not in replaced] + corrections['features']


def campus_outlines():
    """Building outlines after applying routing overrides, like map.ts."""
    return [f for f in campus_features()
            if (f.get('geometry') or {}).get('type') in ('Polygon', 'MultiPolygon')
            and (f.get('properties') or {}).get('building')]


def _to_tm_geom(geom, to_tm):
    """Transform a shapely geometry from WGS84 lon/lat to 2D 3TM coordinates."""
    from shapely.ops import transform as shp_transform
    return shp_transform(
        lambda x, y, z=None: tuple(zip(*to_tm.TransformPoints(list(zip(x, y)))))[:2],
        geom,
    )


def campus_pedway_features(building_shapes_tm=None, to_tm=None):
    """Filter elevated pedestrian skybridge LineStrings from merged campus features."""
    import shapely
    from shapely.geometry import LineString

    tree = shapely.STRtree(building_shapes_tm) if building_shapes_tm else None
    pedways = []
    for f in campus_features():
        geom = f.get('geometry') or {}
        if geom.get('type') != 'LineString' or len(geom.get('coordinates') or []) < 2:
            continue
        props = f.get('properties') or {}
        bridge = str(props.get('bridge') or '').strip().lower()
        man_made = str(props.get('man_made') or '').strip().lower()
        indoor = str(props.get('indoor') or '').strip().lower()
        # Ground-level enclosed building connectors (e.g. CAB–SAB way/1312307217)
        # are tagged indoor=corridor without bridge=yes|pedestrian; keep their
        # real City-GDB solid building mass instead of generating a floating skybridge.
        if indoor == 'corridor' and bridge not in ('yes', 'pedestrian'):
            continue
        if bridge not in ('yes', 'pedestrian') and man_made != 'bridge':
            continue
        tunnel = props.get('tunnel')
        if tunnel and str(tunnel).strip().lower() != 'no':
            continue
        layer_val = parse_first_float(props.get('layer'))
        if layer_val is not None and layer_val < 0:
            continue
        hw = str(props.get('highway') or '').strip().lower()
        if hw not in ('footway', 'path', 'pedestrian', 'corridor', 'steps'):
            continue
        name_lc = str(props.get('name') or '').lower()
        if 'pedway' not in name_lc and 'pathway' not in name_lc and (layer_val is None or layer_val < 1):
            if tree is None or to_tm is None:
                continue
            line_tm = _to_tm_geom(LineString(geom['coordinates']), to_tm)
            if not any(building_shapes_tm[idx].distance(line_tm) <= 15.0
                       for idx in tree.query(line_tm.buffer(15.0))):
                continue
        pedways.append(f)
    return pedways


def _neighbor_coord(coords, idx, step):
    """Return the first coordinate along step that is distinct from coords[idx]."""
    n = len(coords)
    pos = idx if idx >= 0 else n + idx
    p0 = coords[pos]
    j = pos + step
    while 0 <= j < n:
        if math.hypot(coords[j][0] - p0[0], coords[j][1] - p0[1]) > 1e-6:
            return coords[j]
        j += step
    return None


def _tm_to_local_geom(geom, to_wgs, merc, o_merc, scale):
    """Transform a 2D shapely geometry from 3TM coordinates into local metres."""
    import numpy as np
    from shapely.ops import transform as shp_transform

    if geom.is_empty:
        return geom

    def _fn(x, y, z=None):
        if len(x) == 0:
            return x, y
        pts = np.column_stack([x, y])
        lonlat = np.asarray(to_wgs.TransformPoints(pts.tolist()))[:, :2]
        xy = (merc(lonlat) - o_merc) * scale
        return xy[:, 0], xy[:, 1]

    return shp_transform(_fn, geom)


def _mesh_footprint_2d(tris, fallback_hull=False):
    """Compute a 2D shapely footprint from horizontal/sloped triangles of a (T, 3, 3) mesh."""
    import numpy as np
    import shapely

    if not len(tris):
        return shapely.Polygon()
    cross = np.cross(tris[:, 1] - tris[:, 0], tris[:, 2] - tris[:, 0])
    horiz = 0.5 * np.abs(cross[:, 2]) >= MIN_TRI_AREA
    if np.any(horiz):
        fp = shapely.union_all(shapely.polygons(tris[horiz, :, :2])).buffer(0)
        if not fp.is_empty:
            return fp
    if fallback_hull:
        return shapely.MultiPoint(tris[:, :, :2].reshape(-1, 2)).convex_hull.buffer(0)
    return shapely.Polygon()


def strip_protruding_pedway_components(local, outline_local, outdoor_pedways_local):
    """Drop disconnected 3D sub-components that protrude outside outline_local into outdoor pedways."""
    import numpy as np

    if len(local) == 0 or outline_local.is_empty or outline_local.area <= 0 or outdoor_pedways_local.is_empty:
        return local, 0

    q_flat = np.round(local * 10.0).astype(np.int32).reshape(-1, 3)
    _, v_inv = np.unique(q_flat, axis=0, return_inverse=True)
    tri_verts = v_inv.reshape(-1, 3)
    n_verts = int(tri_verts.max()) + 1

    parent = list(range(n_verts))

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for a, b, c in tri_verts.tolist():
        ra, rb = find(a), find(b)
        if ra != rb:
            if ra < rb:
                parent[rb] = ra
            else:
                parent[ra] = rb
        ra, rc = find(a), find(c)
        if ra != rc:
            if ra < rc:
                parent[rc] = ra
            else:
                parent[ra] = rc

    comps_map = {}
    for t_idx, a in enumerate(tri_verts[:, 0].tolist()):
        comps_map.setdefault(find(a), []).append(t_idx)
    components = list(comps_map.values())
    if len(components) <= 1:
        return local, 0

    keep_mask = np.ones(len(local), dtype=bool)
    stripped = 0
    for idxs in components:
        comp_fp = _mesh_footprint_2d(local[idxs], fallback_hull=True)
        if comp_fp.is_empty or comp_fp.area < 1.0:
            continue
        outside = comp_fp.difference(outline_local)
        outside_frac = outside.area / comp_fp.area
        overlap_frac = (outside.intersection(outdoor_pedways_local).area / outside.area) if outside.area > 0 else 0.0
        if (outside_frac >= 0.45
                and comp_fp.area < 0.35 * outline_local.area
                and overlap_frac >= 0.30):
            keep_mask[idxs] = False
            stripped += 1

    if stripped == 0 or not np.any(keep_mask):
        return local, 0
    return local[keep_mask], stripped


def extract_pedways(pedway_features, lines_local, buildings):
    """Anchor, clean, and size elevated campus pedways against actual 3D building footprints."""
    import shapely
    from shapely.geometry import Point

    mesh_fps = []
    mesh_heights = []
    for b in buildings:
        if b.get('is_bridge'):
            continue
        fp = _mesh_footprint_2d(b['local'], fallback_hull=True)
        if not fp.is_empty:
            mesh_fps.append(fp)
            mesh_heights.append(b['height'])
    mesh_tree = shapely.STRtree(mesh_fps) if mesh_fps else None

    pedways = []
    for k, (feat, line_local) in enumerate(zip(pedway_features, lines_local)):
        coords = [(float(c[0]), float(c[1])) for c in line_local.coords]
        if len(coords) < 2:
            continue

        # Smart endpoint anchoring into adjacent non-bridge building meshes (skipping pedway junctions)
        for end_idx, step in ((0, 1), (-1, -1)):
            p0 = coords[end_idx]
            pt = Point(p0)
            if any(lines_local[m].distance(pt) <= 1.0 for m in range(len(lines_local)) if m != k):
                continue
            if mesh_tree is None:
                continue
            mesh_fp = mesh_fps[int(mesh_tree.nearest(pt))]
            dist_to_mesh = mesh_fp.distance(pt)
            if dist_to_mesh <= 4.5 and (not mesh_fp.covers(pt) or mesh_fp.boundary.distance(pt) < 0.6):
                nbr = _neighbor_coord(coords, end_idx, step)
                if nbr is None:
                    continue
                dx, dy = p0[0] - nbr[0], p0[1] - nbr[1]
                seg_len = math.hypot(dx, dy)
                ext_dist = min(5.0, dist_to_mesh + 0.85)
                cand = (p0[0] + dx / seg_len * ext_dist, p0[1] + dy / seg_len * ext_dist)
                if mesh_fp.contains(Point(cand)):
                    coords[end_idx] = cand

        rounded = [[round(x, 2), round(y, 2)] for x, y in coords]

        cleaned = []
        for pt_xy in rounded:
            if not cleaned or math.hypot(pt_xy[0] - cleaned[-1][0], pt_xy[1] - cleaned[-1][1]) >= 0.25:
                cleaned.append(pt_xy)
        if len(rounded) >= 2 and len(cleaned) >= 2 and rounded[-1] != cleaned[-1]:
            if math.hypot(rounded[-1][0] - cleaned[-2][0], rounded[-1][1] - cleaned[-2][1]) >= 0.25:
                cleaned[-1] = rounded[-1]

        length = sum(math.hypot(cleaned[j + 1][0] - cleaned[j][0], cleaned[j + 1][1] - cleaned[j][1])
                     for j in range(len(cleaned) - 1))
        if len(cleaned) < 2 or length < 1.0:
            continue

        props = feat['properties']
        w = parse_first_float(props.get('width'), positive_only=True)
        width = round(min(5.5, max(2.8, w)) if w is not None else 3.8, 2)

        mh = parse_first_float(props.get('min_height'), positive_only=True)
        if mh is not None:
            z_bottom = mh
        else:
            lay = parse_first_float(props.get('layer'))
            lvl = parse_first_float(props.get('level'))
            z_bottom = 8.0 if ((lay is not None and lay >= 2) or (lvl is not None and lvl >= 2)) else 4.5

        if mesh_tree is not None:
            adj_heights = []
            for ep in (Point(coords[0]), Point(coords[-1])):
                for bi in mesh_tree.query(ep.buffer(2.0)):
                    if mesh_fps[bi].distance(ep) <= 2.0:
                        adj_heights.append(mesh_heights[bi])
            if adj_heights:
                min_adj_h = min(adj_heights)
                if min_adj_h >= 6.0:
                    z_bottom = max(2.5, min(z_bottom, min_adj_h - 3.7))

        z_top = round(z_bottom + 3.2, 2)
        z_bottom = round(z_bottom, 2)
        pedways.append({
            'id': props['@id'],
            'name': props.get('name') or None,
            'points': cleaned,
            'width': width,
            'zBottom': z_bottom,
            'zTop': z_top,
            'length': length,
        })

    pedways.sort(key=lambda p: p['id'])
    return pedways


def wkb_triangles(wkb, offset, out):
    """Append each triangle ring (9 doubles) of an ISO WKB geometry to out."""
    import struct
    order = '<' if wkb[offset] == 1 else '>'
    kind = struct.unpack_from(order + 'I', wkb, offset + 1)[0] % 1000
    offset += 5
    count = struct.unpack_from(order + 'I', wkb, offset)[0]
    offset += 4
    if kind in (6, 7, 15, 16):  # MultiPolygon, GeometryCollection, PolyhedralSurface, TIN
        for _ in range(count):
            offset = wkb_triangles(wkb, offset, out)
        return offset
    if kind not in (3, 17):  # Polygon, Triangle
        raise ValueError(f'unexpected WKB geometry type {kind}')
    for ring in range(count):
        n = struct.unpack_from(order + 'I', wkb, offset)[0]
        pts = struct.unpack_from(order + f'{3 * n}d', wkb, offset + 4)
        offset += 4 + 24 * n
        if ring == 0:  # fan-triangulate (a Triangle ring is 4 points, closed)
            for i in range(1, n - 2):
                out.append(pts[0:3] + pts[3 * i:3 * i + 6])
    return offset


def split_mesh(tri, outlines):
    """Split an (n, 9) triangle array between outlines; returns one array per outline.

    Walls go to the outline 1 m to their inner side (the source winds walls
    with normals pointing into the building), so a tower's wall above a lower
    neighbour stays with the tower. Roof triangles crossing outline edges are
    clipped along them (z from the triangle's plane); roof outside every
    outline goes to the nearest one.
    """
    import numpy as np
    import shapely
    corner = tri.reshape(-1, 3, 3)
    normal = np.cross(corner[:, 1] - corner[:, 0], corner[:, 2] - corner[:, 0])
    keep = 0.5 * np.linalg.norm(normal, axis=1) >= MIN_TRI_AREA
    tri, corner, normal = tri[keep], corner[keep], normal[keep]
    regions, taken = [], shapely.Polygon()
    for shape in outlines:  # make them disjoint
        regions.append(shape.difference(taken))
        taken = taken.union(shape)

    wall = np.abs(normal[:, 2]) < 0.2 * np.linalg.norm(normal, axis=1)
    probe = corner.mean(axis=1)[:, :2]
    probe[wall] += normal[wall, :2] / np.linalg.norm(normal[wall, :2], axis=1)[:, None] * WALL_PROBE
    points = shapely.points(probe[:, 0], probe[:, 1])
    owner = np.stack([shapely.distance(r, points) for r in regions]).argmin(axis=0)
    flat = shapely.polygons(corner[:, :, :2])
    whole = wall.copy()
    for k, region in enumerate(regions):
        whole |= (owner == k) & shapely.covers(region.buffer(0.01), flat)
    out = [[tri[whole & (owner == k)]] for k in range(len(regions))]

    def nearest(geom):
        return int(np.argmin([r.distance(geom.centroid) for r in regions]))

    for t in np.flatnonzero(~whole):
        p = corner[t]
        plane = np.linalg.solve(np.column_stack([p[:, :2], np.ones(3)]), p[:, 2])
        ccw = normal[t, 2] > 0
        parts = [(k, flat[t].intersection(r)) for k, r in enumerate(regions)]
        parts += [(nearest(g), g) for g in shapely.get_parts(flat[t].difference(taken))]
        for k, geom in parts:
            for poly in shapely.get_parts(geom):
                if not isinstance(poly, shapely.Polygon) or poly.area < MIN_TRI_AREA:
                    continue
                for piece in shapely.get_parts(shapely.constrained_delaunay_triangles(poly)):
                    xy = np.array(piece.exterior.coords[:3])
                    area = (xy[1, 0] - xy[0, 0]) * (xy[2, 1] - xy[0, 1]) - (xy[1, 1] - xy[0, 1]) * (xy[2, 0] - xy[0, 0])
                    if (area > 0) != ccw:
                        xy = xy[::-1]
                    out[k].append(np.column_stack([xy, xy @ plane[:2] + plane[2]]).reshape(1, 9))
    return [np.concatenate(parts) for parts in out]


def parse_first_float(val, positive_only=False):
    """Extract the first float (or first positive float) from a tag value."""
    if val is None:
        return None
    for m in re.finditer(r'[-+]?\d*\.?\d+', str(val)):
        v = float(m.group())
        if not positive_only or v > 0:
            return v
    return None


def fallback_height(props):
    """Estimate height (m) for an unmatched campus outline from its OSM tags."""
    h = parse_first_float(props.get('height'), positive_only=True)
    if h is not None:
        return min(120.0, max(2.5, h))
    lv = parse_first_float(props.get('building:levels'), positive_only=True)
    if lv is not None:
        return min(120.0, max(3.0, lv * 3.8))
    btype = (props.get('building') or '').lower()
    amenity = (props.get('amenity') or '').lower()
    if btype in ('university', 'hospital', 'commercial', 'industrial', 'sports_hall', 'theatre', 'parking') or amenity == 'parking':
        return 12.0
    if btype in ('dormitory', 'apartments'):
        return 14.0
    if btype in ('residential', 'house', 'kindergarten'):
        return 7.0
    if btype in ('retail', 'service', 'train_station', 'bridge'):
        return 6.0
    if btype in ('roof', 'shelter', 'shed', 'garage') or amenity == 'shelter':
        return 4.0
    return 9.0


def building_levels(props, height):
    """Extract integer floor count >= 1 from building:levels or building height."""
    lv = parse_first_float(props.get('building:levels'), positive_only=True)
    if lv is not None:
        return max(1, int(round(lv)))
    return max(1, int(round(height / 3.8)))


def building_category(props):
    """Classify building into rendering style category from OSM tags."""
    btype = (props.get('building') or '').lower()
    amenity = (props.get('amenity') or '').lower()
    if props.get('historic') or (props.get('building:material') or '').lower() == 'brick':
        return 'historic'
    if btype == 'parking' or amenity == 'parking':
        return 'parking'
    if btype in ('dormitory', 'apartments', 'residential', 'house'):
        return 'residential'
    if btype in ('university', 'hospital', 'commercial', 'retail', 'theatre', 'sports_hall', 'train_station'):
        return 'modern'
    return 'default'


def iter_polygons(geom, min_area=1.0):
    """Yield Polygon parts of a shapely geometry whose area >= min_area."""
    import shapely
    for part in shapely.get_parts(geom):
        if isinstance(part, shapely.Polygon):
            if part.area >= min_area:
                yield part
        elif not part.is_empty:
            yield from iter_polygons(part, min_area)


def extrude_outline(geom_tm, height):
    """Extrude a 3TM outline geometry from z=0 to z=height as outward CCW triangles."""
    import numpy as np
    import shapely
    from shapely.geometry.polygon import orient
    tris = []
    for raw_poly in iter_polygons(geom_tm, min_area=1.0):
        simp = raw_poly.simplify(0.05, preserve_topology=True).buffer(0)
        for poly in iter_polygons(simp, min_area=1.0):
            poly = orient(poly, sign=1.0)
            cdt = shapely.constrained_delaunay_triangles(poly)
            for piece in shapely.get_parts(cdt):
                if not isinstance(piece, shapely.Polygon) or piece.area < MIN_TRI_AREA:
                    continue
                if not poly.covers(piece.representative_point()):
                    continue
                xy = np.asarray(piece.exterior.coords[:3], dtype=np.float64)
                area2 = (xy[1, 0] - xy[0, 0]) * (xy[2, 1] - xy[0, 1]) - (xy[1, 1] - xy[0, 1]) * (xy[2, 0] - xy[0, 0])
                if abs(area2) < 2.0 * MIN_TRI_AREA:
                    continue
                if area2 < 0:
                    xy = xy[::-1]
                tris.append((
                    xy[0, 0], xy[0, 1], height,
                    xy[1, 0], xy[1, 1], height,
                    xy[2, 0], xy[2, 1], height,
                ))
            for ring in (poly.exterior, *poly.interiors):
                if ring.is_empty:
                    continue
                coords = np.asarray(ring.coords, dtype=np.float64)
                if len(coords) < 4:
                    continue
                for k in range(len(coords) - 1):
                    x0, y0 = coords[k, 0], coords[k, 1]
                    x1, y1 = coords[k + 1, 0], coords[k + 1, 1]
                    if math.hypot(x1 - x0, y1 - y0) < 0.02:
                        continue
                    tris.append((x0, y0, 0.0, x1, y1, 0.0, x1, y1, height))
                    tris.append((x0, y0, 0.0, x1, y1, height, x0, y0, height))
    if not tris:
        return np.empty((0, 9), dtype=np.float64)
    return np.array(tris, dtype=np.float64)


def _fibonacci_hemisphere(n=AO_RAYS):
    """Return n deterministic cosine-weighted hemisphere unit vectors in tangent space (+Z up)."""
    import numpy as np
    ga = math.pi * (3.0 - math.sqrt(5.0))
    k = np.arange(n, dtype=np.float64)
    u = (k + 0.5) / n
    r = np.sqrt(u)
    z = np.sqrt(1.0 - u)
    phi = k * ga
    return np.stack([r * np.cos(phi), r * np.sin(phi), z], axis=1).astype(np.float32)


def crease_smoothed_normals(local, crease_deg=AO_CREASE_DEG):
    """Compute area-weighted vertex normals smoothed across edges within crease_deg."""
    import numpy as np
    pts = local.astype(np.float64)
    raw_cross = np.cross(pts[:, 1] - pts[:, 0], pts[:, 2] - pts[:, 0])
    norms = np.linalg.norm(raw_cross, axis=1, keepdims=True)
    face_n = raw_cross / np.maximum(norms, 1e-12)
    pos_cm = np.round(pts.reshape(-1, 3) * 100.0).astype(np.int32)
    _, inv, counts = np.unique(pos_cm, axis=0, return_inverse=True, return_counts=True)
    order = np.argsort(inv, kind='mergesort')
    u_id = inv[order]
    tri_idx = order // 3
    fn = face_n[tri_idx]
    rc = raw_cross[tri_idx]
    accum = rc.copy()
    max_deg = int(counts.max())
    if max_deg > 1:
        cos_thresh = math.cos(math.radians(crease_deg))
        starts = np.flatnonzero(np.r_[True, u_id[1:] != u_id[:-1]])
        grp_counts = np.repeat(counts, counts)
        pos_in_grp = np.arange(len(order)) - np.repeat(starts, counts)
        for d in range(1, max_deg):
            idx = np.flatnonzero(pos_in_grp + d < grp_counts)
            if len(idx) == 0:
                break
            j = idx + d
            match = np.einsum('ij,ij->i', fn[idx], fn[j]) >= cos_thresh
            if np.any(match):
                im, jm = idx[match], j[match]
                accum[im] += rc[jm]
                accum[jm] += rc[im]
    smooth = np.empty_like(accum)
    smooth[order] = accum
    snorm = np.linalg.norm(smooth, axis=1, keepdims=True)
    return (smooth / np.maximum(snorm, 1e-12)).astype(np.float32)


def _build_ray_dirs(normals, hemi_dirs):
    """Rotate tangent-space hemisphere directions (R, 3) onto each vertex normal (V, 3)."""
    import numpy as np
    up = np.where(np.abs(normals[:, 2:3]) < 0.99, np.array([[0.0, 0.0, 1.0]], dtype=np.float32),
                  np.array([[1.0, 0.0, 0.0]], dtype=np.float32))
    t = np.cross(up, normals)
    t /= np.maximum(np.linalg.norm(t, axis=1, keepdims=True), 1e-12)
    b = np.cross(normals, t)
    return (t[:, None, :] * hemi_dirs[None, :, 0:1]
            + b[:, None, :] * hemi_dirs[None, :, 1:2]
            + normals[:, None, :] * hemi_dirs[None, :, 2:3])


def _group_triangles_spatial(tris, group_size=32):
    """Sort triangles spatially and pack into groups of group_size with tight AABBs."""
    import numpy as np
    m = len(tris)
    centers = tris.mean(axis=1)
    gx = np.floor(centers[:, 0] / 8.0).astype(np.int64)
    gy = np.floor(centers[:, 1] / 8.0).astype(np.int64)
    gz = np.floor(centers[:, 2] / 8.0).astype(np.int64)
    # Interleave/lexicographic spatial key so nearby triangles stay in the same group
    order = np.lexsort((centers[:, 2], centers[:, 1], centers[:, 0], gz, gy, gx))
    tris_s = tris[order]
    n_groups = (m + group_size - 1) // group_size
    padded_m = n_groups * group_size
    tri_pad = np.zeros((padded_m, 3, 3), dtype=np.float32)
    tri_pad[:m] = tris_s
    valid = np.zeros(padded_m, dtype=bool)
    valid[:m] = True
    # Compute tight group AABBs ignoring padded dummy triangles
    tri_min = np.where(valid[:, None], tri_pad.min(axis=1), np.inf).reshape(n_groups, group_size, 3)
    tri_max = np.where(valid[:, None], tri_pad.max(axis=1), -np.inf).reshape(n_groups, group_size, 3)
    g_min = tri_min.min(axis=1).astype(np.float32)
    g_max = tri_max.max(axis=1).astype(np.float32)
    v0 = tri_pad[:, 0]
    e1 = tri_pad[:, 1] - v0
    e2 = tri_pad[:, 2] - v0
    return v0, e1, e2, g_min, g_max


def bake_ao(buildings, max_dist=AO_MAX_DIST):
    """Bake deterministic 16-ray cosine-weighted ambient occlusion into each building."""
    import numpy as np
    hemi_dirs = _fibonacci_hemisphere(AO_RAYS)
    bboxes = np.array([[b['local'][:, :, 0].min(), b['local'][:, :, 1].min(),
                        b['local'][:, :, 0].max(), b['local'][:, :, 1].max()]
                       for b in buildings], dtype=np.float32)
    all_tris = [b['local'].astype(np.float32) for b in buildings]
    total_verts = 0
    unique_verts = 0
    all_ao_vals = []
    group_size = 32
    ray_chunk = 4096
    pair_chunk = 2_000_000

    for bi, b in enumerate(buildings):
        local = all_tris[bi]
        n_tris = len(local)
        total_verts += n_tris * 3
        smooth_n = crease_smoothed_normals(local)
        pts_flat = local.reshape(-1, 3)
        pos_cm = np.round(pts_flat * 100.0).astype(np.int32)
        norm_q = np.round(smooth_n * 20.0).astype(np.int32)
        keys = np.hstack([pos_cm, norm_q])
        _, first_idx, inv = np.unique(keys, axis=0, return_index=True, return_inverse=True)
        unique_verts += len(first_idx)

        pos_u = pts_flat[first_idx]
        norm_u = smooth_n[first_idx]
        orig_u = pos_u + AO_OFFSET * norm_u
        dirs_u = _build_ray_dirs(norm_u, hemi_dirs)
        r_orig = np.repeat(orig_u, AO_RAYS, axis=0)
        r_dir = dirs_u.reshape(-1, 3)
        n_rays = len(r_orig)

        # Analytical ground plane z = 0
        down = r_dir[:, 2] < -1e-4
        t_g = np.full(n_rays, max_dist, dtype=np.float32)
        with np.errstate(divide='ignore', invalid='ignore'):
            tg_cand = -r_orig[down, 2] / r_dir[down, 2]
        tg_cand = np.where((tg_cand >= 0.0) & (tg_cand < max_dist), tg_cand, max_dist)
        t_g[down] = tg_cand
        t_hit = t_g.copy()

        # Select nearby occluder buildings within max_dist in XY
        bx0, by0, bx1, by1 = bboxes[bi]
        near = np.flatnonzero((bboxes[:, 2] >= bx0 - max_dist) & (bboxes[:, 0] <= bx1 + max_dist) &
                              (bboxes[:, 3] >= by0 - max_dist) & (bboxes[:, 1] <= by1 + max_dist))
        occ_tris = np.concatenate([all_tris[nj] for nj in near], axis=0)
        v0, e1, e2, g_min, g_max = _group_triangles_spatial(occ_tris, group_size=group_size)
        g_offsets = np.arange(group_size, dtype=np.int32)

        for r0 in range(0, n_rays, ray_chunk):
            r1 = min(r0 + ray_chunk, n_rays)
            ro = r_orig[r0:r1]
            rd = r_dir[r0:r1]
            rmax = t_hit[r0:r1]
            active = rmax > AO_T_MIN
            if not np.any(active):
                continue
            inv_d = 1.0 / np.where(np.abs(rd) > 1e-8, rd, np.where(rd >= 0.0, 1e-8, -1e-8))
            t0 = (g_min[None, :, :] - ro[:, None, :]) * inv_d[:, None, :]
            t1 = (g_max[None, :, :] - ro[:, None, :]) * inv_d[:, None, :]
            tmin = np.maximum(AO_T_MIN, np.minimum(t0, t1).max(axis=2))
            tmax = np.minimum(rmax[:, None], np.maximum(t0, t1).min(axis=2))
            hit_r, hit_g = np.nonzero((tmin <= tmax) & active[:, None])
            if len(hit_r) == 0:
                continue

            max_groups_per_step = max(1, pair_chunk // group_size)
            for s0 in range(0, len(hit_r), max_groups_per_step):
                s1 = min(s0 + max_groups_per_step, len(hit_r))
                rg = np.repeat(hit_r[s0:s1], group_size)
                tg = (hit_g[s0:s1, None] * group_size + g_offsets[None, :]).ravel()
                pvec = np.cross(rd[rg], e2[tg])
                det = (e1[tg] * pvec).sum(axis=1)
                ok = np.abs(det) > 1e-7
                if not np.any(ok):
                    continue
                rg, tg, pvec, det = rg[ok], tg[ok], pvec[ok], det[ok]
                inv_det = 1.0 / det
                tvec = ro[rg] - v0[tg]
                u = (tvec * pvec).sum(axis=1) * inv_det
                ok = (u >= -1e-5) & (u <= 1.0 + 1e-5)
                if not np.any(ok):
                    continue
                rg, tg, tvec, inv_det, u = rg[ok], tg[ok], tvec[ok], inv_det[ok], u[ok]
                qvec = np.cross(tvec, e1[tg])
                v = (rd[rg] * qvec).sum(axis=1) * inv_det
                ok = (v >= -1e-5) & (u + v <= 1.0 + 1e-5)
                if not np.any(ok):
                    continue
                rg, tg, qvec, inv_det = rg[ok], tg[ok], qvec[ok], inv_det[ok]
                t = (e2[tg] * qvec).sum(axis=1) * inv_det
                ok = (t >= AO_T_MIN) & (t < rmax[rg])
                if np.any(ok):
                    np.minimum.at(t_hit[r0:r1], rg[ok], t[ok])

        t_mat = t_hit.reshape(len(first_idx), AO_RAYS)
        occ = np.where(t_mat < max_dist, (1.0 - t_mat / max_dist) ** 1.5, 0.0)
        ao_u = np.clip(1.0 - occ.mean(axis=1), 0.0, 1.0)
        ao_u_u8 = np.round(ao_u * 255.0).astype(np.uint8)
        ao_corners = ao_u_u8[inv]
        assert len(ao_corners) == n_tris * 3, f'AO byte count mismatch for {b["id"]}'
        b['ao'] = base64.b64encode(ao_corners.tobytes()).decode('ascii')
        b['ao_mean'] = float(ao_corners.mean())
        all_ao_vals.append(ao_corners)

    return total_verts, unique_verts, np.concatenate(all_ao_vals) if all_ao_vals else np.empty(0, dtype=np.uint8)


def main():
    ensure_gdal()
    import numpy as np
    import shapely
    from shapely.geometry import LineString, shape
    from osgeo import ogr, osr
    ogr.UseExceptions()
    osr.UseExceptions()

    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--gdb', type=Path, default=DEFAULT_GDB)
    parser.add_argument('--report', action='store_true', help='print per-building diagnostics')
    args = parser.parse_args()
    t_start = time.perf_counter()

    ds = ogr.Open(str(args.gdb))
    if ds is None:
        raise SystemExit(f'Cannot open {args.gdb}')
    layer = ds.GetLayerByName(LAYER)
    tm = layer.GetSpatialRef().Clone()
    tm.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    wgs = osr.SpatialReference()
    wgs.ImportFromEPSG(4326)
    wgs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    to_tm = osr.CoordinateTransformation(wgs, tm)
    to_wgs = osr.CoordinateTransformation(tm, wgs)

    # --- Campus outlines in 3TM ---------------------------------------------------
    outlines = campus_outlines()
    shapes = [_to_tm_geom(shape(f['geometry']), to_tm).buffer(0) for f in outlines]
    lon0, lat0, lon1, lat1 = shapely.union_all([shape(f['geometry']) for f in outlines]).bounds
    corners = to_tm.TransformPoints([(lon0 - MARGIN_DEG, lat0 - MARGIN_DEG), (lon0 - MARGIN_DEG, lat1 + MARGIN_DEG),
                                     (lon1 + MARGIN_DEG, lat0 - MARGIN_DEG), (lon1 + MARGIN_DEG, lat1 + MARGIN_DEG)])
    xs, ys = [c[0] for c in corners], [c[1] for c in corners]
    layer.SetSpatialFilterRect(min(xs), min(ys), max(xs), max(ys))

    pedway_features = campus_pedway_features(shapes, to_tm)
    pedway_lines_tm = [_to_tm_geom(LineString(f['geometry']['coordinates']), to_tm) for f in pedway_features]
    pedway_union_tm = shapely.union_all(pedway_lines_tm) if pedway_lines_tm else shapely.GeometryCollection()

    # An outline lying inside another one is a building part or an OSM duplicate
    # (HUB Mall = HUB, Myer Horowitz Theatre inside SUB); its mesh belongs to
    # the enclosing outline. Identical duplicates keep the first @id.
    def inside(i, j):
        if i == j or shapes[i].area > shapes[j].area * 1.01:
            return False
        if abs(shapes[i].area - shapes[j].area) <= shapes[j].area * 0.01 and outlines[i]['properties']['@id'] < outlines[j]['properties']['@id']:
            return False
        return shapes[i].intersection(shapes[j]).area >= 0.9 * shapes[i].area
    nested = {i for i in range(len(shapes)) if any(inside(i, j) for j in range(len(shapes)))}
    targets = [i for i in range(len(shapes)) if i not in nested]
    tree = shapely.STRtree([shapes[i] for i in targets])

    # --- Read meshes and match them to outlines ------------------------------------
    # A mesh goes to the outline it overlaps most. The city sometimes models a
    # whole complex (CAB + CCIS + Chemistry + Biological Sciences) as one mesh, so
    # it is split between every outline it covers by at least MIN_SHARE.
    groups = {}  # outline index -> list of (n, 9) triangle arrays in 3TM
    footprints = {}
    dropped = []
    base_offsets = []
    split = []
    total = 0
    for feature in layer:
        total += 1
        tris = []
        wkb_triangles(feature.GetGeometryRef().ExportToIsoWkb(), 0, tris)
        if not tris:
            continue
        tri = np.array(tris, dtype=np.float64)
        a, b, c = tri[:, 0:2], tri[:, 3:5], tri[:, 6:8]
        area2d = 0.5 * np.abs((b[:, 0] - a[:, 0]) * (c[:, 1] - a[:, 1]) - (b[:, 1] - a[:, 1]) * (c[:, 0] - a[:, 0]))
        flat = tri[area2d > 0.01]
        footprint = shapely.union_all(shapely.polygons(flat[:, [0, 1, 3, 4, 6, 7]].reshape(-1, 3, 2))).buffer(0)
        overlaps = {targets[k]: footprint.intersection(shapes[targets[k]]).area for k in tree.query(footprint)}
        overlaps = {i: v for i, v in overlaps.items() if v > 0}
        best = max(overlaps, key=overlaps.get, default=None)
        if best is None or max(overlaps[best] / footprint.area, overlaps[best] / shapes[best].area) < MIN_SHARE:
            dropped.append((feature.GetField('PRESEG_FID'), feature.GetField('ROOFFORM'), round(footprint.area)))
            continue
        base = feature.GetField('BASEELEV')
        zmin = tri[:, 2::3].min()
        if base is not None:
            base_offsets.append(zmin - base)
        pts_vol = tri.reshape(-1, 3, 3)
        p_vol = pts_vol - pts_vol.mean(axis=(0, 1))
        vol = np.sum(np.einsum('ij,ij->i', p_vol[:, 0], np.cross(p_vol[:, 1], p_vol[:, 2]))) / 6.0
        invert = vol < 0
        owners = [best] + [i for i, v in overlaps.items() if i != best and v >= MIN_SHARE * shapes[i].area]
        if len(owners) == 1:
            pieces = {best: tri}
        else:
            pieces = dict(zip(owners, split_mesh(tri, [shapes[i] for i in owners])))
            pieces = {i: piece for i, piece in pieces.items() if len(piece)}
            split.append((feature.GetField('PRESEG_FID'), [outlines[i]['properties'].get('name') or outlines[i]['properties']['@id'] for i in pieces]))
        for i, piece in pieces.items():
            if invert:
                piece = piece.reshape(-1, 3, 3)[:, [0, 2, 1], :].reshape(-1, 9)
            groups.setdefault(i, []).append(piece)
            footprints.setdefault(i, []).append(footprint.intersection(shapes[i]) if len(pieces) > 1 else footprint)

    # Suppress ground-touching building=bridge outlines that overlap extracted
    # floating pedways (after split_mesh has separated shared GDB complexes).
    suppressed_bridges = set()
    if not pedway_union_tm.is_empty:
        for i in targets:
            if (outlines[i]['properties'].get('building') or '').lower() == 'bridge':
                if shapes[i].distance(pedway_union_tm) <= 2.0:
                    suppressed_bridges.add(i)
    for i in suppressed_bridges:
        groups.pop(i, None)
        footprints.pop(i, None)

    # --- Convert to the local frame -------------------------------------------------
    def merc(lonlat):
        lam = np.radians(lonlat[:, 0])
        phi = np.radians(lonlat[:, 1])
        return np.stack([R * lam, R * np.log(np.tan(math.pi / 4 + phi / 2))], axis=1)

    buildings = []
    for i, parts in groups.items():
        tri = np.concatenate(parts)
        pts = tri.reshape(-1, 3)
        lonlat = np.array(to_wgs.TransformPoints(pts[:, :2].tolist()))[:, :2]
        center = shapely.union_all(footprints[i]).centroid
        clon, clat = to_wgs.TransformPoint(center.x, center.y)[:2]
        props = outlines[i]['properties']
        buildings.append(dict(id=props['@id'], name=props.get('name') or None, center=[round(clon, 6), round(clat, 6)],
                              lonlat=lonlat, z=pts[:, 2] - pts[:, 2].min(), meshes=len(parts),
                              fallback=False, outline_idx=i,
                              is_bridge=(props.get('building') or '').lower() == 'bridge', props=props))

    matched = set(groups)
    unmatched_indices = [i for i in targets if i not in matched and i not in suppressed_bridges]
    skipped_unmatched = []
    for i in unmatched_indices:
        props = outlines[i]['properties']
        fb_h = fallback_height(props)
        tri = extrude_outline(shapes[i], fb_h)
        if not len(tri):
            skipped_unmatched.append(props)
            continue
        pts = tri.reshape(-1, 3)
        lonlat = np.array(to_wgs.TransformPoints(pts[:, :2].tolist()))[:, :2]
        center = shapes[i].centroid
        clon, clat = to_wgs.TransformPoint(center.x, center.y)[:2]
        buildings.append(dict(id=props['@id'], name=props.get('name') or None, center=[round(clon, 6), round(clat, 6)],
                              lonlat=lonlat, z=pts[:, 2] - pts[:, 2].min(), meshes=0,
                              fallback=True, outline_idx=i,
                              is_bridge=(props.get('building') or '').lower() == 'bridge', props=props))

    allpts = np.concatenate([b['lonlat'] for b in buildings])
    origin = [round(float(v), 6) for v in (allpts.min(axis=0) + allpts.max(axis=0)) / 2]
    o_merc = merc(np.array([origin]))[0]
    scale = math.cos(math.radians(origin[1]))

    pedway_lines_local = [_tm_to_local_geom(line, to_wgs, merc, o_merc, scale) for line in pedway_lines_tm]
    needed_outlines = {b['outline_idx'] for b in buildings} | {
        i for i, f in enumerate(outlines) if (f['properties'].get('building') or '').lower() != 'bridge'
    }
    outlines_local = {
        i: _tm_to_local_geom(shapes[i], to_wgs, merc, o_merc, scale).buffer(0)
        for i in needed_outlines
    }
    nb_outlines_list = [
        outlines_local[i] for i, f in enumerate(outlines)
        if (f['properties'].get('building') or '').lower() != 'bridge'
    ]
    all_nb_outlines_local = shapely.union_all(nb_outlines_list).buffer(0) if nb_outlines_list else shapely.Polygon()
    if pedway_lines_local:
        outdoor_spans = [line.difference(all_nb_outlines_local) for line in pedway_lines_local]
        outdoor_pedways_local = shapely.union_all(outdoor_spans).buffer(4.5)
    else:
        outdoor_pedways_local = shapely.GeometryCollection()

    triangles = 0
    roof_flips = 0
    stripped_components = 0
    stripped_buildings = []
    cameron_added_tris = 0
    valid_buildings = []
    for b in buildings:
        props = b.pop('props')
        outline_idx = b.pop('outline_idx')
        outline_local = outlines_local[outline_idx]
        xy = (merc(b.pop('lonlat')) - o_merc) * scale
        local = np.round(np.column_stack([xy, b.pop('z')]), 2).reshape(-1, 3, 3)
        cross = np.cross(local[:, 1] - local[:, 0], local[:, 2] - local[:, 0])
        norm = np.linalg.norm(cross, axis=1)
        keep = 0.5 * norm >= MIN_TRI_AREA
        local, cross, norm = local[keep], cross[keep], norm[keep]
        if not len(local):
            continue
        if not b['fallback']:
            local, n_stripped = strip_protruding_pedway_components(local, outline_local, outdoor_pedways_local)
            if n_stripped:
                stripped_components += n_stripped
                stripped_buildings.append(f"{b['name'] or '(unnamed)'} [{b['id']}] x{n_stripped}")
                cross = np.cross(local[:, 1] - local[:, 0], local[:, 2] - local[:, 0])
                norm = np.linalg.norm(cross, axis=1)
        h_local = float(local[:, :, 2].max())
        if not b['fallback']:
            roof = (np.abs(cross[:, 2]) > 0.65 * norm) & (local[:, :, 2].mean(axis=1) > 0.5 * h_local)
            if roof.any() and cross[roof, 2].sum() < 0:
                local = local[:, [0, 2, 1], :]
                roof_flips += 1
        if b['id'] == 'way/51060519' and not b['fallback']:
            mesh_fp = _mesh_footprint_2d(local, fallback_hull=False)
            missing = outline_local.difference(mesh_fp)
            wing_parts = []
            for part in iter_polygons(missing, min_area=40.0):
                wing = part.buffer(0.5).intersection(outline_local).buffer(0)
                w_tris = extrude_outline(wing, 9.5)
                if len(w_tris):
                    wing_parts.append(np.round(w_tris, 2).reshape(-1, 3, 3))
            if wing_parts:
                wing_arr = np.concatenate(wing_parts, axis=0)
                w_cross = np.cross(wing_arr[:, 1] - wing_arr[:, 0], wing_arr[:, 2] - wing_arr[:, 0])
                wing_arr = wing_arr[0.5 * np.linalg.norm(w_cross, axis=1) >= MIN_TRI_AREA]
                if len(wing_arr):
                    local = np.concatenate([local, wing_arr], axis=0)
                    h_local = float(local[:, :, 2].max())
                    cameron_added_tris = len(wing_arr)
        b['local'] = local
        b['height'] = round(h_local, 2)
        b['levels'] = building_levels(props, b['height'])
        b['category'] = building_category(props)
        b['positions'] = base64.b64encode(local.astype('<f4').tobytes()).decode('ascii')
        b['triangles'] = len(local)
        triangles += len(local)
        valid_buildings.append(b)
    buildings = valid_buildings
    buildings.sort(key=lambda b: b['id'])

    t_ao0 = time.perf_counter()
    total_verts, unique_verts, ao_all = bake_ao(buildings)
    t_ao = time.perf_counter() - t_ao0

    pedways = extract_pedways(pedway_features, pedway_lines_local, buildings)
    for b in buildings:
        b.pop('local')
        b.pop('is_bridge', None)

    OUT.parent.mkdir(parents=True, exist_ok=True)
    keys = ('id', 'name', 'center', 'height', 'levels', 'category', 'positions', 'ao')
    pedway_keys = ('id', 'name', 'points', 'width', 'zBottom', 'zTop')
    data = dict(
        version=2,
        source=SOURCE,
        origin=origin,
        buildings=[{k: b[k] for k in keys} for b in buildings],
        pedways=[{k: p[k] for k in pedway_keys} for p in pedways],
    )
    OUT.write_text(json.dumps(data, separators=(',', ':'), ensure_ascii=False), encoding='utf-8')

    # --- Report ----------------------------------------------------------------------
    gdb_count = sum(1 for b in buildings if not b['fallback'])
    fb_count = sum(1 for b in buildings if b['fallback'])
    total_pedway_len = sum(p['length'] for p in pedways)
    elapsed = time.perf_counter() - t_start
    print(f'Read {total} meshes in the campus box; kept {total - len(dropped)} in {gdb_count} GDB buildings, '
          f'extruded {fb_count} fallback buildings ({len(buildings)} total), dropped {len(dropped)} meshes.')
    print(f'Stripped {stripped_components} protruding GDB pedway component(s)'
          + (f': {"; ".join(stripped_buildings)}.' if stripped_buildings else '.'))
    if cameron_added_tris:
        print(f'Extruded Cameron Library [way/51060519] missing west pavilion (+{cameron_added_tris} tris).')
    print(f'Suppressed {len(suppressed_bridges)} building=bridge polygon(s) in favor of floating 3D pedways.')
    print(f'Extracted {len(pedways)} elevated pedways (total length {total_pedway_len:.1f} m).')
    print(f'Wrote {triangles} triangles, {OUT.stat().st_size / 1e6:.2f} MB to {OUT.relative_to(ROOT)} in {elapsed:.2f}s.')
    if roof_flips:
        print(f'Roof safeguard flipped winding on {roof_flips} GDB building(s).')
    if len(ao_all):
        print(f'AO bake: {t_ao:.2f}s ({unique_verts} unique / {total_verts} corner verts, '
              f'min={int(ao_all.min())}, p10={int(np.percentile(ao_all, 10))}, '
              f'median={int(np.median(ao_all))}, mean={ao_all.mean():.1f}, max={int(ao_all.max())}).')
    if base_offsets:
        off = np.array(base_offsets)
        print(f'min Z - BASEELEV: median {np.median(off):.2f} m, range {off.min():.2f}..{off.max():.2f} m, '
              f'{np.mean(np.abs(off) < 0.05) * 100:.0f}% within 5 cm')
    print(f'{len(nested)} outlines inside another outline (merged into it): '
          + '; '.join(outlines[i]['properties'].get('name') or outlines[i]['properties']['@id'] for i in sorted(nested)))
    print(f'{fb_count} unmatched outlines extruded as fallbacks: '
          + '; '.join(f"{outlines[i]['properties'].get('name') or '(unnamed)'} "
                      f"[{outlines[i]['properties']['@id']}, {outlines[i]['properties'].get('building')}]"
                      for i in unmatched_indices))
    if skipped_unmatched:
        print(f'{len(skipped_unmatched)} degenerate unmatched outlines skipped: '
              + '; '.join(f"{p.get('name') or '(unnamed)'} [{p['@id']}]" for p in skipped_unmatched))
    if args.report:
        for b in sorted(buildings, key=lambda b: -b['height']):
            tag = ' [fallback]' if b['fallback'] else ''
            print(f"  {b['height']:6.2f} m  {b['levels']:2d}F  {b['category']:<11} {b['meshes']:3d} meshes "
                  f"{b['triangles']:5d} tris  ao={b['ao_mean']:5.1f}  {b['id']:<18} {b['name']}{tag}")
        print(f'Pedways ({len(pedways)}, total {total_pedway_len:.1f} m):')
        for p in pedways:
            print(f"  {p['length']:6.1f} m  w={p['width']:4.2f} m  z={p['zBottom']:4.2f}..{p['zTop']:5.2f} m  "
                  f"{p['id']:<18} {p['name']}")
        print('Meshes split between outlines (PRESEG_FID, outlines):', split)


if __name__ == '__main__':
    main()
