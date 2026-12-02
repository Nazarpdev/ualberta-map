"""Build the 3D campus and river-valley tree dataset for the MapLibre 3D view.

Usage: python3 tools/build-trees.py [--report]

Sources merged inside the North Campus + river valley rim bounding box
(lat: 53.516..53.532, lon: -113.536..-113.514):
  1. City of Edmonton Open Data "Trees" Socrata API (eecg-fc54), paginated.
  2. OpenStreetMap individual trees (natural=tree), tree rows (natural=tree_row,
     interpolated every ~8 m), and river-valley woodland polygons (natural=wood,
     landuse=forest) populated with deterministic jittered woodland trees in
     authentic North Saskatchewan River Valley species proportions.

Filtering:
  - Any tree falling inside a campus building footprint (map.geojson +
    routing-overrides.geojson) is removed so no tree pokes through a roof.
  - OSM individual/row trees within 4 m of a City of Edmonton tree are
    deduplicated in favour of the City inventory record.
  - Woodland scatter avoids buildings, roads, paths, water polygons, and
    existing mapped trees, and is capped cleanly around ~1,000 trees.

Output MapApp/wwwroot/3d/campus-trees.json (compact JSON):
  {version: 1, sources: ["edmonton","osm","woodland"], origin: [lon, lat],
   archetypes: [...], palette: [...], species: [...],
   trees: [[lon, lat, archetypeIdx, height, radius, colorIdx, speciesIdx, sourceIdx, flags], ...]}
"""
import argparse
import hashlib
import json
import math
import re
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WWW = ROOT / 'MapApp/wwwroot'
BUILDINGS_JSON = WWW / '3d/campus-buildings.json'
OUT = WWW / '3d/campus-trees.json'

# Bounding box: North Campus + Windsor Park / Garneau edge + Saskatchewan Dr / Emily Murphy Park valley slope
LAT_MIN, LAT_MAX = 53.516, 53.532
LON_MIN, LON_MAX = -113.536, -113.514

EDMONTON_API = 'https://data.edmonton.ca/resource/eecg-fc54.json'
EDMONTON_PAGE = 5000
OVERPASS_ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
]
OSM_MAP_API = 'https://api.openstreetmap.org/api/0.6/map.json'
USER_AGENT = 'ualberta-map-trees/1.0 (https://github.com/ualberta-map)'

TREE_ROW_SPACING_M = 8.0
OSM_DEDUPE_M = 4.0
WOODLAND_DEDUPE_M = 7.5
WOODLAND_TARGET_MAX = 1100

ARCHETYPES = ('elm', 'spruce', 'pine', 'broadleaf', 'poplar', 'ornamental')
ARCHETYPE_IDX = {name: i for i, name in enumerate(ARCHETYPES)}
SOURCES = ('edmonton', 'osm', 'woodland')
SOURCE_IDX = {name: i for i, name in enumerate(SOURCES)}
FLAG_PALE_BARK = 1

# Must stay in sync with MapApp/client/trees3d-data.mts TREE_PALETTE.
PALETTE = [
    '#4f7848',  # 0: elm deep canopy green
    '#5c8552',  # 1: elm sunlit green
    '#345c46',  # 2: spruce deep forest green
    '#476e6a',  # 3: Colorado blue spruce glaucous green
    '#3e6945',  # 4: pine rich needle green
    '#6f944d',  # 5: Siberian larch fresh olive-green
    '#557e4b',  # 6: broadleaf (ash/maple/oak) classic green
    '#648b53',  # 7: broadleaf warm olive-sage green
    '#497043',  # 8: broadleaf deep oak green
    '#6e9150',  # 9: aspen / poplar luminous sage-green
    '#799a59',  # 10: birch airy green
    '#658656',  # 11: ornamental soft sage green
    '#7d8d5b',  # 12: ornamental warm olive-sage
    '#886974',  # 13: purple-leaf chokecherry / crabapple muted accent
]

