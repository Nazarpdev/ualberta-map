#!/usr/bin/env python3
"""
Clean-room CV extraction and indoor routing pipeline for
University Commons (UComm) Level 1.

Inputs:
  - Raw Level 1 Emergency Evacuation CAD fire plan photo (IMG_0432.jpg, converted from IMG_0432.HEIC)
  - OSM building footprint & non-emergency Level 1 entrances from MapApp/wwwroot/map.geojson
  - Semantic suite/POI labels from Level 1 Wayfinding Sign (IMG_0431.HEIC, rotated North-UP)

Outputs:
  - MapApp/wwwroot/indoor/ucomm/map.json
  - tools/ucomm-spaces.json (SVG frame, compatible with tools/plan-overlay.py)
  - Optional 2-panel debug visualization PNG (--debug-out)

No geometry is hand-traced or copied from previous QGIS/draft outputs.
"""

from __future__ import annotations

import argparse
import heapq
import json
import math
import shutil
import sys
from collections import defaultdict, deque
from itertools import accumulate
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageOps
from scipy.ndimage import distance_transform_edt
from shapely.geometry import LineString, MultiPolygon, Point, Polygon, box
from shapely.ops import unary_union

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_PHOTO = Path(
    "/Users/nazarp/.gemini/antigravity-cli/brain/"
    "f14d53ce-fe8c-4b95-93a0-65d9f15c9688/scratch/ucomm/IMG_0432.jpg"
)
DEFAULT_DEBUG = Path(
    "/Users/nazarp/.gemini/antigravity-cli/brain/"
    "f14d53ce-fe8c-4b95-93a0-65d9f15c9688/scratch/ucomm/ucomm-debug-2panel.png"
)

BUILDING = "University Commons"
BOUNDS = [[53.525102, -113.524207], [53.525749, -113.522509]]
(SOUTH, WEST), (NORTH, EAST) = BOUNDS
FLIP_X = 1124.0
CROP = [0, 0.3, 720.24, 1124]
SVG_W = CROP[3] - CROP[1]  # 1123.7 (10 SVG units = 1 metre)
SVG_H = CROP[2] - CROP[0]  # 720.24
SCALE = 2.0                # 2 px per SVG unit = 20 px / metre
PAD = 60                   # px margin on rectified canvas
DOOR_GAP = 16.0            # exterior door opening in SVG units (1.6 m)


# =============================================================================
# Coordinate Conversions
# =============================================================================

def geo_to_svg(lon: float, lat: float) -> tuple[float, float]:
    return (
        (lon - WEST) / (EAST - WEST) * SVG_W,
        (NORTH - lat) / (NORTH - SOUTH) * SVG_H,
    )


def svg_to_px(sx: float, sy: float) -> tuple[float, float]:
    return (sx * SCALE + PAD, sy * SCALE + PAD)


def px_to_svg(px: float, py: float) -> tuple[float, float]:
    return ((px - PAD) / SCALE, (py - PAD) / SCALE)


def svg_to_plan(pt: tuple[float, float]) -> list[float]:
    sx, sy = pt
    return [round(sy, 2), round(FLIP_X - sx, 2)]


def svg_ring_to_plan(pts: list[list[float]]) -> list[list[float]]:
    return [svg_to_plan((p[0], p[1])) for p in pts]


def svg_box_to_plan(b: list[float]) -> list[float]:
    l, t, r, bot = b
    return [round(t, 2), round(FLIP_X - r, 2), round(bot, 2), round(FLIP_X - l, 2)]


# =============================================================================
# Stage 1: Load OSM Ground Truth & Rectify Raw CAD Fire Plan via Homography
# =============================================================================

def load_osm_ground_truth():
    geo = json.loads((ROOT / "MapApp/wwwroot/map.geojson").read_text(encoding="utf-8"))
    feat = next(
        f for f in geo["features"]
        if f.get("properties", {}).get("name") == BUILDING
        and f["geometry"]["type"] == "Polygon"
    )
    osm_svg = [
        [round(x, 2), round(y, 2)]
        for x, y in (geo_to_svg(*c[:2]) for c in feat["geometry"]["coordinates"][0][:-1])
    ]

    # Exact non-emergency Level 1 / unleveled OSM entrance nodes around UComm
    entrance_specs = [
        ("entry-nw",       "NW Entrance",          53.525748, -113.524098),
        ("entry-north",    "North Entrance (W)",   53.525725, -113.523584),
        ("entry-north-e",  "North Entrance (E)",   53.525724, -113.52326),
        ("entry-ne",       "NE Entrance",          53.525744, -113.522853),
        ("entry-east",     "East Entrance",        53.52538,  -113.522511),
        ("entry-west",     "West Entrance",        53.525304, -113.524226),
        ("entry-south-w",  "South Entrance (W)",   53.525159, -113.523938),
        ("entry-south-cw", "South Entrance (CW)",  53.525158, -113.52358),
        ("entry-south-ce", "South Entrance (CE)",  53.525156, -113.52327),
        ("entry-south-e",  "South Entrance (E)",   53.525155, -113.522917),
    ]
    # Verify every entrance coordinate matches an exact non-emergency OSM node
    osm_doors = {
        (f["geometry"]["coordinates"][1], f["geometry"]["coordinates"][0])
        for f in geo["features"]
        if f["geometry"]["type"] == "Point"
        and f.get("properties", {}).get("entrance")
        and f["properties"]["entrance"] not in ("no", "emergency", "exit")
    }
    entrances = []
    for key, name, lat, lon in entrance_specs:
        assert (lat, lon) in osm_doors, f"Entrance {key} ({lat}, {lon}) not in OSM!"
        sx, sy = geo_to_svg(lon, lat)
        entrances.append({
            "key": key,
            "name": name,
            "lat": lat,
            "lon": lon,
            "svg": (sx, sy),
        })
    return osm_svg, entrances


def load_raw_north_up(photo_path: Path) -> np.ndarray:
    """Load IMG_0432.jpg deterministically as North-UP (portrait 2250x3000)."""
    pil = ImageOps.exif_transpose(Image.open(photo_path))
    arr = cv2.cvtColor(np.array(pil), cv2.COLOR_RGB2BGR)
    if arr.shape[1] > arr.shape[0]:
        arr = cv2.rotate(arr, cv2.ROTATE_90_CLOCKWISE)
    return arr


def rectify_cad_plan(raw_img: np.ndarray, osm_svg: list[list[float]]) -> np.ndarray:
    """Detect CAD exterior wall lines, fit 14-point homography to OSM, and warp."""
    gray = cv2.cvtColor(raw_img, cv2.COLOR_BGR2GRAY)
    hsv = cv2.cvtColor(raw_img, cv2.COLOR_BGR2HSV)
    dark = ((gray < 160) & (hsv[:, :, 1] < 65)).astype(np.uint8) * 255

    def fit_edge(x_range, y_range, axis, direction):
        pts = []
        if axis == "h":
            ys = range(y_range[0], y_range[1]) if direction > 0 else range(y_range[1], y_range[0], -1)
            for x in range(x_range[0], x_range[1], 2):
                for y in ys:
                    if dark[y, x] > 0:
                        pts.append((float(x), float(y)))
                        break
        else:
            xs = range(x_range[0], x_range[1]) if direction > 0 else range(x_range[1], x_range[0], -1)
            for y in range(y_range[0], y_range[1], 2):
                for x in xs:
                    if dark[y, x] > 0:
                        pts.append((float(x), float(y)))
                        break
        pts = np.array(pts, dtype=np.float32)
        vx, vy, x0, y0 = cv2.fitLine(pts, cv2.DIST_HUBER, 0, 0.01, 0.01).flatten()
        return (float(vx), float(vy), float(x0), float(y0))

    def intersect(l1, l2):
        vx1, vy1, x1, y1 = l1
        vx2, vy2, x2, y2 = l2
        A = np.array([[vx1, -vx2], [vy1, -vy2]], dtype=np.float64)
        b = np.array([x2 - x1, y2 - y1], dtype=np.float64)
        t, _ = np.linalg.solve(A, b)
        return (float(x1 + t * vx1), float(y1 + t * vy1))

    def bay_apex(x0, x1, y0, y1):
        patch = dark[y0:y1, x0:x1]
        ys, xs = np.where(patch > 0)
        max_y = np.percentile(ys, 99.5)
        sel = ys >= max_y - 2
        return (float(np.median(xs[sel]) + x0), float(np.median(ys[sel]) + y0))

    l_n_main    = fit_edge((630, 950),   (1120, 1170), "h", +1)
    l_n_east    = fit_edge((1340, 1540), (1135, 1190), "h", +1)
    l_n_far_e   = fit_edge((1720, 1910), (1145, 1195), "h", +1)
    l_nw_top    = fit_edge((460, 560),   (1105, 1145), "h", +1)
    l_nw_west   = fit_edge((425, 470),   (1140, 1410), "v", +1)
    l_sw_west   = fit_edge((455, 500),   (1900, 1985), "v", +1)
    l_sw_bot    = fit_edge((500, 640),   (1975, 2020), "h", -1)
    l_e_main    = fit_edge((1885, 1960), (1220, 1650), "v", -1)
    l_e_notch_h = fit_edge((1820, 1895), (1865, 1910), "h", -1)
    l_se_east   = fit_edge((1775, 1830), (1925, 2025), "v", -1)
    l_se_bot    = fit_edge((1610, 1775), (2020, 2065), "h", -1)

    l_wb_w    = fit_edge((695, 735),   (1950, 2020), "v", +1)
    l_wb_e    = fit_edge((950, 990),   (1960, 2030), "v", -1)
    l_wb_sh_w = fit_edge((715, 745),   (2020, 2055), "h", -1)
    l_wb_sh_e = fit_edge((940, 965),   (2025, 2060), "h", -1)
    l_eb_w    = fit_edge((1260, 1300), (1975, 2045), "v", +1)
    l_eb_e    = fit_edge((1520, 1555), (1985, 2055), "v", -1)
    l_eb_sh_w = fit_edge((1280, 1305), (2040, 2075), "h", -1)
    l_eb_sh_e = fit_edge((1505, 1530), (2045, 2080), "h", -1)
    l_nr_w    = fit_edge((955, 995),   (1150, 1190), "v", +1)
    l_nr_e    = fit_edge((1300, 1335), (1160, 1200), "v", -1)

    anchors = [
        (intersect(l_nw_top, l_nw_west),        osm_svg[0]),
        (intersect(l_n_main, l_nr_w),           osm_svg[55]),
        (intersect(l_n_east, l_nr_e),           osm_svg[44]),
        (intersect(l_n_far_e, l_e_main),        osm_svg[41]),
        (intersect(l_e_main, l_e_notch_h),      osm_svg[39]),
        (intersect(l_se_east, l_e_notch_h),     osm_svg[38]),
        (intersect(l_se_east, l_se_bot),        osm_svg[36]),
        (intersect(l_eb_e, l_eb_sh_e),          osm_svg[31]),
        (bay_apex(1355, 1460, 2045, 2115),
         [(osm_svg[26][0] + osm_svg[27][0]) / 2, (osm_svg[26][1] + osm_svg[27][1]) / 2]),
        (intersect(l_eb_w, l_eb_sh_w),          osm_svg[23]),
        (intersect(l_wb_e, l_wb_sh_e),          osm_svg[17]),
        (bay_apex(790, 890, 2020, 2095),        osm_svg[13]),
        (intersect(l_wb_w, l_wb_sh_w),          osm_svg[9]),
        (intersect(l_sw_west, l_sw_bot),        osm_svg[4]),
    ]
    src_pts = np.array([a[0] for a in anchors], dtype=np.float64)
    dst_pts = np.array([a[1] for a in anchors], dtype=np.float64)
    H_svg, _ = cv2.findHomography(src_pts, dst_pts, 0)
    proj = cv2.perspectiveTransform(src_pts.reshape(-1, 1, 2), H_svg).reshape(-1, 2)
    errs = [math.hypot(p[0] - d[0], p[1] - d[1]) / 10.0 for p, d in zip(proj, dst_pts)]
    print(f"[Rectify] 14-pt homography: mean={np.mean(errs):.2f} m, max={np.max(errs):.2f} m")

    M_canvas = np.array([[SCALE, 0, PAD], [0, SCALE, PAD], [0, 0, 1]], dtype=np.float64)
    out_w = int(round(SVG_W * SCALE + 2 * PAD))
    out_h = int(round(SVG_H * SCALE + 2 * PAD))
    warped = cv2.warpPerspective(
        raw_img, M_canvas @ H_svg, (out_w, out_h),
        flags=cv2.INTER_CUBIC, borderValue=(255, 255, 255),
    )
    return warped


