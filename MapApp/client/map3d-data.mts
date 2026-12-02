import type * as GeoJSON from 'geojson';
/** Pure helpers for the 3D view: data decoding, validation and view conversion.
 *  Kept free of three.js, MapLibre and the DOM so node tests can import it. */

/** A Leaflet-style view: centre plus Leaflet zoom (256 px tiles), and the
 *  bearing in MapLibre's sense (the direction the top of the screen faces). */
export interface LeafletView { lat: number; lng: number; zoom: number; bearing?: number }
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
export interface RawCampusPedway {
    id: string;
    name: string | null;
    points: [number, number][];
    width: number;
    zBottom: number;
    zTop: number;
}
export interface RawCampusBuildings {
    version: number;
    source?: string;
    origin: [number, number];
    buildings: RawCampusBuilding[];
    pedways?: RawCampusPedway[];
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
export interface CampusPedway {
    id: string;
    name: string | null;
    points: [number, number][];
    width: number;
    zBottom: number;
    zTop: number;
}
export interface PedwayMeshData {
    /** Opaque structural shell (roof slab, floor deck/soffit, fascia bands, end caps): flat triangles. */
    shellPositions: Float32Array;
    shellNormals: Float32Array;
    /** Translucent glazed side walls: flat triangles. */
    glassPositions: Float32Array;
    glassNormals: Float32Array;
    /** Structural frame ribs, vertical mullions, and longitudinal rails: line segment pairs (6 floats per segment). */
    ribPositions: Float32Array;
}
export interface CampusBuildings { origin: [number, number]; buildings: CampusBuilding[]; pedways: CampusPedway[] }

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

    const pedways: CampusPedway[] = [];
    if (data.pedways !== undefined) {
        if (!Array.isArray(data.pedways)) {
            warn('Skipping 3D pedways: pedways must be an array');
        } else {
            for (const raw of data.pedways) {
                try {
                    if (
                        !raw ||
                        typeof raw.id !== 'string' ||
                        !Array.isArray(raw.points) ||
                        raw.points.length < 2 ||
                        !raw.points.every(finitePair) ||
                        !Number.isFinite(raw.width) ||
                        raw.width <= 0 ||
                        !Number.isFinite(raw.zBottom) ||
                        !Number.isFinite(raw.zTop) ||
                        raw.zTop <= raw.zBottom
                    ) {
                        throw new Error('invalid pedway fields');
                    }
                    pedways.push({
                        id: raw.id,
                        name: typeof raw.name === 'string' && raw.name ? raw.name : null,
                        points: raw.points.map(([x, y]): [number, number] => [x, y]),
                        width: raw.width,
                        zBottom: raw.zBottom,
                        zTop: raw.zTop
                    });
                } catch (error) {
                    warn(`Skipping 3D pedway ${raw?.id}: ${(error as Error).message}`);
                }
            }
        }
    }

    return { origin: data.origin, buildings, pedways };
}

type Vec3 = readonly [number, number, number];

function emptyPedwayMeshData(): PedwayMeshData {
    return {
        shellPositions: new Float32Array(0),
        shellNormals: new Float32Array(0),
        glassPositions: new Float32Array(0),
        glassNormals: new Float32Array(0),
        ribPositions: new Float32Array(0)
    };
}

function cleanPedwayPolyline(points: readonly [number, number][]): [number, number][] {
    if (points.length === 0) return [];
    const out: [number, number][] = [[points[0][0], points[0][1]]];
    for (let i = 1; i < points.length; i++) {
        const prev = out[out.length - 1];
        const p = points[i];
        if (Math.hypot(p[0] - prev[0], p[1] - prev[1]) >= 0.25) {
            out.push([p[0], p[1]]);
        }
    }
    return out;
}

function pushQuad(
    posArr: number[],
    normArr: number[],
    a: Vec3,
    b: Vec3,
    c: Vec3,
    d: Vec3,
    nx: number,
    ny: number,
    nz: number
): void {
    posArr.push(
        a[0], a[1], a[2],
        b[0], b[1], b[2],
        c[0], c[1], c[2],
        a[0], a[1], a[2],
        c[0], c[1], c[2],
        d[0], d[1], d[2]
    );
    for (let i = 0; i < 6; i++) normArr.push(nx, ny, nz);
}

