/**
 * Leaflet and MapLibre time a flyTo by the length of its path, so a hop to a
 * nearby building at street zoom is over almost before it starts. Long
 * flights already feel right; give short ones a floor instead.
 */
const NEAR_MS = 900;
const MAX_NEAR_MS = 1400;

/**
 * Milliseconds for a camera move that travels `distancePx` (screen pixels at
 * the current zoom) and changes zoom by `zoomDelta`, or `undefined` when the
 * move is long enough for the library's own timing.
 */
export function glideDuration(distancePx: number, zoomDelta: number, viewportPx: number): number | undefined {
    const dz = Math.abs(zoomDelta);
    const screens = distancePx / Math.max(viewportPx, 1);
    if (dz > 3 || screens > 2) return undefined;
    return Math.min(MAX_NEAR_MS, NEAR_MS + dz * 120 + screens * 200);
}