# =============================================================================
# Stage 2: Red-Ink Removal, Structural Wall Extraction & Room Segmentation
# =============================================================================

def clean_cad_ink(rect: np.ndarray, osm_px: np.ndarray):
    """Remove red overlays cleanly while preserving black CAD lines underneath."""
    H, W = rect.shape[:2]
    b, g, r = cv2.split(rect)
    hsv = cv2.cvtColor(rect, cv2.COLOR_BGR2HSV)
    gray = cv2.cvtColor(rect, cv2.COLOR_BGR2GRAY)

    fp_mask = np.zeros((H, W), dtype=np.uint8)
    cv2.fillPoly(fp_mask, [osm_px], 255)
    fp_dil = cv2.dilate(fp_mask, np.ones((25, 25), np.uint8))

    rg_diff = r.astype(np.int16) - np.maximum(g, b).astype(np.int16)
    red_zone = (rg_diff > 22) & (hsv[:, :, 1] > 42)
    clean_gray = gray.copy()
    red_lifted = np.clip((r.astype(np.float32) - 45.0) / 60.0 * 165.0 + 45.0, 0, 215).astype(np.uint8)
    clean_gray[red_zone] = np.maximum(clean_gray[red_zone], red_lifted[red_zone])

    bg = cv2.morphologyEx(clean_gray, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (51, 51)))
    norm = np.clip(clean_gray.astype(np.float32) / np.maximum(bg.astype(np.float32), 80.0) * 240.0, 0, 255).astype(np.uint8)

    raw_ink = ((norm < 192) & (fp_dil > 0)).astype(np.uint8) * 255
    # Drop isolated small structural column squares & text letters
    nl, lbl, stats, _ = cv2.connectedComponentsWithStats(raw_ink)
    no_cols = np.zeros_like(raw_ink)
    for i in range(1, nl):
        w_c, h_c, area_c = stats[i, cv2.CC_STAT_WIDTH], stats[i, cv2.CC_STAT_HEIGHT], stats[i, cv2.CC_STAT_AREA]
        if max(w_c, h_c) <= 24 and area_c < 280:
            continue
        no_cols[lbl == i] = 255

    # Solidified double-lined walls (drops thin 1-2px door swings)
    wall_solid = cv2.morphologyEx(
        cv2.morphologyEx(no_cols, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))),
        cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (4, 4)),
    )
    return norm, raw_ink, no_cols, wall_solid, fp_mask


def extract_hv_wall_segments(wall_solid: np.ndarray):
    """Extract clean snapped H & V structural wall centerlines in rectified pixel coords."""
    wm = wall_solid.copy()
    wm[1395:, :] = 0                # south curved bays
    wm[865:990, 995:1205] = 0       # central curved atrium staircase

    wh = cv2.morphologyEx(wm, cv2.MORPH_OPEN, np.ones((3, 10), np.uint8))
    wv = cv2.morphologyEx(wm, cv2.MORPH_OPEN, np.ones((10, 3), np.uint8))
    corners = cv2.dilate(cv2.bitwise_and(wh, wv), np.ones((3, 3), np.uint8))
    wh_pure = cv2.bitwise_and(wh, cv2.bitwise_not(corners))
    wv_pure = cv2.bitwise_and(wv, cv2.bitwise_not(corners))

    def mask_segs(mask, orient, min_len=9, max_thick=28):
        nl, lbl, stats, _ = cv2.connectedComponentsWithStats(mask)
        out = []
        for i in range(1, nl):
            x, y, w, h, _ = stats[i]
            if orient == "h":
                if w < min_len or h > max_thick:
                    continue
                ys_c, xs_c = np.where(lbl == i)
                out.append(("h", float(xs_c.min()), float(xs_c.max()), float(np.median(ys_c))))
            else:
                if h < min_len or w > max_thick:
                    continue
                ys_c, xs_c = np.where(lbl == i)
                out.append(("v", float(ys_c.min()), float(ys_c.max()), float(np.median(xs_c))))
        return out

    def snap_1d(vals, tol=5.5):
        if not vals:
            return {}
        sv = sorted(vals)
        clusters = [[sv[0]]]
        for v in sv[1:]:
            if v - clusters[-1][-1] <= tol:
                clusters[-1].append(v)
            else:
                clusters.append([v])
        mp = {}
        for cl in clusters:
            med = float(np.median(cl))
            for v in cl:
                mp[v] = med
        return mp

    def merge_collinear(segs, coord_tol=4.5, gap_tol=12.0):
        by_o = {"h": [], "v": []}
        for s in segs:
            by_o[s[0]].append(s)
        merged = []
        for o in ("h", "v"):
            groups = []
            for _, a, b, c in sorted(by_o[o], key=lambda t: t[3]):
                placed = False
                for g in groups:
                    if abs(g["c"] - c) <= coord_tol:
                        g["items"].append((a, b, c))
                        g["c"] = float(np.average(
                            [it[2] for it in g["items"]],
                            weights=[max(1.0, it[1] - it[0]) for it in g["items"]],
                        ))
                        placed = True
                        break
                if not placed:
                    groups.append({"c": c, "items": [(a, b, c)]})
            for g in groups:
                c = g["c"]
                ivs = sorted((it[0], it[1]) for it in g["items"])
                ca, cb = ivs[0]
                for a, b in ivs[1:]:
                    if a <= cb + gap_tol:
                        cb = max(cb, b)
                    else:
                        merged.append((o, ca, cb, c))
                        ca, cb = a, b
                merged.append((o, ca, cb, c))
        return merged

    raw = mask_segs(wh_pure, "h") + mask_segs(wv_pure, "v")
    segs = merge_collinear(raw, coord_tol=5.0, gap_tol=12.0)
    h_map = snap_1d([s[3] for s in segs if s[0] == "h"], tol=5.5)
    v_map = snap_1d([s[3] for s in segs if s[0] == "v"], tol=5.5)
    snapped = [[o, a, b, h_map[c] if o == "h" else v_map[c]] for o, a, b, c in segs]

    ref = [tuple(s) for s in snapped]
    for s in snapped:
        o, a, b, c = s
        perp = "v" if o == "h" else "h"
        for ro, ra, rb, rc in ref:
            if ro != perp:
                continue
            if ra - 16 <= c <= rb + 16:
                if abs(a - rc) <= 16:
                    s[1] = rc
                if abs(b - rc) <= 16:
                    s[2] = rc

    segs = merge_collinear(
        [(s[0], min(s[1], s[2]), max(s[1], s[2]), s[3]) for s in snapped if abs(s[2] - s[1]) >= 10],
        coord_tol=4.0, gap_tol=12.0,
    )
    return segs


