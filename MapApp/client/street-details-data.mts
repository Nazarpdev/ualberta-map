import type * as GeoJSON from 'geojson';
/** Pure preprocessor for high-zoom campus street details: roads, lane dividers,
 *  painted crosswalks, surface-coded paths, stairs, bike lanes and LRT tracks.
 *  Kept free of MapLibre and the DOM so Node tests can import it directly. */

/** Reference latitude for local metre projection and MapLibre zoom scaling. */
export const CAMPUS_LAT = 53.5264;
const EARTH_CIRCUMFERENCE_M = 40075016.686;
const METRES_PER_DEG_LAT = 111320;
const MAX_MITER = 2.5;
const STANDARD_GAUGE_HALF_M = 0.72; // 1.435 m standard rail gauge / 2

export type RoadClass = 'major' | 'medium' | 'minor' | 'service';
export type LaneDividerKind = 'lane' | 'center' | 'center-double';
export type CrosswalkStyle = 'zebra' | 'ladder' | 'lines' | 'surface' | 'cycleway-crossing';
export type SurfaceKind = 'paving_stones' | 'concrete' | 'asphalt' | 'unpaved';
export type UnderpassKind = 'tunnel' | 'building_passage' | 'covered';

export interface RoadProps {
    highway: string;
    roadClass: RoadClass;
    widthM: number;
    laneCount: number;
    oneway: boolean;
    isService: boolean;
    serviceKind: string;
    isDivided: boolean;
    hasCurb: boolean;
    isBridge: boolean;
    name?: string;
}

export interface LaneDividerProps {
    kind: LaneDividerKind;
    roadClass: RoadClass;
    offsetM: number;
    laneCount: number;
    oneway: boolean;
}

export interface CrosswalkProps {
    markingStyle: CrosswalkStyle;
    widthM: number;
    isCycleway: boolean;
    hasSurfaceTint: boolean;
}

export interface CrosswalkRailProps {
    markingStyle: 'ladder' | 'lines' | 'surface';
    widthM: number;
}

export interface PathProps {
    highway: string;
    surfaceKind: SurfaceKind;
    isSidewalk: boolean;
    isSteps: boolean;
    isPlaza: boolean;
    widthM: number;
}

export interface UnderpassProps {
    id?: string;
    kind: 'underpass';
    tunnelKind: UnderpassKind;
    highway: string;
    surfaceKind: SurfaceKind;
    isSteps: boolean;
    isCycleway: boolean;
    widthM: number;
    lengthM: number;
}

export interface UnderpassRailProps {
    tunnelKind: UnderpassKind;
    side: 'left' | 'right';
    widthM: number;
}

export interface UnderpassPortalProps {
    tunnelKind: UnderpassKind;
    end: 'start' | 'end';
    widthM: number;
}

export interface PlazaProps {
    surfaceKind: SurfaceKind;
    isPlatform: boolean;
}

export interface BikewayProps {
    widthM: number;
    isCrossing: boolean;
    isTwoWay: boolean;
    isRoadLane: boolean;
}

export interface LrtTrackProps {
    widthM: number;
    isBridge: boolean;
    isCrossover: boolean;
    name?: string;
}

export interface LrtRailProps {
    isBridge: boolean;
    side: 'left' | 'right';
}

export interface LrtPlatformProps {
    name?: string;
}

export interface LrtDetailsData {
    lrtTracks: GeoJSON.FeatureCollection<GeoJSON.LineString, LrtTrackProps>;
    lrtRails: GeoJSON.FeatureCollection<GeoJSON.LineString, LrtRailProps>;
    lrtPlatforms: GeoJSON.FeatureCollection<GeoJSON.Polygon | GeoJSON.MultiPolygon, LrtPlatformProps>;
}

export interface StreetDetailsData extends LrtDetailsData {
    roads: GeoJSON.FeatureCollection<GeoJSON.LineString, RoadProps>;
    laneDividers: GeoJSON.FeatureCollection<GeoJSON.LineString, LaneDividerProps>;
    crosswalks: GeoJSON.FeatureCollection<GeoJSON.LineString, CrosswalkProps>;
    crosswalkRails: GeoJSON.FeatureCollection<GeoJSON.LineString, CrosswalkRailProps>;
    paths: GeoJSON.FeatureCollection<GeoJSON.LineString, PathProps>;
    underpasses: GeoJSON.FeatureCollection<GeoJSON.LineString, UnderpassProps>;
    underpassRails: GeoJSON.FeatureCollection<GeoJSON.LineString, UnderpassRailProps>;
    underpassPortals: GeoJSON.FeatureCollection<GeoJSON.LineString, UnderpassPortalProps>;
    plazas: GeoJSON.FeatureCollection<GeoJSON.Polygon | GeoJSON.MultiPolygon, PlazaProps>;
    bikeways: GeoJSON.FeatureCollection<GeoJSON.LineString, BikewayProps>;
}

