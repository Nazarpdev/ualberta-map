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
  {version: 1, source, origin: [lon, lat],
   buildings: [{id: outline @id, name, center: [lon, lat], height, positions}]}
positions is a base64 little-endian Float32Array of a flat, non-indexed
triangle list (x, y, z per vertex, 9 floats per triangle) in metres:
x east and y north of origin, as Web-Mercator metre deltas scaled by
cos(origin latitude) so they line up with MapLibre's mercator basemap, and z
up from the building's ground (its lowest vertex). height is the max z.
"""
import argparse
import base64
import glob
import json
import math
import os
import sys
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


def campus_outlines():
    """Building outlines after applying routing overrides, like map.ts."""
    data = json.loads((WWW / 'map.geojson').read_text(encoding='utf-8'))
    corrections = json.loads((WWW / 'routing-overrides.geojson').read_text(encoding='utf-8'))
    replaced = {f['properties'].get('@id') for f in corrections['features']} - {None}
    features = [f for f in data['features'] if f['properties'].get('@id') not in replaced] + corrections['features']
    return [f for f in features
            if (f.get('geometry') or {}).get('type') in ('Polygon', 'MultiPolygon') and f['properties'].get('building')]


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


def main():
    ensure_gdal()
    import numpy as np
    import shapely
    from shapely.geometry import shape
    from shapely.ops import transform as shp_transform
    from osgeo import ogr, osr
    ogr.UseExceptions()
    osr.UseExceptions()

    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--gdb', type=Path, default=DEFAULT_GDB)
    parser.add_argument('--report', action='store_true', help='print per-building diagnostics')
    args = parser.parse_args()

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
    shapes = []
    for f in outlines:
        geom = shape(f['geometry'])
        shapes.append(shp_transform(lambda x, y, z=None: tuple(zip(*to_tm.TransformPoints(list(zip(x, y)))))[:2], geom).buffer(0))
    lon0, lat0, lon1, lat1 = shapely.union_all([shape(f['geometry']) for f in outlines]).bounds
    corners = to_tm.TransformPoints([(lon0 - MARGIN_DEG, lat0 - MARGIN_DEG), (lon0 - MARGIN_DEG, lat1 + MARGIN_DEG),
                                     (lon1 + MARGIN_DEG, lat0 - MARGIN_DEG), (lon1 + MARGIN_DEG, lat1 + MARGIN_DEG)])
    xs, ys = [c[0] for c in corners], [c[1] for c in corners]
    layer.SetSpatialFilterRect(min(xs), min(ys), max(xs), max(ys))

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
        owners = [best] + [i for i, v in overlaps.items() if i != best and v >= MIN_SHARE * shapes[i].area]
        if len(owners) == 1:
            pieces = {best: tri}
        else:
            pieces = dict(zip(owners, split_mesh(tri, [shapes[i] for i in owners])))
            pieces = {i: piece for i, piece in pieces.items() if len(piece)}
            split.append((feature.GetField('PRESEG_FID'), [outlines[i]['properties'].get('name') or outlines[i]['properties']['@id'] for i in pieces]))
        for i, piece in pieces.items():
            groups.setdefault(i, []).append(piece)
            footprints.setdefault(i, []).append(footprint.intersection(shapes[i]) if len(pieces) > 1 else footprint)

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
                              lonlat=lonlat, z=pts[:, 2] - pts[:, 2].min(), meshes=len(parts)))
    allpts = np.concatenate([b['lonlat'] for b in buildings])
    origin = [round(float(v), 6) for v in (allpts.min(axis=0) + allpts.max(axis=0)) / 2]
    o_merc = merc(np.array([origin]))[0]
    scale = math.cos(math.radians(origin[1]))

    triangles = 0
    for b in buildings:
        xy = (merc(b.pop('lonlat')) - o_merc) * scale
        local = np.round(np.column_stack([xy, b.pop('z')]), 2).reshape(-1, 3, 3)
        cross = np.cross(local[:, 1] - local[:, 0], local[:, 2] - local[:, 0])
        local = local[0.5 * np.linalg.norm(cross, axis=1) >= MIN_TRI_AREA]
        b['height'] = round(float(local[:, :, 2].max()), 2)
        b['positions'] = base64.b64encode(local.astype('<f4').tobytes()).decode('ascii')
        b['triangles'] = len(local)
        triangles += len(local)
    buildings.sort(key=lambda b: b['id'])

    OUT.parent.mkdir(parents=True, exist_ok=True)
    keys = ('id', 'name', 'center', 'height', 'positions')
    data = dict(version=1, source=SOURCE, origin=origin, buildings=[{k: b[k] for k in keys} for b in buildings])
    OUT.write_text(json.dumps(data, separators=(',', ':'), ensure_ascii=False), encoding='utf-8')

    # --- Report ----------------------------------------------------------------------
    matched = set(groups)
    unmatched = [outlines[i]['properties'] for i in targets if i not in matched]
    print(f'Read {total} meshes in the campus box; kept {total - len(dropped)} in {len(buildings)} buildings, dropped {len(dropped)}.')
    print(f'Wrote {triangles} triangles, {OUT.stat().st_size / 1e6:.2f} MB to {OUT.relative_to(ROOT)}')
    if base_offsets:
        off = np.array(base_offsets)
        print(f'min Z - BASEELEV: median {np.median(off):.2f} m, range {off.min():.2f}..{off.max():.2f} m, '
              f'{np.mean(np.abs(off) < 0.05) * 100:.0f}% within 5 cm')
    print(f'{len(nested)} outlines inside another outline (merged into it): '
          + '; '.join(outlines[i]['properties'].get('name') or outlines[i]['properties']['@id'] for i in sorted(nested)))
    print(f'{len(unmatched)} outlines without a mesh: '
          + '; '.join(f"{p.get('name') or '(unnamed)'} [{p['@id']}, {p.get('building')}]" for p in unmatched))
    if args.report:
        for b in sorted(buildings, key=lambda b: -b['height']):
            print(f"  {b['height']:6.2f} m  {b['meshes']:3d} meshes {b['triangles']:5d} tris  {b['id']:<18} {b['name']}")
        print('Meshes split between outlines (PRESEG_FID, outlines):', split)


if __name__ == '__main__':
    main()
