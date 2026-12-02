"""Fetch the Capital Line LRT tracks and platforms near UAlberta from OSM Overpass.

Usage: python3 tools/build-lrt.py

Writes a compact GeoJSON FeatureCollection to MapApp/wwwroot/campus-lrt.geojson
covering the 114 St LRT median tracks, crossovers, bridges, and the
Health Sciences/Jubilee station platform.
"""
import json
import sys
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'MapApp/wwwroot/campus-lrt.geojson'

# Slightly wider than campus_bounds so the 114 St LRT corridor connects smoothly at edges.
BBOX = (53.516, -113.536, 53.532, -113.514)  # south, west, north, east

OVERPASS_ENDPOINTS = [
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
]

KEEP_TAGS = (
    'name',
    'railway',
    'public_transport',
    'service',
    'tunnel',
    'bridge',
    'layer',
    'operator',
    'network',
    'gauge',
    'light_rail',
)


def build_query(bbox: tuple[float, float, float, float]) -> str:
    s, w, n, e = bbox
    box = f'{s},{w},{n},{e}'
    return f"""[out:json][timeout:25];
(
  way["railway"="light_rail"]({box});
  way["railway"="platform"]({box});
  way["public_transport"="platform"]["light_rail"="yes"]({box});
  way["public_transport"="platform"]["railway"]({box});
);
out body geom;"""


def fetch_overpass(query: str) -> dict:
    payload = urllib.parse.urlencode({'data': query}).encode('utf-8')
    errors: list[str] = []
    for url in OVERPASS_ENDPOINTS:
        req = urllib.request.Request(url, data=payload, headers={'User-Agent': 'ualberta-map/1.0'})
        try:
            with urllib.request.urlopen(req, timeout=30) as response:
                return json.loads(response.read().decode('utf-8'))
        except Exception as exc:
            errors.append(f'{url}: {exc}')
    raise RuntimeError('All Overpass endpoints failed:\n  ' + '\n  '.join(errors))


def to_geojson(data: dict) -> dict:
    features: list[dict] = []
    seen: set[str] = set()
    for el in data.get('elements', []):
        if el.get('type') != 'way':
            continue
        fid = f"way/{el['id']}"
        if fid in seen:
            continue
        seen.add(fid)
        geom = el.get('geometry') or []
        coords = [[round(pt['lon'], 6), round(pt['lat'], 6)] for pt in geom]
        if len(coords) < 2:
            continue
        tags = el.get('tags') or {}
        is_platform = tags.get('railway') == 'platform' or tags.get('public_transport') == 'platform'
        is_closed = len(coords) >= 4 and coords[0] == coords[-1]
        if is_platform and is_closed:
            geometry = {'type': 'Polygon', 'coordinates': [coords]}
        else:
            geometry = {'type': 'LineString', 'coordinates': coords}
        props: dict[str, str] = {'@id': fid}
        for key in KEEP_TAGS:
            if key in tags:
                props[key] = str(tags[key])
        features.append({'type': 'Feature', 'properties': props, 'geometry': geometry})
    features.sort(key=lambda f: f['properties']['@id'])
    return {'type': 'FeatureCollection', 'features': features}


def main() -> int:
    data = fetch_overpass(build_query(BBOX))
    fc = to_geojson(data)
    OUT.write_text(json.dumps(fc, separators=(',', ':')) + '\n', encoding='utf-8')
    tracks = sum(1 for f in fc['features'] if f['properties'].get('railway') == 'light_rail')
    surface = sum(
        1 for f in fc['features']
        if f['properties'].get('railway') == 'light_rail'
        and f['properties'].get('tunnel') != 'yes'
        and int(f['properties'].get('layer', '0')) >= 0
    )
    platforms = sum(
        1 for f in fc['features']
        if f['properties'].get('railway') == 'platform' or f['properties'].get('public_transport') == 'platform'
    )
    size_kb = OUT.stat().st_size / 1024
    print(f'Wrote {OUT.relative_to(ROOT)} ({size_kb:.1f} KB): {tracks} tracks ({surface} surface/bridge), {platforms} platform(s)')
    return 0


if __name__ == '__main__':
    sys.exit(main())