SPRUCE_GENERA = {'picea', 'abies', 'pseudotsuga', 'thuja', 'juniperus', 'tsuga'}
PINE_GENERA = {'pinus', 'larix'}
POPLAR_GENERA = {'populus', 'betula'}
ORNAMENTAL_GENERA = {
    'malus', 'syringa', 'sorbus', 'prunus', 'crataegus', 'eleagnus', 'elaeagnus',
    'pyrus', 'maackia', 'amelanchier', 'caragana', 'cotoneaster', 'viburnum', 'cornus',
}
BROADLEAF_GENERA = {
    'fraxinus', 'acer', 'quercus', 'tilia', 'aesculus', 'salix',
    'gleditsia', 'alnus', 'juglans', 'celtis', 'fagus', 'catalpa', 'ostrya',
}

# Must stay in sync with MapApp/client/trees3d-data.mts ALLOMETRY.
ALLOMETRY = {
    'elm':        (38.0, 2.60, 0.46, 0.85, 0.51, 4.5, 24.0, 2.0, 9.5),
    'spruce':     (30.0, 2.50, 0.49, 0.55, 0.45, 3.5, 23.0, 1.4, 4.8),
    'pine':       (28.0, 2.40, 0.47, 0.65, 0.47, 3.5, 22.0, 1.5, 5.8),
    'broadleaf':  (30.0, 2.30, 0.46, 0.78, 0.49, 3.8, 22.0, 1.7, 8.2),
    'poplar':     (28.0, 2.70, 0.48, 0.52, 0.46, 4.0, 24.0, 1.5, 5.0),
    'ornamental': (18.0, 1.65, 0.42, 0.72, 0.45, 3.5, 10.5, 1.5, 4.8),
}

# Authentic North Saskatchewan River Valley woodland species proportions:
# (cumulative_weight, genus, botanical, common_label, dbh_min, dbh_max)
RIVER_VALLEY_MIX = [
    (0.42, 'Populus', 'Populus tremuloides', 'Trembling Aspen', 18, 42),
    (0.68, 'Picea',   'Picea glauca',        'White Spruce',    20, 48),
    (0.82, 'Betula',  'Betula papyrifera',   'Paper Birch',     16, 36),
    (0.94, 'Acer',    'Acer negundo',        'Manitoba Maple',  18, 40),
    (1.00, 'Populus', 'Populus balsamifera', 'Balsam Poplar',   22, 48),
]


def clean(value):
    return re.sub(r'\s+', ' ', (value or '').strip().lower())


def classify_archetype(genus='', botanical='', common=''):
    g = clean(genus) or (clean(botanical).split(' ')[0] if clean(botanical) else '')
    if g == 'ulmus':
        return 'elm'
    if g in SPRUCE_GENERA:
        return 'spruce'
    if g in PINE_GENERA:
        return 'pine'
    if g in POPLAR_GENERA:
        return 'poplar'
    if g in ORNAMENTAL_GENERA:
        return 'ornamental'
    if g in BROADLEAF_GENERA:
        return 'broadleaf'

    text = f'{clean(botanical)} {clean(common)}'.strip()
    if re.search(r'\belm\b|ulmus', text):
        return 'elm'
    if re.search(r'spruce|\bfir\b|cedar|juniper|picea|abies|pseudotsuga|thuja', text):
        return 'spruce'
    if re.search(r'\bpine\b|larch|tamarack|pinus|larix', text):
        return 'pine'
    if re.search(r'poplar|aspen|cottonwood|birch|populus|betula', text):
        return 'poplar'
    if re.search(r'mountain ash|crabapple|\bapple\b|lilac|mayday|chokecherry|cherry|\bplum\b|hawthorn|russian olive|\bpear\b|amelanchier|saskatoon', text):
        return 'ornamental'
    return 'broadleaf'


def has_pale_bark(genus='', botanical='', common=''):
    g = clean(genus) or (clean(botanical).split(' ')[0] if clean(botanical) else '')
    text = f'{clean(botanical)} {clean(common)}'
    if g == 'betula' or re.search(r'\bbirch\b', text):
        return True
    if g == 'populus' and re.search(r'tremuloides|trembling|swedish|aspen', text):
        return True
    return False


