"""Build the 3D campus and river-valley-rim tree dataset for the MapLibre 3D view.

Usage: python3 tools/build-trees.py [--report]

Coverage (strictly UAlberta North Campus + river valley top escarpment rim):
  - Core campus polygon: morphological closing (+95 m / -70 m) of the campus
    building footprints in MapApp/wwwroot/map.geojson + routing-overrides.geojson,
    bridging Main Quad, Arts Quad, Engineering Quad, Rutherford Quad, SUB/Tory,
    Lister, and Health Sciences while staying tight (+25 m) around perimeter
    buildings and excluding off-campus residential blocks (Windsor Park,
    Garneau, Belgravia, McKernan).
  - River-valley top-edge rim: a ~75 m strip along the north escarpment crest
    just north of Saskatchewan Drive across the campus frontage (never filling
    deep down into Emily Murphy Park or the river valley floor).

Sources merged inside this tight mask (target ~450-850 trees total):
  1. City of Edmonton Open Data "Trees" API (eecg-fc54) filtered strictly to the
     campus + rim mask (boulevard & rim trees with exact species and DBH).
  2. OpenStreetMap individual trees (natural=tree) and tree rows inside the mask,
     plus OSM parking lots, sports pitches, roads, water, and woodlands used for
     accurate masking.
  3. Real on-campus tree crowns detected from Esri World Imagery zoom 17 aerial
     tiles (~0.7 m/px) using greenness + darker-luminance + local-texture canopy
     segmentation, masked outside all building footprints (+3.5 m), roads,
     walkways, parking areas, and sports pitches.
  4. River-valley top-edge rim woodland trees inside OSM woodland polygons (or
     aerial canopy) clipped strictly to the top escarpment rim strip, using
     authentic North Saskatchewan River Valley species proportions.

Output MapApp/wwwroot/3d/campus-trees.json (compact JSON):
  {version: 1, sources: ["edmonton","campus-canopy","osm","rim-woodland"],
   origin: [lon, lat], archetypes: [...], palette: [...], species: [...],
   trees: [[lon, lat, archetypeIdx, height, radius, colorIdx, speciesIdx, sourceIdx, flags], ...]}
"""
import argparse
import hashlib
import io
import json
import math
import re
import urllib.parse
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WWW = ROOT / 'MapApp/wwwroot'
BUILDINGS_JSON = WWW / '3d/campus-buildings.json'
OUT = WWW / '3d/campus-trees.json'

# Fetch bounding box around campus + north rim (tighter than before; final mask clips tightly).
LAT_MIN, LAT_MAX = 53.5165, 53.5315
LON_MIN, LON_MAX = -113.5345, -113.5145

EDMONTON_API = 'https://data.edmonton.ca/resource/eecg-fc54.json'
EDMONTON_PAGE = 5000
OSM_MAP_API = 'https://api.openstreetmap.org/api/0.6/map.json'
OVERPASS_ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
]
ESRI_TILE_URL = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
IMAGERY_ZOOM = 17
USER_AGENT = 'ualberta-map-trees/2.0 (https://github.com/ualberta-map)'

TREE_ROW_SPACING_M = 10.0
EDMONTON_MIN_SPACING_M = 8.5   # keep boulevard trees readable without dense stacking
OSM_DEDUPE_M = 7.0
CANOPY_MIN_SPACING_M = 12.5    # clean spacing for real detected on-campus trees
RIM_MIN_SPACING_M = 13.5
MAX_CANOPY_TREES = 380
MAX_RIM_TREES = 175

ARCHETYPES = ('elm', 'spruce', 'pine', 'broadleaf', 'poplar', 'ornamental')
ARCHETYPE_IDX = {name: i for i, name in enumerate(ARCHETYPES)}
SOURCES = ('edmonton', 'campus-canopy', 'osm', 'rim-woodland')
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
    'elm':        (36.0, 2.45, 0.40, 0.88, 0.40, 5.0, 14.5, 2.0, 4.8),
    'spruce':     (28.0, 2.20, 0.42, 0.62, 0.37, 4.0, 13.0, 1.3, 3.0),
    'pine':       (26.0, 2.15, 0.41, 0.68, 0.37, 4.0, 12.8, 1.4, 3.1),
    'broadleaf':  (28.0, 2.25, 0.39, 0.80, 0.39, 4.5, 12.5, 1.7, 4.4),
    'poplar':     (26.0, 2.50, 0.39, 0.56, 0.36, 4.5, 13.2, 1.2, 2.7),
    'ornamental': (16.0, 1.75, 0.36, 0.82, 0.35, 3.2, 7.0,  1.4, 3.1),
}