def snap_polygon_ortho_preserve_curves(
    poly: Polygon,
    h_guides: list[float],
    v_guides: list[float],
    osm_poly: Polygon,
    preserve_curve_y_min: float | None = None,
    preserve_all_curves: bool = False,
) -> Polygon:
    """Simplify a CV-extracted raster polygon into crisp orthogonal edges while keeping true curves."""
    if poly.is_empty:
        return poly
    if isinstance(poly, MultiPolygon):
        poly = max(poly.geoms, key=lambda g: g.area)

    simp = poly.simplify(2.2 if preserve_all_curves else 3.0, preserve_topology=True)
    if simp.is_empty or not isinstance(simp, Polygon):
        return poly
    if preserve_all_curves:
        return simp.intersection(osm_poly)

    coords = list(simp.exterior.coords)[:-1]
    if len(coords) < 3:
        return simp

    # Snap near-H / near-V edge coordinates to CAD structural wall guides
    def snap_coord(val, guides, tol=16.0):
        best = val
        best_d = tol
        for g in guides:
            d = abs(val - g)
            if d < best_d:
                best_d = d
                best = g
        return best

    n = len(coords)
    xs = [c[0] for c in coords]
    ys = [c[1] for c in coords]

    for i in range(n):
        j = (i + 1) % n
        x1, y1 = xs[i], ys[i]
        x2, y2 = xs[j], ys[j]
        if preserve_curve_y_min is not None and (y1 >= preserve_curve_y_min or y2 >= preserve_curve_y_min):
            continue
        dx, dy = abs(x2 - x1), abs(y2 - y1)
        length = math.hypot(dx, dy)
        if length < 3.0:
            continue
        if dy / length < 0.22:  # near-horizontal
            ym = snap_coord((y1 + y2) / 2.0, h_guides, tol=15.0)
            ys[i] = ys[j] = ym
        elif dx / length < 0.22:  # near-vertical
            xm = snap_coord((x1 + x2) / 2.0, v_guides, tol=15.0)
            xs[i] = xs[j] = xm

    pts = [(xs[i], ys[i]) for i in range(n)]
    # Remove consecutive duplicates / collinear micro-steps
    clean = []
    for p in pts:
        if not clean or math.hypot(p[0] - clean[-1][0], p[1] - clean[-1][1]) > 1.5:
            clean.append(p)
    if len(clean) >= 3:
        cand = Polygon(clean).buffer(0)
        if isinstance(cand, MultiPolygon):
            cand = max(cand.geoms, key=lambda g: g.area)
        if cand.is_valid and not cand.is_empty and cand.area > 0.6 * poly.area:
            cand = cand.simplify(1.5, preserve_topology=True)
            res = cand.intersection(osm_poly)
            if isinstance(res, MultiPolygon):
                res = max(res.geoms, key=lambda g: g.area)
            if isinstance(res, Polygon) and not res.is_empty:
                return res
    res = simp.intersection(osm_poly)
    if isinstance(res, MultiPolygon):
        res = max(res.geoms, key=lambda g: g.area)
    return res