def classify_color_index(archetype, genus='', botanical='', common='', variant_bit=0):
    g = clean(genus) or (clean(botanical).split(' ')[0] if clean(botanical) else '')
    text = f'{clean(botanical)} {clean(common)}'
    bit = abs(int(variant_bit)) % 2

    if archetype == 'elm':
        return 0 if bit == 0 else 1
    if archetype == 'spruce':
        return 3 if re.search(r'pungens|blue spruce|colorado', text) else 2
    if archetype == 'pine':
        return 5 if (g == 'larix' or re.search(r'larch|tamarack', text)) else 4
    if archetype == 'poplar':
        return 10 if (g == 'betula' or re.search(r'\bbirch\b', text)) else 9
    if archetype == 'ornamental':
        if re.search(r'schubert|shubert|canada red|purple|burgundy|thunderchild', text):
            return 13
        return 11 if bit == 0 else 12
    if g == 'quercus' or re.search(r'\boak\b', text):
        return 8
    if g in ('acer', 'tilia') or re.search(r'maple|linden', text):
        return 7
    return 6 if bit == 0 else 7


def estimate_dimensions(dbh_cm, archetype):
    default_dbh, hc, he, rc, re_exp, min_h, max_h, min_r, max_r = ALLOMETRY[archetype]
    if dbh_cm is not None and math.isfinite(dbh_cm) and dbh_cm > 0:
        dbh = max(4.0, min(150.0, float(dbh_cm)))
    else:
        dbh = default_dbh
    height = max(min_h, min(max_h, hc * (dbh ** he)))
    radius = max(min_r, min(max_r, rc * (dbh ** re_exp)))
    return round(height, 1), round(radius, 1)


def deterministic_unit(seed_key):
    """Deterministic float in [0, 1) from a string/tuple key."""
    digest = hashlib.blake2b(repr(seed_key).encode('utf-8'), digest_size=8).digest()
    return int.from_bytes(digest, 'little') / (1 << 64)


def lonlat_to_m(lon, lat, ref_lon, ref_lat):
    cos_lat = math.cos(math.radians(ref_lat))
    return (lon - ref_lon) * 111320.0 * cos_lat, (lat - ref_lat) * 111320.0


def m_to_lonlat(x, y, ref_lon, ref_lat):
    cos_lat = math.cos(math.radians(ref_lat))
    return ref_lon + x / (111320.0 * cos_lat), ref_lat + y / 111320.0


def fetch_json(url, data=None, timeout=30):
    headers = {'Accept': 'application/json', 'User-Agent': USER_AGENT}
    req = urllib.request.Request(url, data=data, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode('utf-8'))


def fetch_edmonton_trees():
    """Fetch all City of Edmonton tree records inside the campus+valley box."""
    where = f'within_box(location,{LAT_MAX},{LON_MIN},{LAT_MIN},{LON_MAX})'
    rows = []
    offset = 0
    while True:
        params = urllib.parse.urlencode({
            '$where': where,
            '$limit': str(EDMONTON_PAGE),
            '$offset': str(offset),
            '$order': 'id',
        })
        batch = fetch_json(f'{EDMONTON_API}?{params}', timeout=30)
        if not batch:
            break
        rows.extend(batch)
        if len(batch) < EDMONTON_PAGE:
            break
        offset += EDMONTON_PAGE
    return rows