const ROAD_HIGHWAYS = new Set([
    'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link',
    'secondary', 'secondary_link', 'tertiary', 'tertiary_link',
    'unclassified', 'residential', 'service'
]);
const MAJOR_HIGHWAYS = new Set(['motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link', 'secondary', 'secondary_link']);
const MEDIUM_HIGHWAYS = new Set(['tertiary', 'tertiary_link']);
const PATH_HIGHWAYS = new Set(['footway', 'path', 'pedestrian', 'steps']);
const PEDESTRIAN_UNDERPASS_HIGHWAYS = new Set(['footway', 'path', 'pedestrian', 'cycleway', 'steps']);
const MARKED_CROSSING_TAGS = new Set(['zebra', 'ladder', 'lines', 'yes', 'surface']);
const MARKED_CROSSING_FALLBACK = new Set(['marked', 'traffic_signals', 'pedestrian_signals']);
const UNPAVED_SURFACES = new Set(['grass', 'ground', 'dirt', 'gravel', 'fine_gravel', 'compacted', 'woodchips', 'earth', 'unpaved', 'sand']);
const PAVING_SURFACES = new Set(['paving_stones', 'cobblestone', 'sett', 'brick']);
const DEDICATED_BIKE_LANES = new Set(['lane', 'track', 'opposite_lane', 'opposite_track']);

const ROAD_DEFAULT_WIDTH_M: Record<string, number> = {
    motorway: 14,
    trunk: 13,
    primary: 12.5,
    secondary: 11.5,
    secondary_link: 7.5,
    tertiary: 9.5,
    tertiary_link: 6.5,
    unclassified: 7.5,
    residential: 7.5,
    service: 4.5
};

/** Pixels per ground metre in MapLibre (512 px tiles) at a given zoom & latitude. */
export function pxPerMetre(zoom: number, lat: number = CAMPUS_LAT): number {
    const metresPerPixel = (EARTH_CIRCUMFERENCE_M * Math.cos(lat * Math.PI / 180)) / (512 * Math.pow(2, zoom));
    return 1 / metresPerPixel;
}

/** Parse an OSM width value such as "12", "12 m", "14.4m" or "10.5;12". */
export function parseWidthMetres(raw: unknown): number | null {
    if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 && raw <= 60 ? raw : null;
    if (typeof raw !== 'string') return null;
    const match = raw.trim().match(/^(\d+(?:\.\d+)?)\s*(?:m|metres?|meters?)?(?:\s*[;,].*)?$/i);
    if (!match) return null;
    const value = Number(match[1]);
    return Number.isFinite(value) && value > 0 && value <= 60 ? value : null;
}

/** Parse a positive integer OSM tag like lanes="4". */
export function parsePositiveInt(raw: unknown): number | null {
    if (typeof raw === 'number') return Number.isInteger(raw) && raw > 0 ? raw : null;
    if (typeof raw !== 'string') return null;
    const match = raw.trim().match(/^(\d+)/);
    if (!match) return null;
    const value = Number.parseInt(match[1], 10);
    return Number.isFinite(value) && value > 0 ? value : null;
}

function parseLayer(raw: unknown): number {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
    if (typeof raw !== 'string') return 0;
    const value = Number(raw.trim());
    return Number.isFinite(value) ? value : 0;
}

