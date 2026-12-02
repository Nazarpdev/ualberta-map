/** Shared Apple-Maps-inspired high-zoom street detail layers for both the
 *  2D MapLibre basemap (map.ts) and the 3D MapLibre view (map3d.mts). */
import type { ExpressionSpecification, GeoJSONSource, Map as MaplibreMap } from 'maplibre-gl';
import type * as GeoJSON from 'geojson';
import { buildLrtDetails, buildStreetDetails, pxPerMetre } from './street-details-data.mjs';
import type { LrtDetailsData, StreetDetailsData } from './street-details-data.mjs';

export { buildLrtDetails, buildStreetDetails, isPedwayFeature } from './street-details-data.mjs';
export type { LrtDetailsData, StreetDetailsData } from './street-details-data.mjs';

export interface StreetDetailsOptions {
    /** Insert all street-detail layers below this layer id (defaults to the first symbol layer). */
    beforeId?: string;
    /** Precomputed data if already loaded before the MapLibre style finishes loading. */
    initialData?: StreetDetailsData | null;
}

export interface StreetDetailsController {
    setData(data: StreetDetailsData): void;
    setLrtData(lrt: LrtDetailsData): void;
}

const PX_Z15 = pxPerMetre(15);
const PX_Z21 = pxPerMetre(21);

const EMPTY_FC: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };

export function emptyStreetDetails(): StreetDetailsData {
    return {
        roads: { type: 'FeatureCollection', features: [] },
        laneDividers: { type: 'FeatureCollection', features: [] },
        crosswalks: { type: 'FeatureCollection', features: [] },
        crosswalkRails: { type: 'FeatureCollection', features: [] },
        paths: { type: 'FeatureCollection', features: [] },
        underpasses: { type: 'FeatureCollection', features: [] },
        underpassRails: { type: 'FeatureCollection', features: [] },
        underpassPortals: { type: 'FeatureCollection', features: [] },
        plazas: { type: 'FeatureCollection', features: [] },
        bikeways: { type: 'FeatureCollection', features: [] },
        lrtTracks: { type: 'FeatureCollection', features: [] },
        lrtRails: { type: 'FeatureCollection', features: [] },
        lrtPlatforms: { type: 'FeatureCollection', features: [] }
    };
}

/** Real-world metre width expression using feature property `widthM` (+ optional extra metres). */
function propMetreWidth(extraM = 0, scale = 1): ExpressionSpecification {
    const metres: ExpressionSpecification = extraM !== 0
        ? ['+', ['get', 'widthM'], extraM]
        : ['get', 'widthM'];
    return [
        'interpolate', ['exponential', 2], ['zoom'],
        15, ['*', metres, scale * PX_Z15],
        21, ['*', metres, scale * PX_Z21]
    ];
}

/** Real-world metre width expression for a fixed ground dimension (e.g. paint stripes, steel rails). */
function fixedMetreWidth(metres: number, minPxAt15 = 0): ExpressionSpecification {
    return [
        'interpolate', ['exponential', 2], ['zoom'],
        15, Math.max(minPxAt15, metres * PX_Z15),
        21, metres * PX_Z21
    ];
}

/** Smooth linear fade-in expression across two MapLibre zooms. */
function fadeIn(z0: number, z1: number, peak = 1): ExpressionSpecification {
    return ['interpolate', ['linear'], ['zoom'], z0, 0, z1, peak];
}

/** Gently mute OpenFreeMap Bright's yellow roads & brown dashed paths at high zoom so
 *  our true-width slate avenues and surface-coded campus walkways blend seamlessly. */