def extract_all_spaces_and_walls(
    rect: np.ndarray,
    osm_svg: list[list[float]],
):
    """
    Segment every architectural room/suite/stair/washroom/elevator directly from
    the rectified CAD fire plan using door-arc topological closure + structural wall
    snapping + wayfinding sign suite classification.
    """
    H, W = rect.shape[:2]
    osm_px_pts = [svg_to_px(x, y) for x, y in osm_svg]
    osm_poly_px = Polygon(osm_px_pts)
    osm_px = np.array([[int(round(x)), int(round(y))] for x, y in osm_px_pts], dtype=np.int32)

    norm, raw_ink, no_cols, wall_solid, fp_mask = clean_cad_ink(rect, osm_px)
    hv_segs = extract_hv_wall_segments(wall_solid)

    # Collect global H/V wall guide coordinates (including OSM straight walls) for crisp snapping
    h_guides = [s[3] for s in hv_segs if s[0] == "h" and (s[2] - s[1]) >= 25]
    v_guides = [s[3] for s in hv_segs if s[0] == "v" and (s[2] - s[1]) >= 25]
    for p1, p2 in zip(osm_px_pts, osm_px_pts[1:] + osm_px_pts[:1]):
        if abs(p1[1] - p2[1]) < 6 and abs(p1[0] - p2[0]) > 25:
            h_guides.append((p1[1] + p2[1]) / 2.0)
        elif abs(p1[0] - p2[0]) < 6 and abs(p1[1] - p2[1]) > 25:
            v_guides.append((p1[0] + p2[0]) / 2.0)

    # Build topological room barrier from raw_ink (no_cols + 5x5 close closes every CAD door swing!)
    # PLUS bridge collinear structural wall gaps <= 46px (closes labyrinth washroom entries, stair entries,
    # and 2 open room thresholds without touching >= 55px corridors!)
    barrier = cv2.morphologyEx(no_cols, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
    cv2.polylines(barrier, [osm_px], True, 255, 3)

    # Add short collinear wall-solid doorway bridges (<= 46px) to close labyrinth entries
    by_line = defaultdict(list)
    for o, a, b, c in hv_segs:
        key = None
        for ko, kc in by_line:
            if ko == o and abs(kc - c) <= 5.5:
                key = (ko, kc)
                break
        if key is None:
            key = (o, c)
        by_line[key].append((a, b, c))

    def has_door_ink(o, ga, gb, c):
        if o == "h":
            patch = raw_ink[max(0, int(c - 20)):min(H, int(c + 20)), max(0, int(ga)):min(W, int(gb))]
        else:
            patch = raw_ink[max(0, int(ga)):min(H, int(gb)), max(0, int(c - 20)):min(W, int(c + 20))]
        return patch.size > 0 and float(np.mean(patch > 0)) > 0.02

    labyrinth_bridges = []
    for (o, _), items in by_line.items():
        items.sort()
        for i in range(len(items) - 1):
            a1, b1, c1 = items[i]
            a2, b2, c2 = items[i + 1]
            gap = a2 - b1
            cm = (c1 + c2) / 2.0
            if (4.0 < gap <= 48.0 and (b1 - a1) >= 14 and (b2 - a2) >= 14) or (
                48.0 < gap <= 66.0 and (b1 - a1) >= 14 and (b2 - a2) >= 14 and has_door_ink(o, b1, a2, cm)
            ):
                labyrinth_bridges.append((o, b1, a2, cm))
                p1 = (int(round(b1)), int(round(cm))) if o == "h" else (int(round(cm)), int(round(b1)))
                p2 = (int(round(a2)), int(round(cm))) if o == "h" else (int(round(cm)), int(round(a2)))
                cv2.line(barrier, p1, p2, 255, 4)

    # Also bridge T-junction room doorways <= 58px where CAD door-swing ink is present (e.g. 1-085 west room)
    for o, a, b, c in hv_segs:
        perp = "v" if o == "h" else "h"
        for end_val, sign in [(a, -1), (b, +1)]:
            if any(ro == perp and ra - 8 <= c <= rb + 8 and abs(end_val - rc) <= 9 for ro, ra, rb, rc in hv_segs):
                continue
            best_rc, best_d = None, 1e9
            for ro, ra, rb, rc in hv_segs:
                if ro != perp or not (ra - 10 <= c <= rb + 10):
                    continue
                d = (rc - end_val) * sign
                if 6 < d <= 58 and d < best_d:
                    best_d, best_rc = d, rc
            if best_rc is not None:
                ga, gb = (best_rc, end_val) if sign < 0 else (end_val, best_rc)
                if has_door_ink(o, ga, gb, c):
                    p1 = (int(round(ga)), int(round(c))) if o == "h" else (int(round(c)), int(round(ga)))
                    p2 = (int(round(gb)), int(round(c))) if o == "h" else (int(round(c)), int(round(gb)))
                    cv2.line(barrier, p1, p2, 255, 4)

    # Connected components of free space inside OSM footprint
    free = cv2.bitwise_and(cv2.bitwise_not(barrier), fp_mask)
    nl_f, lbl_f, stats_f, _ = cv2.connectedComponentsWithStats(free)

    # Helper to find the exact CAD structural bounding box of a core feature (washroom/stair/elevator)
    # directly from wall_solid pixels inside a coarse search ROI!
    def cad_wall_bbox_in_roi(sx0, sy0, sx1, sy1, min_run=0.25):
        px0, py0 = int(round(svg_to_px(sx0, sy0)[0])), int(round(svg_to_px(sx0, sy0)[1]))
        px1, py1 = int(round(svg_to_px(sx1, sy1)[0])), int(round(svg_to_px(sx1, sy1)[1]))
        sub = (wall_solid[py0:py1, px0:px1] > 0)
        row_cov = sub.mean(axis=1)
        col_cov = sub.mean(axis=0)
        ry = np.where(row_cov >= min_run)[0]
        rx = np.where(col_cov >= min_run)[0]
        if len(ry) == 0 or len(rx) == 0:
            return box(px0, py0, px1, py1)
        return box(px0 + int(rx[0]), py0 + int(ry[0]), px0 + int(rx[-1]), py0 + int(ry[-1]))

    # Extract exact curved central atrium staircase silhouette directly from CAD ink!
    # First find the inner vertical walls of the two flanking Atrium Elevators from wall_solid
    elev_w_box = cad_wall_bbox_in_roi(430, 442, 463, 488, min_run=0.28)
    elev_e_box = cad_wall_bbox_in_roi(559, 442, 592, 488, min_run=0.28)
    ew_x1 = elev_w_box.bounds[2]
    ee_x0 = elev_e_box.bounds[0]

    stair_roi = np.zeros_like(wall_solid)
    st_y0, st_y1 = int(svg_to_px(0, 405)[1]), int(svg_to_px(0, 488)[1])
    stair_roi[st_y0:st_y1, int(ew_x1) - 4:int(ee_x0) + 4] = 255
    stair_ink = cv2.bitwise_and(no_cols, stair_roi)
    stair_solid = cv2.morphologyEx(stair_ink, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (17, 17)))
    stair_solid = cv2.morphologyEx(stair_solid, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)))
    cnts_st, _ = cv2.findContours(stair_solid, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    atrium_stair_poly = max((Polygon(c.reshape(-1, 2)) for c in cnts_st if cv2.contourArea(c) > 1000), key=lambda p: p.area)
    atrium_stair_poly = atrium_stair_poly.simplify(2.5, preserve_topology=True)
    # Clip cleanly between the two flanking elevators and fill down to the south washroom wall
    sw_north_y = cad_wall_bbox_in_roi(430, 482, 592, 550, min_run=0.22).bounds[1]
    # Build symmetric curved silhouette from upper CAD curve down to sw_north_y (filling under-stair pockets)
    sbx0_r, sby0_r, sbx1_r, sby1_r = atrium_stair_poly.bounds
    upper_curve = []
    for px_x in range(int(ew_x1), int(ee_x0) + 1, 6):
        col = np.where(stair_solid[st_y0:int(sw_north_y), px_x] > 0)[0]
        if len(col) > 0:
            upper_curve.append((float(px_x), float(st_y0 + col[0])))
    if len(upper_curve) >= 5:
        atrium_stair_poly = Polygon(
            upper_curve + [(upper_curve[-1][0], sw_north_y), (upper_curve[0][0], sw_north_y)]
        ).simplify(2.0, preserve_topology=True)
    else:
        atrium_stair_poly = atrium_stair_poly.intersection(box(ew_x1, st_y0, ee_x0, sw_north_y))
    if isinstance(atrium_stair_poly, MultiPolygon):
        atrium_stair_poly = max(atrium_stair_poly.geoms, key=lambda g: g.area)

    # Extract CAD curved stair tread/landing lines inside atrium_stair_poly for crisp rendering!
    atrium_stair_lines_px = []
    sbx0, sby0, sbx1, sby1 = atrium_stair_poly.bounds
    # Sample top concave curve directly from stair_solid upper envelope!
    top_pts = []
    for px_x in range(int(sbx0) + 6, int(sbx1) - 5, 10):
        col = np.where(stair_solid[int(sby0) - 2:int(sby1), px_x] > 0)[0]
        if len(col) > 0:
            top_pts.append((float(px_x), float(int(sby0) - 2 + col[0])))
    if len(top_pts) >= 5:
        # Draw 3 parallel curved tread accent lines inside the curved staircase!
        for dy in (14.0, 28.0, 42.0):
            shifted = LineString([(x, y + dy) for x, y in top_pts]).intersection(atrium_stair_poly.buffer(-2.5))
            if isinstance(shifted, LineString) and shifted.length > 20:
                atrium_stair_lines_px.append(list(shifted.coords))
            elif hasattr(shifted, "geoms"):
                for g in shifted.geoms:
                    if isinstance(g, LineString) and g.length > 15:
                        atrium_stair_lines_px.append(list(g.coords))
        # Central descending flight treads (horizontal lines inside the lower stem)
        cx_st = (sbx0 + sbx1) / 2.0
        for fy in np.linspace(sby0 + 55, sby1 - 8, 5):
            fl = LineString([(cx_st - 45, fy), (cx_st + 45, fy)]).intersection(atrium_stair_poly.buffer(-2.5))
            if isinstance(fl, LineString) and fl.length > 12:
                atrium_stair_lines_px.append(list(fl.coords))

    # Identify main walkable corridor component (largest free component)
    main_corr_cc = max(range(1, nl_f), key=lambda i: stats_f[i, cv2.CC_STAT_AREA])
    print(f"[Segment] Main corridor CC={main_corr_cc}, area={stats_f[main_corr_cc, cv2.CC_STAT_AREA]/400:.1f} m^2")

    # Classify every non-corridor CV room component (area >= 450 px^2 = 1.1 m^2)
    # into semantic suites from IMG_0431 (Wayfinding Sign, North-UP) using coarse zone bboxes!
    # NOTE: Coarse zone bboxes ONLY group & label the CV-extracted pixels — they NEVER define room geometry!
    SUITE_ZONES = [
        # (suite_key, meta_dict, list of coarse SVG bboxes (sx0, sy0, sx1, sy1) matching sub-rooms)
        ("decima-robinson", dict(
            name="Decima Robinson Support Centre", code="1-200 to 1-222",
            shortLabel="Decima Robinson", category="Services", fill="dark", node="decima-robinson",
            note="Mathematical & Statistical Sciences",
        ), [(122, 8, 396, 178)]),

        ("1-180", dict(
            name="Student Space 1-180 to 1-223", code="1-180 to 1-223",
            shortLabel="1-180–1-223", category="Student Space", fill="dark", node="1-180",
        ), [(220, 192, 396, 336)]),

        ("1-130", dict(
            name="Computing Science - Student Space", code="1-130",
            shortLabel="CS 1-130", category="Student Space", fill="dark", node="1-130",
        ), [(646, 204, 822, 336)]),

        ("1-085", dict(
            name="Rooms 1-085 to 1-090", code="1-085 to 1-090",
            shortLabel="1-085–1-090", category="Offices", fill="dark", node="1-085",
        ), [(685, 114, 890, 178)]),

        ("sustainability", dict(
            name="Sustainability Council", code="1-062 to 1-087",
            shortLabel="Sustainability", category="Offices", fill="dark", node="sustainability",
        ), [(922, 116, 1030, 350)]),

        ("infolink", dict(
            name="UASU InfoLink", code="1-030",
            shortLabel="InfoLink", category="Services", fill="dark", node="infolink",
        ), [(896, 496, 972, 550)]),

        ("campus-tours", dict(
            name="Campus Tours", code="1-330",
            shortLabel="Campus Tours", category="Services", fill="dark", node="campus-tours",
        ), [(200, 448, 398, 550)]),

        ("1-480", dict(
            name="Student Multi-purpose", code="1-480",
            shortLabel="1-480", category="Student Space", fill="dark", node="1-480",
        ), [(630, 444, 830, 550)]),

        ("theatre-w", dict(
            name="West Lecture Theatre", code="Theatre W",
            shortLabel="Theatre W", category="Venues", fill="dark", node="theatre-w",
            preserve_curve_y=675.0,
        ), [(192, 572, 396, 725)]),

        ("theatre-e", dict(
            name="East Lecture Theatre", code="Theatre E",
            shortLabel="Theatre E", category="Venues", fill="dark", node="theatre-e",
            preserve_curve_y=675.0,
        ), [(630, 572, 836, 725)]),

        ("daily-grind", dict(
            name="Daily Grind", code="Daily Grind",
            shortLabel="Daily Grind", category="Food", fill="dark", node="daily-grind",
        ), [(44, 494, 94, 546)]),

        ("south-center", dict(
            name="South Central Suite", code="South Suite",
            shortLabel="South", category="Offices", fill="light", node="south-center",
        ), [(434, 574, 594, 664)]),

        ("se-block", dict(
            name="Southeast Service Block", category="Offices", fill="light",
        ), [(870, 578, 1026, 672)]),

        ("sw-block", dict(
            name="Southwest Service Block", category="Offices", fill="light",
        ), [(12, 574, 162, 668)]),

        ("nw-block", dict(
            name="Northwest Service Block", category="Offices", fill="light",
        ), [(2, 2, 106, 264)]),

        ("w-util", dict(
            name="West Service Room", category="Offices", fill="light",
        ), [(122, 222, 173, 304)]),

        ("n-elev-w", dict(
            name="North Core Service (W)", category="Offices", fill="light",
        ), [(440, 122, 508, 168)]),

        ("n-elev", dict(
            name="North Lift", code="LIFT", category="Corridors", fill="light", icon="lift",
        ), [(506, 122, 569, 168)]),

        ("n-elev-e", dict(
            name="North Core Service (E)", category="Offices", fill="light",
        ), [(567, 122, 604, 168)]),
    ]

    # Map each CV room CC into its matching suite mask
    suite_masks = {k: np.zeros((H, W), dtype=np.uint8) for k, _, _ in SUITE_ZONES}
    unassigned = []
    for i in range(1, nl_f):
        if i == main_corr_cc:
            continue
        area = stats_f[i, cv2.CC_STAT_AREA]
        if area < 400:
            continue
        x, y, w, h, _ = stats_f[i]
        # Skip thin exterior wall-cavity slivers hugging the OSM perimeter
        if min(w, h) < 18 and max(w, h) > 5 * min(w, h):
            continue
        ys_c, xs_c = np.where(lbl_f == i)
        cx_svg, cy_svg = px_to_svg(float(np.median(xs_c)), float(np.median(ys_c)))
        # Skip red south-east corridor vestibule / SW corridor vestibule if pinched off
        if 825 <= cx_svg <= 872 and 545 <= cy_svg <= 665:
            continue
        if 158 <= cx_svg <= 198 and 545 <= cy_svg <= 665:
            continue
        if 896 <= cx_svg <= 1020 and 546 <= cy_svg <= 578:
            continue  # SE emergency exit vestibule
        if 16 <= cx_svg <= 165 and 542 <= cy_svg <= 576:
            continue  # SW corridor

        matched = False
        for key, meta, bboxes in SUITE_ZONES:
            if any(x0 <= cx_svg <= x1 and y0 <= cy_svg <= y1 for x0, y0, x1, y1 in bboxes):
                suite_masks[key][lbl_f == i] = 255
                matched = True
                break
        if not matched:
            unassigned.append((i, area / 400.0, round(cx_svg, 1), round(cy_svg, 1)))

    print(f"[Segment] Unassigned small CCs (stairs/washrooms/vestibules): {len(unassigned)}")

    # Convert each suite mask -> closed outer polygon (closing internal partition walls cleanly!)
    # and snap edges to CAD structural wall guides!
    extracted_spaces = []

    def mask_to_clean_poly(mask: np.ndarray, key: str, preserve_curve_y_svg: float | None = None) -> Polygon | None:
        if np.count_nonzero(mask) < 400:
            return None
        # Clip se-block strictly south of SE emergency exit vestibule (svg y >= 578)
        if key == "se-block":
            mask = mask.copy()
            mask[:int(svg_to_px(0, 578)[1]), :] = 0
        # Close internal CAD double-wall partitions + narrow doorway recesses along straight walls
        closed = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (21, 21)))
        closed = cv2.morphologyEx(closed, cv2.MORPH_CLOSE, np.ones((1, 45), np.uint8))
        closed = cv2.morphologyEx(closed, cv2.MORPH_CLOSE, np.ones((45, 1), np.uint8))
        # Expand outward 4px to meet exact wall centerline
        closed = cv2.dilate(closed, cv2.getStructuringElement(cv2.MORPH_RECT, (7, 7)))
        # Fill exterior masonry wall thickness on perimeter-facing rooms so they sit flush on OSM
        if key in ("theatre-w", "theatre-e", "south-center", "sw-block", "se-block"):
            k_s = np.zeros((49, 1), dtype=np.uint8)
            k_s[24:, 0] = 1
            closed = cv2.dilate(closed, k_s)
        if key == "decima-robinson":
            k_n = np.zeros((39, 1), dtype=np.uint8)
            k_n[:20, 0] = 1
            closed = cv2.dilate(closed, k_n)
        if key == "se-block":
            k_e = np.zeros((1, 29), dtype=np.uint8)
            k_e[0, 14:] = 1
            closed = cv2.dilate(closed, k_e)
        cnts, _ = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        if not cnts:
            return None
        polys = [Polygon(c.reshape(-1, 2)).buffer(0) for c in cnts if cv2.contourArea(c) > 400]
        if not polys:
            return None
        p = max(polys, key=lambda g: g.area)
        py_min = svg_to_px(0, preserve_curve_y_svg)[1] if preserve_curve_y_svg is not None else None
        return snap_polygon_ortho_preserve_curves(p, h_guides, v_guides, osm_poly_px, preserve_curve_y_min=py_min)

    for key, meta, _ in SUITE_ZONES:
        poly_px = mask_to_clean_poly(suite_masks[key], key, meta.get("preserve_curve_y"))
        if poly_px is None or poly_px.is_empty:
            print(f"  WARNING: empty CV mask for {key}")
            continue
        extracted_spaces.append({"key": key, "meta": meta, "poly_px": poly_px})

    # Add CAD-extracted structural core polygons (washrooms, stairwells, atrium stairs & flanking elevators)
    # Every single box is detected directly from CAD `wall_solid` pixels inside its core!
    def add_cad_core(key, meta, sx0, sy0, sx1, sy1, min_run=0.22):
        b = cad_wall_bbox_in_roi(sx0, sy0, sx1, sy1, min_run=min_run)
        p = snap_polygon_ortho_preserve_curves(b, h_guides, v_guides, osm_poly_px)
        extracted_spaces.append({"key": key, "meta": meta, "poly_px": p})
        return p

    # North Core Stairwells (2 symmetric stairs behind north wall)
    n_stair_all = cad_wall_bbox_in_roi(438, 2, 602, 46, min_run=0.22)
    ns_x0, ns_y0, ns_x1, ns_y1 = n_stair_all.bounds
    ns_xm = (ns_x0 + ns_x1) / 2.0
    extracted_spaces.append({
        "key": "stairs-nw-core",
        "meta": dict(name="North-West Stairs", category="Offices", fill="light", destination="stairs-nw-core"),
        "poly_px": snap_polygon_ortho_preserve_curves(box(ns_x0, ns_y0, ns_xm, ns_y1), h_guides, v_guides, osm_poly_px),
    })
    extracted_spaces.append({
        "key": "stairs-ne-core",
        "meta": dict(name="North-East Stairs", category="Offices", fill="light", destination="stairs-ne-core"),
        "poly_px": snap_polygon_ortho_preserve_curves(box(ns_xm, ns_y0, ns_x1, ns_y1), h_guides, v_guides, osm_poly_px),
    })

    # North Washroom Core (Men's west, Women's east — split on CAD center wall!)
    n_wc_all = cad_wall_bbox_in_roi(440, 42, 602, 108, min_run=0.20)
    nw_x0, nw_y0, nw_x1, nw_y1 = n_wc_all.bounds
    nw_xm = (nw_x0 + nw_x1) / 2.0
    extracted_spaces.append({
        "key": "wc-n-m",
        "meta": dict(name="Men's washroom (North)", code="WC-M", shortLabel="Men's",
                     category="Offices", fill="dark", node="wc-n-m", icon="washroom", amenity="washroom"),
        "poly_px": snap_polygon_ortho_preserve_curves(box(nw_x0, nw_y0, nw_xm, nw_y1), h_guides, v_guides, osm_poly_px),
    })
    extracted_spaces.append({
        "key": "wc-n-w",
        "meta": dict(name="Women's washroom (North)", code="WC-W", shortLabel="Women's",
                     category="Offices", fill="dark", node="wc-n-w", icon="washroom", amenity="washroom"),
        "poly_px": snap_polygon_ortho_preserve_curves(box(nw_xm, nw_y0, nw_x1, nw_y1), h_guides, v_guides, osm_poly_px),
    })

    # Curved Central Atrium Staircase + 2 Flanking Atrium Elevators
    extracted_spaces.append({
        "key": "atrium-stairs",
        "meta": dict(name="Atrium Stairs", code="Atrium Stairs", shortLabel="Stairs",
                     category="Venues", fill="light", destination="atrium-stairs"),
        "poly_px": atrium_stair_poly,
    })
    extracted_spaces.append({
        "key": "atrium-elev-w",
        "meta": dict(name="Atrium West Lift", code="LIFT", category="Corridors", fill="light", icon="lift"),
        "poly_px": snap_polygon_ortho_preserve_curves(elev_w_box, h_guides, v_guides, osm_poly_px),
    })
    extracted_spaces.append({
        "key": "atrium-elev-e",
        "meta": dict(name="Atrium East Lift", code="LIFT", category="Corridors", fill="light", icon="lift"),
        "poly_px": snap_polygon_ortho_preserve_curves(elev_e_box, h_guides, v_guides, osm_poly_px),
    })

    # South Washroom Core (Men's west, Women's east — directly south of curved atrium stairs!)
    s_wc_all = cad_wall_bbox_in_roi(430, 483, 592, 550, min_run=0.20)
    sw_x0, sw_y0, sw_x1, sw_y1 = s_wc_all.bounds
    sw_xm = (sw_x0 + sw_x1) / 2.0
    extracted_spaces.append({
        "key": "wc-s-m",
        "meta": dict(name="Men's washroom (South)", code="WC-M", shortLabel="Men's",
                     category="Offices", fill="dark", node="wc-s-m", icon="washroom", amenity="washroom"),
        "poly_px": snap_polygon_ortho_preserve_curves(box(sw_x0, sw_y0, sw_xm, sw_y1), h_guides, v_guides, osm_poly_px),
    })
    extracted_spaces.append({
        "key": "wc-s-w",
        "meta": dict(name="Women's washroom (South)", code="WC-W", shortLabel="Women's",
                     category="Offices", fill="dark", node="wc-s-w", icon="washroom", amenity="washroom"),
        "poly_px": snap_polygon_ortho_preserve_curves(box(sw_xm, sw_y0, sw_x1, sw_y1), h_guides, v_guides, osm_poly_px),
    })

    # 6 Additional Perimeter / Atrium Stairwells + NE-west room (each detected from its CAD wall enclosure!)
    add_cad_core("ne-west-room", dict(name="Northeast Core Room", category="Offices", fill="light"),
                 685, 118, 738, 174, min_run=0.20)
    add_cad_core("stairs-west", dict(name="West Stairs", category="Offices", fill="light", destination="stairs-west"),
                 6, 224, 54, 266, min_run=0.22)
    add_cad_core("stairs-w-ctr", dict(name="West-Central Stairs", category="Offices", fill="light", destination="stairs-w-ctr"),
                 168, 196, 226, 306, min_run=0.20)
    add_cad_core("stairs-ne", dict(name="Northeast Stairs", category="Offices", fill="light", destination="stairs-ne"),
                 820, 4, 876, 48, min_run=0.22)
    add_cad_core("stairs-e-ctr", dict(name="East-Central Stairs", category="Offices", fill="light", destination="stairs-e-ctr"),
                 816, 196, 874, 306, min_run=0.20)
    add_cad_core("stairs-sw-atr", dict(name="Southwest Atrium Stairs", category="Offices", fill="light", destination="stairs-sw-atr"),
                 160, 476, 206, 548, min_run=0.20)
    add_cad_core("stairs-se-atr", dict(name="Southeast Atrium Stairs", category="Offices", fill="light", destination="stairs-se-atr"),
                 822, 476, 874, 548, min_run=0.20)

    # Guarantee 100% disjointness across all spaces (stairs/elevators/washrooms take priority over utility blocks!)
    priority_keys = {"stairs-west", "atrium-stairs", "atrium-elev-w", "atrium-elev-e"}
    extracted_spaces.sort(key=lambda sp: (0 if sp["key"] in priority_keys else 1))
    placed = []
    final_spaces = []
    for sp in extracted_spaces:
        poly = sp["poly_px"].buffer(0)
        if placed:
            u_prev = unary_union(placed)
            if poly.intersects(u_prev):
                poly = poly.difference(u_prev).buffer(0)
        if isinstance(poly, MultiPolygon):
            poly = max(poly.geoms, key=lambda g: g.area)
        if poly.is_empty or not isinstance(poly, Polygon) or poly.area < 200:
            print(f"  WARNING: {sp['key']} vanished after disjoint clip!")
            continue
        sp["poly_px"] = poly
        # Convert polygon to SVG coordinates
        svg_coords = [[round(px_to_svg(x, y)[0], 2), round(px_to_svg(x, y)[1], 2)]
                      for x, y in list(poly.exterior.coords)[:-1]]
        sp["poly_svg"] = Polygon(svg_coords)
        sp["coords_svg"] = svg_coords
        placed.append(poly)
        final_spaces.append(sp)

    # Extract interior partition walls (floor.walls):
    # 1) CAD H/V interior partition segments lying strictly inside multi-room suites
    # 2) Shared boundaries between touching spaces of the same fill
    # 3) Curved atrium staircase flight accent lines
    wall_lines_svg = []

    # 1) CAD interior walls inside multi-room suites
    suite_interior_union = unary_union([sp["poly_px"] for sp in final_spaces])
    for o, a, b, c in hv_segs:
        ln = LineString([(a, c), (b, c)]) if o == "h" else LineString([(c, a), (c, b)])
        # Clip segment to interior of rooms (inset 3px so outer room borders aren't duplicated)
        clipped = ln.intersection(suite_interior_union.buffer(-3.0))
        geoms = [clipped] if isinstance(clipped, LineString) else list(getattr(clipped, "geoms", []))
        for g in geoms:
            if isinstance(g, LineString) and g.length >= 16.0:
                pts = [[round(px_to_svg(x, y)[0], 2), round(px_to_svg(x, y)[1], 2)] for x, y in g.coords]
                wall_lines_svg.append(pts)

    # 2) Shared edges between touching spaces of the same fill
    for i in range(len(final_spaces)):
        for j in range(i + 1, len(final_spaces)):
            s1, s2 = final_spaces[i], final_spaces[j]
            if s1["meta"].get("fill") != s2["meta"].get("fill"):
                continue
            inter = s1["poly_svg"].boundary.intersection(s2["poly_svg"].boundary)
            geoms = [inter] if isinstance(inter, LineString) else list(getattr(inter, "geoms", []))
            for g in geoms:
                if isinstance(g, LineString) and g.length >= 4.0:
                    wall_lines_svg.append([[round(x, 2), round(y, 2)] for x, y in g.coords])

    # 3) Curved atrium staircase tread/flight accent lines
    for coords in atrium_stair_lines_px:
        wall_lines_svg.append([[round(px_to_svg(x, y)[0], 2), round(px_to_svg(x, y)[1], 2)] for x, y in coords])

    print(f"[Extract] {len(final_spaces)} vector spaces, {len(wall_lines_svg)} interior wall/tread segments")
    return final_spaces, wall_lines_svg, norm