def fetch_osm_data():
    """Fetch OSM trees, tree rows, woodlands, water, buildings, and roads in bbox.
    Tries Overpass mirrors first for lean vegetation queries, falling back to
    the official OSM map API (which also returns complete multipolygon members,
    roads, buildings, and water in ~4 seconds)."""
    bbox_osm = f'{LON_MIN},{LAT_MIN},{LON_MAX},{LAT_MAX}'
    try:
        data = fetch_json(f'{OSM_MAP_API}?bbox={bbox_osm}', timeout=30)
        if data.get('elements'):
            return data['elements'], 'osm-map-api'
    except Exception as exc:
        print(f'OSM map API fallback note: {exc}')

    bbox_op = f'{LAT_MIN},{LON_MIN},{LAT_MAX},{LON_MAX}'
    query = (
        f'[out:json][timeout:20];('
        f'node["natural"="tree"]({bbox_op});'
        f'way["natural"="tree_row"]({bbox_op});'
        f'way["natural"="wood"]({bbox_op});'
        f'way["landuse"="forest"]({bbox_op});'
        f');out body;>;out skel qt;'
    )
    payload = urllib.parse.urlencode({'data': query}).encode('utf-8')
    for endpoint in OVERPASS_ENDPOINTS:
        try:
            data = fetch_json(endpoint, data=payload, timeout=25)
            if data.get('elements'):
                return data['elements'], endpoint
        except Exception as exc:
            print(f'Overpass mirror failed ({endpoint}): {exc}')
    return [], 'none'


def load_campus_building_polygons():
    """Load campus building footprints (map.geojson + routing-overrides.geojson),
    matching MapApp/client/map.ts and tools/build-3d.py."""
    from shapely.geometry import shape

    data = json.loads((WWW / 'map.geojson').read_text(encoding='utf-8'))
    overrides = json.loads((WWW / 'routing-overrides.geojson').read_text(encoding='utf-8'))
    replaced = {f['properties'].get('@id') for f in overrides['features']} - {None}
    features = [f for f in data['features'] if f['properties'].get('@id') not in replaced] + overrides['features']
    polys = []
    roads = []
    for f in features:
        geom = f.get('geometry') or {}
        props = f.get('properties') or {}
        gtype = geom.get('type')
        if gtype in ('Polygon', 'MultiPolygon') and props.get('building'):
            polys.append(shape(geom).buffer(0))
        elif gtype == 'LineString' and props.get('highway'):
            roads.append((shape(geom), props.get('highway')))
    return polys, roads


def parse_osm_elements(elements):
    """Extract individual OSM trees, tree rows, woodland polygons, water, buildings, and roads."""
    from shapely.geometry import LineString, Polygon, box
    from shapely.ops import polygonize, unary_union

    bbox_poly = box(LON_MIN, LAT_MIN, LON_MAX, LAT_MAX)
    nodes = {e['id']: (e['lon'], e['lat']) for e in elements if e['type'] == 'node' and 'lon' in e and 'lat' in e}
    ways = {e['id']: e for e in elements if e['type'] == 'way'}

    osm_trees = []
    tree_rows = []
    woodlands = []
    waters = []
    osm_buildings = []
    osm_roads = []

    for e in elements:
        tags = e.get('tags') or {}
        etype = e['type']
        if etype == 'node' and tags.get('natural') == 'tree':
            lon, lat = e.get('lon'), e.get('lat')
            if lon is not None and lat is not None and LON_MIN <= lon <= LON_MAX and LAT_MIN <= lat <= LAT_MAX:
                osm_trees.append((lon, lat, tags))
        elif etype == 'way':
            pts = [nodes[nid] for nid in e.get('nodes', []) if nid in nodes]
            if len(pts) < 2:
                continue
            if tags.get('natural') == 'tree_row':
                tree_rows.append((pts, tags))
            elif tags.get('natural') == 'wood' or tags.get('landuse') == 'forest':
                if len(pts) >= 4 and pts[0] == pts[-1]:
                    poly = Polygon(pts).buffer(0).intersection(bbox_poly)
                    if not poly.is_empty:
                        woodlands.append(poly)
            elif tags.get('natural') == 'water' or tags.get('waterway') == 'riverbank':
                if len(pts) >= 4 and pts[0] == pts[-1]:
                    poly = Polygon(pts).buffer(0).intersection(bbox_poly)
                    if not poly.is_empty:
                        waters.append(poly)
            elif tags.get('building'):
                if len(pts) >= 4 and pts[0] == pts[-1]:
                    poly = Polygon(pts).buffer(0)
                    if not poly.is_empty:
                        osm_buildings.append(poly)
            elif tags.get('highway'):
                osm_roads.append((LineString(pts), tags.get('highway')))
        elif etype == 'relation':
            is_wood = tags.get('natural') == 'wood' or tags.get('landuse') == 'forest'
            is_water = tags.get('natural') == 'water' or tags.get('waterway') == 'riverbank'
            if not (is_wood or is_water):
                continue
            outers, inners = [], []
            for m in e.get('members', []):
                if m.get('type') != 'way':
                    continue
                w = ways.get(m['ref'])
                if not w:
                    continue
                pts = [nodes[nid] for nid in w.get('nodes', []) if nid in nodes]
                if len(pts) >= 2:
                    (inners if m.get('role') == 'inner' else outers).append(LineString(pts))
            outer_polys = list(polygonize(outers))
            if not outer_polys:
                continue
            poly = unary_union(outer_polys)
            inner_polys = list(polygonize(inners))
            if inner_polys:
                poly = poly.difference(unary_union(inner_polys))
            poly = poly.buffer(0).intersection(bbox_poly)
            if not poly.is_empty:
                (woodlands if is_wood else waters).append(poly)

    return osm_trees, tree_rows, woodlands, waters, osm_buildings, osm_roads


