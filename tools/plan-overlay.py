"""Render a hand-traced floor plan over its OSM building footprint for review.

Usage: python tools/plan-overlay.py <key> [out.png]
  e.g. python tools/plan-overlay.py csc /tmp/csc-overlay.png

Reads tools/<key>-spaces.json (SVG-frame drawing, CSC style) and the built
MapApp/wwwroot/indoor/<key>/map.json (building name, bounds, crop). Draws:
  grey fill + blue dashed line  OSM footprint(s) from MapApp/wwwroot/map.geojson
  light fill                    the plan's own footprint
  dark/light polygons           rooms, labelled with their code
  grey lines / black lines      interior walls / exterior outline
  blue numbers                  SVG coordinate ruler (every 50 units)
Needs ImageMagick (`magick`) to rasterise; otherwise only the .svg is written.
Pass extra OSM building names with OVERLAY_EXTRA="Athabasca Hall;Other".
"""
import json, os, shutil, subprocess, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
key = sys.argv[1] if len(sys.argv) > 1 else 'csc'
out_png = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(f'{key}-overlay.png')

src = json.loads((ROOT / f'tools/{key}-spaces.json').read_text(encoding='utf-8'))
built = json.loads((ROOT / f'MapApp/wwwroot/indoor/{key}/map.json').read_text(encoding='utf-8'))
geo = json.loads((ROOT / 'MapApp/wwwroot/map.geojson').read_text(encoding='utf-8'))
x0, y0, x1, y1 = src['frame']['crop']
flip = src['frame']['flipX']
(S, W), (N, E) = built['bounds']


def to_svg(lon, lat):
    """Inverse of IndoorRouter.toGeo (linear crop) plus the SVG flip."""
    px = x0 + (N - lat) / (N - S) * (x1 - x0)
    py = y0 + (E - lon) / (E - W) * (y1 - y0)
    return flip - py, px


names = {built['building'], *filter(None, os.environ.get('OVERLAY_EXTRA', '').split(';'))}
osm = {f['properties']['name']: [to_svg(*c) for c in f['geometry']['coordinates'][0]]
       for f in geo['features']
       if f.get('properties', {}).get('name') in names and f['geometry']['type'] == 'Polygon'}

pts = lambda p: ' '.join(f'{x:.1f},{y:.1f}' for x, y in p)
xs = [p[0] for p in src['footprint']]; ys = [p[1] for p in src['footprint']]
vx, vy = min(xs) - 50, min(ys) - 40
vw = vh = max(max(xs) - min(xs), max(ys) - min(ys)) + 100
o = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{vx} {vy} {vw} {vh}" width="1600" height="1600">',
     f'<rect x="{vx}" y="{vy}" width="{vw}" height="{vh}" fill="#fbfdf6"/>']
o += [f'<polygon points="{pts(p)}" fill="#d3d4cf"/>' for p in osm.values()]
o.append(f'<polygon points="{pts(src["footprint"])}" fill="#f2f1ed" fill-opacity="0.85"/>')
for s in src['spaces']:
    if 'polygon' not in s:
        continue
    fill = '#4b4d4a' if s.get('fill') == 'dark' else '#c9c8c3'
    o.append(f'<polygon points="{pts(s["polygon"])}" fill="{fill}"/>')
    sx = [p[0] for p in s['polygon']]; sy = [p[1] for p in s['polygon']]
    o.append(f'<text font-family="Helvetica" font-size="9" fill="#fff" text-anchor="middle" '
             f'x="{(min(sx) + max(sx)) / 2}" y="{(min(sy) + max(sy)) / 2}">{s.get("code") or ""}</text>')
o += [f'<polyline points="{pts(w)}" fill="none" stroke="#8b8f8a" stroke-width="2"/>' for w in src['walls']]
o += [f'<polyline points="{pts(w)}" fill="none" stroke="#111" stroke-width="3"/>' for w in src['outline']]
o += [f'<polygon points="{pts(p)}" fill="none" stroke="#06f" stroke-dasharray="4 2"/>' for p in osm.values()]
for g in range(int(vx // 50 * 50), int(vx + vw), 50):
    o.append(f'<text font-family="Helvetica" font-size="8" fill="#06f" x="{g}" y="{vy + 10}">{g}</text>')
for g in range(int(vy // 50 * 50), int(vy + vh), 50):
    o.append(f'<text font-family="Helvetica" font-size="8" fill="#06f" x="{vx + 2}" y="{g}">{g}</text>')
o.append('</svg>')

svg = out_png.with_suffix('.svg')
svg.write_text('\n'.join(o), encoding='utf-8')
if shutil.which('magick'):
    font = '/System/Library/Fonts/Helvetica.ttc'
    subprocess.run(['magick', *(['-font', font] if Path(font).exists() else []), str(svg), str(out_png)], check=True)
    print(f'Wrote {out_png}')
else:
    print(f'Wrote {svg} (install ImageMagick for a PNG)')
for name, p in osm.items():
    print(name, 'OSM corners (SVG):', [(round(x, 1), round(y, 1)) for x, y in p])