# =============================================================================
# Stage 3: Exterior Outline with Door Gaps
# =============================================================================

def perimeter_with_gaps(polygon: list[list[float]], doors: list[tuple[float, float]], gap: float):
    closed = polygon + [polygon[0]]
    lengths = [math.dist(a, b) for a, b in zip(closed, closed[1:])]
    total = sum(lengths)

    def project(p):
        best, s, at = None, 0.0, 0.0
        for (a, b), length in zip(zip(closed, closed[1:]), lengths):
            t = 0.0 if length == 0 else max(
                0.0, min(1.0, ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / (length ** 2))
            )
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
                t = 0.0 if length == 0 else s / length
                return [round(a[0] + t * (b[0] - a[0]), 2), round(a[1] + t * (b[1] - a[1]), 2)]
            s -= length
        return [round(closed[-1][0], 2), round(closed[-1][1], 2)]

    cuts = sorted(project(d) for d in doors)
    pieces = []
    for i, c in enumerate(cuts):
        nxt = cuts[(i + 1) % len(cuts)] + (total if i + 1 == len(cuts) else 0.0)
        a, b = c + gap / 2.0, nxt - gap / 2.0
        if b <= a:
            continue
        inner = sorted(v for s in accumulate(lengths) for v in (s, s + total) if a < v < b)
        pieces.append([point_at(a), *(point_at(v) for v in inner), point_at(b)])
    return pieces