# Authentic North Saskatchewan River Valley escarpment rim species mix.
RIVER_VALLEY_MIX = [
    (0.42, 'Populus', 'Populus tremuloides', 'Trembling Aspen', 20, 42),
    (0.70, 'Picea',   'Picea glauca',        'White Spruce',    22, 46),
    (0.84, 'Betula',  'Betula papyrifera',   'Paper Birch',     16, 36),
    (0.94, 'Acer',    'Acer negundo',        'Manitoba Maple',  18, 38),
    (1.00, 'Populus', 'Populus balsamifera', 'Balsam Poplar',   22, 46),
]

# Authentic UAlberta North Campus interior species pools keyed by imagery colour/size cues.
CAMPUS_CONIFER_MIX = [
    (0.50, 'Picea', 'Picea glauca',    'White Spruce'),
    (0.78, 'Picea', 'Picea pungens',   'Colorado Blue Spruce'),
    (0.90, 'Pinus', 'Pinus sylvestris', 'Scots Pine'),
    (1.00, 'Larix', 'Larix sibirica',  'Siberian Larch'),
]
CAMPUS_SHADE_MIX = [
    (0.42, 'Ulmus',    'Ulmus americana',        'American Elm'),
    (0.70, 'Fraxinus', 'Fraxinus pennsylvanica', 'Green Ash'),
    (0.84, 'Quercus',  'Quercus macrocarpa',     'Bur Oak'),
    (0.93, 'Tilia',    'Tilia americana',        'American Linden'),
    (1.00, 'Acer',     'Acer negundo',           'Manitoba Maple'),
]
CAMPUS_LIGHT_DECIDUOUS_MIX = [
    (0.32, 'Betula',   'Betula papyrifera',      'Paper Birch'),
    (0.56, 'Populus',  'Populus tremuloides',    'Trembling Aspen'),
    (0.76, 'Larix',    'Larix sibirica',         'Siberian Larch'),
    (0.90, 'Fraxinus', 'Fraxinus pennsylvanica', 'Green Ash'),
    (1.00, 'Ulmus',    'Ulmus americana',        'American Elm'),
]
CAMPUS_SMALL_MIX = [
    (0.38, 'Malus',   'Malus baccata',      'Flowering Crabapple'),
    (0.62, 'Sorbus',  'Sorbus decora',      'Showy Mountain Ash'),
    (0.80, 'Syringa', 'Syringa reticulata', 'Japanese Tree Lilac'),
    (0.92, 'Prunus',  'Prunus virginiana',  'Schubert Chokecherry'),
    (1.00, 'Betula',  'Betula papyrifera',  'Paper Birch'),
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
    digest = hashlib.blake2b(repr(seed_key).encode('utf-8'), digest_size=8).digest()
    return int.from_bytes(digest, 'little') / (1 << 64)


def pick_from_mix(mix, u):
    for entry in mix:
        if u <= entry[0]:
            return entry
    return mix[-1]


def lonlat_to_m(lon, lat, ref_lon, ref_lat):
    cos_lat = math.cos(math.radians(ref_lat))
    return (lon - ref_lon) * 111320.0 * cos_lat, (lat - ref_lat) * 111320.0


def m_to_lonlat(x, y, ref_lon, ref_lat):
    cos_lat = math.cos(math.radians(ref_lat))
    return ref_lon + x / (111320.0 * cos_lat), ref_lat + y / 111320.0


def lonlat_to_tile_f(lon, lat, z):
    n = 2 ** z
    tx = (lon + 180.0) / 360.0 * n
    lr = math.radians(lat)
    ty = (1.0 - math.asinh(math.tan(lr)) / math.pi) / 2.0 * n
    return tx, ty


def tile_f_to_lonlat(tx, ty, z):
    n = 2 ** z
    lon = tx / n * 360.0 - 180.0
    lat = math.degrees(math.atan(math.sinh(math.pi * (1.0 - 2.0 * ty / n))))
    return lon, lat


def fetch_json(url, data=None, timeout=30):
    headers = {'Accept': 'application/json', 'User-Agent': USER_AGENT}
    req = urllib.request.Request(url, data=data, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode('utf-8'))


def fetch_edmonton_trees():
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


def load_campus_geojson():
    """Load campus building footprints, roads, and Saskatchewan Dr segments."""
    from shapely.geometry import shape

    data = json.loads((WWW / 'map.geojson').read_text(encoding='utf-8'))
    overrides = json.loads((WWW / 'routing-overrides.geojson').read_text(encoding='utf-8'))
    replaced = {f['properties'].get('@id') for f in overrides['features']} - {None}
    features = [f for f in data['features'] if f['properties'].get('@id') not in replaced] + overrides['features']
    buildings = []
    roads = []
    sask_dr = []
    for f in features:
        geom = f.get('geometry') or {}
        props = f.get('properties') or {}
        gtype = geom.get('type')
        if gtype in ('Polygon', 'MultiPolygon') and props.get('building'):
            buildings.append(shape(geom).buffer(0))
        elif gtype == 'LineString' and props.get('highway'):
            line = shape(geom)
            roads.append((line, props.get('highway')))
            if 'saskatchewan' in (props.get('name') or '').lower():
                sask_dr.append(line)
    return buildings, roads, sask_dr


def parse_osm_elements(elements):
    """Extract OSM trees, tree rows, woodlands, water, buildings, roads, and non-tree surfaces."""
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
    no_tree_areas = []  # parking lots, sports pitches, tracks, construction, plazas
    sask_dr = []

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
            closed = len(pts) >= 4 and pts[0] == pts[-1]
            if tags.get('natural') == 'tree_row':
                tree_rows.append((pts, tags))
            elif (tags.get('natural') == 'wood' or tags.get('landuse') == 'forest') and closed:
                poly = Polygon(pts).buffer(0).intersection(bbox_poly)
                if not poly.is_empty:
                    woodlands.append(poly)
            elif (tags.get('natural') == 'water' or tags.get('waterway') == 'riverbank') and closed:
                poly = Polygon(pts).buffer(0).intersection(bbox_poly)
                if not poly.is_empty:
                    waters.append(poly)
            elif tags.get('building') and closed:
                poly = Polygon(pts).buffer(0)
                if not poly.is_empty:
                    osm_buildings.append(poly)
            elif closed and (
                tags.get('amenity') == 'parking'
                or tags.get('leisure') in ('pitch', 'track', 'stadium', 'sports_centre', 'swimming_pool')
                or tags.get('landuse') == 'construction'
                or tags.get('highway') in ('pedestrian', 'footway')
            ):
                poly = Polygon(pts).buffer(0)
                if not poly.is_empty:
                    no_tree_areas.append(poly)
            elif tags.get('highway'):
                line = LineString(pts)
                osm_roads.append((line, tags.get('highway')))
                if 'saskatchewan' in (tags.get('name') or '').lower():
                    sask_dr.append(line)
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

    return osm_trees, tree_rows, woodlands, waters, osm_buildings, osm_roads, no_tree_areas, sask_dr


def parse_number(value):
    if value is None:
        return None
    m = re.search(r'(\d+(?:\.\d+)?)', str(value))
    return float(m.group(1)) if m else None


def format_species_label(species_common, botanical, genus, archetype):
    raw = (species_common or '').strip()
    if raw:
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
            out.append((lon, lat))
            dist += spacing_m
        carry = dist - seg
    return out


def box_blur(a, r):
    """Fast separable 2D box blur in pure NumPy."""
    import numpy as np

    k = 2 * r + 1
    p = np.pad(a, ((r, r), (0, 0)), mode='edge')
    cs = np.vstack([np.zeros((1, p.shape[1]), dtype=a.dtype), np.cumsum(p, axis=0)])
    v = (cs[k:] - cs[:-k]) / k
    p2 = np.pad(v, ((0, 0), (r, r)), mode='edge')
    cs2 = np.hstack([np.zeros((p2.shape[0], 1), dtype=a.dtype), np.cumsum(p2, axis=1)])
    return (cs2[:, k:] - cs2[:, :-k]) / k


def max_filter_2d(a, r):
    """Pure NumPy 2D maximum filter of radius r."""
    import numpy as np

    p = np.pad(a, r, mode='constant', constant_values=-1e9)
    out = a.copy()
    h, w = a.shape
    for dy in range(-r, r + 1):
        for dx in range(-r, r + 1):
            if dx == 0 and dy == 0:
                continue
            out = np.maximum(out, p[r + dy:r + dy + h, r + dx:r + dx + w])
    return out


def rasterize_geom(geom, tx0, ty0, width, height, zoom=IMAGERY_ZOOM):
    """Rasterize a lon/lat Shapely polygon/multipolygon into a boolean mask."""
    import numpy as np
    from PIL import Image, ImageDraw

    img = Image.new('L', (width, height), 0)
    draw = ImageDraw.Draw(img)

    def to_px(coords):
        pts = []
        for x, y in coords:
            fx, fy = lonlat_to_tile_f(x, y, zoom)
            pts.append(((fx - tx0) * 256.0, (fy - ty0) * 256.0))
        return pts

    geoms = list(geom.geoms) if hasattr(geom, 'geoms') else [geom]
    for g in geoms:
        if g.is_empty or g.geom_type != 'Polygon':
            continue
        draw.polygon(to_px(g.exterior.coords), fill=255)
        for hole in g.interiors:
            draw.polygon(to_px(hole.coords), fill=0)
    return np.asarray(img) > 0


def detect_aerial_canopy_trees(search_geom, exclusion_geom, existing_grid, min_spacing_m, max_count, ref_lat, kind='campus'):
    """Detect real tree crowns from Esri World Imagery z17 aerial tiles inside search_geom.

    Uses greenness (excess green) + darker crown luminance + local luminance texture
    to separate 3D tree crowns from both sunlit and building-shadowed flat grass lawns.
    """
    import numpy as np
    from PIL import Image

    usable = search_geom.difference(exclusion_geom).buffer(0)
    if usable.is_empty:
        return []

    min_lon, min_lat, max_lon, max_lat = usable.bounds
    tx0, ty0 = map(int, lonlat_to_tile_f(min_lon, max_lat, IMAGERY_ZOOM))
    tx1, ty1 = map(int, lonlat_to_tile_f(max_lon, min_lat, IMAGERY_ZOOM))
    width = (tx1 - tx0 + 1) * 256
    height = (ty1 - ty0 + 1) * 256

    usable_mask = rasterize_geom(usable, tx0, ty0, width, height, IMAGERY_ZOOM)

    # Only download tiles that actually intersect the usable mask.
    needed = []
    for ty in range(ty0, ty1 + 1):
        for tx in range(tx0, tx1 + 1):
            ys = slice((ty - ty0) * 256, (ty - ty0 + 1) * 256)
            xs = slice((tx - tx0) * 256, (tx - tx0 + 1) * 256)
            if usable_mask[ys, xs].any():
                needed.append((tx, ty))

    mosaic = np.zeros((height, width, 3), dtype=np.uint8)

    def fetch_tile(coord):
        tx, ty = coord
        url = ESRI_TILE_URL.format(z=IMAGERY_ZOOM, y=ty, x=tx)
        req = urllib.request.Request(url, headers={'User-Agent': USER_AGENT})
        with urllib.request.urlopen(req, timeout=15) as resp:
            return tx, ty, np.asarray(Image.open(io.BytesIO(resp.read())).convert('RGB'))

    with ThreadPoolExecutor(max_workers=8) as pool:
        for tx, ty, arr in pool.map(fetch_tile, needed):
            ys = slice((ty - ty0) * 256, (ty - ty0 + 1) * 256)
            xs = slice((tx - tx0) * 256, (tx - tx0 + 1) * 256)
            mosaic[ys, xs] = arr

    rgb = mosaic.astype(np.float32)
    r, g, b = rgb[:, :, 0], rgb[:, :, 1], rgb[:, :, 2]
    exg = 2.0 * g - r - b
    lum = 0.299 * r + 0.587 * g + 0.114 * b

    # Local luminance standard deviation (5x5 window) distinguishes rough 3D tree crowns
    # from smooth flat mowed grass (including grass sitting in building shadows).
    mean_lum = box_blur(lum, 2)
    mean_lum2 = box_blur(lum * lum, 2)
    local_std = np.sqrt(np.maximum(0.0, mean_lum2 - mean_lum * mean_lum))

    # Tree canopy pixels: green-dominant, darker than bright flat turf, with real crown texture
    # (very dark dense spruce/pine interiors are kept even with slightly lower std).
    canopy = (
        usable_mask
        & (g > r + 2.0)
        & (g > b + 5.0)
        & (exg > 13.0)
        & (lum >= 18.0)
        & (lum <= 98.0)
        & ((local_std >= 9.5) | ((lum <= 66.0) & (exg >= 18.0)))
    )

    # Multi-scale crown center score: combines wide/medium/tight canopy fill + texture
    # so every crown has a crisp peak at its center with minimal plateau ties.
    canopy_f = canopy.astype(np.float32)
    d6 = box_blur(canopy_f, 6)
    d3 = box_blur(canopy_f, 3)
    d1 = box_blur(canopy_f, 1)
    tex_norm = np.clip(box_blur(local_std, 2) / 30.0, 0.0, 1.0)
    score = 0.45 * d6 + 0.35 * d3 + 0.12 * d1 + 0.08 * tex_norm

    # Pixel size at z17 at lat 53.524 is ~0.71 m/px.
    m_per_px = (156543.03392 * math.cos(math.radians(ref_lat))) / (2 ** IMAGERY_ZOOM)
    min_px = min_spacing_m / m_per_px

    local_max = (score >= max_filter_2d(score, 5)) & (d3 >= 0.46) & canopy
    cand_ys, cand_xs = np.where(local_max)
    if len(cand_ys) == 0:
        return []

    order = np.argsort(-score[cand_ys, cand_xs])
    min_px2 = min_px * min_px
    selected = []
    for idx in order:
        y, x = int(cand_ys[idx]), int(cand_xs[idx])
        if any((x - px) ** 2 + (y - py) ** 2 < min_px2 for px, py, _ in selected):
            continue
        lon, lat = tile_f_to_lonlat(tx0 + (x + 0.5) / 256.0, ty0 + (y + 0.5) / 256.0, IMAGERY_ZOOM)
        if grid_has_near(existing_grid, lon, lat, min_spacing_m * 0.85, ref_lat):
            continue
        selected.append((x, y, float(score[y, x])))
        if len(selected) >= max_count:
            break

    # Convert each detected peak into a realistic species + size using local aerial RGB & crown area.
    detected = []
    win = 7  # ~10 m window to estimate crown footprint & color tone
    for x, y, _sc in selected:
        lon, lat = tile_f_to_lonlat(tx0 + (x + 0.5) / 256.0, ty0 + (y + 0.5) / 256.0, IMAGERY_ZOOM)
        y0, y1 = max(0, y - win), min(height, y + win + 1)
        x0, x1 = max(0, x - win), min(width, x + win + 1)
        patch_canopy = canopy[y0:y1, x0:x1]
        canopy_px = int(patch_canopy.sum())
        area_m2 = canopy_px * (m_per_px ** 2)
        est_radius = max(2.2, min(6.8, math.sqrt(area_m2 / math.pi) * 0.88))

        # Inspect crown RGB to infer conifer vs deciduous vs light-foliage trees!
        pr = float(r[y0:y1, x0:x1][patch_canopy].mean())
        pg = float(g[y0:y1, x0:x1][patch_canopy].mean())
        pb = float(b[y0:y1, x0:x1][patch_canopy].mean())
        plum = 0.299 * pr + 0.587 * pg + 0.114 * pb
        blue_ratio = pb / (pr + 1.0)

        u_sp = deterministic_unit((kind, 'sp', round(lon, 6), round(lat, 6)))
        u_sz = deterministic_unit((kind, 'sz', round(lon, 6), round(lat, 6)))

        if kind == 'rim':
            _, genus, botanical, common, dbh_lo, dbh_hi = pick_from_mix(RIVER_VALLEY_MIX, u_sp)
            # Bias very dark rim blobs toward White Spruce.
            if plum < 54.0 and u_sz < 0.72:
                genus, botanical, common = 'Picea', 'Picea glauca', 'White Spruce'
            dbh = dbh_lo + u_sz * (dbh_hi - dbh_lo)
        else:
            if plum < 55.0 or (plum < 64.0 and blue_ratio > 0.82):
                _, genus, botanical, common = pick_from_mix(CAMPUS_CONIFER_MIX, u_sp)
            elif est_radius < 3.4:
                _, genus, botanical, common = pick_from_mix(CAMPUS_SMALL_MIX, u_sp)
            elif plum > 74.0:
                _, genus, botanical, common = pick_from_mix(CAMPUS_LIGHT_DECIDUOUS_MIX, u_sp)
            else:
                _, genus, botanical, common = pick_from_mix(CAMPUS_SHADE_MIX, u_sp)
            # Map detected canopy radius cleanly to realistic DBH (cm) for allometry.
            dbh = max(12.0, min(56.0, (est_radius * 7.2) + (u_sz - 0.5) * 9.0))

        detected.append((lon, lat, genus, botanical, common, dbh))
    return detected


def build_campus_and_rim_masks(campus_buildings, sask_dr_lines, ref_lon, ref_lat):
    """Build tight core campus hull and a modest river-valley top escarpment rim strip."""
    from shapely.geometry import box
    from shapely.ops import transform, unary_union

    cos_lat = math.cos(math.radians(ref_lat))
    m_lon = 111320.0 * cos_lat
    m_lat = 111320.0
    to_m = lambda g: transform(lambda x, y, z=None: ((x - ref_lon) * m_lon, (y - ref_lat) * m_lat), g)
    from_m = lambda g: transform(lambda x, y, z=None: (ref_lon + x / m_lon, ref_lat + y / m_lat), g)

    buildings_m = [to_m(b) for b in campus_buildings]
    # Morphological closing: +95 m bridges Main Quad / Arts Quad / Lister / SUB lawns,
    # then -70 m pulls the outer edge tight to +25 m around campus buildings only.
    core_campus_m = unary_union(buildings_m).buffer(95.0).buffer(-70.0).buffer(0)

    # River valley top edge rim strip: along Saskatchewan Dr across campus frontage,
    # extending ~75 m north onto the top escarpment rim (never down into the valley floor).
    bx0, by0, bx1, by1 = core_campus_m.bounds
    frontage_box = box(bx0 - 25.0, by1 - 240.0, bx1 + 25.0, by1 + 140.0)
    sask_m = [to_m(line).intersection(frontage_box) for line in sask_dr_lines]
    sask_m = [g for g in sask_m if not g.is_empty]

    if sask_m:
        sask_union = unary_union(sask_m)
        # Shift north by 36 m and buffer by 42 m => covers ~0..78 m north of Saskatchewan Dr.
        shifted_north = transform(lambda x, y, z=None: (x, y + 36.0), sask_union)
        rim_m = shifted_north.buffer(42.0).difference(core_campus_m).buffer(0)
        # Clip cleanly to campus east-west frontage so the rim doesn't run into Windsor Park / Garneau.
        rim_m = rim_m.intersection(box(bx0 - 15.0, by1 - 220.0, bx1 + 15.0, by1 + 95.0)).buffer(0)
    else:
        rim_m = box(bx0, by1, bx1, by1 + 70.0).difference(core_campus_m).buffer(0)

    return from_m(core_campus_m), from_m(rim_m)


def main():
    from shapely.geometry import Point
    from shapely.ops import unary_union
    from shapely.prepared import prep

    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--report', action='store_true', help='print species, zone & triangle diagnostics')
    args = parser.parse_args()

    if BUILDINGS_JSON.exists():
        origin = json.loads(BUILDINGS_JSON.read_text(encoding='utf-8'))['origin']
    else:
        origin = [round((LON_MIN + LON_MAX) / 2, 6), round((LAT_MIN + LAT_MAX) / 2, 6)]
    ref_lon, ref_lat = origin
    cos_lat = math.cos(math.radians(ref_lat))

    campus_buildings, campus_roads, campus_sask = load_campus_geojson()
    print('Fetching City of Edmonton Open Data trees...')
    edmonton_rows = fetch_edmonton_trees()
    print(f'  fetched {len(edmonton_rows)} raw City records in bbox')

    print('Fetching OpenStreetMap campus features...')
    osm_elements, osm_source = fetch_osm_data()
    osm_trees, tree_rows, woodlands, waters, osm_buildings, osm_roads, no_tree_areas, osm_sask = parse_osm_elements(osm_elements)
    print(
        f'  fetched from {osm_source}: {len(osm_trees)} trees, {len(tree_rows)} tree_rows, '
        f'{len(woodlands)} woodland polys, {len(no_tree_areas)} hardscape/pitch exclusions'
    )

    core_campus, rim_strip = build_campus_and_rim_masks(campus_buildings, campus_sask + osm_sask, ref_lon, ref_lat)
    tight_mask = unary_union([core_campus, rim_strip]).buffer(0)
    tight_mask_prep = prep(tight_mask)

    campus_building_union = unary_union(campus_buildings).buffer(0)
    campus_building_prep = prep(campus_building_union)
    all_buildings_union = unary_union(campus_buildings + osm_buildings).buffer(0)
    all_buildings_prep = prep(all_buildings_union)

    # Build hardscape/road/building exclusion geometry for aerial detection & rim placement.
    road_buffers = []
    for line, hw in campus_roads + osm_roads:
        if hw in ('motorway', 'trunk', 'primary', 'secondary', 'secondary_link', 'tertiary'):
            buf_m = 7.5
        elif hw in ('residential', 'unclassified', 'service'):
            buf_m = 5.5
        elif hw in ('cycleway', 'footway', 'path', 'pedestrian', 'track', 'steps'):
            buf_m = 2.6
        else:
            continue
        road_buffers.append(line.buffer(buf_m / (111320.0 * cos_lat)))

    exclusions = [all_buildings_union.buffer(3.5 / (111320.0 * cos_lat))]
    exclusions.extend(road_buffers)
    exclusions.extend(waters)
    exclusions.extend(no_tree_areas)
    exclusion_union = unary_union(exclusions).buffer(0)

    grid = make_grid_index()
    records = []
    skipped_outside = 0
    skipped_building = 0
    skipped_spacing = 0

    def add_tree(lon, lat, genus, botanical, common, dbh_cm, source, height_override=None):
        nonlocal skipped_outside, skipped_building
        if not (math.isfinite(lon) and math.isfinite(lat)):
            return False
        pt = Point(lon, lat)
        if not tight_mask_prep.contains(pt):
            skipped_outside += 1
            return False
        if campus_building_prep.contains(pt) or all_buildings_prep.contains(pt):
            skipped_building += 1
            return False
        archetype = classify_archetype(genus, botanical, common)
        height, radius = estimate_dimensions(dbh_cm, archetype)
        if height_override is not None and math.isfinite(height_override) and 3.0 <= height_override <= 20.0:
            height = round(max(3.2, min(14.5, height_override)), 1)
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

    # 1. City of Edmonton trees strictly inside tight campus + rim mask.
    # Sort largest DBH first so mature landmark Elms & Spruces take precedence when thinning dense rows.
    edmonton_parsed = []
    for row in edmonton_rows:
        try:
            lon = float(row.get('longitude'))
            lat = float(row.get('latitude'))
        except (TypeError, ValueError):
            continue
        dbh = parse_number(row.get('diameter_breast_height'))
        edmonton_parsed.append((dbh or 0.0, lon, lat, row))
    edmonton_parsed.sort(key=lambda item: (-item[0], item[1], item[2]))

    for dbh, lon, lat, row in edmonton_parsed:
        if not tight_mask_prep.contains(Point(lon, lat)):
            skipped_outside += 1
            continue
        if grid_has_near(grid, lon, lat, EDMONTON_MIN_SPACING_M, ref_lat):
            skipped_spacing += 1
            continue
        add_tree(
            lon, lat,
            row.get('genus') or '',
            row.get('species_botanical') or '',
            row.get('species') or '',
            dbh if dbh > 0 else None,
            'edmonton',
        )

    # 2. OSM individual trees & tree rows strictly inside tight campus + rim mask.
    for lon, lat, tags in osm_trees:
        if not tight_mask_prep.contains(Point(lon, lat)):
            continue
        if grid_has_near(grid, lon, lat, OSM_DEDUPE_M, ref_lat):
            skipped_spacing += 1
            continue
        genus = tags.get('genus') or ''
        botanical = tags.get('species') or tags.get('taxon') or ''
        common = tags.get('species:en') or ''
        if not genus and not botanical:
            u = deterministic_unit(('osm_sp', round(lon, 6), round(lat, 6)))
            if tags.get('leaf_type') == 'needleleaved':
                _, genus, botanical, common = pick_from_mix(CAMPUS_CONIFER_MIX, u)
            else:
                _, genus, botanical, common = pick_from_mix(CAMPUS_SHADE_MIX, u)
        dbh = parse_number(tags.get('diameter'))
        height_override = parse_number(tags.get('height'))
        add_tree(lon, lat, genus, botanical, common, dbh, 'osm', height_override=height_override)

    for pts, tags in tree_rows:
        genus = tags.get('genus') or ''
        botanical = tags.get('species') or ''
        common = tags.get('species:en') or ''
        for lon, lat in interpolate_tree_row(pts, TREE_ROW_SPACING_M, ref_lon, ref_lat):
            if not tight_mask_prep.contains(Point(lon, lat)):
                continue
            if grid_has_near(grid, lon, lat, OSM_DEDUPE_M, ref_lat):
                skipped_spacing += 1
                continue
            g_use, b_use, c_use = genus, botanical, common
            if not g_use and not b_use:
                u = deterministic_unit(('osm_row', round(lon, 6), round(lat, 6)))
                if tags.get('leaf_type') == 'needleleaved':
                    _, g_use, b_use, c_use = pick_from_mix(CAMPUS_CONIFER_MIX, u)
                else:
                    _, g_use, b_use, c_use = pick_from_mix(CAMPUS_SHADE_MIX, u)
            add_tree(lon, lat, g_use, b_use, c_use, None, 'osm')

    # 3. Real on-campus tree crowns detected from Esri World Imagery z17 tiles!
    print('Detecting real on-campus tree crowns from Esri World Imagery (z17)...')
    campus_detected = detect_aerial_canopy_trees(
        core_campus, exclusion_union, grid,
        min_spacing_m=CANOPY_MIN_SPACING_M,
        max_count=MAX_CANOPY_TREES,
        ref_lat=ref_lat,
        kind='campus',
    )
    for lon, lat, genus, botanical, common, dbh in campus_detected:
        add_tree(lon, lat, genus, botanical, common, dbh, 'campus-canopy')
    print(f'  detected {len(campus_detected)} real on-campus trees')

    # 4. River-valley top escarpment rim trees (real canopy along the top crest just north of Saskatchewan Dr).
    print('Detecting river-valley top-edge rim trees...')
    rim_target = rim_strip
    if woodlands:
        wood_on_rim = rim_strip.intersection(unary_union(woodlands).buffer(12.0 / (111320.0 * cos_lat))).buffer(0)
        if not wood_on_rim.is_empty:
            rim_target = wood_on_rim
    rim_detected = detect_aerial_canopy_trees(
        rim_target, exclusion_union, grid,
        min_spacing_m=RIM_MIN_SPACING_M,
        max_count=MAX_RIM_TREES,
        ref_lat=ref_lat,
        kind='rim',
    )
    for lon, lat, genus, botanical, common, dbh in rim_detected:
        add_tree(lon, lat, genus, botanical, common, dbh, 'rim-woodland')
    print(f'  detected {len(rim_detected)} river-valley top-rim trees')

    records.sort(key=lambda r: (r['archetype'], r['lon'], r['lat']))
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
    print(f'  filtered outside campus+rim: {skipped_outside}, inside buildings: {skipped_building}, spacing/dedupe: {skipped_spacing}')
    print('  by source:', dict(by_source))
    print('  by archetype:', dict(by_arch))

    if args.report:
        core_prep = prep(core_campus)
        rim_prep = prep(rim_strip)
        on_core = sum(1 for r in records if core_prep.contains(Point(r['lon'], r['lat'])))
        on_rim = sum(1 for r in records if rim_prep.contains(Point(r['lon'], r['lat'])))
        zones = {
            'Main Quad (53.5255..53.5285, -113.527..-113.522)': lambda r: 53.5255 <= r['lat'] <= 53.5285 and -113.527 <= r['lon'] <= -113.522,
            'Arts / Tory / HUB (53.525..53.529, -113.522..-113.518)': lambda r: 53.525 <= r['lat'] <= 53.529 and -113.522 <= r['lon'] <= -113.518,
            'SUB / Lister / West (53.521..53.527, -113.5335..-113.527)': lambda r: 53.521 <= r['lat'] <= 53.527 and -113.5335 <= r['lon'] <= -113.527,
            'Health Sciences / South (<53.522)': lambda r: r['lat'] < 53.522,
            'River Valley Top Rim (>53.5285)': lambda r: r['lat'] > 53.5285,
        }
        print(f'Coverage split: {on_core} inside core campus hull, {on_rim} on river-valley top rim')
        for name, pred in zones.items():
            print(f'  {name}: {sum(1 for r in records if pred(r))}')
        # Exact triangle budget matching MapApp/client/trees3d.mts sculpted archetypes (+2 tris/tree shadow quad):
        tris_per_arch = {'elm': 238, 'spruce': 206, 'pine': 216, 'broadleaf': 226, 'poplar': 192, 'ornamental': 184}
        total_tris = sum(count * (tris_per_arch[arch] + 2) for arch, count in by_arch.items())
        print(f'Estimated total rendered tree triangles (incl. ground shadows): {total_tris:,}')
        print('Top 15 species:')
        for name, count in species_counts.most_common(15):
            print(f'  {count:4d}  {name}')


if __name__ == '__main__':
    main()