function tag(props: GeoJSON.GeoJsonProperties, key: string): string {
    const value = props?.[key];
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function isOneway(props: GeoJSON.GeoJsonProperties): boolean {
    const value = tag(props, 'oneway');
    return value === 'yes' || value === '1' || value === 'true' || value === '-1';
}

function isIndoorCorridor(props: GeoJSON.GeoJsonProperties): boolean {
    const indoor = tag(props, 'indoor');
    return indoor === 'yes' || indoor === 'corridor';
}

function isUndergroundOrIndoor(props: GeoJSON.GeoJsonProperties): boolean {
    const tunnel = tag(props, 'tunnel');
    return tunnel === 'yes' || tunnel === 'covered' || tunnel === 'building_passage'
        || isIndoorCorridor(props)
        || parseLayer(props?.layer) < 0;
}

function isElevatedPedestrianBridge(props: GeoJSON.GeoJsonProperties): boolean {
    const bridge = tag(props, 'bridge');
    const manMade = tag(props, 'man_made');
    return bridge === 'yes' || bridge === 'pedestrian' || manMade === 'bridge';
}

/** True for indoor corridors and elevated pedestrian skybridges (excludes outdoor underpasses and vehicle tunnels). */
export function isPedwayFeature(feature: GeoJSON.Feature): boolean {
    if (feature.geometry?.type !== 'LineString') return false;
    const props = feature.properties ?? {};
    if (isIndoorCorridor(props)) return true;
    const highway = tag(props, 'highway');
    if (ROAD_HIGHWAYS.has(highway)) return false;
    return isElevatedPedestrianBridge(props);
}

/** Classify outdoor pedestrian underpasses / building passages / covered tunnels (excluding indoor corridors and service roads). */
export function classifyPedestrianUnderpass(props: GeoJSON.GeoJsonProperties): UnderpassKind | null {
    const highway = tag(props, 'highway');
    if (!PEDESTRIAN_UNDERPASS_HIGHWAYS.has(highway)) return null;
    if (isIndoorCorridor(props) || isElevatedPedestrianBridge(props)) return null;

    const tunnel = tag(props, 'tunnel');
    if (tunnel === 'building_passage') return 'building_passage';
    if (tunnel === 'covered') return 'covered';
    if (tunnel === 'yes') return 'tunnel';

    const covered = tag(props, 'covered');
    if (covered === 'yes' && parseLayer(props?.layer) < 0) return 'covered';
    return null;
}

/** Compute total polyline length in metres. */
export function lineLengthMetres(coords: readonly [number, number][]): number {
    let total = 0;
    for (let i = 1; i < coords.length; i++) {
        const [lon0, lat0] = coords[i - 1];
        const [lon1, lat1] = coords[i];
        const kx = METRES_PER_DEG_LAT * Math.cos(((lat0 + lat1) / 2) * Math.PI / 180);
        total += Math.hypot((lon1 - lon0) * kx, (lat1 - lat0) * METRES_PER_DEG_LAT);
    }
    return total;
}

/** Offset a [lon, lat] LineString laterally in metres.
 *  Positive offset shifts to the right of travel direction; negative shifts left. */
export function offsetLineString(coords: readonly [number, number][], offsetM: number): [number, number][] {
    if (coords.length < 2) return coords.map(([lon, lat]) => [lon, lat]);
    if (Math.abs(offsetM) < 1e-6) return coords.map(([lon, lat]) => [lon, lat]);

    // Collapse zero-length duplicate consecutive points so tangents stay valid.
    const clean: [number, number][] = [[coords[0][0], coords[0][1]]];
    for (let i = 1; i < coords.length; i++) {
        const prev = clean[clean.length - 1];
        if (Math.abs(coords[i][0] - prev[0]) > 1e-9 || Math.abs(coords[i][1] - prev[1]) > 1e-9) {
            clean.push([coords[i][0], coords[i][1]]);
        }
    }
    if (clean.length < 2) return coords.map(([lon, lat]) => [lon, lat]);

    const refLon = clean[0][0];
    const refLat = clean[0][1];
    const kx = METRES_PER_DEG_LAT * Math.cos(refLat * Math.PI / 180);
    const ky = METRES_PER_DEG_LAT;
    const pts = clean.map(([lon, lat]) => [(lon - refLon) * kx, (lat - refLat) * ky] as const);

    // Compute right-hand unit normals for each segment.
    const normals: [number, number][] = [];
    for (let i = 0; i < pts.length - 1; i++) {
        const dx = pts[i + 1][0] - pts[i][0];
        const dy = pts[i + 1][1] - pts[i][1];
        const len = Math.hypot(dx, dy);
        if (len < 1e-6) {
            normals.push(normals[normals.length - 1] ?? [0, 0]);
        } else {
            normals.push([dy / len, -dx / len]);
        }
    }

    const out: [number, number][] = [];
    for (let i = 0; i < pts.length; i++) {
        let ox: number;
        let oy: number;
        if (i === 0) {
            ox = normals[0][0] * offsetM;
            oy = normals[0][1] * offsetM;
        } else if (i === pts.length - 1) {
            const n = normals[normals.length - 1];
            ox = n[0] * offsetM;
            oy = n[1] * offsetM;
        } else {
            const n1 = normals[i - 1];
            const n2 = normals[i];
            const bx = n1[0] + n2[0];
            const by = n1[1] + n2[1];
            const bLen = Math.hypot(bx, by);
            if (bLen < 1e-6) {
                ox = n1[0] * offsetM;
                oy = n1[1] * offsetM;
            } else {
                const ux = bx / bLen;
                const uy = by / bLen;
                const denom = ux * n1[0] + uy * n1[1];
                const scale = Math.min(MAX_MITER, 1 / Math.max(denom, 0.25));
                ox = ux * offsetM * scale;
                oy = uy * offsetM * scale;
            }
        }
        out.push([refLon + (pts[i][0] + ox) / kx, refLat + (pts[i][1] + oy) / ky]);
    }
    return out;
}

function classifyRoadClass(highway: string): RoadClass {
    if (highway === 'service') return 'service';
    if (MAJOR_HIGHWAYS.has(highway)) return 'major';
    if (MEDIUM_HIGHWAYS.has(highway)) return 'medium';
    return 'minor';
}

function defaultLaneCount(highway: string, oneway: boolean): number {
    if (highway === 'service' || highway === 'tertiary_link') return 1;
    if (highway === 'secondary_link') return oneway ? 1 : 2;
    if (highway === 'secondary' || highway === 'primary' || highway === 'trunk' || highway === 'motorway') {
        return oneway ? 3 : 4;
    }
    if (highway === 'tertiary') return 2;
    return oneway ? 1 : 2;
}

function resolveRoadMetrics(props: GeoJSON.GeoJsonProperties, highway: string): {
    widthM: number;
    laneCount: number;
    oneway: boolean;
    lanesForward: number | null;
    lanesBackward: number | null;
} {
    const oneway = isOneway(props);
    const explicitLanes = parsePositiveInt(props?.lanes);
    const lanesForward = parsePositiveInt(props?.['lanes:forward']);
    const lanesBackward = parsePositiveInt(props?.['lanes:backward']);
    const splitSum = lanesForward != null && lanesBackward != null ? lanesForward + lanesBackward : null;
    const laneCount = Math.min(8, Math.max(1, explicitLanes ?? splitSum ?? defaultLaneCount(highway, oneway)));

    const explicitWidth = parseWidthMetres(props?.width);
    let widthM: number;
    if (explicitWidth != null) {
        widthM = explicitWidth;
    } else if (highway !== 'service' && (explicitLanes != null || splitSum != null)) {
        widthM = Number((laneCount * 3.3).toFixed(2));
    } else {
        widthM = ROAD_DEFAULT_WIDTH_M[highway] ?? 7.5;
    }
    widthM = Math.min(24, Math.max(3, widthM));
    return { widthM, laneCount, oneway, lanesForward, lanesBackward };
}

function buildLaneDividersForRoad(
    coords: readonly [number, number][],
    road: RoadProps,
    lanesForward: number | null,
    lanesBackward: number | null
): GeoJSON.Feature<GeoJSON.LineString, LaneDividerProps>[] {
    if (road.isService || road.laneCount < 2 || lineLengthMetres(coords) < 2) return [];
    const out: GeoJSON.Feature<GeoJSON.LineString, LaneDividerProps>[] = [];
    const laneWidth = road.widthM / road.laneCount;

    const centerIndices = new Set<number>();
    if (!road.oneway) {
        if (lanesForward != null && lanesBackward != null) {
            if (lanesForward + lanesBackward === road.laneCount) {
                centerIndices.add(lanesBackward);
            } else if (lanesForward + lanesBackward < road.laneCount) {
                // Two-way avenue with shared center turn lane (e.g. 5 lanes = 2 bwd + 1 turn + 2 fwd).
                centerIndices.add(lanesBackward);
                centerIndices.add(road.laneCount - lanesForward);
            } else {
                const approx = Math.round((lanesBackward / (lanesForward + lanesBackward)) * road.laneCount);
                centerIndices.add(Math.min(road.laneCount - 1, Math.max(1, approx)));
            }
        } else {
            centerIndices.add(Math.floor(road.laneCount / 2));
        }
    }

    const useDoubleCenter = centerIndices.size === 1 && (road.laneCount >= 4 || road.roadClass === 'major');
    for (let k = 1; k < road.laneCount; k++) {
        const offsetM = Number((-road.widthM / 2 + k * laneWidth).toFixed(3));
        if (centerIndices.has(k)) {
            if (useDoubleCenter) {
                for (const delta of [-0.14, 0.14]) {
                    const lineOffset = Number((offsetM + delta).toFixed(3));
                    out.push({
                        type: 'Feature',
                        properties: {
                            kind: 'center-double',
                            roadClass: road.roadClass,
                            offsetM: lineOffset,
                            laneCount: road.laneCount,
                            oneway: false
                        },
                        geometry: { type: 'LineString', coordinates: offsetLineString(coords, lineOffset) }
                    });
                }
            } else {
                out.push({
                    type: 'Feature',
                    properties: {
                        kind: 'center',
                        roadClass: road.roadClass,
                        offsetM,
                        laneCount: road.laneCount,
                        oneway: false
                    },
                    geometry: { type: 'LineString', coordinates: offsetLineString(coords, offsetM) }
                });
            }
        } else {
            out.push({
                type: 'Feature',
                properties: {
                    kind: 'lane',
                    roadClass: road.roadClass,
                    offsetM,
                    laneCount: road.laneCount,
                    oneway: road.oneway
                },
                geometry: { type: 'LineString', coordinates: offsetLineString(coords, offsetM) }
            });
        }
    }
    return out;
}

export function classifyCrosswalk(props: GeoJSON.GeoJsonProperties): CrosswalkStyle | null {
    const markings = tag(props, 'crossing:markings');
    const crossing = tag(props, 'crossing');
    const footway = tag(props, 'footway');
    const cycleway = tag(props, 'cycleway');
    const highway = tag(props, 'highway');

    if (markings === 'no') return null;

    const isCyclewayCrossing = cycleway === 'crossing'
        || (highway === 'cycleway' && (footway === 'crossing' || Boolean(crossing)));
    const isFootwayCrossing = footway === 'crossing';

    const hasExplicitMarking = MARKED_CROSSING_TAGS.has(markings);
    const hasFallbackMarking = isFootwayCrossing && MARKED_CROSSING_FALLBACK.has(crossing);
    const hasCyclewayMarking = isCyclewayCrossing && crossing !== 'unmarked';

    if (!hasExplicitMarking && !hasFallbackMarking && !hasCyclewayMarking) return null;

    if (isCyclewayCrossing && markings !== 'zebra' && markings !== 'ladder') return 'cycleway-crossing';
    if (markings === 'ladder') return 'ladder';
    if (markings === 'zebra') return 'zebra';
    if (markings === 'surface') return 'surface';
    return 'lines';
}

export function classifySurface(props: GeoJSON.GeoJsonProperties, highway: string): SurfaceKind {
    const surface = tag(props, 'surface');
    if (PAVING_SURFACES.has(surface)) return 'paving_stones';
    if (surface === 'asphalt') return 'asphalt';
    if (UNPAVED_SURFACES.has(surface)) return 'unpaved';
    if (surface === 'concrete' || surface === 'paved') return 'concrete';
    if (highway === 'path' && tag(props, 'informal') === 'yes') return 'unpaved';
    return 'concrete';
}

/** Build surface/bridge LRT track beds, standard-gauge twin rails, and station platforms. */
export function buildLrtDetails(lrtData: GeoJSON.FeatureCollection | null | undefined): LrtDetailsData {
    const lrtTracks: GeoJSON.Feature<GeoJSON.LineString, LrtTrackProps>[] = [];
    const lrtRails: GeoJSON.Feature<GeoJSON.LineString, LrtRailProps>[] = [];
    const lrtPlatforms: GeoJSON.Feature<GeoJSON.Polygon | GeoJSON.MultiPolygon, LrtPlatformProps>[] = [];

    for (const feature of lrtData?.features ?? []) {
        const props = feature.properties ?? {};
        const geom = feature.geometry;
        if (!geom || isUndergroundOrIndoor(props)) continue;

        const railway = tag(props, 'railway');
        const publicTransport = tag(props, 'public_transport');

        if ((railway === 'platform' || publicTransport === 'platform')
            && (geom.type === 'Polygon' || geom.type === 'MultiPolygon')) {
            lrtPlatforms.push({
                type: 'Feature',
                properties: { name: typeof props.name === 'string' ? props.name : undefined },
                geometry: geom
            });
            continue;
        }

        if (railway === 'light_rail' && geom.type === 'LineString' && geom.coordinates.length >= 2) {
            const coords = geom.coordinates as [number, number][];
            const isBridge = tag(props, 'bridge') === 'yes';
            const isCrossover = tag(props, 'service') === 'crossover' || tag(props, 'service') === 'siding';
            lrtTracks.push({
                type: 'Feature',
                properties: {
                    widthM: isCrossover ? 2.6 : 3.2,
                    isBridge,
                    isCrossover,
                    name: typeof props.name === 'string' ? props.name : undefined
                },
                geometry: { type: 'LineString', coordinates: coords }
            });
            lrtRails.push(
                {
                    type: 'Feature',
                    properties: { isBridge, side: 'left' },
                    geometry: { type: 'LineString', coordinates: offsetLineString(coords, -STANDARD_GAUGE_HALF_M) }
                },
                {
                    type: 'Feature',
                    properties: { isBridge, side: 'right' },
                    geometry: { type: 'LineString', coordinates: offsetLineString(coords, STANDARD_GAUGE_HALF_M) }
                }
            );
        }
    }

    return {
        lrtTracks: { type: 'FeatureCollection', features: lrtTracks },
        lrtRails: { type: 'FeatureCollection', features: lrtRails },
        lrtPlatforms: { type: 'FeatureCollection', features: lrtPlatforms }
    };
}

function pointToSegmentDistanceMetres(
    pt: readonly [number, number],
    a: readonly [number, number],
    b: readonly [number, number]
): number {
    const kx = METRES_PER_DEG_LAT * Math.cos(pt[1] * Math.PI / 180);
    const ky = METRES_PER_DEG_LAT;
    const ax = (a[0] - pt[0]) * kx;
    const ay = (a[1] - pt[1]) * ky;
    const bx = (b[0] - pt[0]) * kx;
    const by = (b[1] - pt[1]) * ky;
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-9) return Math.hypot(ax, ay);
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq));
    return Math.hypot(ax + t * dx, ay + t * dy);
}

