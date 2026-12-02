/** Leaflet's 256 px tiles put it one zoom level above MapLibre's 512 px tiles. */
export const ZOOM_OFFSET = 1;
export function leafletToMaplibre(view) {
    return { center: [view.lng, view.lat], zoom: view.zoom - ZOOM_OFFSET };
}
export function maplibreToLeaflet(view) {
    return { lat: view.center[1], lng: view.center[0], zoom: view.zoom + ZOOM_OFFSET };
}
/** Keep a [lng, lat] centre inside `bounds`, as the 2D map clamps its centre. */
export function clampCenter(center, bounds) {
    return [
        Math.min(Math.max(center[0], bounds.west), bounds.east),
        Math.min(Math.max(center[1], bounds.south), bounds.north)
    ];
}
const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
/** Decode base64 little-endian float32 data into a Float32Array. */
export function decodeFloat32(base64) {
    const binary = atob(base64);
    if (binary.length % 4)
        throw new Error('Float32 data length is not a multiple of 4 bytes');
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++)
        bytes[i] = binary.charCodeAt(i);
    if (littleEndian)
        return new Float32Array(bytes.buffer);
    const view = new DataView(bytes.buffer), out = new Float32Array(bytes.length / 4);
    for (let i = 0; i < out.length; i++)
        out[i] = view.getFloat32(i * 4, true);
    return out;
}
const finitePair = (value) => Array.isArray(value) && value.length === 2 && value.every(Number.isFinite);
/** Decode and validate the campus buildings file. Malformed buildings are
 *  skipped (and reported) rather than failing the whole 3D view. */
export function parseCampusBuildings(data, warn = () => { }) {
    if (!data || data.version !== 1 || !finitePair(data.origin) || !Array.isArray(data.buildings))
        throw new Error('Unsupported 3D building data');
    const buildings = [];
    for (const raw of data.buildings) {
        try {
            if (typeof raw.id !== 'string' || !finitePair(raw.center) || !Number.isFinite(raw.height))
                throw new Error('missing id, center or height');
            const positions = decodeFloat32(raw.positions);
            if (!positions.length || positions.length % 9)
                throw new Error('positions are not whole triangles');
            if (!positions.every(Number.isFinite))
                throw new Error('positions contain non-finite values');
            buildings.push({ id: raw.id, name: raw.name || null, center: raw.center, height: raw.height, positions });
        }
        catch (error) {
            warn(`Skipping 3D building ${raw?.id}: ${error.message}`);
        }
    }
    return { origin: data.origin, buildings };
}
/** Names compared loosely: case, curly apostrophes and spacing differ between sources. */
export function normalizeName(name) {
    return (name ?? '').toLowerCase().replace(/[‘’`]/g, "'").replace(/\s+/g, ' ').trim();
}
/** Route lines in Leaflet [lat, lng] order as a MapLibre GeoJSON source. */
export function routeGeoJSON(lines) {
    const coordinates = lines.filter(line => line.length > 1).map(line => line.map(([lat, lng]) => [lng, lat]));
    return {
        type: 'FeatureCollection',
        features: coordinates.length ? [{ type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates } }] : []
    };
}
/** Leaflet-style fit padding as MapLibre padding. */
export function toPadding(padding) {
    const { paddingTopLeft: [left, top], paddingBottomRight: [right, bottom] } = padding;
    return { top, right, bottom, left };
}