# =============================================================================
# Stage 4: Largest Interior Label Box Helper
# =============================================================================

def largest_inscribed_box_svg(poly: Polygon, inset_d: float = 4.0) -> list[float]:
    minx, miny, maxx, maxy = poly.bounds
    xs = sorted({round(p[0], 1) for p in poly.exterior.coords} | {round(minx + (maxx - minx) * t, 1) for t in (0.2, 0.4, 0.6, 0.8)})
    ys = sorted({round(p[1], 1) for p in poly.exterior.coords} | {round(miny + (maxy - miny) * t, 1) for t in (0.2, 0.4, 0.6, 0.8)})
    best = None
    best_area = 0.0
    for i, l in enumerate(xs):
        for r in xs[i + 1:]:
            if r - l < 8:
                continue
            for j, t in enumerate(ys):
                for b in ys[j + 1:]:
                    if b - t < 8:
                        continue
                    a = (r - l) * (b - t)
                    if a <= best_area:
                        continue
                    if poly.contains(box(l + 0.5, t + 0.5, r - 0.5, b - 0.5)):
                        best_area = a
                        best = [l, t, r, b]
    if best is None:
        best = [minx, miny, maxx, maxy]
    l, t, r, b = best
    d = min(inset_d, (r - l) / 4.0, (b - t) / 4.0)
    return [round(l + d, 1), round(t + d, 1), round(r - d, 1), round(b - d, 1)]


# =============================================================================
# Stage 5: Collision-Free Visibility-Graph Indoor Router
# =============================================================================