function endpointTouchesOtherUnderpass(
    pt: readonly [number, number],
    selfIndex: number,
    underpasses: readonly GeoJSON.Feature<GeoJSON.LineString, UnderpassProps>[]
): boolean {
    for (let j = 0; j < underpasses.length; j++) {
        if (j === selfIndex) continue;
        const other = underpasses[j].geometry.coordinates as [number, number][];
        for (let k = 1; k < other.length; k++) {
            if (pointToSegmentDistanceMetres(pt, other[k - 1], other[k]) <= 1.5) return true;
        }
    }
    return false;
}

/** Build an architectural tunnel mouth bracket (headwall + splayed outer wing ticks) at an underpass portal. */
function buildPortalBracket(
    origin: readonly [number, number],
    inwardTarget: readonly [number, number],
    widthM: number
): [number, number][] | null {
    const kx = METRES_PER_DEG_LAT * Math.cos(origin[1] * Math.PI / 180);
    const ky = METRES_PER_DEG_LAT;
    const dx = (inwardTarget[0] - origin[0]) * kx;
    const dy = (inwardTarget[1] - origin[1]) * ky;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) return null;

    // Unit inward tangent T and right-hand normal N.
    const tx = dx / len;
    const ty = dy / len;
    const nx = ty;
    const ny = -tx;

    const halfW = widthM / 2;
    const postHalf = halfW + 0.08;
    const wingHalf = halfW + 0.55;
    const wingOut = 0.55;

    const toLonLat = (mx: number, my: number): [number, number] => [
        origin[0] + mx / kx,
        origin[1] + my / ky
    ];

    return [
        toLonLat(-tx * wingOut - nx * wingHalf, -ty * wingOut - ny * wingHalf),
        toLonLat(-nx * postHalf, -ny * postHalf),
        toLonLat(nx * postHalf, ny * postHalf),
        toLonLat(-tx * wingOut + nx * wingHalf, -ty * wingOut + ny * wingHalf)
    ];
}

