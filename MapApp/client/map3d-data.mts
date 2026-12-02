import type * as GeoJSON from 'geojson';
/** Pure helpers for the 3D view: data decoding, validation and view conversion.
 *  Kept free of three.js, MapLibre and the DOM so node tests can import it. */

/** A Leaflet-style view: centre plus Leaflet zoom (256 px tiles), and the
 *  bearing in MapLibre's sense (the direction the top of the screen faces). */
export interface LeafletView { lat: number; lng: number; zoom: number; bearing?: number }
/** A MapLibre camera centre ([lng, lat]) plus MapLibre zoom (512 px tiles). */
export interface MaplibreView { center: [number, number]; zoom: number }
export interface Bounds { west: number; south: number; east: number; north: number }

/** One building as stored in `3d/campus-buildings.json`. */
export interface RawCampusBuilding {
    id: string;
    name: string | null;
    center: [number, number];
    height: number;
    positions: string;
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

/** Decode base64 little-endian float32 data into a Float32Array. */
export function decodeFloat32(base64: string): Float32Array {
    const binary = atob(base64);
    if (binary.length % 4) throw new Error('Float32 data length is not a multiple of 4 bytes');
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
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
    if (!data || data.version !== 1 || !finitePair(data.origin) || !Array.isArray(data.buildings))
        throw new Error('Unsupported 3D building data');
    const buildings: CampusBuilding[] = [];
    for (const raw of data.buildings) {
        try {
            if (typeof raw.id !== 'string' || !finitePair(raw.center) || !Number.isFinite(raw.height))
                throw new Error('missing id, center or height');
            const positions = decodeFloat32(raw.positions);
            if (!positions.length || positions.length % 9) throw new Error('positions are not whole triangles');
            if (!positions.every(Number.isFinite)) throw new Error('positions contain non-finite values');
            buildings.push({ id: raw.id, name: raw.name || null, center: raw.center, height: raw.height, positions });
        } catch (error) {
            warn(`Skipping 3D building ${raw?.id}: ${(error as Error).message}`);
        }
    }
    return { origin: data.origin, buildings };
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