function softenBasemapAtHighZoom(map: MaplibreMap): void {
    const safePaint = (id: string, prop: string, value: unknown) => {
        if (!map.getLayer(id)) return;
        try { map.setPaintProperty(id, prop, value); } catch { /* ignore style mismatch */ }
    };

    const neutralRoadFill: ExpressionSpecification = [
        'interpolate', ['linear'], ['zoom'],
        15.6, '#ffeeaa',
        16.8, '#e3e6e2'
    ];
    const neutralRoadCasing: ExpressionSpecification = [
        'interpolate', ['linear'], ['zoom'],
        15.6, '#e9ac77',
        16.8, '#c6cbc6'
    ];
    for (const id of ['highway-secondary-tertiary', 'bridge-secondary-tertiary', 'highway-link', 'bridge-link']) {
        safePaint(id, 'line-color', neutralRoadFill);
    }
    for (const id of ['highway-secondary-tertiary-casing', 'bridge-secondary-tertiary-casing', 'highway-link-casing', 'bridge-link-casing']) {
        safePaint(id, 'line-color', neutralRoadCasing);
    }
    // Fade generic dashed footways so surface-coded campus paths never double-draw underneath.
    safePaint('highway-path', 'line-opacity', ['interpolate', ['linear'], ['zoom'], 15.6, 0.85, 16.8, 0.14]);
    safePaint('bridge-path', 'line-opacity', ['interpolate', ['linear'], ['zoom'], 15.6, 0.85, 16.8, 0.14]);
    safePaint('bridge-path-casing', 'line-opacity', ['interpolate', ['linear'], ['zoom'], 15.6, 0.85, 16.8, 0.14]);
    safePaint('tunnel-path', 'line-opacity', ['interpolate', ['linear'], ['zoom'], 15.6, 0.85, 16.8, 0.14]);
    // Keep basemap transit rail subtle under our twin-rail LRT corridor.
    safePaint('railway-transit', 'line-opacity', ['interpolate', ['linear'], ['zoom'], 15.4, 0.75, 16.4, 0.12]);
    safePaint('railway-transit-hatching', 'line-opacity', ['interpolate', ['linear'], ['zoom'], 15.4, 0.65, 16.4, 0.08]);
}

const SOURCE_IDS = {
    roads: 'sd-roads',
    laneDividers: 'sd-lane-dividers',
    crosswalks: 'sd-crosswalks',
    crosswalkRails: 'sd-crosswalk-rails',
    paths: 'sd-paths',
    underpasses: 'sd-underpasses',
    underpassRails: 'sd-underpass-rails',
    underpassPortals: 'sd-underpass-portals',
    plazas: 'sd-plazas',
    bikeways: 'sd-bikeways',
    lrtTracks: 'sd-lrt-tracks',
    lrtRails: 'sd-lrt-rails',
    lrtPlatforms: 'sd-lrt-platforms'
} as const;

/** Install high-zoom street detail sources and layers onto a MapLibre map instance.
 *  Safe whether the map's style has already loaded or is still loading. */