function buildUnderpassPortals(
    underpasses: readonly GeoJSON.Feature<GeoJSON.LineString, UnderpassProps>[]
): GeoJSON.Feature<GeoJSON.LineString, UnderpassPortalProps>[] {
    const portals: GeoJSON.Feature<GeoJSON.LineString, UnderpassPortalProps>[] = [];
    for (let i = 0; i < underpasses.length; i++) {
        const feature = underpasses[i];
        const coords = feature.geometry.coordinates as [number, number][];
        if (coords.length < 2 || feature.properties.lengthM < 1.5) continue;

        const { tunnelKind, widthM } = feature.properties;
        const start = coords[0];
        let startInward: [number, number] | null = null;
        for (let k = 1; k < coords.length; k++) {
            if (Math.abs(coords[k][0] - start[0]) > 1e-9 || Math.abs(coords[k][1] - start[1]) > 1e-9) {
                startInward = coords[k];
                break;
            }
        }
        if (startInward && !endpointTouchesOtherUnderpass(start, i, underpasses)) {
            const bracket = buildPortalBracket(start, startInward, widthM);
            if (bracket) {
                portals.push({
                    type: 'Feature',
                    properties: { tunnelKind, end: 'start', widthM },
                    geometry: { type: 'LineString', coordinates: bracket }
                });
            }
        }

        const end = coords[coords.length - 1];
        let endInward: [number, number] | null = null;
        for (let k = coords.length - 2; k >= 0; k--) {
            if (Math.abs(coords[k][0] - end[0]) > 1e-9 || Math.abs(coords[k][1] - end[1]) > 1e-9) {
                endInward = coords[k];
                break;
            }
        }
        if (endInward && !endpointTouchesOtherUnderpass(end, i, underpasses)) {
            const bracket = buildPortalBracket(end, endInward, widthM);
            if (bracket) {
                portals.push({
                    type: 'Feature',
                    properties: { tunnelKind, end: 'end', widthM },
                    geometry: { type: 'LineString', coordinates: bracket }
                });
            }
        }
    }
    return portals;
}