def parse_number(value):
    if value is None:
        return None
    m = re.search(r'(\d+(?:\.\d+)?)', str(value))
    return float(m.group(1)) if m else None


def format_species_label(species_common, botanical, genus, archetype):
    raw = (species_common or '').strip()
    if raw:
        # Turn "Elm, American" -> "American Elm" for clean readability.
        if ',' in raw:
            parts = [p.strip() for p in raw.split(',', 1)]
            if parts[0] and parts[1]:
                return f'{parts[1]} {parts[0]}'
        return raw
    if botanical and botanical.strip():
        return botanical.strip()
    if genus and genus.strip():
        return genus.strip().title()
    return archetype.title()


def make_grid_index(cell_deg=0.0001):
    return {}, cell_deg


def grid_insert(grid_info, lon, lat):
    cells, step = grid_info
    cx, cy = int(math.floor(lon / step)), int(math.floor(lat / step))
    cells.setdefault((cx, cy), []).append((lon, lat))


def grid_has_near(grid_info, lon, lat, max_dist_m, ref_lat):
    cells, step = grid_info
    cx, cy = int(math.floor(lon / step)), int(math.floor(lat / step))
    deg_lat = max_dist_m / 111320.0
    deg_lon = deg_lat / math.cos(math.radians(ref_lat))
    rx = int(math.ceil(deg_lon / step)) + 1
    ry = int(math.ceil(deg_lat / step)) + 1
    cos_lat = math.cos(math.radians(ref_lat))
    max_d2 = max_dist_m * max_dist_m
    for ix in range(cx - rx, cx + rx + 1):
        for iy in range(cy - ry, cy + ry + 1):
            for plon, plat in cells.get((ix, iy), ()):
                dx = (lon - plon) * 111320.0 * cos_lat
                dy = (lat - plat) * 111320.0
                if dx * dx + dy * dy <= max_d2:
                    return True
    return False


def interpolate_tree_row(pts, spacing_m, ref_lon, ref_lat):
    """Sample points along a natural=tree_row polyline every ~spacing_m metres."""
    if len(pts) < 2:
        return []
    xy = [lonlat_to_m(lon, lat, ref_lon, ref_lat) for lon, lat in pts]
    out = []
    carry = 0.0
    for i in range(len(xy) - 1):
        x0, y0 = xy[i]
        x1, y1 = xy[i + 1]
        seg = math.hypot(x1 - x0, y1 - y0)
        if seg < 1e-3:
            continue
        if i == 0:
            out.append(pts[0])
            carry = spacing_m
        dist = carry
        while dist <= seg:
            t = dist / seg
            lon, lat = m_to_lonlat(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, ref_lon, ref_lat)
            if LON_MIN <= lon <= LON_MAX and LAT_MIN <= lat <= LAT_MAX:
                out.append((lon, lat))
            dist += spacing_m
        carry = dist - seg
    return out