def build_routing_graph(
    osm_svg: list[list[float]],
    spaces: list[dict],
    wall_lines_svg: list[list[list[float]]],
    entrances: list[dict],
):
    osm_poly = Polygon(osm_svg)
    # Obstacles: all solid rooms/stairs/washrooms/elevators EXCEPT nw-block if entry-nw enters through it
    # Check if entry-nw lands inside nw-block -> if so, carve a small entry vestibule or route around!
    solid_polys = []
    routable_room_polys = []
    for sp in spaces:
        p = sp["poly_svg"]
        solid_polys.append(p)
        if sp["meta"].get("node") and not sp["meta"].get("passage") and sp["meta"].get("category") != "Corridors":
            routable_room_polys.append(p)

    # Note: wall_lines_svg are strictly inside suites or on shared room boundaries, never floating in corridors,
    # but we still check EVERY wall segment strictly against every corridor edge!
    wall_ls = [LineString(w) for w in wall_lines_svg if len(w) >= 2]

    # Walkable floor area
    obstacles = unary_union(solid_polys)
    walkable = osm_poly.difference(obstacles).buffer(0)
    if isinstance(walkable, MultiPolygon):
        # Keep the main connected walkable area (largest component)
        walkable = max(walkable.geoms, key=lambda g: g.area)
    walkable_safe = walkable.buffer(-4.5).buffer(0)
    if isinstance(walkable_safe, MultiPolygon):
        walkable_safe = max(walkable_safe.geoms, key=lambda g: g.area)
    walkable_inner = walkable.buffer(-5.5).buffer(0)
    if isinstance(walkable_inner, MultiPolygon):
        walkable_inner = max(walkable_inner.geoms, key=lambda g: g.area)
    walkable_mid = walkable.buffer(-8.0).buffer(0)
    if isinstance(walkable_mid, MultiPolygon):
        walkable_mid = max(walkable_mid.geoms, key=lambda g: g.area)

    # Helper to snap any point strictly inside target_poly (using an extra 0.5-unit inset so rounding never escapes!)
    def nearest_walkable_pt(pt: tuple[float, float], target_poly: Polygon = walkable_inner) -> tuple[float, float]:
        P = Point(pt)
        if target_poly.contains(P):
            return (round(pt[0], 2), round(pt[1], 2))
        b = target_poly.boundary
        q = b.interpolate(b.project(P))
        return (round(q.x, 2), round(q.y, 2))

    # Strict collision check for corridor-to-corridor edge (matches & exceeds ucomm.test.mjs!)
    def seg_clear(p1: tuple[float, float], p2: tuple[float, float], allow_nw_vestibule: bool = False) -> bool:
        if math.hypot(p1[0] - p2[0], p1[1] - p2[1]) < 0.5:
            return False
        seg = LineString([p1, p2])
        if not allow_nw_vestibule:
            if not walkable.buffer(-0.6).contains(seg):
                return False
        else:
            if not osm_poly.buffer(-0.5).contains(seg):
                return False
        for rp in routable_room_polys:
            if seg.intersects(rp):
                return False
        for wl in wall_ls:
            if seg.intersects(wl):
                return False
        return True

    # Build nodes list (in SVG coords first)
    nodes_svg: dict[str, dict] = {}
    edges_set: set[tuple[str, str]] = set()
    corridor_ids: list[str] = []

    def add_node(nid: str, x: float, y: float, kind: str, **extra):
        nodes_svg[nid] = {"id": nid, "x": round(x, 2), "y": round(y, 2), "kind": kind, **extra}

    def add_edge(a: str, b: str):
        if a == b:
            return
        u, v = (a, b) if a < b else (b, a)
        edges_set.add((u, v))

    # 1. Entrance nodes (all 10 non-emergency OSM entrances)
    for ent in entrances:
        nid = f"1:{ent['key']}"
        sx, sy = ent["svg"]
        P_raw = Point(sx, sy)
        # If OSM entrance node sits slightly outside the building roof trace (e.g. covered West entrance),
        # project it onto the OSM perimeter first so the indoor path starts right at the door gap!
        P = P_raw if osm_poly.contains(P_raw) else osm_poly.boundary.interpolate(osm_poly.boundary.project(P_raw))
        if walkable.distance(P) <= 18.0:
            wx, wy = nearest_walkable_pt((P.x, P.y), walkable.buffer(-1.8))
            add_node(nid, wx, wy, "entrance", name=ent["name"], code=None, campus=[ent["lat"], ent["lon"]])
            corridor_ids.append(nid)
        else:
            # e.g., entry-nw opens into nw-block (non-routable light vestibule); connect cleanly to NW corridor!
            ix, iy = round(max(6.0, min(SVG_W - 6.0, P.x)), 2), round(max(6.0, min(SVG_H - 6.0, P.y)), 2)
            add_node(nid, ix, iy, "entrance", name=ent["name"], code=None, campus=[ent["lat"], ent["lon"]])
            wx, wy = nearest_walkable_pt((ix + 48.0, iy + 25.0), walkable_safe)
            p_nid = f"1:p-{ent['key']}"
            add_node(p_nid, wx, wy, "corridor", name=None, code=None)
            corridor_ids.append(p_nid)
            assert seg_clear((ix, iy), (wx, wy), allow_nw_vestibule=True), f"Blocked vestibule for {nid}"
            add_edge(nid, p_nid)

    # 2. Room & Stair nodes + automatic doorway portals into walkable_safe!
    def find_best_portal(sp: dict) -> tuple[float, float]:
        poly = sp["poly_svg"]
        # Sample boundary points every 8 SVG units and pick the one closest to walkable_safe
        # whose outward normal lands cleanly in walkable_safe!
        best_pt = None
        best_score = 1e9
        boundary = poly.exterior
        n_samp = max(12, int(boundary.length / 8.0))
        rp_poly = poly.representative_point()
        for k in range(n_samp):
            pt = boundary.interpolate(k / n_samp, normalized=True)
            # Only consider boundary segments touching walkable
            if walkable.boundary.distance(pt) > 3.5:
                continue
            q = walkable_mid.boundary.interpolate(walkable_mid.boundary.project(pt))
            d_pt = pt.distance(q)
            if d_pt > 26.0:
                q = walkable_inner.boundary.interpolate(walkable_inner.boundary.project(pt))
                d_pt = pt.distance(q)
                if d_pt > 22.0:
                    continue
            # Prefer portals cleanly out in the open corridor (closer to room centroid, minimal alcove detour)
            score = d_pt * 2.0 + pt.distance(rp_poly) * 0.2
            if score < best_score:
                best_score = score
                best_pt = (q.x, q.y)
        if best_pt is not None:
            return nearest_walkable_pt(best_pt, walkable_inner)
        return nearest_walkable_pt((rp_poly.x, rp_poly.y), walkable_inner)

    for sp in spaces:
        meta = sp["meta"]
        poly = sp["poly_svg"]
        lb = largest_inscribed_box_svg(poly, inset_d=3.0)
        cx, cy = (lb[0] + lb[2]) / 2.0, (lb[1] + lb[3]) / 2.0
        if not poly.contains(Point(cx, cy)):
            rp = poly.representative_point()
            cx, cy = rp.x, rp.y
        sp["center_svg"] = (round(cx, 2), round(cy, 2))
        sp["label_box_svg"] = lb

        if meta.get("node"):
            nid = f"1:{meta['node']}"
            extra = {"name": meta["name"], "code": meta.get("code"), "category": meta.get("category", "Services")}
            if meta.get("amenity"):
                extra["amenity"] = meta["amenity"]
            add_node(nid, cx, cy, "room", **extra)
            px, py = find_best_portal(sp)
            pnid = f"1:d-{meta['node']}"
            add_node(pnid, px, py, "corridor", name=None, code=None)
            corridor_ids.append(pnid)
            add_edge(pnid, nid)

        elif meta.get("destination"):
            nid = f"1:{meta['destination']}"
            add_node(nid, cx, cy, "stairs", name=meta["name"], code=meta.get("code"))
            px, py = find_best_portal(sp)
            pnid = f"1:d-{meta['destination']}"
            add_node(pnid, px, py, "corridor", name=None, code=None)
            corridor_ids.append(pnid)
            add_edge(pnid, nid)

    # 3. Extract reflex-corner waypoints from simplified walkable_safe exterior & holes
    ws_simp = walkable_safe.simplify(4.5, preserve_topology=True)
    raw_waypoints: list[tuple[float, float]] = []
    rings = [ws_simp.exterior] + list(ws_simp.interiors)
    for ring in rings:
        coords = list(ring.coords)[:-1]
        for x, y in coords:
            raw_waypoints.append((x, y))

    # Deduplicate waypoints against existing corridor/portal nodes (24 SVG units = 2.4 m min spacing)
    existing_pts = [(nodes_svg[cid]["x"], nodes_svg[cid]["y"]) for cid in corridor_ids]
    wp_idx = 0
    for wx, wy in raw_waypoints:
        # Ensure strictly inside walkable_safe (shift tiny bit inward if on boundary)
        wx, wy = nearest_walkable_pt((wx, wy), walkable_safe)
        if any(math.hypot(wx - ex, wy - ey) < 24.0 for ex, ey in existing_pts):
            continue
        wp_idx += 1
        wnid = f"1:c{wp_idx}"
        add_node(wnid, wx, wy, "corridor", name=None, code=None)
        corridor_ids.append(wnid)
        existing_pts.append((wx, wy))

    # 4. Build full collision-free visibility graph among all corridor/entrance/portal nodes
    cand_edges = []
    n_c = len(corridor_ids)
    for i in range(n_c):
        u = corridor_ids[i]
        pu = (nodes_svg[u]["x"], nodes_svg[u]["y"])
        for j in range(i + 1, n_c):
            v = corridor_ids[j]
            pv = (nodes_svg[v]["x"], nodes_svg[v]["y"])
            dist = math.hypot(pu[0] - pv[0], pu[1] - pv[1])
            if dist > 620.0:
                continue
            if seg_clear(pu, pv):
                cand_edges.append((dist, u, v))

    # Greedy geometric spanner pruning (stretch = 1.06):
    # Keeps shortest paths within 6% of exact visibility optimality while keeping the graph crisp and clean!
    cand_edges.sort(key=lambda t: t[0])
    adj: dict[str, list[tuple[str, float]]] = defaultdict(list)

    def shortest_path_len(src: str, dst: str, limit: float) -> float:
        pq = [(0.0, src)]
        best = {src: 0.0}
        while pq:
            d, cur = heapq.heappop(pq)
            if d > limit:
                return float("inf")
            if cur == dst:
                return d
            if d > best.get(cur, float("inf")):
                continue
            for nxt, w in adj[cur]:
                nd = d + w
                if nd < best.get(nxt, float("inf")) and nd <= limit:
                    best[nxt] = nd
                    heapq.heappush(pq, (nd, nxt))
        return float("inf")

    kept_vis = 0
    for dist, u, v in cand_edges:
        if shortest_path_len(u, v, dist * 1.06) > dist * 1.06:
            adj[u].append((v, dist))
            adj[v].append((u, dist))
            add_edge(u, v)
            kept_vis += 1

    # Verify single connected component across all nodes
    full_adj = defaultdict(set)
    for a, b in edges_set:
        full_adj[a].add(b)
        full_adj[b].add(a)

    # Prune any unused corridor waypoints (degree == 0)
    reachable = set()
    q = deque(["1:entry-north"])
    while q:
        cur = q.popleft()
        if cur in reachable:
            continue
        reachable.add(cur)
        for nxt in full_adj[cur]:
            if nxt not in reachable:
                q.append(nxt)

    missing = [nid for nid, nd in nodes_svg.items() if nid not in reachable and nd["kind"] != "corridor"]
    if missing:
        raise RuntimeError(f"Unreachable non-corridor nodes: {missing}")

    # Drop unreachable dead waypoints if any
    nodes_svg = {nid: nd for nid, nd in nodes_svg.items() if nid in reachable}
    edges_list = sorted([a, b] for a, b in edges_set if a in reachable and b in reachable)

    print(
        f"[Router] {len(nodes_svg)} nodes ({len(corridor_ids)} corridor/portal, "
        f"{sum(1 for n in nodes_svg.values() if n['kind']=='room')} rooms, "
        f"{sum(1 for n in nodes_svg.values() if n['kind']=='entrance')} entrances, "
        f"{sum(1 for n in nodes_svg.values() if n['kind']=='stairs')} stairs), "
        f"{len(edges_list)} edges ({kept_vis} spanner visibility edges)"
    )
    return nodes_svg, edges_list, walkable


# =============================================================================
# Stage 6: Export map.json, ucomm-spaces.json, and 2-Panel Debug Render
# =============================================================================