/** Classify and enrich merged campus GeoJSON (+ optional LRT GeoJSON) into typed layers. */
export function buildStreetDetails(
    streetData: GeoJSON.FeatureCollection,
    lrtData?: GeoJSON.FeatureCollection | null
): StreetDetailsData {
    const roads: GeoJSON.Feature<GeoJSON.LineString, RoadProps>[] = [];
    const laneDividers: GeoJSON.Feature<GeoJSON.LineString, LaneDividerProps>[] = [];
    const crosswalks: GeoJSON.Feature<GeoJSON.LineString, CrosswalkProps>[] = [];
    const crosswalkRails: GeoJSON.Feature<GeoJSON.LineString, CrosswalkRailProps>[] = [];
    const paths: GeoJSON.Feature<GeoJSON.LineString, PathProps>[] = [];
    const underpasses: GeoJSON.Feature<GeoJSON.LineString, UnderpassProps>[] = [];
    const underpassRails: GeoJSON.Feature<GeoJSON.LineString, UnderpassRailProps>[] = [];
    const plazas: GeoJSON.Feature<GeoJSON.Polygon | GeoJSON.MultiPolygon, PlazaProps>[] = [];
    const bikeways: GeoJSON.Feature<GeoJSON.LineString, BikewayProps>[] = [];

    for (const feature of streetData?.features ?? []) {
        const props = feature.properties ?? {};
        const geom = feature.geometry;
        if (!geom) continue;

        const highway = tag(props, 'highway');
        if (!highway) continue;

        // Outdoor pedestrian underpasses & building passages (excluded from roads & indoor pedways).
        if (geom.type === 'LineString' && geom.coordinates.length >= 2) {
            const tunnelKind = classifyPedestrianUnderpass(props);
            if (tunnelKind) {
                const coords = geom.coordinates as [number, number][];
                const isSteps = highway === 'steps';
                const isCycleway = highway === 'cycleway';
                const footway = tag(props, 'footway');
                const surfaceKind = classifySurface(props, highway);
                const explicitWidth = parseWidthMetres(props.width);
                let widthM: number;
                if (explicitWidth != null) {
                    widthM = Math.min(6, Math.max(1.4, explicitWidth));
                } else if (isSteps) {
                    widthM = 2.4;
                } else if (highway === 'pedestrian') {
                    widthM = 3.2;
                } else if (footway === 'sidewalk') {
                    widthM = 2.2;
                } else {
                    widthM = 2.6;
                }
                const lengthM = Number(lineLengthMetres(coords).toFixed(2));
                const id = typeof props['@id'] === 'string' ? props['@id'] : undefined;
                underpasses.push({
                    type: 'Feature',
                    properties: {
                        id,
                        kind: 'underpass',
                        tunnelKind,
                        highway,
                        surfaceKind,
                        isSteps,
                        isCycleway,
                        widthM,
                        lengthM
                    },
                    geometry: { type: 'LineString', coordinates: coords }
                });
                const half = Number((widthM / 2).toFixed(2));
                underpassRails.push(
                    {
                        type: 'Feature',
                        properties: { tunnelKind, side: 'left', widthM },
                        geometry: { type: 'LineString', coordinates: offsetLineString(coords, -half) }
                    },
                    {
                        type: 'Feature',
                        properties: { tunnelKind, side: 'right', widthM },
                        geometry: { type: 'LineString', coordinates: offsetLineString(coords, half) }
                    }
                );
                continue;
            }
        }

        if (isUndergroundOrIndoor(props)) continue;

        // Mapped pedestrian plazas and bus platforms.
        if (geom.type === 'Polygon' || geom.type === 'MultiPolygon') {
            if (highway === 'pedestrian' || highway === 'footway' || highway === 'platform') {
                plazas.push({
                    type: 'Feature',
                    properties: {
                        surfaceKind: classifySurface(props, highway),
                        isPlatform: highway === 'platform' || tag(props, 'public_transport') === 'platform'
                    },
                    geometry: geom
                });
            }
            continue;
        }

        if (geom.type !== 'LineString' || geom.coordinates.length < 2) continue;
        const coords = geom.coordinates as [number, number][];

        // 1. Roads & Lane Dividers (+ road-attached bike lanes)
        if (ROAD_HIGHWAYS.has(highway)) {
            const metrics = resolveRoadMetrics(props, highway);
            const roadClass = classifyRoadClass(highway);
            const isService = highway === 'service';
            const roadProps: RoadProps = {
                highway,
                roadClass,
                widthM: metrics.widthM,
                laneCount: metrics.laneCount,
                oneway: metrics.oneway,
                isService,
                serviceKind: isService ? (tag(props, 'service') || 'general') : '',
                isDivided: (metrics.oneway && metrics.laneCount >= 2) || tag(props, 'dual_carriageway') === 'yes',
                hasCurb: !isService,
                isBridge: tag(props, 'bridge') === 'yes' || tag(props, 'bridge') === 'viaduct',
                name: typeof props.name === 'string' ? props.name : undefined
            };
            roads.push({
                type: 'Feature',
                properties: roadProps,
                geometry: { type: 'LineString', coordinates: coords }
            });
            laneDividers.push(...buildLaneDividersForRoad(coords, roadProps, metrics.lanesForward, metrics.lanesBackward));

            // Road-attached dedicated bike lanes hug the curb edge rather than the centreline.
            if (!isService) {
                const cycleway = tag(props, 'cycleway');
                const cyclewayLeft = tag(props, 'cycleway:left');
                const cyclewayRight = tag(props, 'cycleway:right');
                const edgeOffset = Math.max(1.2, metrics.widthM / 2 - 0.85);
                const pushRoadLane = (offset: number) => {
                    bikeways.push({
                        type: 'Feature',
                        properties: { widthM: 1.5, isCrossing: false, isTwoWay: false, isRoadLane: true },
                        geometry: { type: 'LineString', coordinates: offsetLineString(coords, offset) }
                    });
                };
                if (cycleway === 'lane' || cycleway === 'track') {
                    if (metrics.oneway) pushRoadLane(edgeOffset);
                    else { pushRoadLane(-edgeOffset); pushRoadLane(edgeOffset); }
                } else {
                    if (DEDICATED_BIKE_LANES.has(cyclewayLeft)) pushRoadLane(-edgeOffset);
                    if (DEDICATED_BIKE_LANES.has(cyclewayRight)) pushRoadLane(edgeOffset);
                }
            }
            continue;
        }

        // Exclude elevated pedestrian bridges/pedways (rendered by the dedicated pedway layer).
        if (isElevatedPedestrianBridge(props)) continue;

        // 2. Marked Crosswalks (pedestrian & cycleway crossings)
        const crosswalkStyle = classifyCrosswalk(props);
        if (crosswalkStyle) {
            const isCycleway = crosswalkStyle === 'cycleway-crossing' || tag(props, 'cycleway') === 'crossing' || highway === 'cycleway';
            const explicitWidth = parseWidthMetres(props.width);
            const widthM = explicitWidth != null
                ? Math.min(5, Math.max(2, explicitWidth))
                : (crosswalkStyle === 'cycleway-crossing' ? 2.4 : 3.0);
            crosswalks.push({
                type: 'Feature',
                properties: {
                    markingStyle: crosswalkStyle,
                    widthM,
                    isCycleway,
                    hasSurfaceTint: crosswalkStyle === 'surface' || crosswalkStyle === 'lines'
                },
                geometry: { type: 'LineString', coordinates: coords }
            });
            if (crosswalkStyle === 'ladder' || crosswalkStyle === 'lines' || crosswalkStyle === 'surface') {
                const half = Number((widthM / 2).toFixed(2));
                for (const offset of [-half, half]) {
                    crosswalkRails.push({
                        type: 'Feature',
                        properties: { markingStyle: crosswalkStyle, widthM },
                        geometry: { type: 'LineString', coordinates: offsetLineString(coords, offset) }
                    });
                }
            }
            if (isCycleway) {
                bikeways.push({
                    type: 'Feature',
                    properties: { widthM: 2.2, isCrossing: true, isTwoWay: false, isRoadLane: false },
                    geometry: { type: 'LineString', coordinates: coords }
                });
            }
            continue;
        }

        // Unmarked crossings across asphalt roads shouldn't paint concrete strips over road decks.
        if (tag(props, 'footway') === 'crossing' || tag(props, 'cycleway') === 'crossing') {
            continue;
        }

        // 3. Standalone Protected Cycleways & Segregated Bike Paths
        const isStandaloneCycleway = highway === 'cycleway'
            || (tag(props, 'segregated') === 'yes' && (tag(props, 'bicycle') === 'designated' || tag(props, 'bicycle') === 'yes'));
        if (isStandaloneCycleway) {
            const explicitWidth = parseWidthMetres(props.width);
            const widthM = explicitWidth != null ? Math.min(4.5, Math.max(1.8, explicitWidth)) : 2.4;
            bikeways.push({
                type: 'Feature',
                properties: {
                    widthM,
                    isCrossing: false,
                    isTwoWay: !isOneway(props),
                    isRoadLane: false
                },
                geometry: { type: 'LineString', coordinates: coords }
            });
            continue;
        }

        // 4. Campus Walkways, Sidewalks, Plazas & Steps
        if (PATH_HIGHWAYS.has(highway)) {
            const footway = tag(props, 'footway');
            const isSteps = highway === 'steps';
            const isSidewalk = footway === 'sidewalk' || footway === 'traffic_island';
            const isPlaza = highway === 'pedestrian';
            const surfaceKind = classifySurface(props, highway);
            const explicitWidth = parseWidthMetres(props.width);
            let widthM: number;
            if (explicitWidth != null) {
                widthM = Math.min(8, Math.max(1.2, explicitWidth));
            } else if (isSteps) {
                widthM = 2.4;
            } else if (surfaceKind === 'paving_stones' || isPlaza) {
                widthM = 3.2;
            } else if (isSidewalk) {
                widthM = 2.0;
            } else if (highway === 'path') {
                widthM = 1.8;
            } else {
                widthM = 2.6;
            }
            paths.push({
                type: 'Feature',
                properties: { highway, surfaceKind, isSidewalk, isSteps, isPlaza, widthM },
                geometry: { type: 'LineString', coordinates: coords }
            });
        }
    }

    const underpassPortals = buildUnderpassPortals(underpasses);
    const lrt = buildLrtDetails(lrtData);
    return {
        roads: { type: 'FeatureCollection', features: roads },
        laneDividers: { type: 'FeatureCollection', features: laneDividers },
        crosswalks: { type: 'FeatureCollection', features: crosswalks },
        crosswalkRails: { type: 'FeatureCollection', features: crosswalkRails },
        paths: { type: 'FeatureCollection', features: paths },
        underpasses: { type: 'FeatureCollection', features: underpasses },
        underpassRails: { type: 'FeatureCollection', features: underpassRails },
        underpassPortals: { type: 'FeatureCollection', features: underpassPortals },
        plazas: { type: 'FeatureCollection', features: plazas },
        bikeways: { type: 'FeatureCollection', features: bikeways },
        ...lrt
    };
}