export function installStreetDetails(map: MaplibreMap, options: StreetDetailsOptions = {}): StreetDetailsController {
    let current: StreetDetailsData = options.initialData ?? emptyStreetDetails();
    let installed = false;

    const pushAllSources = () => {
        if (!installed) return;
        const set = (id: string, data: GeoJSON.FeatureCollection) => {
            (map.getSource(id) as GeoJSONSource | undefined)?.setData(data);
        };
        set(SOURCE_IDS.roads, current.roads);
        set(SOURCE_IDS.laneDividers, current.laneDividers);
        set(SOURCE_IDS.crosswalks, current.crosswalks);
        set(SOURCE_IDS.crosswalkRails, current.crosswalkRails);
        set(SOURCE_IDS.paths, current.paths);
        set(SOURCE_IDS.underpasses, current.underpasses);
        set(SOURCE_IDS.underpassRails, current.underpassRails);
        set(SOURCE_IDS.underpassPortals, current.underpassPortals);
        set(SOURCE_IDS.plazas, current.plazas);
        set(SOURCE_IDS.bikeways, current.bikeways);
        set(SOURCE_IDS.lrtTracks, current.lrtTracks);
        set(SOURCE_IDS.lrtRails, current.lrtRails);
        set(SOURCE_IDS.lrtPlatforms, current.lrtPlatforms);
    };

    const pushLrtSources = () => {
        if (!installed) return;
        const set = (id: string, data: GeoJSON.FeatureCollection) => {
            (map.getSource(id) as GeoJSONSource | undefined)?.setData(data);
        };
        set(SOURCE_IDS.lrtTracks, current.lrtTracks);
        set(SOURCE_IDS.lrtRails, current.lrtRails);
        set(SOURCE_IDS.lrtPlatforms, current.lrtPlatforms);
    };

    const install = () => {
        if (installed) return;
        const style = map.getStyle();
        if (!style?.layers?.length) return;
        installed = true;

        const beforeId = (options.beforeId && map.getLayer(options.beforeId))
            ? options.beforeId
            : style.layers.find(item => item.type === 'symbol')?.id;

        softenBasemapAtHighZoom(map);

        const addSource = (id: string, data: GeoJSON.FeatureCollection) => {
            if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: data ?? EMPTY_FC });
        };
        addSource(SOURCE_IDS.roads, current.roads);
        addSource(SOURCE_IDS.laneDividers, current.laneDividers);
        addSource(SOURCE_IDS.crosswalks, current.crosswalks);
        addSource(SOURCE_IDS.crosswalkRails, current.crosswalkRails);
        addSource(SOURCE_IDS.paths, current.paths);
        addSource(SOURCE_IDS.underpasses, current.underpasses);
        addSource(SOURCE_IDS.underpassRails, current.underpassRails);
        addSource(SOURCE_IDS.underpassPortals, current.underpassPortals);
        addSource(SOURCE_IDS.plazas, current.plazas);
        addSource(SOURCE_IDS.bikeways, current.bikeways);
        addSource(SOURCE_IDS.lrtTracks, current.lrtTracks);
        addSource(SOURCE_IDS.lrtRails, current.lrtRails);
        addSource(SOURCE_IDS.lrtPlatforms, current.lrtPlatforms);

        const roundLayout = { 'line-cap': 'round', 'line-join': 'round' } as const;
        const buttLayout = { 'line-cap': 'butt', 'line-join': 'miter' } as const;

        // --- 1. Low-contrast service alleys / driveways (below primary roads & walkways) ---
        map.addLayer({
            id: 'sd-roads-service-casing',
            type: 'line',
            source: SOURCE_IDS.roads,
            minzoom: 16.0,
            filter: ['==', ['get', 'isService'], true],
            layout: roundLayout,
            paint: {
                'line-color': '#d7dad5',
                'line-width': propMetreWidth(0.4),
                'line-opacity': fadeIn(16.0, 17.0, 0.55)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-roads-service-fill',
            type: 'line',
            source: SOURCE_IDS.roads,
            minzoom: 15.8,
            filter: ['==', ['get', 'isService'], true],
            layout: roundLayout,
            paint: {
                'line-color': '#eceee9',
                'line-width': propMetreWidth(0),
                'line-opacity': fadeIn(15.8, 16.8, 0.72)
            }
        }, beforeId);

        // --- 2. True-width campus avenues & minor streets with curb/gutter edge ---
        map.addLayer({
            id: 'sd-roads-curb-shadow',
            type: 'line',
            source: SOURCE_IDS.roads,
            minzoom: 16.2,
            filter: ['==', ['get', 'hasCurb'], true],
            layout: roundLayout,
            paint: {
                'line-color': '#b8bdb8',
                'line-width': propMetreWidth(0.9),
                'line-opacity': fadeIn(16.2, 17.3, 0.85)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-roads-gutter',
            type: 'line',
            source: SOURCE_IDS.roads,
            minzoom: 16.5,
            filter: ['==', ['get', 'hasCurb'], true],
            layout: roundLayout,
            paint: {
                'line-color': '#cfd3cf',
                'line-width': propMetreWidth(0.35),
                'line-opacity': fadeIn(16.5, 17.5, 0.9)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-roads-fill',
            type: 'line',
            source: SOURCE_IDS.roads,
            minzoom: 15.3,
            filter: ['==', ['get', 'isService'], false],
            layout: roundLayout,
            paint: {
                'line-color': [
                    'match', ['get', 'roadClass'],
                    'major', '#dde0dd',
                    'medium', '#e1e4e1',
                    '#e6e8e5'
                ],
                'line-width': propMetreWidth(0),
                'line-opacity': fadeIn(15.3, 16.4, 1)
            }
        }, beforeId);

        // --- 3. Crisp dashed white lane dividers & warm muted-gold centerlines ---
        map.addLayer({
            id: 'sd-lane-dividers',
            type: 'line',
            source: SOURCE_IDS.laneDividers,
            minzoom: 16.3,
            filter: ['==', ['get', 'kind'], 'lane'],
            layout: buttLayout,
            paint: {
                'line-color': '#ffffff',
                'line-width': fixedMetreWidth(0.24, 0.45),
                'line-dasharray': [10, 13],
                'line-opacity': fadeIn(16.3, 17.4, 0.74)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-centerlines-single',
            type: 'line',
            source: SOURCE_IDS.laneDividers,
            minzoom: 16.2,
            filter: ['==', ['get', 'kind'], 'center'],
            layout: buttLayout,
            paint: {
                'line-color': '#d8b96a',
                'line-width': fixedMetreWidth(0.22, 0.45),
                'line-opacity': fadeIn(16.2, 17.2, 0.85)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-centerlines-double',
            type: 'line',
            source: SOURCE_IDS.laneDividers,
            minzoom: 16.2,
            filter: ['==', ['get', 'kind'], 'center-double'],
            layout: buttLayout,
            paint: {
                'line-color': '#d8b96a',
                'line-width': fixedMetreWidth(0.16, 0.35),
                'line-opacity': fadeIn(16.2, 17.2, 0.9)
            }
        }, beforeId);

        // --- 4. Road-attached painted bike lanes along curb edges ---
        map.addLayer({
            id: 'sd-bikeways-road-casing',
            type: 'line',
            source: SOURCE_IDS.bikeways,
            minzoom: 16.0,
            filter: ['==', ['get', 'isRoadLane'], true],
            layout: buttLayout,
            paint: {
                'line-color': '#5aa696',
                'line-width': propMetreWidth(0.28),
                'line-opacity': fadeIn(16.0, 17.0, 0.78)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-bikeways-road-fill',
            type: 'line',
            source: SOURCE_IDS.bikeways,
            minzoom: 16.0,
            filter: ['==', ['get', 'isRoadLane'], true],
            layout: buttLayout,
            paint: {
                'line-color': '#cde8e1',
                'line-width': propMetreWidth(0),
                'line-opacity': fadeIn(16.0, 17.0, 0.85)
            }
        }, beforeId);

        // --- 5. Painted Zebra, Ladder, Line & Cycleway Crosswalks ---
        map.addLayer({
            id: 'sd-crosswalks-surface',
            type: 'line',
            source: SOURCE_IDS.crosswalks,
            minzoom: 16.2,
            filter: ['==', ['get', 'markingStyle'], 'surface'],
            layout: buttLayout,
            paint: {
                'line-color': '#e7ded0',
                'line-width': propMetreWidth(0),
                'line-opacity': fadeIn(16.2, 17.1, 0.82)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-crosswalks-zebra',
            type: 'line',
            source: SOURCE_IDS.crosswalks,
            minzoom: 16.1,
            filter: ['in', ['get', 'markingStyle'], ['literal', ['zebra', 'ladder']]],
            layout: buttLayout,
            paint: {
                'line-color': '#ffffff',
                'line-width': propMetreWidth(0),
                'line-dasharray': [0.36, 0.36],
                'line-opacity': fadeIn(16.1, 17.0, 0.92)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-crosswalks-rails',
            type: 'line',
            source: SOURCE_IDS.crosswalkRails,
            minzoom: 16.2,
            layout: buttLayout,
            paint: {
                'line-color': '#ffffff',
                'line-width': fixedMetreWidth(0.26, 0.5),
                'line-opacity': fadeIn(16.2, 17.1, 0.9)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-crosswalks-cycleway-wash',
            type: 'line',
            source: SOURCE_IDS.crosswalks,
            minzoom: 16.2,
            filter: ['==', ['get', 'markingStyle'], 'cycleway-crossing'],
            layout: buttLayout,
            paint: {
                'line-color': '#cde8e1',
                'line-width': propMetreWidth(0),
                'line-opacity': fadeIn(16.2, 17.1, 0.42)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-crosswalks-cycleway',
            type: 'line',
            source: SOURCE_IDS.crosswalks,
            minzoom: 16.2,
            filter: ['==', ['get', 'markingStyle'], 'cycleway-crossing'],
            layout: buttLayout,
            paint: {
                'line-color': '#4c9f8e',
                'line-width': propMetreWidth(0),
                'line-dasharray': [0.32, 0.32],
                'line-opacity': fadeIn(16.2, 17.1, 0.76)
            }
        }, beforeId);

        // --- 6. Mapped pedestrian plazas & bus platforms ---
        map.addLayer({
            id: 'sd-plazas-fill',
            type: 'fill',
            source: SOURCE_IDS.plazas,
            minzoom: 15.6,
            paint: {
                'fill-color': [
                    'match', ['get', 'surfaceKind'],
                    'paving_stones', '#ebe1d1',
                    'asphalt', '#e3e5e2',
                    '#f4f2ec'
                ],
                'fill-opacity': fadeIn(15.6, 16.6, 0.95)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-plazas-outline',
            type: 'line',
            source: SOURCE_IDS.plazas,
            minzoom: 16.2,
            paint: {
                'line-color': [
                    'match', ['get', 'surfaceKind'],
                    'paving_stones', '#d3c5b0',
                    '#cfd4ce'
                ],
                'line-width': fixedMetreWidth(0.22, 0.6),
                'line-opacity': fadeIn(16.2, 17.2, 0.85)
            }
        }, beforeId);

        // --- 7. Surface-coded campus walkways & sidewalks ---
        map.addLayer({
            id: 'sd-paths-unpaved',
            type: 'line',
            source: SOURCE_IDS.paths,
            minzoom: 16.0,
            filter: ['all', ['==', ['get', 'isSteps'], false], ['==', ['get', 'surfaceKind'], 'unpaved']],
            layout: roundLayout,
            paint: {
                'line-color': '#ded8c5',
                'line-width': propMetreWidth(0),
                'line-dasharray': [1.6, 1.0],
                'line-opacity': fadeIn(16.0, 17.0, 0.72)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-paths-casing',
            type: 'line',
            source: SOURCE_IDS.paths,
            minzoom: 16.3,
            filter: ['all', ['==', ['get', 'isSteps'], false], ['!=', ['get', 'surfaceKind'], 'unpaved']],
            layout: roundLayout,
            paint: {
                'line-color': [
                    'match', ['get', 'surfaceKind'],
                    'paving_stones', '#d3c5b0',
                    'asphalt', '#c7ccc7',
                    '#cfd4ce'
                ],
                'line-width': propMetreWidth(0.45),
                'line-opacity': fadeIn(16.3, 17.4, 0.9)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-paths-fill',
            type: 'line',
            source: SOURCE_IDS.paths,
            minzoom: 15.6,
            filter: ['all', ['==', ['get', 'isSteps'], false], ['!=', ['get', 'surfaceKind'], 'unpaved']],
            layout: roundLayout,
            paint: {
                'line-color': [
                    'match', ['get', 'surfaceKind'],
                    'paving_stones', '#ebe1d1',
                    'asphalt', '#e3e5e2',
                    '#f4f2ec'
                ],
                'line-width': propMetreWidth(0),
                'line-opacity': fadeIn(15.6, 16.7, 0.98)
            }
        }, beforeId);

        // --- 8. Campus stairs (highway=steps) with crisp stair-tread hash lines ---
        map.addLayer({
            id: 'sd-steps-casing',
            type: 'line',
            source: SOURCE_IDS.paths,
            minzoom: 16.2,
            filter: ['==', ['get', 'isSteps'], true],
            layout: buttLayout,
            paint: {
                'line-color': '#bcc3bd',
                'line-width': propMetreWidth(0.45),
                'line-opacity': fadeIn(16.2, 17.2, 0.9)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-steps-fill',
            type: 'line',
            source: SOURCE_IDS.paths,
            minzoom: 16.0,
            filter: ['==', ['get', 'isSteps'], true],
            layout: buttLayout,
            paint: {
                'line-color': '#f0eee8',
                'line-width': propMetreWidth(0),
                'line-opacity': fadeIn(16.0, 17.0, 0.96)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-steps-treads',
            type: 'line',
            source: SOURCE_IDS.paths,
            minzoom: 16.3,
            filter: ['==', ['get', 'isSteps'], true],
            layout: buttLayout,
            paint: {
                'line-color': '#9aa39d',
                'line-width': propMetreWidth(-0.2),
                'line-dasharray': [0.18, 0.28],
                'line-opacity': fadeIn(16.3, 17.3, 0.9)
            }
        }, beforeId);

        // --- 8b. Pedestrian underpasses & building passages (recessed floor, dashed slate rails, portal mouths) ---
        map.addLayer({
            id: 'sd-underpasses-fill',
            type: 'line',
            source: SOURCE_IDS.underpasses,
            minzoom: 15.6,
            layout: buttLayout,
            paint: {
                'line-color': '#dfe2de',
                'line-width': propMetreWidth(0),
                'line-opacity': fadeIn(15.6, 16.6, 0.92)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-underpasses-treads',
            type: 'line',
            source: SOURCE_IDS.underpasses,
            minzoom: 16.3,
            filter: ['==', ['get', 'isSteps'], true],
            layout: buttLayout,
            paint: {
                'line-color': '#8a948e',
                'line-width': propMetreWidth(-0.2),
                'line-dasharray': [0.18, 0.28],
                'line-opacity': fadeIn(16.3, 17.3, 0.85)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-underpasses-rails',
            type: 'line',
            source: SOURCE_IDS.underpassRails,
            minzoom: 15.8,
            layout: buttLayout,
            paint: {
                'line-color': '#7b8680',
                'line-width': fixedMetreWidth(0.24, 0.7),
                'line-dasharray': [3.8, 2.8],
                'line-opacity': fadeIn(15.8, 16.8, 0.92)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-underpasses-portals',
            type: 'line',
            source: SOURCE_IDS.underpassPortals,
            minzoom: 16.0,
            layout: roundLayout,
            paint: {
                'line-color': '#64706a',
                'line-width': fixedMetreWidth(0.28, 0.85),
                'line-opacity': fadeIn(16.0, 17.0, 0.95)
            }
        }, beforeId);

        // --- 9. Standalone Protected Bike Lanes & Cycletracks ---
        map.addLayer({
            id: 'sd-bikeways-casing',
            type: 'line',
            source: SOURCE_IDS.bikeways,
            minzoom: 15.8,
            filter: ['all', ['==', ['get', 'isCrossing'], false], ['==', ['get', 'isRoadLane'], false]],
            layout: roundLayout,
            paint: {
                'line-color': '#5aa696',
                'line-width': propMetreWidth(0.45),
                'line-opacity': fadeIn(15.8, 16.9, 0.92)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-bikeways-fill',
            type: 'line',
            source: SOURCE_IDS.bikeways,
            minzoom: 15.6,
            filter: ['all', ['==', ['get', 'isCrossing'], false], ['==', ['get', 'isRoadLane'], false]],
            layout: roundLayout,
            paint: {
                'line-color': '#cde8e1',
                'line-width': propMetreWidth(0),
                'line-opacity': fadeIn(15.6, 16.7, 0.96)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-bikeways-center',
            type: 'line',
            source: SOURCE_IDS.bikeways,
            minzoom: 16.6,
            filter: ['all', ['==', ['get', 'isCrossing'], false], ['==', ['get', 'isRoadLane'], false], ['==', ['get', 'isTwoWay'], true]],
            layout: buttLayout,
            paint: {
                'line-color': '#ffffff',
                'line-width': fixedMetreWidth(0.16, 0.35),
                'line-dasharray': [8, 10],
                'line-opacity': fadeIn(16.6, 17.6, 0.72)
            }
        }, beforeId);

        // --- 10. 114 St Capital Line LRT Median Tracks & Health Sciences/Jubilee Platform ---
        map.addLayer({
            id: 'sd-lrt-ballast-casing',
            type: 'line',
            source: SOURCE_IDS.lrtTracks,
            minzoom: 15.4,
            layout: roundLayout,
            paint: {
                'line-color': '#beb9ae',
                'line-width': propMetreWidth(0.5),
                'line-opacity': fadeIn(15.4, 16.4, 0.85)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-lrt-ballast',
            type: 'line',
            source: SOURCE_IDS.lrtTracks,
            minzoom: 15.3,
            layout: roundLayout,
            paint: {
                'line-color': '#d7d3cb',
                'line-width': propMetreWidth(0),
                'line-opacity': fadeIn(15.3, 16.3, 0.96)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-lrt-ties',
            type: 'line',
            source: SOURCE_IDS.lrtTracks,
            minzoom: 16.2,
            layout: buttLayout,
            paint: {
                'line-color': '#a8a296',
                'line-width': fixedMetreWidth(2.2, 1.2),
                'line-dasharray': [0.14, 0.26],
                'line-opacity': fadeIn(16.2, 17.2, 0.78)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-lrt-rails',
            type: 'line',
            source: SOURCE_IDS.lrtRails,
            minzoom: 15.6,
            layout: roundLayout,
            paint: {
                'line-color': '#6b7370',
                'line-width': fixedMetreWidth(0.15, 0.55),
                'line-opacity': fadeIn(15.6, 16.6, 0.92)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-lrt-platform-fill',
            type: 'fill',
            source: SOURCE_IDS.lrtPlatforms,
            minzoom: 15.3,
            paint: {
                'fill-color': '#e7e4dc',
                'fill-opacity': fadeIn(15.3, 16.3, 0.96)
            }
        }, beforeId);
        map.addLayer({
            id: 'sd-lrt-platform-outline',
            type: 'line',
            source: SOURCE_IDS.lrtPlatforms,
            minzoom: 15.5,
            paint: {
                'line-color': '#9ea6a0',
                'line-width': fixedMetreWidth(0.32, 0.8),
                'line-opacity': fadeIn(15.5, 16.5, 0.92)
            }
        }, beforeId);
    };

    if (map.isStyleLoaded()) {
        install();
    } else {
        map.once('load', install);
        map.once('styledata', () => {
            if (!installed && map.isStyleLoaded()) install();
        });
    }

    return {
        setData(data: StreetDetailsData) {
            current = data;
            pushAllSources();
        },
        setLrtData(lrt: LrtDetailsData) {
            current = { ...current, ...lrt };
            pushLrtSources();
        }
    };
}