def scatter_woodland(woodland_geom, exclusion_geom, existing_grid, ref_lon, ref_lat):
    """Deterministically scatter authentic river-valley trees across woodland polygons."""
    from shapely.geometry import Point
    from shapely.prepared import prep

    usable = woodland_geom.difference(exclusion_geom).buffer(0)
    if usable.is_empty:
        return []

    cos_lat = math.cos(math.radians(ref_lat))
    area_m2 = usable.area * (111320.0 * cos_lat) * 111320.0
    if area_m2 < 100:
        return []

    # Choose hex-grid spacing so total woodland trees land cleanly near ~900-1,050
    # (dense enough to read as genuine forest without bloating geometry or JSON).
    target_spacing = max(12.5, math.sqrt(area_m2 / (WOODLAND_TARGET_MAX * 0.92)))
    dx_m = target_spacing
    dy_m = target_spacing * math.sqrt(3.0) / 2.0

    min_lon, min_lat, max_lon, max_lat = usable.bounds
    x0, y0 = lonlat_to_m(min_lon, min_lat, ref_lon, ref_lat)
    x1, y1 = lonlat_to_m(max_lon, max_lat, ref_lon, ref_lat)
    prepared = prep(usable)

    scattered = []
    row = 0
    y = y0
    while y <= y1:
        x_start = x0 + (0.5 * dx_m if row % 2 else 0.0)
        col = 0
        x = x_start
        while x <= x1:
            jx = (deterministic_unit(('wood_x', row, col)) - 0.5) * dx_m * 0.68
            jy = (deterministic_unit(('wood_y', row, col)) - 0.5) * dy_m * 0.68
            lon, lat = m_to_lonlat(x + jx, y + jy, ref_lon, ref_lat)
            if LON_MIN <= lon <= LON_MAX and LAT_MIN <= lat <= LAT_MAX:
                if prepared.contains(Point(lon, lat)):
                    if not grid_has_near(existing_grid, lon, lat, WOODLAND_DEDUPE_M, ref_lat):
                        u_species = deterministic_unit(('wood_sp', row, col))
                        u_dbh = deterministic_unit(('wood_dbh', row, col))
                        chosen = RIVER_VALLEY_MIX[-1]
                        for entry in RIVER_VALLEY_MIX:
                            if u_species <= entry[0]:
                                chosen = entry
                                break
                        _, genus, botanical, common, dbh_lo, dbh_hi = chosen
                        dbh = dbh_lo + u_dbh * (dbh_hi - dbh_lo)
                        scattered.append((lon, lat, genus, botanical, common, dbh))
                        grid_insert(existing_grid, lon, lat)
            x += dx_m
            col += 1
        y += dy_m
        row += 1

    if len(scattered) > WOODLAND_TARGET_MAX:
        # Deterministic uniform subsample if spacing slightly overshot.
        scattered.sort(key=lambda item: deterministic_unit(('wood_cap', item[0], item[1])))
        scattered = scattered[:WOODLAND_TARGET_MAX]
    return scattered


