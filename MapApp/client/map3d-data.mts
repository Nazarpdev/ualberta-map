import type * as GeoJSON from 'geojson';
/** Pure helpers for the 3D view: data decoding, validation and view conversion.
 *  Kept free of three.js, MapLibre and the DOM so node tests can import it. */

/** A Leaflet-style view: centre plus Leaflet zoom (256 px tiles). */
export interface LeafletView { lat: number; lng: number; zoom: number }
/** A MapLibre camera centre ([lng, lat]) plus MapLibre zoom (512 px tiles). */
export interface MaplibreView { center: [number, number]; zoom: number }
export interface Bounds { west: number; south: number; east: number; north: number }

export type BuildingCategory = 'modern' | 'historic' | 'residential' | 'parking' | 'default';

const BUILDING_CATEGORIES: ReadonlySet<string> = new Set<BuildingCategory>([
    'modern',
    'historic',
    'residential',
    'parking',
    'default'
]);

/** One building as stored in `3d/campus-buildings.json`. */
export interface RawCampusBuilding {
    id: string;
    name: string | null;
    center: [number, number];
    height: number;
    positions: string;
    ao?: string;
    levels?: number;
    category?: BuildingCategory;
}
export interface RawCampusBuildings {
    version: number;
    source?: string;
    origin: [number, number];
    buildings: RawCampusBuilding[];
}
/** A decoded building mesh: flat, non-indexed triangle list in metres
 *  (x east, y north of `origin`, z up from the building's ground). */
export interface CampusBuilding {
    id: string;
    name: string | null;
    center: [number, number];
    height: number;
    positions: Float32Array;
    ao: Uint8Array;
    levels: number;
    category: BuildingCategory;
}
export interface CampusBuildings { origin: [number, number]; buildings: CampusBuilding[] }

/** Leaflet's 256 px tiles put it one zoom level above MapLibre's 512 px tiles. */
export const ZOOM_OFFSET = 1;

export function leafletToMaplibre(view: LeafletView): MaplibreView {
    return { center: [view.lng, view.lat], zoom: view.zoom - ZOOM_OFFSET };
}

export function maplibreToLeaflet(view: MaplibreView): LeafletView {
    return { lat: view.center[1], lng: view.center[0], zoom: view.zoom + ZOOM_OFFSET };
}

/** Keep a [lng, lat] centre inside `bounds`, as the 2D map clamps its centre. */
export function clampCenter(center: [number, number], bounds: Bounds): [number, number] {
    return [
        Math.min(Math.max(center[0], bounds.west), bounds.east),
        Math.min(Math.max(center[1], bounds.south), bounds.north)
    ];
}