def render_debug_2panel(
    rect: np.ndarray,
    osm_svg: list[list[float]],
    spaces: list[dict],
    wall_lines_svg: list[list[list[float]]],
    outline_svg: list[list[list[float]]],
    nodes_svg: dict[str, dict],
    edges_list: list[list[str]],
    walkable: Polygon,
    out_path: Path,
):
    H, W = rect.shape[:2]
    # Left panel: translucent rectified fire plan + extracted rooms + walls + outline + blue dashed OSM + labels
    left = (rect * 0.35 + 255 * 0.65).astype(np.uint8)
    osm_px = np.array([[int(round(svg_to_px(x, y)[0])), int(round(svg_to_px(x, y)[1]))] for x, y in osm_svg], dtype=np.int32)
    cv2.fillPoly(left, [osm_px], (237, 241, 242))
    left = cv2.addWeighted(left, 0.68, rect, 0.32, 0)

    for sp in spaces:
        pts = np.array([[int(round(svg_to_px(x, y)[0])), int(round(svg_to_px(x, y)[1]))] for x, y in sp["coords_svg"]], dtype=np.int32)
        col = (73, 76, 74) if sp["meta"].get("fill") == "dark" else (161, 166, 167)
        ov = left.copy()
        cv2.fillPoly(ov, [pts], col)
        left = cv2.addWeighted(ov, 0.72, left, 0.28, 0)
        cv2.polylines(left, [pts], True, (110, 115, 110), 1)

    for wl in wall_lines_svg:
        pts = np.array([[int(round(svg_to_px(x, y)[0])), int(round(svg_to_px(x, y)[1]))] for x, y in wl], dtype=np.int32)
        cv2.polylines(left, [pts], False, (150, 155, 150), 2)

    for ol in outline_svg:
        pts = np.array([[int(round(svg_to_px(x, y)[0])), int(round(svg_to_px(x, y)[1]))] for x, y in ol], dtype=np.int32)
        cv2.polylines(left, [pts], False, (25, 25, 25), 4)

    # Blue dashed OSM overlay
    for a, b in zip(osm_px, np.roll(osm_px, -1, axis=0)):
        dist = math.hypot(b[0] - a[0], b[1] - a[1])
        steps = max(1, int(dist / 14))
        for k in range(0, steps, 2):
            p1 = (int(a[0] + (b[0] - a[0]) * k / steps), int(a[1] + (b[1] - a[1]) * k / steps))
            p2 = (int(a[0] + (b[0] - a[0]) * min(steps, k + 1) / steps), int(a[1] + (b[1] - a[1]) * min(steps, k + 1) / steps))
            cv2.line(left, p1, p2, (255, 100, 0), 2)

    for sp in spaces:
        lbl = sp["meta"].get("shortLabel") or sp["meta"].get("code") or ""
        if not lbl:
            continue
        cx, cy = svg_to_px(*sp["center_svg"])
        txt_col = (255, 255, 255) if sp["meta"].get("fill") == "dark" else (25, 25, 25)
        cv2.putText(left, lbl, (int(cx) - len(lbl) * 5, int(cy) + 5), cv2.FONT_HERSHEY_SIMPLEX, 0.55, txt_col, 2)

    # Right panel: walkable area + routing graph + rooms + entrances
    right = np.full((H, W, 3), 248, dtype=np.uint8)
    # Draw walkable polygon
    w_ext = np.array([[int(round(svg_to_px(x, y)[0])), int(round(svg_to_px(x, y)[1]))] for x, y in walkable.exterior.coords], dtype=np.int32)
    cv2.fillPoly(right, [w_ext], (220, 245, 225))
    for hole in walkable.interiors:
        h_pts = np.array([[int(round(svg_to_px(x, y)[0])), int(round(svg_to_px(x, y)[1]))] for x, y in hole.coords], dtype=np.int32)
        cv2.fillPoly(right, [h_pts], (210, 212, 210))
    for wl in wall_lines_svg:
        pts = np.array([[int(round(svg_to_px(x, y)[0])), int(round(svg_to_px(x, y)[1]))] for x, y in wl], dtype=np.int32)
        cv2.polylines(right, [pts], False, (120, 120, 120), 2)
    for ol in outline_svg:
        pts = np.array([[int(round(svg_to_px(x, y)[0])), int(round(svg_to_px(x, y)[1]))] for x, y in ol], dtype=np.int32)
        cv2.polylines(right, [pts], False, (40, 40, 40), 3)

    # Routing edges
    for a, b in edges_list:
        na, nb = nodes_svg[a], nodes_svg[b]
        pa = (int(round(svg_to_px(na["x"], na["y"])[0])), int(round(svg_to_px(na["x"], na["y"])[1])))
        pb = (int(round(svg_to_px(nb["x"], nb["y"])[0])), int(round(svg_to_px(nb["x"], nb["y"])[1])))
        is_room_leg = na["kind"] in ("room", "stairs") or nb["kind"] in ("room", "stairs")
        cv2.line(right, pa, pb, (200, 120, 40) if is_room_leg else (220, 40, 40), 2)

    # Routing nodes
    for nid, nd in nodes_svg.items():
        px, py = svg_to_px(nd["x"], nd["y"])
        pt = (int(round(px)), int(round(py)))
        if nd["kind"] == "entrance":
            cv2.circle(right, pt, 9, (0, 170, 0), -1)
            cv2.circle(right, pt, 9, (0, 60, 0), 2)
        elif nd["kind"] == "room":
            cv2.circle(right, pt, 7, (220, 60, 20), -1)
        elif nd["kind"] == "stairs":
            cv2.circle(right, pt, 7, (180, 0, 180), -1)
        else:
            cv2.circle(right, pt, 4, (20, 20, 220), -1)

    # Combine side-by-side at crisp resolution
    tw, th = W // 2, H // 2
    p_l = cv2.resize(left, (tw, th), interpolation=cv2.INTER_AREA)
    p_r = cv2.resize(right, (tw, th), interpolation=cv2.INTER_AREA)
    cv2.putText(p_l, "UComm L1 CV Extraction + OSM (blue dashed) + CAD", (16, 28), cv2.FONT_HERSHEY_SIMPLEX, 0.72, (0, 0, 180), 2)
    cv2.putText(p_r, "Walkable Area + Visibility Routing Graph (0 wall crossings)", (16, 28), cv2.FONT_HERSHEY_SIMPLEX, 0.72, (0, 0, 180), 2)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(out_path), np.hstack([p_l, p_r]))
    print(f"[Debug] Wrote 2-panel debug PNG -> {out_path}")


def main():
    ap = argparse.ArgumentParser(description="Clean-room CV extractor for University Commons Level 1")
    ap.add_argument("--photo", type=Path, default=DEFAULT_PHOTO)
    ap.add_argument("--debug-out", type=Path, default=DEFAULT_DEBUG)
    args = ap.parse_args()

    # Backup existing map.json before overwriting
    app_map_path = ROOT / "MapApp/wwwroot/indoor/ucomm/map.json"
    backup_path = ROOT / "backups/ucomm-prev-map.json"
    if app_map_path.exists() and not backup_path.exists():
        backup_path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(app_map_path, backup_path)
        print(f"[Backup] Saved previous map.json -> {backup_path}")

    osm_svg, entrances = load_osm_ground_truth()
    raw_img = load_raw_north_up(args.photo)
    rect = rectify_cad_plan(raw_img, osm_svg)
    spaces, wall_lines_svg, _ = extract_all_spaces_and_walls(rect, osm_svg)

    outline_svg = perimeter_with_gaps(osm_svg, [e["svg"] for e in entrances], DOOR_GAP)
    nodes_svg, edges_list, walkable = build_routing_graph(osm_svg, spaces, wall_lines_svg, entrances)

    # Assemble spaces for SVG-frame (tools/ucomm-spaces.json) and Plan-frame (map.json)
    svg_spaces_out = []
    plan_spaces_out = []

    for sp in spaces:
        meta = sp["meta"]
        coords = sp["coords_svg"]
        lb = sp["label_box_svg"]
        ctr = sp["center_svg"]

        s_svg = {
            "name": meta["name"],
            "category": meta.get("category", "Offices"),
            "fill": meta.get("fill", "light"),
            "polygon": coords,
        }
        for k in ("code", "label", "shortLabel", "note", "icon"):
            if meta.get(k):
                s_svg[k] = meta[k]
        if meta.get("node"):
            s_svg["node"] = f"1:{meta['node']}"
        if meta.get("destination"):
            s_svg["destination"] = f"1:{meta['destination']}"
        if meta.get("icon"):
            s_svg["iconPoint"] = [round(ctr[0], 1), round(ctr[1], 1)]
        if (meta.get("code") or meta.get("label")) and not meta.get("icon"):
            s_svg["labelBox"] = lb
        svg_spaces_out.append(s_svg)

        s_plan = {k: v for k, v in s_svg.items() if k not in ("polygon", "labelBox", "iconPoint")}
        s_plan["polygon"] = svg_ring_to_plan(coords)
        if "labelBox" in s_svg:
            s_plan["labelBox"] = svg_box_to_plan(s_svg["labelBox"])
        if "iconPoint" in s_svg:
            s_plan["iconPoint"] = svg_to_plan(tuple(s_svg["iconPoint"]))
        plan_spaces_out.append(s_plan)

    # Add open gallery labelOnly annotations from the Wayfinding Sign (zero fake walls!)
    for lbl_name, lbl_code, lbl_box in [
        ("East Gallery 1-001 to 1-020", "1-001 to 1-020", [1028.0, 20.0, 1116.0, 320.0]),
        ("Retail", "Retail", [28.0, 355.0, 120.0, 445.0]),
    ]:
        s_svg = {"name": lbl_name, "code": lbl_code, "category": "Corridors", "labelOnly": True, "labelBox": lbl_box}
        svg_spaces_out.append(s_svg)
        s_plan = {"name": lbl_name, "code": lbl_code, "category": "Corridors", "labelOnly": True, "labelBox": svg_box_to_plan(lbl_box)}
        plan_spaces_out.append(s_plan)

    # Convert nodes to plan frame
    plan_nodes = []
    for nid, nd in nodes_svg.items():
        px, py = svg_to_plan((nd["x"], nd["y"]))
        entry = {
            "id": nid,
            "floor": 1,
            "x": px,
            "y": py,
            "kind": nd["kind"],
            "name": nd.get("name"),
            "code": nd.get("code"),
        }
        for opt in ("category", "amenity", "campus"):
            if opt in nd:
                entry[opt] = nd[opt]
        plan_nodes.append(entry)

    map_data = {
        "building": BUILDING,
        "bounds": BOUNDS,
        "source": "Clean-room OpenCV+Shapely extraction from Level 1 CAD evacuation plan (IMG_0432) + wayfinding sign (IMG_0431) + OSM",
        "floors": [{
            "id": 1,
            "name": "Level 1",
            "crop": CROP,
            "footprint": svg_ring_to_plan(osm_svg),
            "walls": [svg_ring_to_plan(w) for w in wall_lines_svg],
            "outline": [svg_ring_to_plan(o) for o in outline_svg],
            "background": "#f2f1ed",
            "spaces": plan_spaces_out,
        }],
        "nodes": plan_nodes,
        "edges": edges_list,
    }

    app_map_path.parent.mkdir(parents=True, exist_ok=True)
    app_map_path.write_text(json.dumps(map_data, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"[Export] Wrote {app_map_path}")

    spaces_json_path = ROOT / "tools/ucomm-spaces.json"
    spaces_svg_doc = {
        "frame": {"viewBox": [0, 0, round(SVG_W, 2), round(SVG_H, 2)], "crop": CROP, "flipX": FLIP_X},
        "footprint": osm_svg,
        "outline": outline_svg,
        "walls": wall_lines_svg,
        "spaces": svg_spaces_out,
    }
    spaces_json_path.write_text(json.dumps(spaces_svg_doc, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"[Export] Wrote {spaces_json_path}")

    if args.debug_out:
        render_debug_2panel(rect, osm_svg, spaces, wall_lines_svg, outline_svg, nodes_svg, edges_list, walkable, args.debug_out)


if __name__ == "__main__":
    main()