def main():
    from shapely.geometry import Point
    from shapely.ops import unary_union
    from shapely.prepared import prep

    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--report', action='store_true', help='print species & archetype breakdown')
    args = parser.parse_args()

    # Share exact origin with campus-buildings.json when available.
    if BUILDINGS_JSON.exists():
        origin = json.loads(BUILDINGS_JSON.read_text(encoding='utf-8'))['origin']
    else:
        origin = [round((LON_MIN + LON_MAX) / 2, 6), round((LAT_MIN + LAT_MAX) / 2, 6)]
    ref_lon, ref_lat = origin

    campus_buildings, campus_roads = load_campus_building_polygons()
    campus_building_union = unary_union(campus_buildings).buffer(0)
    campus_building_prep = prep(campus_building_union)

    print('Fetching City of Edmonton Open Data trees...')
    edmonton_rows = fetch_edmonton_trees()
    print(f'  fetched {len(edmonton_rows)} City of Edmonton records')

    print('Fetching OpenStreetMap trees and river-valley woodlands...')
    osm_elements, osm_source = fetch_osm_data()
    osm_trees, tree_rows, woodlands, waters, osm_buildings, osm_roads = parse_osm_elements(osm_elements)
    print(
        f'  fetched from {osm_source}: {len(osm_trees)} trees, {len(tree_rows)} tree_rows, '
        f'{len(woodlands)} woodland polys, {len(waters)} water polys'
    )

    all_buildings_union = unary_union(campus_buildings + osm_buildings).buffer(0)
    all_buildings_prep = prep(all_buildings_union)

    # Road buffer in degrees (~metres / 111320) to keep woodland scatter off streets and paths.
    road_buffers = []
    cos_lat = math.cos(math.radians(ref_lat))
    for line, hw in campus_roads + osm_roads:
        if hw in ('motorway', 'trunk', 'primary', 'secondary', 'secondary_link', 'tertiary'):
            buf_m = 8.0
        elif hw in ('residential', 'unclassified', 'service'):
            buf_m = 5.5
        elif hw in ('cycleway', 'footway', 'path', 'pedestrian', 'track', 'steps'):
            buf_m = 2.5
        else:
            continue
        road_buffers.append(line.buffer(buf_m / (111320.0 * cos_lat)))

    grid = make_grid_index()
    records = []  # list of dicts before compact encoding
    skipped_in_building = 0
    skipped_dedupe = 0

    def add_tree(lon, lat, genus, botanical, common, dbh_cm, source, height_override=None):
        nonlocal skipped_in_building
        if not (math.isfinite(lon) and math.isfinite(lat)):
            return False
        if not (LON_MIN <= lon <= LON_MAX and LAT_MIN <= lat <= LAT_MAX):
            return False
        pt = Point(lon, lat)
        # Never allow any tree inside a campus building footprint (or OSM building footprint).
        if campus_building_prep.contains(pt) or all_buildings_prep.contains(pt):
            skipped_in_building += 1
            return False
        archetype = classify_archetype(genus, botanical, common)
        height, radius = estimate_dimensions(dbh_cm, archetype)
        if height_override is not None and math.isfinite(height_override) and 2.5 <= height_override <= 30.0:
            height = round(max(3.5, min(24.0, height_override)), 1)
        bit = int(deterministic_unit(('tone', round(lon, 6), round(lat, 6))) * 2)
        color_idx = classify_color_index(archetype, genus, botanical, common, bit)
        pale = has_pale_bark(genus, botanical, common)
        label = format_species_label(common, botanical, genus, archetype)
        records.append({
            'lon': round(lon, 6),
            'lat': round(lat, 6),
            'archetype': archetype,
            'height': height,
            'radius': radius,
            'color_idx': color_idx,
            'species': label,
            'source': source,
            'flags': FLAG_PALE_BARK if pale else 0,
        })
        grid_insert(grid, lon, lat)
        return True

    # 1. City of Edmonton inventory trees (highest species & DBH accuracy).
    for row in edmonton_rows:
        try:
            lon = float(row.get('longitude'))
            lat = float(row.get('latitude'))
        except (TypeError, ValueError):
            continue
        genus = row.get('genus') or ''
        botanical = row.get('species_botanical') or ''
        common = row.get('species') or ''
        dbh = parse_number(row.get('diameter_breast_height'))
        add_tree(lon, lat, genus, botanical, common, dbh, 'edmonton')

    # 2. OSM individual trees (deduplicated within 4 m of existing trees).
    for lon, lat, tags in osm_trees:
        if grid_has_near(grid, lon, lat, OSM_DEDUPE_M, ref_lat):
            skipped_dedupe += 1
            continue
        genus = tags.get('genus') or ''
        botanical = tags.get('species') or tags.get('taxon') or ''
        common = tags.get('species:en') or tags.get('leaf_type') or ''
        if not genus and not botanical and tags.get('leaf_type') == 'needleleaved':
            genus = 'Picea'
            common = 'Spruce'
        elif not genus and not botanical and tags.get('leaf_type') == 'broadleaved':
            genus = 'Fraxinus'
            common = 'Deciduous Tree'
        dbh = parse_number(tags.get('diameter'))
        if dbh is None:
            circ = parse_number(tags.get('circumference'))
            if circ is not None:
                dbh = (circ * 100.0 if circ < 5.0 else circ) / math.pi
        height_override = parse_number(tags.get('height'))
        add_tree(lon, lat, genus, botanical, common, dbh, 'osm', height_override=height_override)

    # 3. OSM tree_row ways interpolated every ~8 m.
    for pts, tags in tree_rows:
        genus = tags.get('genus') or ''
        botanical = tags.get('species') or ''
        common = tags.get('species:en') or ''
        if not genus and not botanical and tags.get('leaf_type') == 'needleleaved':
            genus = 'Picea'
            common = 'Spruce'
        for lon, lat in interpolate_tree_row(pts, TREE_ROW_SPACING_M, ref_lon, ref_lat):
            if grid_has_near(grid, lon, lat, OSM_DEDUPE_M, ref_lat):
                skipped_dedupe += 1
                continue
            add_tree(lon, lat, genus, botanical, common, None, 'osm')

    # 4. River-valley & campus grove woodland scatter.
    if woodlands:
        woodland_union = unary_union(woodlands).buffer(0)
        exclusions = [all_buildings_union.buffer(2.0 / (111320.0 * cos_lat))]
        exclusions.extend(waters)
        exclusions.extend(road_buffers)
        exclusion_union = unary_union(exclusions).buffer(0)
        for lon, lat, genus, botanical, common, dbh in scatter_woodland(
            woodland_union, exclusion_union, grid, ref_lon, ref_lat
        ):
            add_tree(lon, lat, genus, botanical, common, dbh, 'woodland')

    # Deterministic spatial sort for clean git diffs and cache locality.
    records.sort(key=lambda r: (r['archetype'], r['lon'], r['lat']))

    # Build compact species string table ordered by frequency.
    species_counts = Counter(r['species'] for r in records)
    species_table = [name for name, _ in species_counts.most_common()]
    species_idx = {name: i for i, name in enumerate(species_table)}

    compact_trees = [
        [
            r['lon'],
            r['lat'],
            ARCHETYPE_IDX[r['archetype']],
            r['height'],
            r['radius'],
            r['color_idx'],
            species_idx[r['species']],
            SOURCE_IDX[r['source']],
            r['flags'],
        ]
        for r in records
    ]

    output = {
        'version': 1,
        'sources': list(SOURCES),
        'origin': origin,
        'archetypes': list(ARCHETYPES),
        'palette': PALETTE,
        'species': species_table,
        'trees': compact_trees,
    }

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(output, separators=(',', ':'), ensure_ascii=False), encoding='utf-8')

    by_source = Counter(r['source'] for r in records)
    by_arch = Counter(r['archetype'] for r in records)
    size_kb = OUT.stat().st_size / 1024.0
    print(f'Wrote {len(records)} trees ({size_kb:.1f} KB) to {OUT.relative_to(ROOT)}')
    print(f'  skipped inside buildings: {skipped_in_building}, deduplicated OSM: {skipped_dedupe}')
    print('  by source:', dict(by_source))
    print('  by archetype:', dict(by_arch))
    if args.report:
        print('Top 20 species:')
        for name, count in species_counts.most_common(20):
            print(f'  {count:5d}  {name}')


if __name__ == '__main__':
    main()