const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** Decode base64 data into a Uint8Array. */
export function decodeUint8(base64: string): Uint8Array {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

/** Decode base64 little-endian float32 data into a Float32Array. */
export function decodeFloat32(base64: string): Float32Array {
    const bytes = decodeUint8(base64);
    if (bytes.length % 4) throw new Error('Float32 data length is not a multiple of 4 bytes');
    if (littleEndian) return new Float32Array(bytes.buffer);
    const view = new DataView(bytes.buffer), out = new Float32Array(bytes.length / 4);
    for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
    return out;
}

const finitePair = (value: unknown): value is [number, number] =>
    Array.isArray(value) && value.length === 2 && value.every(Number.isFinite);

/** Decode and validate the campus buildings file. Malformed buildings are
 *  skipped (and reported) rather than failing the whole 3D view. */
export function parseCampusBuildings(data: RawCampusBuildings, warn: (message: string) => void = () => {}): CampusBuildings {
    if (!data || (data.version !== 1 && data.version !== 2) || !finitePair(data.origin) || !Array.isArray(data.buildings))
        throw new Error('Unsupported 3D building data');
    const buildings: CampusBuilding[] = [];
    for (const raw of data.buildings) {
        try {
            if (!raw || typeof raw.id !== 'string' || !finitePair(raw.center) || !Number.isFinite(raw.height) || typeof raw.positions !== 'string')
                throw new Error('missing id, center, height or positions');
            const positions = decodeFloat32(raw.positions);
            if (!positions.length || positions.length % 9) throw new Error('positions are not whole triangles');
            if (!positions.every(Number.isFinite)) throw new Error('positions contain non-finite values');

            const vertexCount = positions.length / 3;
            let ao: Uint8Array;
            if (raw.ao !== undefined) {
                if (typeof raw.ao !== 'string') throw new Error('ao must be a base64 string');
                ao = decodeUint8(raw.ao);
                if (ao.length !== vertexCount) throw new Error(`ao length ${ao.length} does not match vertex count ${vertexCount}`);
            } else {
                ao = new Uint8Array(vertexCount).fill(255);
            }

            const levels = typeof raw.levels === 'number' && Number.isFinite(raw.levels) && raw.levels >= 1
                ? Math.round(raw.levels)
                : Math.max(1, Math.round(raw.height / 3.8));
            const category: BuildingCategory = typeof raw.category === 'string' && BUILDING_CATEGORIES.has(raw.category)
                ? raw.category as BuildingCategory
                : 'default';

            buildings.push({ id: raw.id, name: raw.name || null, center: raw.center, height: raw.height, positions, ao, levels, category });
        } catch (error) {
            warn(`Skipping 3D building ${raw?.id}: ${(error as Error).message}`);
        }
    }
    return { origin: data.origin, buildings };
}

/** Compute area-weighted, crease-angle-aware smooth vertex normals for a flat
 *  non-indexed triangle list. Adjacent faces within `creaseAngleDeg` blend;
 *  sharper creases stay crisp. */
export function computeSmoothNormals(positions: Float32Array, creaseAngleDeg = 30): Float32Array {
    if (positions.length % 9) throw new Error('positions are not whole triangles');
    const out = new Float32Array(positions.length);
    const triCount = positions.length / 9;
    if (triCount === 0) return out;

    const cross = new Float64Array(triCount * 3);
    const faceNormals = new Float64Array(triCount * 3);
    const vertexKeys = new Array<string>(triCount * 3);
    const buckets = new Map<string, number[]>();

    for (let t = 0; t < triCount; t++) {
        const base = t * 9;
        const x0 = positions[base], y0 = positions[base + 1], z0 = positions[base + 2];
        const ax = positions[base + 3] - x0, ay = positions[base + 4] - y0, az = positions[base + 5] - z0;
        const bx = positions[base + 6] - x0, by = positions[base + 7] - y0, bz = positions[base + 8] - z0;
        const cx = ay * bz - az * by;
        const cy = az * bx - ax * bz;
        const cz = ax * by - ay * bx;
        const len = Math.hypot(cx, cy, cz);

        const nBase = t * 3;
        if (len > 1e-12) {
            cross[nBase] = cx;
            cross[nBase + 1] = cy;
            cross[nBase + 2] = cz;
            const invLen = 1 / len;
            faceNormals[nBase] = cx * invLen;
            faceNormals[nBase + 1] = cy * invLen;
            faceNormals[nBase + 2] = cz * invLen;
        }

        for (let v = 0; v < 3; v++) {
            const pBase = base + v * 3;
            const qx = Math.round(positions[pBase] * 100) || 0;
            const qy = Math.round(positions[pBase + 1] * 100) || 0;
            const qz = Math.round(positions[pBase + 2] * 100) || 0;
            const key = `${qx},${qy},${qz}`;
            vertexKeys[nBase + v] = key;
            let list = buckets.get(key);
            if (!list) {
                list = [t];
                buckets.set(key, list);
            } else if (list[list.length - 1] !== t) {
                list.push(t);
            }
        }
    }

    const cosThreshold = Math.cos((creaseAngleDeg * Math.PI) / 180);

    for (let t = 0; t < triCount; t++) {
        const nBase = t * 3;
        const fnx = faceNormals[nBase], fny = faceNormals[nBase + 1], fnz = faceNormals[nBase + 2];
        const degenerate = fnx === 0 && fny === 0 && fnz === 0;

        for (let v = 0; v < 3; v++) {
            const outBase = t * 9 + v * 3;
            if (degenerate) {
                out[outBase] = 0;
                out[outBase + 1] = 0;
                out[outBase + 2] = 1;
                continue;
            }

            const list = buckets.get(vertexKeys[nBase + v])!;
            let sx = 0, sy = 0, sz = 0;
            if (list.length === 1) {
                sx = fnx;
                sy = fny;
                sz = fnz;
            } else {
                for (let i = 0; i < list.length; i++) {
                    const t2 = list[i];
                    const n2Base = t2 * 3;
                    if (t2 === t) {
                        sx += cross[n2Base];
                        sy += cross[n2Base + 1];
                        sz += cross[n2Base + 2];
                        continue;
                    }
                    const fn2x = faceNormals[n2Base], fn2y = faceNormals[n2Base + 1], fn2z = faceNormals[n2Base + 2];
                    if (fn2x === 0 && fn2y === 0 && fn2z === 0) continue;
                    if (fnx * fn2x + fny * fn2y + fnz * fn2z >= cosThreshold) {
                        sx += cross[n2Base];
                        sy += cross[n2Base + 1];
                        sz += cross[n2Base + 2];
                    }
                }
            }

            const sLen = Math.hypot(sx, sy, sz);
            if (sLen > 1e-12) {
                const invLen = 1 / sLen;
                out[outBase] = sx * invLen;
                out[outBase + 1] = sy * invLen;
                out[outBase + 2] = sz * invLen;
            } else {
                out[outBase] = fnx;
                out[outBase + 1] = fny;
                out[outBase + 2] = fnz;
            }
        }
    }

    return out;
}

/** Names compared loosely: case, curly apostrophes and spacing differ between sources. */
export function normalizeName(name: string | null | undefined): string {
    return (name ?? '').toLowerCase().replace(/[‘’`]/g, "'").replace(/\s+/g, ' ').trim();
}

/** Route lines in Leaflet [lat, lng] order as a MapLibre GeoJSON source. */
export function routeGeoJSON(lines: [number, number][][]): GeoJSON.FeatureCollection<GeoJSON.MultiLineString> {
    const coordinates = lines.filter(line => line.length > 1).map(line => line.map(([lat, lng]) => [lng, lat]));
    return {
        type: 'FeatureCollection',
        features: coordinates.length ? [{ type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates } }] : []
    };
}

/** Leaflet-style fit padding as MapLibre padding. */
export function toPadding(padding: { paddingTopLeft: [number, number]; paddingBottomRight: [number, number] }):
    { top: number; right: number; bottom: number; left: number } {
    const { paddingTopLeft: [left, top], paddingBottomRight: [right, bottom] } = padding;
    return { top, right, bottom, left };
}