function emitVerticalBand(
    posArr: number[],
    normArr: number[],
    p0: readonly [number, number],
    p1: readonly [number, number],
    z0: number,
    z1: number,
    nx: number,
    ny: number
): void {
    pushQuad(
        posArr,
        normArr,
        [p0[0], p0[1], z0],
        [p1[0], p1[1], z0],
        [p1[0], p1[1], z1],
        [p0[0], p0[1], z1],
        nx,
        ny,
        0
    );
}

function pushSegment(
    arr: number[],
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number
): void {
    arr.push(x0, y0, z0, x1, y1, z1);
}

function concatFloat32Arrays(arrays: readonly Float32Array[]): Float32Array {
    let total = 0;
    for (const arr of arrays) total += arr.length;
    const out = new Float32Array(total);
    let offset = 0;
    for (const arr of arrays) {
        out.set(arr, offset);
        offset += arr.length;
    }
    return out;
}

/** Build flat-shaded opaque shell, glazed side walls, and structural ribs for one elevated pedway. */
export function buildPedwayGeometry(pedway: CampusPedway): PedwayMeshData {
    if (
        !Number.isFinite(pedway.width) || pedway.width <= 0 ||
        !Number.isFinite(pedway.zBottom) || !Number.isFinite(pedway.zTop) ||
        pedway.zTop <= pedway.zBottom
    ) {
        return emptyPedwayMeshData();
    }

    const pts = cleanPedwayPolyline(pedway.points);
    const n = pts.length;
    if (n < 2) return emptyPedwayMeshData();

    const segCount = n - 1;
    const txs = new Float64Array(segCount);
    const tys = new Float64Array(segCount);
    const nxs = new Float64Array(segCount);
    const nys = new Float64Array(segCount);
    const segLens = new Float64Array(segCount);

    for (let i = 0; i < segCount; i++) {
        const dx = pts[i + 1][0] - pts[i][0];
        const dy = pts[i + 1][1] - pts[i][1];
        const len = Math.hypot(dx, dy);
        segLens[i] = len;
        const tx = dx / len;
        const ty = dy / len;
        txs[i] = tx;
        tys[i] = ty;
        // Unit right normal in XY (x east, y north)
        nxs[i] = ty;
        nys[i] = -tx;
    }

    const halfW = pedway.width * 0.5;
    const leftPts: [number, number][] = new Array(n);
    const rightPts: [number, number][] = new Array(n);

    for (let i = 0; i < n; i++) {
        let ox: number;
        let oy: number;
        if (i === 0) {
            ox = halfW * nxs[0];
            oy = halfW * nys[0];
        } else if (i === n - 1) {
            ox = halfW * nxs[segCount - 1];
            oy = halfW * nys[segCount - 1];
        } else {
            let mx = nxs[i - 1] + nxs[i];
            let my = nys[i - 1] + nys[i];
            const mLen = Math.hypot(mx, my);
            if (mLen < 1e-6) {
                mx = nxs[i];
                my = nys[i];
            } else {
                mx /= mLen;
                my /= mLen;
            }
            // Clamp miter factor to <= 2.0 so sharp bends never spike.
            const denom = Math.max(mx * nxs[i] + my * nys[i], 0.5);
            const scale = halfW / denom;
            ox = scale * mx;
            oy = scale * my;
        }
        leftPts[i] = [pts[i][0] - ox, pts[i][1] - oy];
        rightPts[i] = [pts[i][0] + ox, pts[i][1] + oy];
    }

    const zB = pedway.zBottom;
    const zT = pedway.zTop;
    const height = zT - zB;
    const zFT = zB + Math.min(0.45, height * 0.18);
    const zRB = zT - Math.min(0.40, height * 0.16);

    const shellPos: number[] = [];
    const shellNorm: number[] = [];
    const glassPos: number[] = [];
    const glassNorm: number[] = [];
    const ribs: number[] = [];

    for (let i = 0; i < segCount; i++) {
        const L0 = leftPts[i];
        const L1 = leftPts[i + 1];
        const R0 = rightPts[i];
        const R1 = rightPts[i + 1];
        const nx = nxs[i];
        const ny = nys[i];

        // Roof top (+Z) and floor underside (-Z)
        pushQuad(shellPos, shellNorm, [L0[0], L0[1], zT], [R0[0], R0[1], zT], [R1[0], R1[1], zT], [L1[0], L1[1], zT], 0, 0, 1);
        pushQuad(shellPos, shellNorm, [L0[0], L0[1], zB], [L1[0], L1[1], zB], [R1[0], R1[1], zB], [R0[0], R0[1], zB], 0, 0, -1);

        // Right (+N_i) and left (-N_i) fascia bands & glazed walls
        emitVerticalBand(shellPos, shellNorm, R0, R1, zB, zFT, nx, ny);
        emitVerticalBand(shellPos, shellNorm, R0, R1, zRB, zT, nx, ny);
        emitVerticalBand(glassPos, glassNorm, R0, R1, zFT, zRB, nx, ny);

        emitVerticalBand(shellPos, shellNorm, L1, L0, zB, zFT, -nx, -ny);
        emitVerticalBand(shellPos, shellNorm, L1, L0, zRB, zT, -nx, -ny);
        emitVerticalBand(glassPos, glassNorm, L1, L0, zFT, zRB, -nx, -ny);

        // Longitudinal rails along left and right edges
        for (const z of [zB, zFT, zRB, zT]) {
            pushSegment(ribs, L0[0], L0[1], z, L1[0], L1[1], z);
            pushSegment(ribs, R0[0], R0[1], z, R1[0], R1[1], z);
        }

        // Intermediate vertical mullions across glazed opening
        const steps = Math.max(1, Math.round(segLens[i] / 3.5));
        for (let k = 1; k < steps; k++) {
            const t = k / steps;
            const lx = L0[0] + (L1[0] - L0[0]) * t;
            const ly = L0[1] + (L1[1] - L0[1]) * t;
            const rx = R0[0] + (R1[0] - R0[0]) * t;
            const ry = R0[1] + (R1[1] - R0[1]) * t;
            pushSegment(ribs, lx, ly, zFT, lx, ly, zRB);
            pushSegment(ribs, rx, ry, zFT, rx, ry, zRB);
        }
    }

    // End caps: start (-T_0) and end (+T_{segCount-1})
    emitVerticalBand(shellPos, shellNorm, leftPts[0], rightPts[0], zB, zT, -txs[0], -tys[0]);
    emitVerticalBand(shellPos, shellNorm, rightPts[n - 1], leftPts[n - 1], zB, zT, txs[segCount - 1], tys[segCount - 1]);

    // Full-height corner posts at every vertex and horizontal end crossbars
    for (let i = 0; i < n; i++) {
        pushSegment(ribs, leftPts[i][0], leftPts[i][1], zB, leftPts[i][0], leftPts[i][1], zT);
        pushSegment(ribs, rightPts[i][0], rightPts[i][1], zB, rightPts[i][0], rightPts[i][1], zT);
    }
    for (const endIdx of [0, n - 1]) {
        pushSegment(ribs, leftPts[endIdx][0], leftPts[endIdx][1], zB, rightPts[endIdx][0], rightPts[endIdx][1], zB);
        pushSegment(ribs, leftPts[endIdx][0], leftPts[endIdx][1], zT, rightPts[endIdx][0], rightPts[endIdx][1], zT);
    }

    return {
        shellPositions: new Float32Array(shellPos),
        shellNormals: new Float32Array(shellNorm),
        glassPositions: new Float32Array(glassPos),
        glassNormals: new Float32Array(glassNorm),
        ribPositions: new Float32Array(ribs)
    };
}

/** Build and concatenate 3D pedway meshes for all campus pedways. */
export function buildPedwaysGeometry(pedways: readonly CampusPedway[]): PedwayMeshData {
    if (pedways.length === 0) return emptyPedwayMeshData();
    const parts = pedways.map(buildPedwayGeometry);
    return {
        shellPositions: concatFloat32Arrays(parts.map(p => p.shellPositions)),
        shellNormals: concatFloat32Arrays(parts.map(p => p.shellNormals)),
        glassPositions: concatFloat32Arrays(parts.map(p => p.glassPositions)),
        glassNormals: concatFloat32Arrays(parts.map(p => p.glassNormals)),
        ribPositions: concatFloat32Arrays(parts.map(p => p.ribPositions))
    };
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
