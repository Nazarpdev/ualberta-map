/** The 3D campus view: a MapLibre map (pitch/rotate) with real DEM terrain,
 *  upgraded architectural campus building meshes, 3D elevated glass pedways,
 *  and sculpted species-accurate instanced 3D trees drawn by three.js in a
 *  custom layer. Loaded on demand by map.ts. */
import * as THREE from 'three';
import type { CustomLayerInterface, CustomRenderMethodInput, GeoJSONSource, Map as MaplibreMap } from 'maplibre-gl';
import {
    buildPedwaysGeometry, clampCenter, computeSmoothNormals, leafletToMaplibre, maplibreToLeaflet, normalizeName, parseCampusBuildings, routeGeoJSON
} from './map3d-data.mjs';
import type { Bounds, CampusBuilding, CampusPedway, LeafletView, RawCampusBuildings } from './map3d-data.mjs';
import { parseCampusTrees } from './trees3d-data.mjs';
import type { RawCampusTrees } from './trees3d-data.mjs';
import { createCampusTreesLayer } from './trees3d.mjs';
import type { CampusTreesLayer } from './trees3d.mjs';
import { installStreetDetails } from './street-details.mjs';
import type { StreetDetailsController, StreetDetailsData } from './street-details.mjs';
import {
    applyMaplibreFilters, defaultLabelFilters, ENTRANCE_MIN_ZOOM_3D
} from './label-filters.mjs';
import type { LabelFilterState } from './label-filters.mjs';
import { drawBadge, OVERLAY_STYLES, styleBasemapPois } from './poi-icons.mjs';
import { attachWheelZoom } from './zoom-gesture.mjs';
import { attachRotateGesture } from './rotate-gesture.mjs';
import { createCompass } from './compass.mjs';
import { glideDuration } from './glide.mjs';

export type { LeafletView } from './map3d-data.mjs';
export interface LatLon { lat: number; lon: number }
/** A building to highlight: matched by name first, else by the footprint under the point. */
export interface HighlightTarget extends LatLon { name?: string | null }
export interface Padding { top: number; right: number; bottom: number; left: number }

export interface Map3dOptions {
    container: HTMLElement;
    /** The centre is kept inside these bounds, like the 2D map's clamp. */
    campusBounds: Bounds;
    /** Buildings with indoor plans (tinted green). */
    indoorNames: string[];
    /** Marker SVG markup shared with the 2D map. */
    markerHtml: { start: string; end: string };
    onSelectBuilding(name: string, lngLat: { lat: number; lng: number }): void;
    onSelectPoint(lngLat: { lat: number; lng: number }): void;
    dataUrl?: string;
    treesUrl?: string;
    styleUrl?: string;
    /** Zoom levels per pixel of a trackpad pinch (ctrl+wheel), to match the 2D map. */
    pinchZoomRate?: number;
}

export interface Map3d {
    /** Show the 3D map at a Leaflet view and tilt into it. */
    show(view: LeafletView): void;
    /** Ease to the flat camera the 2D map shows (same bearing, at a zoom it can show,
     *  via `snapZoom`) and resolve with that view, or null if `restore()` cut it short. */
    flatten(snapZoom?: (leafletZoom: number) => number): Promise<LeafletView | null>;
    /** Hide the 3D map, optionally fading it out over the 2D map first. Resolves
     *  false if `restore()` cut the fade short. The map stays loaded, just invisible. */
    hide(fade?: boolean): Promise<boolean>;
    /** Reverse a `flatten()`/`hide()` in progress: back to the camera before it. */
    restore(): void;
    readonly visible: boolean;
    /** Route lines in Leaflet [lat, lng] order. */
    setRoute(lines: [number, number][][]): void;
    setMarkers(start: LatLon | null, end: LatLon | null): void;
    setHighlights(targets: { start?: HighlightTarget | null; end?: HighlightTarget | null }): void;
    setEntrances(entrances: GeoJSON.FeatureCollection<GeoJSON.Point>): void;
    setLabelFilters(filters: LabelFilterState): void;
    /** Precomputed high-zoom street details (roads, lanes, crosswalks, paths, bikeways, LRT). */
    setStreetData(data: StreetDetailsData): void;
    flyToPoint(point: LatLon): void;
    flyToBounds(points: [number, number][], padding: Padding, maxZoom?: number): void;
}

const STYLE_URL = 'https://tiles.openfreemap.org/styles/bright';
const DATA_URL = '/3d/campus-buildings.json';
const TREES_URL = '/3d/campus-trees.json';
const TERRAIN_SOURCE = 'terrain-dem';
const TERRAIN_TILES = ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'];
// Keep DEM tile requests bounded to greater Edmonton while covering the full 3D horizon.
// maxzoom 14 (~5.6 m/px at 53.5 deg N) already exceeds the ~20-30 m underlying DEM resolution
// and cuts DEM tile fetches/decoding/GPU textures by 4x compared to z15.
const TERRAIN_MAX_ZOOM = 14;
// Cap terrain RTT tiles and vector overscaling at z18 (~91 m tiles at 1024x1024 = 8.9 cm/px):
// prevents MapLibre's RenderPool(30) LRU thrashing, 94-layer FBO re-rasterization on every
// small pan, and 16x overscaled symbol/elevation storms when zoomed in to z19-21 over grass.
const TERRAIN_RTT_MAX_ZOOM = 18;
const TERRAIN_MESH_SIZE = 64;
const VECTOR_OVERSCALE_MAX_ZOOM = 18;
const EDGE_CELL_SIZE = 220;
const TERRAIN_BOUNDS: [number, number, number, number] = [-113.65, 53.45, -113.40, 53.60];
const ELEV_EPSILON = 0.05;
const ELEV_SYNC_THROTTLE_MS = 350;
const ELEV_REFINE_THROTTLE_MS = 1200;
const ROUTE_COLOR = '#1b6b4b';
const ROUTE_HIDDEN_OPACITY = 0.55;
const COLORS = { base: '#ece7df', indoor: '#c9e3d1', start: '#3f9a70', end: '#d9483b' } as const;
const ROOF_COLORS = { base: '#cfc7bc', indoor: '#a9ccb4', start: '#2c7754', end: '#b5362c' } as const;
type BuildingTone = keyof typeof COLORS;
const BUILDING_TONES: BuildingTone[] = ['base', 'indoor', 'start', 'end'];
const PEDWAY_SHELL_COLOR = '#e4dfd6';
const PEDWAY_ROOF_COLOR = '#cfc8be';
const PEDWAY_GLASS_COLOR = '#4d9876';
const PEDWAY_GLASS_OPACITY = 0.52;
const PEDWAY_RIB_COLOR = 0x354d42;
const PEDWAY_RIB_OPACITY = 0.42;
const HOVER_EMISSIVE = 0x303030;
const EDGE_OPACITY = 0.25;
const MIN_ZOOM = 14, MAX_ZOOM = 21, PITCH = 60;
const ENTER_MS = 900, FLATTEN_MS = 800, FADE_OUT_MS = 450, FADE_MS = 250;
/** One curve for both the camera and the buildings, so they move together. */
const ease = (t: number): number => t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
const LAYER_ID = 'campus-buildings-3d';
const BUILDING_SHADER_CACHE_KEY = () => 'campus-building-std-v5';

interface EdgeCell {
    lines: THREE.LineSegments;
    posAttr: THREE.BufferAttribute;
    dirty: boolean;
}
interface BuildingMesh {
    data: CampusBuilding;
    mesh: THREE.Mesh;
    edgeCell: EdgeCell | null;
    edgeStart: number;
    edgeEnd: number;
    tone: BuildingTone;
    localBox: THREE.Box3;
    worldBox: THREE.Box3;
    indoor: boolean;
    key: string;
    samplePoints: [number, number][];
    groundZ: number;
    resolved: boolean;
}
interface PedwayElevationSlice {
    samplePoints: [number, number][];
    shellStart: number;
    shellEnd: number;
    glassStart: number;
    glassEnd: number;
    ribStart: number;
    ribEnd: number;
    sphere: THREE.Sphere;
    baseCenterZ: number;
    groundZ: number;
    resolved: boolean;
}
interface Hit { building: BuildingMesh; lngLat: { lat: number; lng: number } }

interface FastTerrainInternals {
    terrain?: {
        getElevationForLngLatZoom?: (lngLat: maplibregl.LngLat, zoom: number) => number;
        tileManager?: { maxzoom: number };
        meshSize?: number;
    };
}

function createBuildingMaterial(
    uCameraPos: { value: THREE.Vector3 },
    wallColor: string,
    roofColor: string,
    hovered: boolean
): THREE.MeshStandardMaterial {
    const uRoofColor = { value: new THREE.Color(roofColor) };
    const material = new THREE.MeshStandardMaterial({
        color: wallColor,
        emissive: hovered ? HOVER_EMISSIVE : 0,
        roughness: 0.8,
        metalness: 0.02,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1
    });
    material.customProgramCacheKey = BUILDING_SHADER_CACHE_KEY;
    material.onBeforeCompile = shader => {
        shader.uniforms.uCameraPos = uCameraPos;
        shader.uniforms.uRoofColor = uRoofColor;

        shader.vertexShader = shader.vertexShader
            .replace('#include <common>', `#include <common>
attribute float aAo;
attribute float aBuildingHeight;
uniform vec3 uCameraPos;
varying vec3 vModelPos;
varying vec3 vModelNormal;
varying float vAo;
varying float vBuildingHeight;`)
            .replace('#include <begin_vertex>', `#include <begin_vertex>
vModelPos = transformed;
float bldgNormLen = length(objectNormal);
vModelNormal = bldgNormLen > 1e-6 ? objectNormal / bldgNormLen : vec3(0.0, 0.0, 1.0);
vAo = aAo;
vBuildingHeight = aBuildingHeight;`)
            .replace(
                'vViewPosition = - mvPosition.xyz;',
                'vViewPosition = uCameraPos - ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;'
            );

        shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', `#include <common>
uniform vec3 uRoofColor;
varying vec3 vModelPos;
varying vec3 vModelNormal;
varying float vAo;
varying float vBuildingHeight;`)
            .replace('#include <color_fragment>', `#include <color_fragment>
float bldgFragNormLen = length(vModelNormal);
vec3 bldgNorm = bldgFragNormLen > 1e-6 ? vModelNormal / bldgFragNormLen : vec3(0.0, 0.0, 1.0);
float bldgIsRoof = smoothstep(0.55, 0.72, abs(bldgNorm.z));
float bldgWallMask = 1.0 - bldgIsRoof;

diffuseColor.rgb = mix(diffuseColor.rgb, uRoofColor, bldgIsRoof);
float bldgParapetGate = step(4.0, vBuildingHeight);
float bldgTopDist = max(0.0, vBuildingHeight - vModelPos.z);
float bldgParapet = bldgWallMask * bldgParapetGate * (1.0 - smoothstep(0.45, 0.65, bldgTopDist));
float bldgReveal = bldgWallMask * bldgParapetGate * smoothstep(0.55, 0.70, bldgTopDist) * (1.0 - smoothstep(1.05, 1.25, bldgTopDist));
diffuseColor.rgb = mix(diffuseColor.rgb, uRoofColor * 0.92, bldgParapet * 0.85);
diffuseColor.rgb *= mix(1.0, 0.90, bldgReveal);

float bldgGroundAo = mix(0.76, 1.0, smoothstep(0.0, 6.0, vModelPos.z));
float bldgHFrac = clamp(vModelPos.z / max(vBuildingHeight, 1.0), 0.0, 1.0);
float bldgTallLift = smoothstep(10.0, 45.0, vBuildingHeight);
vec3 bldgHeightGrad = mix(vec3(1.0), vec3(1.045, 1.038, 1.022), bldgHFrac * (0.45 + 0.55 * bldgTallLift));
diffuseColor.rgb *= bldgGroundAo * bldgHeightGrad;`)
            .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
roughnessFactor = mix(0.78, 0.90, bldgIsRoof);`)
            .replace('#include <aomap_fragment>', `#include <aomap_fragment>
float bldgBakedAo = mix(0.55, 1.0, vAo);
reflectedLight.indirectDiffuse *= bldgBakedAo;
reflectedLight.directDiffuse *= mix(0.84, 1.0, vAo);`);
    };
    return material;
}

function createPedwayShellMaterial(uCameraPos: { value: THREE.Vector3 }): THREE.MeshStandardMaterial {
    const uPedwayRoofColor = { value: new THREE.Color(PEDWAY_ROOF_COLOR) };
    const material = new THREE.MeshStandardMaterial({
        color: PEDWAY_SHELL_COLOR,
        roughness: 0.84,
        metalness: 0.02,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1
    });
    material.customProgramCacheKey = () => 'campus-pedway-shell-v2';
    material.onBeforeCompile = shader => {
        shader.uniforms.uCameraPos = uCameraPos;
        shader.uniforms.uPedwayRoofColor = uPedwayRoofColor;

        shader.vertexShader = shader.vertexShader
            .replace('#include <common>', `#include <common>
uniform vec3 uCameraPos;
varying vec3 vModelNormal;`)
            .replace('#include <begin_vertex>', `#include <begin_vertex>
float pedwayNormLen = length(objectNormal);
vModelNormal = pedwayNormLen > 1e-6 ? objectNormal / pedwayNormLen : vec3(0.0, 0.0, 1.0);`)
            .replace(
                'vViewPosition = - mvPosition.xyz;',
                'vViewPosition = uCameraPos - ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;'
            );

        shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', `#include <common>
uniform vec3 uPedwayRoofColor;
varying vec3 vModelNormal;`)
            .replace('#include <color_fragment>', `#include <color_fragment>
float pedwayFragNormLen = length(vModelNormal);
vec3 pedwayNorm = pedwayFragNormLen > 1e-6 ? vModelNormal / pedwayFragNormLen : vec3(0.0, 0.0, 1.0);
float pedwayIsRoof = smoothstep(0.55, 0.72, pedwayNorm.z);
diffuseColor.rgb = mix(diffuseColor.rgb, uPedwayRoofColor, pedwayIsRoof);
if (pedwayNorm.z < -0.55) diffuseColor.rgb *= 0.86;`);
    };
    return material;
}

function createPedwayGlassMaterial(uCameraPos: { value: THREE.Vector3 }): THREE.MeshStandardMaterial {
    const material = new THREE.MeshStandardMaterial({
        color: PEDWAY_GLASS_COLOR,
        roughness: 0.20,
        metalness: 0.12,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1
    });
    material.customProgramCacheKey = () => 'campus-pedway-glass-v2';
    material.onBeforeCompile = shader => {
        shader.uniforms.uCameraPos = uCameraPos;
        shader.vertexShader = shader.vertexShader
            .replace('#include <common>', `#include <common>
uniform vec3 uCameraPos;`)
            .replace(
                'vViewPosition = - mvPosition.xyz;',
                'vViewPosition = uCameraPos - ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;'
            );
    };
    return material;
}

/** Build a dashed ground-hugging ribbon geometry for the occluded/indoor route overlay
 *  inside Three.js so MapLibre never splits its RenderToTexture pass into a 2nd stack. */
function buildDashedRouteGeometry(
    lines: [number, number][][],
    toModel: (lng: number, lat: number) => THREE.Vector2,
    sampleElev: (lon: number, lat: number) => number | null
): THREE.BufferGeometry | null {
    const verts: number[] = [];
    const dashLen = 2.4;
    const gapLen = 2.4;
    const cycle = dashLen + gapLen;
    const halfWidth = 0.85;

    for (const line of lines) {
        if (line.length < 2) continue;
        const pts: { x: number; y: number; z: number }[] = [];
        for (const [lat, lng] of line) {
            const m = toModel(lng, lat);
            const z = (sampleElev(lng, lat) ?? 0) + 0.45;
            pts.push({ x: m.x, y: m.y, z });
        }

        let phase = 0;
        for (let i = 0; i < pts.length - 1; i++) {
            const a = pts[i];
            const b = pts[i + 1];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const dz = b.z - a.z;
            const segLen = Math.hypot(dx, dy);
            if (segLen < 1e-3) continue;
            const nx = (-dy / segLen) * halfWidth;
            const ny = (dx / segLen) * halfWidth;

            let dist = 0;
            while (dist < segLen) {
                const mod = phase % cycle;
                const inDash = mod < dashLen;
                const step = Math.min(segLen - dist, inDash ? dashLen - mod : cycle - mod);
                if (inDash && step > 0.05) {
                    const t0 = dist / segLen;
                    const t1 = (dist + step) / segLen;
                    const x0 = a.x + dx * t0, y0 = a.y + dy * t0, z0 = a.z + dz * t0;
                    const x1 = a.x + dx * t1, y1 = a.y + dy * t1, z1 = a.z + dz * t1;
                    verts.push(
                        x0 - nx, y0 - ny, z0,
                        x0 + nx, y0 + ny, z0,
                        x1 + nx, y1 + ny, z1,
                        x0 - nx, y0 - ny, z0,
                        x1 + nx, y1 + ny, z1,
                        x1 - nx, y1 - ny, z1
                    );
                }
                dist += step;
                phase += step;
            }
        }
    }

    if (!verts.length) return null;
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    geom.computeBoundingSphere();
    return geom;
}

function concatFloat32(arrays: Float32Array[]): Float32Array {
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

export function createMap3d(options: Map3dOptions): Map3d {
    const { container, campusBounds } = options;
    const indoorKeys = new Set(options.indoorNames.map(normalizeName));
    // Laid out but invisible until shown, so the map can load in the background.
    container.hidden = false;
    container.classList.add('is-idle');
    let shown = false;
    const map: MaplibreMap = new maplibregl.Map({
        container,
        style: options.styleUrl ?? STYLE_URL,
        center: [(campusBounds.west + campusBounds.east) / 2, (campusBounds.south + campusBounds.north) / 2],
        zoom: 15,
        minZoom: MIN_ZOOM, maxZoom: MAX_ZOOM, maxPitch: 70,
        // Disable 300ms symbol-fade repaint storms during pan/zoom and cap extreme >2x DPR fillrate.
        fadeDuration: 0,
        pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
        canvasContextAttributes: { antialias: true },
        attributionControl: { compact: true }
    });
    // The shared mini compass (below) replaces MapLibre's.
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');

    // MapLibre zooms a trackpad pinch (ctrl+wheel) like a two-finger scroll, far
    // slower than the 2D map and without a throw. Take pinches over with the 2D
    // map's gesture and rate; plain scrolling stays with MapLibre.
    const pinchZoom = options.pinchZoomRate ? attachWheelZoom(container, {
        getZoom: () => map.getZoom(),
        zoomRange: () => [MIN_ZOOM, MAX_ZOOM],
        apply: (zoom, x, y) => { map.zoomTo(zoom, { around: map.unproject([x, y]), duration: 0 }); }
    }, { pinch: options.pinchZoomRate }) : null;

    // A two-finger twist (Safari) or circling scroll turns the camera, as in 2D.
    const rotate = attachRotateGesture(container, {
        getBearing: () => map.getBearing(),
        setBearing: bearing => { map.setBearing(bearing); },
        getZoom: () => map.getZoom(),
        setZoom: zoom => { map.setZoom(zoom); },
        // Drop the scroll zoom still easing towards where the circle's start took it.
        stopZoom: () => (map.scrollZoom as unknown as { reset?(): void }).reset?.(),
        start: () => { map.stop(); }
    });
    const compass = createCompass('maplibregl-ctrl maplibregl-ctrl-group', () => {
        rotate.stop();
        map.easeTo({ bearing: 0, duration: 400, animate: motion() });
    });
    // Bottom corners stack upwards: above the zoom buttons.
    map.addControl({ onAdd: () => compass.element, onRemove: () => compass.element.remove() }, 'bottom-right');
    map.on('rotate', () => compass.setBearing(map.getBearing()));
    compass.setBearing(map.getBearing());

    // Same rule as Leaflet: clamp the centre (not the viewport) so zoom limits still apply.
    map.on('moveend', () => {
        const center = map.getCenter().toArray() as [number, number];
        const clamped = clampCenter(center, campusBounds);
        if (clamped[0] !== center[0] || clamped[1] !== center[1]) map.jumpTo({ center: clamped });
        if (terrainActive && pendingSyncAfterMove) {
            pendingSyncAfterMove = false;
            scheduleElevationSync(pendingForceRefine);
        }
    });

    const motion = () => !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    /** flyTo, with a floor on the duration of short hops (see glide.mts). */
    const glide = (cam: maplibregl.FlyToOptions & { zoom: number }) => {
        const canvas = map.getCanvas();
        const viewport = Math.max(canvas.clientWidth, canvas.clientHeight);
        const from = map.project(map.getCenter()), to = map.project(cam.center ? maplibregl.LngLat.convert(cam.center) : map.getCenter());
        const duration = glideDuration(Math.hypot(to.x - from.x, to.y - from.y), cam.zoom - map.getZoom(), viewport);
        map.flyTo({ ...cam, ...(duration ? { duration } : {}), animate: motion() });
    };

    // --- three.js scene -------------------------------------------------
    const scene = new THREE.Scene();
    const camera = new THREE.Camera();
    const uCameraPos = { value: new THREE.Vector3(0, -300, 300) };
    const hemi = new THREE.HemisphereLight(0xf6f8fc, 0x9b9388, 1.35);
    hemi.position.set(0, 0, 1); // model space is z-up
    const sun = new THREE.DirectionalLight(0xfff7eb, 2.05);
    sun.position.set(-0.45, -0.7, 1); // from the south-west, as the afternoon sun
    const fill = new THREE.DirectionalLight(0xdbe7f6, 0.42);
    fill.position.set(0.55, 0.65, 0.6);
    scene.add(hemi, sun, fill);

    // Share just 8 MeshStandardMaterials (4 highlight tones x normal/hovered) across all 155
    // buildings — per-building height is passed via a static aBuildingHeight vertex attribute.
    const buildingMaterials = {} as Record<BuildingTone, [THREE.MeshStandardMaterial, THREE.MeshStandardMaterial]>;
    const allBuildingMaterials: THREE.MeshStandardMaterial[] = [];
    for (const tone of BUILDING_TONES) {
        const normal = createBuildingMaterial(uCameraPos, COLORS[tone], ROOF_COLORS[tone], false);
        const lit = createBuildingMaterial(uCameraPos, COLORS[tone], ROOF_COLORS[tone], true);
        buildingMaterials[tone] = [normal, lit];
        allBuildingMaterials.push(normal, lit);
    }

    const edgeGroup = new THREE.Group();
    edgeGroup.renderOrder = 2;
    edgeGroup.visible = false;
    const edgeMaterial = new THREE.LineBasicMaterial({
        color: 0x3b352d,
        transparent: true,
        opacity: 0,
        depthTest: true,
        depthWrite: false
    });
    const edgeCells: EdgeCell[] = [];
    scene.add(edgeGroup);

    const pedwayShellMaterial = createPedwayShellMaterial(uCameraPos);
    const pedwayGlassMaterial = createPedwayGlassMaterial(uCameraPos);
    const pedwayRibMaterial = new THREE.LineBasicMaterial({
        color: PEDWAY_RIB_COLOR,
        transparent: true,
        opacity: 0,
        depthTest: true,
        depthWrite: false
    });
    let pedwayShellMesh: THREE.Mesh | null = null;
    let pedwayGlassMesh: THREE.Mesh | null = null;
    let pedwayRibLines: THREE.LineSegments | null = null;
    const pedwaySlices: PedwayElevationSlice[] = [];

    const routeOverlayMaterial = new THREE.MeshBasicMaterial({
        color: ROUTE_COLOR,
        transparent: true,
        opacity: 0,
        depthTest: false,
        depthWrite: false,
        side: THREE.DoubleSide
    });
    let routeOverlayMesh: THREE.Mesh | null = null;
    let routeLines: [number, number][][] = [];

    const buildings: BuildingMesh[] = [];
    const meshToBuilding = new Map<THREE.Object3D, BuildingMesh>();
    let treesLayer: CampusTreesLayer | null = null;
    let pendingTrees: RawCampusTrees | null = null;
    const modelMatrix = new THREE.Matrix4();
    const modelScale = new THREE.Vector3();
    const cameraFrustum = new THREE.Frustum();
    /** Building, pedway & tree opacity: 0 invisible, 1 solid. */
    let opacity = 0;
    // While fading, a depth-only pass first, so only the front-most surfaces
    // blend (otherwise back walls show through front walls mid-fade).
    const depthOnly = new THREE.MeshBasicMaterial({
        colorWrite: false,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1
    });
    let origin: maplibregl.MercatorCoordinate | null = null, metre = 1;
    let renderer: THREE.WebGLRenderer | null = null;
    let haveMatrix = false;
    let terrainActive = false;
    let elevationSyncTimer = 0;
    let pendingForceRefine = false;
    let pendingSyncAfterMove = false;
    let lastElevSyncAt = 0;
    let lastRefinedZoom = -1;
    let elevationsSettled = false;

    /** Compile every shader variant up front (while preloading, invisibly), so the
     *  first switch to 3D doesn't stall on it. */
    let needsWarmUp = true;
    function warmUp(target: THREE.WebGLRenderer): void {
        needsWarmUp = false;
        const sample = buildingMaterials.base[0];
        const prevEdgeVisible = edgeGroup.visible;
        const prevPedwayShellVisible = pedwayShellMesh?.visible ?? false;
        const prevPedwayGlassVisible = pedwayGlassMesh?.visible ?? false;
        const prevPedwayRibVisible = pedwayRibLines?.visible ?? false;
        const prevTreesVisible = treesLayer?.group.visible ?? false;
        const prevRouteVisible = routeOverlayMesh?.visible ?? false;
        edgeGroup.visible = true;
        if (pedwayShellMesh) pedwayShellMesh.visible = true;
        if (pedwayGlassMesh) pedwayGlassMesh.visible = true;
        if (pedwayRibLines) pedwayRibLines.visible = true;
        if (treesLayer) {
            treesLayer.resetCulling();
            treesLayer.group.visible = true;
        }
        if (routeOverlayMesh) routeOverlayMesh.visible = true;
        target.resetState();
        for (const transparent of [false, true]) {
            sample.transparent = transparent;
            sample.depthWrite = !transparent;
            sample.needsUpdate = true;
            pedwayShellMaterial.transparent = transparent;
            pedwayShellMaterial.depthWrite = !transparent;
            pedwayShellMaterial.needsUpdate = true;
            target.compile(scene, camera);
        }
        const isTransparent = opacity < 0.999;
        sample.transparent = isTransparent;
        sample.depthWrite = !isTransparent;
        sample.needsUpdate = true;
        pedwayShellMaterial.transparent = isTransparent;
        pedwayShellMaterial.depthWrite = !isTransparent;
        pedwayShellMaterial.needsUpdate = true;
        edgeGroup.visible = false;
        if (pedwayGlassMesh) pedwayGlassMesh.visible = false;
        if (pedwayRibLines) pedwayRibLines.visible = false;
        if (treesLayer) treesLayer.group.visible = false;
        if (routeOverlayMesh) routeOverlayMesh.visible = false;
        scene.overrideMaterial = depthOnly;
        target.compile(scene, camera);
        scene.overrideMaterial = null;
        edgeGroup.visible = prevEdgeVisible;
        if (pedwayShellMesh) pedwayShellMesh.visible = prevPedwayShellVisible;
        if (pedwayGlassMesh) pedwayGlassMesh.visible = prevPedwayGlassVisible;
        if (pedwayRibLines) pedwayRibLines.visible = prevPedwayRibVisible;
        if (treesLayer) treesLayer.group.visible = prevTreesVisible;
        if (routeOverlayMesh) routeOverlayMesh.visible = prevRouteVisible;
    }

    const layer: CustomLayerInterface = {
        id: LAYER_ID,
        type: 'custom',
        renderingMode: '3d',
        onAdd(_map, gl) {
            try {
                renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl as WebGL2RenderingContext, antialias: true });
                renderer.autoClear = false;
            } catch (error) {
                console.error('3D buildings need WebGL 2', error);
            }
        },
        render(_gl, args: CustomRenderMethodInput) {
            if (renderer && needsWarmUp && buildings.length) warmUp(renderer);
            if (!renderer || !origin || opacity <= 0.001) return;
            // Match MapLibre's per-frame vertical scale (evaluated at map.getCenter().lat)
            // so building, pedway, and tree elevations stay locked to the DEM without latitude drift.
            const zScale = maplibregl.MercatorCoordinate.fromLngLat(map.getCenter(), 0).meterInMercatorCoordinateUnits();
            modelScale.set(metre, -metre, zScale);
            modelMatrix.makeTranslation(origin.x, origin.y, 0).scale(modelScale);
            camera.projectionMatrix.fromArray(args.defaultProjectionData.mainMatrix as unknown as number[]).multiply(modelMatrix);
            camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
            const e = camera.projectionMatrixInverse.elements;
            if (Math.abs(e[11]) > 1e-12) uCameraPos.value.set(e[8] / e[11], e[9] / e[11], e[10] / e[11]);
            haveMatrix = true;

            // Frustum-cull buildings, pedways, trees, and route overlay up front: when zoomed into
            // empty grass with zero 3D geometry on screen, skip renderer.resetState() and render() entirely.
            cameraFrustum.setFromProjectionMatrix(camera.projectionMatrix);
            const treesVisible = treesLayer ? treesLayer.updateFrustum(cameraFrustum) : false;

            let buildingsVisible = false;
            for (let i = 0; i < buildings.length; i++) {
                if (cameraFrustum.intersectsBox(buildings[i].worldBox)) {
                    buildingsVisible = true;
                    break;
                }
            }
            edgeGroup.visible = buildingsVisible;

            let pedwaysVisible = false;
            for (let i = 0; i < pedwaySlices.length; i++) {
                if (cameraFrustum.intersectsSphere(pedwaySlices[i].sphere)) {
                    pedwaysVisible = true;
                    break;
                }
            }
            if (pedwayShellMesh) pedwayShellMesh.visible = pedwaysVisible;
            if (pedwayGlassMesh) pedwayGlassMesh.visible = pedwaysVisible;
            if (pedwayRibLines) pedwayRibLines.visible = pedwaysVisible;

            const routeVisible = Boolean(
                routeOverlayMesh &&
                routeOverlayMesh.geometry.boundingSphere &&
                cameraFrustum.intersectsSphere(routeOverlayMesh.geometry.boundingSphere)
            );
            if (routeOverlayMesh) routeOverlayMesh.visible = routeVisible;

            if (!buildingsVisible && !pedwaysVisible && !treesVisible && !routeVisible) return;

            renderer.resetState();
            if (opacity < 0.999 && (buildingsVisible || pedwaysVisible)) {
                edgeGroup.visible = false;
                if (pedwayGlassMesh) pedwayGlassMesh.visible = false;
                if (pedwayRibLines) pedwayRibLines.visible = false;
                if (treesLayer) treesLayer.group.visible = false;
                if (routeOverlayMesh) routeOverlayMesh.visible = false;
                scene.overrideMaterial = depthOnly;
                renderer.render(scene, camera);
                scene.overrideMaterial = null;
                edgeGroup.visible = buildingsVisible;
                if (pedwayGlassMesh) pedwayGlassMesh.visible = pedwaysVisible;
                if (pedwayRibLines) pedwayRibLines.visible = pedwaysVisible;
                if (treesLayer) treesLayer.group.visible = treesVisible;
                if (routeOverlayMesh) routeOverlayMesh.visible = routeVisible;
            }
            renderer.render(scene, camera);
        },
        onRemove() {
            if (elevationSyncTimer) {
                clearTimeout(elevationSyncTimer);
                elevationSyncTimer = 0;
            }
            if (routeOverlayMesh) {
                scene.remove(routeOverlayMesh);
                routeOverlayMesh.geometry.dispose();
                routeOverlayMesh = null;
            }
            routeOverlayMaterial.dispose();
            treesLayer?.dispose();
            treesLayer = null;
            for (const building of buildings) {
                scene.remove(building.mesh);
                building.mesh.geometry.dispose();
            }
            buildings.length = 0;
            meshToBuilding.clear();
            for (const material of allBuildingMaterials) material.dispose();
            pedwayShellMesh?.geometry.dispose();
            pedwayShellMaterial.dispose();
            pedwayGlassMesh?.geometry.dispose();
            pedwayGlassMaterial.dispose();
            pedwayRibLines?.geometry.dispose();
            pedwayRibMaterial.dispose();
            for (const cell of edgeCells) cell.lines.geometry.dispose();
            edgeCells.length = 0;
            edgeMaterial.dispose();
            depthOnly.dispose();
            renderer?.dispose();
        }
    };

    const toModel = (lng: number, lat: number): THREE.Vector2 => {
        const point = maplibregl.MercatorCoordinate.fromLngLat([lng, lat], 0);
        return new THREE.Vector2((point.x - origin!.x) / metre, -(point.y - origin!.y) / metre);
    };
    const toLngLat = (x: number, y: number): { lat: number; lng: number } => {
        const lngLat = new maplibregl.MercatorCoordinate(origin!.x + x * metre, origin!.y - y * metre, 0).toLngLat();
        return { lat: lngLat.lat, lng: lngLat.lng };
    };

    const ensureOrigin = (coords: [number, number]): void => {
        if (origin) return;
        origin = maplibregl.MercatorCoordinate.fromLngLat(coords, 0);
        metre = origin.meterInMercatorCoordinateUnits();
        // Mercator y points south; flipping it here keeps the meshes in
        // east/north/up metres and the overall transform right-handed.
        modelScale.set(metre, -metre, metre);
        modelMatrix.makeTranslation(origin.x, origin.y, 0).scale(modelScale);
    };

    // --- terrain elevation sync -----------------------------------------
    // Create a fast per-pass sampler that avoids calling MapLibre's coveringTiles()
    // 1,400+ times synchronously inside queryTerrainElevation().
    const reusableLngLat = new maplibregl.LngLat(0, 0);
    function createElevationSampler(): (lon: number, lat: number) => number | null {
        if (!loaded || !terrainActive || !map.getTerrain()) return () => null;
        const terrainObj = (map as unknown as FastTerrainInternals).terrain;
        const fastLookup = terrainObj?.getElevationForLngLatZoom;
        if (typeof fastLookup === 'function') {
            const zoom = Math.min(TERRAIN_MAX_ZOOM, Math.max(0, Math.ceil(map.getZoom())));
            return (lon: number, lat: number): number | null => {
                reusableLngLat.lng = lon;
                reusableLngLat.lat = lat;
                const elev = fastLookup.call(terrainObj, reusableLngLat, zoom);
                return typeof elev === 'number' && Number.isFinite(elev) ? elev : null;
            };
        }
        return (lon: number, lat: number): number | null => {
            const elev = map.queryTerrainElevation([lon, lat]);
            return typeof elev === 'number' && Number.isFinite(elev) ? elev : null;
        };
    }

    function computeBuildingGroundZ(
        samplePoints: [number, number][],
        sampleElev: (lon: number, lat: number) => number | null
    ): { z: number; resolved: boolean } {
        let minElev = Infinity;
        let maxElev = -Infinity;
        let validCount = 0;
        for (const [lon, lat] of samplePoints) {
            const elev = sampleElev(lon, lat);
            // Before a DEM tile loads, MapLibre renders terrain at 0 and returns 0.
            // Only anchor to real elevation once live DEM samples are available.
            if (elev !== null && Math.abs(elev) > 1e-3) {
                if (elev < minElev) minElev = elev;
                if (elev > maxElev) maxElev = elev;
                validCount++;
            }
        }
        if (!validCount) return { z: 0, resolved: false };
        const slopeSpan = maxElev - minElev;
        // Small foundation skirt so downhill corners on river-valley slopes never float.
        const skirt = Math.min(1.5, 0.35 + slopeSpan * 0.35);
        return { z: minElev - skirt, resolved: validCount === samplePoints.length };
    }

    function computePedwayGroundZ(
        samplePoints: [number, number][],
        sampleElev: (lon: number, lat: number) => number | null
    ): { z: number; resolved: boolean } {
        let sum = 0;
        let validCount = 0;
        for (const [lon, lat] of samplePoints) {
            const elev = sampleElev(lon, lat);
            if (elev !== null && Math.abs(elev) > 1e-3) {
                sum += elev;
                validCount++;
            }
        }
        if (!validCount) return { z: 0, resolved: false };
        return { z: sum / validCount, resolved: validCount === samplePoints.length };
    }

    function shiftVertexZ(attr: THREE.BufferAttribute | undefined, start: number, end: number, deltaZ: number): void {
        if (!attr || end <= start) return;
        const arr = attr.array as Float32Array;
        for (let i = start + 2; i < end; i += 3) arr[i] += deltaZ;
    }

    function updateRouteOverlay(sampleElev?: (lon: number, lat: number) => number | null): void {
        if (routeOverlayMesh) {
            scene.remove(routeOverlayMesh);
            routeOverlayMesh.geometry.dispose();
            routeOverlayMesh = null;
        }
        if (!origin || !routeLines.length) return;
        const sampler = sampleElev ?? createElevationSampler();
        const geom = buildDashedRouteGeometry(routeLines, toModel, sampler);
        if (!geom) return;
        routeOverlayMesh = new THREE.Mesh(geom, routeOverlayMaterial);
        routeOverlayMesh.matrixAutoUpdate = false;
        routeOverlayMesh.renderOrder = 5;
        routeOverlayMesh.visible = opacity > 0.001;
        routeOverlayMesh.updateMatrix();
        scene.add(routeOverlayMesh);
    }

    function syncElevations(force = false): void {
        if (elevationSyncTimer) {
            clearTimeout(elevationSyncTimer);
            elevationSyncTimer = 0;
        }
        pendingForceRefine = false;
        lastElevSyncAt = performance.now();
        if (!origin) return;

        const active = loaded && terrainActive && Boolean(map.getTerrain());
        const sampleElev = createElevationSampler();
        let changed = false;
        let unresolved = 0;

        for (const building of buildings) {
            if (!active) {
                building.resolved = false;
                if (Math.abs(building.groundZ) <= ELEV_EPSILON) continue;
                const delta = -building.groundZ;
                building.groundZ = 0;
                building.mesh.position.z = 0;
                building.mesh.updateMatrix();
                building.mesh.updateMatrixWorld(true);
                if (building.edgeCell) {
                    shiftVertexZ(building.edgeCell.posAttr, building.edgeStart, building.edgeEnd, delta);
                    building.edgeCell.dirty = true;
                }
                building.worldBox.copy(building.localBox);
                changed = true;
                continue;
            }
            if (!force && building.resolved) continue;
            const sampled = computeBuildingGroundZ(building.samplePoints, sampleElev);
            if (sampled.resolved) building.resolved = true;
            else unresolved++;
            if (sampled.z === 0 && !sampled.resolved) continue;
            if (Math.abs(sampled.z - building.groundZ) <= ELEV_EPSILON) continue;
            const delta = sampled.z - building.groundZ;
            building.groundZ = sampled.z;
            building.mesh.position.z = sampled.z;
            building.mesh.updateMatrix();
            building.mesh.updateMatrixWorld(true);
            if (building.edgeCell) {
                shiftVertexZ(building.edgeCell.posAttr, building.edgeStart, building.edgeEnd, delta);
                building.edgeCell.dirty = true;
            }
            building.worldBox.copy(building.localBox);
            building.worldBox.min.z += sampled.z;
            building.worldBox.max.z += sampled.z;
            changed = true;
        }
        for (const cell of edgeCells) {
            if (!cell.dirty) continue;
            cell.dirty = false;
            cell.posAttr.needsUpdate = true;
            cell.lines.geometry.computeBoundingSphere();
        }

        // Shift each elevated pedway's vertex slice inside the 3 merged buffers so all
        // skybridges stay locked to local terrain elevation in just 3 draw calls.
        let pedwaysChanged = false;
        const shellAttr = pedwayShellMesh?.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
        const glassAttr = pedwayGlassMesh?.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
        const ribAttr = pedwayRibLines?.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
        for (const slice of pedwaySlices) {
            if (!active) {
                slice.resolved = false;
                if (Math.abs(slice.groundZ) <= ELEV_EPSILON) continue;
                const delta = -slice.groundZ;
                slice.groundZ = 0;
                slice.sphere.center.z = slice.baseCenterZ;
                shiftVertexZ(shellAttr, slice.shellStart, slice.shellEnd, delta);
                shiftVertexZ(glassAttr, slice.glassStart, slice.glassEnd, delta);
                shiftVertexZ(ribAttr, slice.ribStart, slice.ribEnd, delta);
                pedwaysChanged = true;
                continue;
            }
            if (!force && slice.resolved) continue;
            const sampled = computePedwayGroundZ(slice.samplePoints, sampleElev);
            if (sampled.resolved) slice.resolved = true;
            else unresolved++;
            if (sampled.z === 0 && !sampled.resolved) continue;
            if (Math.abs(sampled.z - slice.groundZ) <= ELEV_EPSILON) continue;
            const delta = sampled.z - slice.groundZ;
            slice.groundZ = sampled.z;
            slice.sphere.center.z = slice.baseCenterZ + sampled.z;
            shiftVertexZ(shellAttr, slice.shellStart, slice.shellEnd, delta);
            shiftVertexZ(glassAttr, slice.glassStart, slice.glassEnd, delta);
            shiftVertexZ(ribAttr, slice.ribStart, slice.ribEnd, delta);
            pedwaysChanged = true;
        }
        if (pedwaysChanged) {
            if (shellAttr && pedwayShellMesh) { shellAttr.needsUpdate = true; pedwayShellMesh.geometry.computeBoundingSphere(); }
            if (glassAttr && pedwayGlassMesh) { glassAttr.needsUpdate = true; pedwayGlassMesh.geometry.computeBoundingSphere(); }
            if (ribAttr && pedwayRibLines) { ribAttr.needsUpdate = true; pedwayRibLines.geometry.computeBoundingSphere(); }
            changed = true;
        }

        if (treesLayer) {
            const treeRes = treesLayer.syncElevations(sampleElev, active, force);
            if (treeRes.changed) changed = true;
            unresolved += treeRes.unresolved;
        }

        if (routeLines.length && (changed || force)) {
            updateRouteOverlay(sampleElev);
        }

        elevationsSettled = active && unresolved === 0 && (buildings.length > 0 || Boolean(treesLayer));
        if (active && elevationsSettled && (force || lastRefinedZoom < 0)) {
            lastRefinedZoom = Math.min(TERRAIN_MAX_ZOOM, Math.floor(map.getZoom()));
        }
        if (changed) map.triggerRepaint();
    }

    function scheduleElevationSync(force = false): void {
        if (!terrainActive) {
            syncElevations(false);
            return;
        }
        if (!force && elevationsSettled) return;
        if (force) pendingForceRefine = true;
        // Never interrupt an active pan/zoom/orbit gesture with a refinement sync once settled.
        if (elevationsSettled && map.isMoving()) {
            pendingSyncAfterMove = true;
            return;
        }
        if (elevationSyncTimer) return;
        const minGap = pendingForceRefine ? ELEV_REFINE_THROTTLE_MS : ELEV_SYNC_THROTTLE_MS;
        const wait = Math.max(0, minGap - (performance.now() - lastElevSyncAt));
        elevationSyncTimer = window.setTimeout(() => {
            elevationSyncTimer = 0;
            const refine = pendingForceRefine;
            pendingForceRefine = false;
            syncElevations(refine);
        }, wait);
    }

    function tuneTerrainPerformance(): void {
        const terrainObj = (map as unknown as FastTerrainInternals).terrain;
        if (!terrainObj) return;
        if (terrainObj.tileManager) terrainObj.tileManager.maxzoom = TERRAIN_RTT_MAX_ZOOM;
        if (typeof terrainObj.meshSize === 'number' && terrainObj.meshSize > TERRAIN_MESH_SIZE) {
            terrainObj.meshSize = TERRAIN_MESH_SIZE;
        }
    }

    function capSourceZoom(sourceId: string, maxZoomCap: number): void {
        try {
            map.setSourceTileLodParams(9.314, 3.0, sourceId);
            const src = map.getSource(sourceId) as { calculateTileZoom?: (...args: number[]) => number } | undefined;
            if (src && typeof src.calculateTileZoom === 'function') {
                const baseCalc = src.calculateTileZoom;
                src.calculateTileZoom = (...calcArgs: number[]) => Math.min(maxZoomCap, baseCalc(...calcArgs));
            }
        } catch (error) {
            console.warn(`Could not cap tile LOD zoom for ${sourceId}`, error);
        }
    }

    function setTerrainEnabled(enabled: boolean): void {
        terrainActive = enabled;
        elevationsSettled = false;
        pendingSyncAfterMove = false;
        if (!enabled) lastRefinedZoom = -1;
        if (!loaded) return;
        const current = map.getTerrain();
        if (enabled) {
            if (!current) {
                map.setTerrain({ source: TERRAIN_SOURCE, exaggeration: 1.0 });
                tuneTerrainPerformance();
            }
        } else if (current) {
            map.setTerrain(null);
        }
        syncElevations(false);
    }

    function buildingSamplePoints(item: CampusBuilding): [number, number][] {
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        const pos = item.positions;
        for (let i = 0; i < pos.length; i += 3) {
            const x = pos[i], y = pos[i + 1];
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }
        const points: [number, number][] = [item.center];
        if (Number.isFinite(minX) && Number.isFinite(minY)) {
            for (const [cx, cy] of [[minX, minY], [maxX, minY], [minX, maxY], [maxX, maxY]] as const) {
                const ll = toLngLat(cx, cy);
                points.push([ll.lng, ll.lat]);
            }
        }
        return points;
    }

    function pedwaySamplePoints(pedway: CampusPedway): [number, number][] {
        const pts = pedway.points;
        const first = pts[0];
        const last = pts[pts.length - 1];
        const mid = pts[Math.floor(pts.length / 2)];
        const out: [number, number][] = [];
        for (const [x, y] of [first, mid, last]) {
            const ll = toLngLat(x, y);
            out.push([ll.lng, ll.lat]);
        }
        return out;
    }

    function addTrees(raw: RawCampusTrees): void {
        if (!origin) {
            pendingTrees = raw;
            return;
        }
        const data = parseCampusTrees(raw, message => console.warn(message));
        if (!data.trees.length) return;
        treesLayer?.dispose();
        treesLayer = createCampusTreesLayer(data.trees, (lon, lat) => toModel(lon, lat));
        treesLayer.setOpacity(opacity);
        scene.add(treesLayer.group);
        elevationsSettled = false;
        syncElevations(false);
        map.triggerRepaint();
    }

    function addBuildings(raw: RawCampusBuildings): void {
        const data = parseCampusBuildings(raw, message => console.warn(message));
        ensureOrigin(data.origin);

        interface EdgeCellBuilder {
            parts: Float32Array[];
            offset: number;
            bindings: { record: BuildingMesh; start: number; end: number }[];
        }
        const edgeCellBuilders = new Map<string, EdgeCellBuilder>();
        const boxCenter = new THREE.Vector3();

        for (const item of data.buildings) {
            const vertCount = item.positions.length / 3;
            const heights = new Float32Array(vertCount);
            heights.fill(item.height);
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.BufferAttribute(item.positions, 3));
            geometry.setAttribute('normal', new THREE.BufferAttribute(computeSmoothNormals(item.positions, 30), 3));
            geometry.setAttribute('aAo', new THREE.BufferAttribute(item.ao, 1, true));
            geometry.setAttribute('aBuildingHeight', new THREE.BufferAttribute(heights, 1));
            geometry.computeBoundingSphere();
            geometry.computeBoundingBox();
            const localBox = geometry.boundingBox ? geometry.boundingBox.clone() : new THREE.Box3();
            const worldBox = localBox.clone();

            const key = normalizeName(item.name);
            const indoor = Boolean(key) && indoorKeys.has(key);
            const tone: BuildingTone = indoor ? 'indoor' : 'base';
            const mesh = new THREE.Mesh(geometry, buildingMaterials[tone][0]);
            mesh.matrixAutoUpdate = false;
            mesh.updateMatrix();
            mesh.updateMatrixWorld(true);
            scene.add(mesh);

            const record: BuildingMesh = {
                data: item,
                mesh,
                edgeCell: null,
                edgeStart: 0,
                edgeEnd: 0,
                tone,
                localBox,
                worldBox,
                indoor,
                key,
                samplePoints: buildingSamplePoints(item),
                groundZ: 0,
                resolved: false
            };

            const edgesGeom = new THREE.EdgesGeometry(geometry, 28);
            const edgePosAttr = edgesGeom.getAttribute('position') as THREE.BufferAttribute | undefined;
            if (edgePosAttr && edgePosAttr.array.length > 0) {
                const edgePos = new Float32Array(edgePosAttr.array as Float32Array);
                localBox.getCenter(boxCenter);
                const cellKey = `${Math.floor(boxCenter.x / EDGE_CELL_SIZE)},${Math.floor(boxCenter.y / EDGE_CELL_SIZE)}`;
                let builder = edgeCellBuilders.get(cellKey);
                if (!builder) {
                    builder = { parts: [], offset: 0, bindings: [] };
                    edgeCellBuilders.set(cellKey, builder);
                }
                const start = builder.offset;
                builder.offset += edgePos.length;
                builder.parts.push(edgePos);
                builder.bindings.push({ record, start, end: builder.offset });
            }
            edgesGeom.dispose();

            buildings.push(record);
            meshToBuilding.set(mesh, record);
        }

        // Merge building edge segments into spatial grid cells (~12-16 draw calls total
        // instead of 155, while keeping tight per-cell bounding spheres for frustum culling).
        for (const builder of edgeCellBuilders.values()) {
            const geom = new THREE.BufferGeometry();
            const posAttr = new THREE.BufferAttribute(concatFloat32(builder.parts), 3);
            geom.setAttribute('position', posAttr);
            geom.computeBoundingSphere();
            const lines = new THREE.LineSegments(geom, edgeMaterial);
            lines.matrixAutoUpdate = false;
            lines.updateMatrix();
            lines.updateMatrixWorld(true);
            edgeGroup.add(lines);
            const cell: EdgeCell = { lines, posAttr, dirty: false };
            edgeCells.push(cell);
            for (const binding of builder.bindings) {
                binding.record.edgeCell = cell;
                binding.record.edgeStart = binding.start;
                binding.record.edgeEnd = binding.end;
            }
        }

        // Build per-pedway slices and merge into 3 buffers so all skybridges share
        // 3 draw calls while shifting independently onto sloped terrain.
        const shellPosParts: Float32Array[] = [];
        const shellNormParts: Float32Array[] = [];
        const glassPosParts: Float32Array[] = [];
        const glassNormParts: Float32Array[] = [];
        const ribPosParts: Float32Array[] = [];
        let shellOff = 0, glassOff = 0, ribOff = 0;
        for (const pedway of data.pedways) {
            const built = buildPedwaysGeometry([pedway]);
            if (!built.shellPositions.length && !built.glassPositions.length && !built.ribPositions.length) continue;
            const shellStart = shellOff;
            shellOff += built.shellPositions.length;
            const glassStart = glassOff;
            glassOff += built.glassPositions.length;
            const ribStart = ribOff;
            ribOff += built.ribPositions.length;
            shellPosParts.push(built.shellPositions);
            shellNormParts.push(built.shellNormals);
            glassPosParts.push(built.glassPositions);
            glassNormParts.push(built.glassNormals);
            ribPosParts.push(built.ribPositions);

            let pMinX = Infinity, pMaxX = -Infinity, pMinY = Infinity, pMaxY = -Infinity;
            let pMinZ = Infinity, pMaxZ = -Infinity;
            for (const buf of [built.shellPositions, built.glassPositions, built.ribPositions]) {
                for (let i = 0; i < buf.length; i += 3) {
                    const x = buf[i], y = buf[i + 1], z = buf[i + 2];
                    if (x < pMinX) pMinX = x;
                    if (x > pMaxX) pMaxX = x;
                    if (y < pMinY) pMinY = y;
                    if (y > pMaxY) pMaxY = y;
                    if (z < pMinZ) pMinZ = z;
                    if (z > pMaxZ) pMaxZ = z;
                }
            }
            const cx = (pMinX + pMaxX) * 0.5;
            const cy = (pMinY + pMaxY) * 0.5;
            const cz = (pMinZ + pMaxZ) * 0.5;
            const radius = Math.hypot(pMaxX - cx, pMaxY - cy, pMaxZ - cz) + 0.5;
            pedwaySlices.push({
                samplePoints: pedwaySamplePoints(pedway),
                shellStart, shellEnd: shellOff,
                glassStart, glassEnd: glassOff,
                ribStart, ribEnd: ribOff,
                sphere: new THREE.Sphere(new THREE.Vector3(cx, cy, cz), radius),
                baseCenterZ: cz,
                groundZ: 0,
                resolved: false
            });
        }
        if (shellOff > 0) {
            const shellGeometry = new THREE.BufferGeometry();
            shellGeometry.setAttribute('position', new THREE.BufferAttribute(concatFloat32(shellPosParts), 3));
            shellGeometry.setAttribute('normal', new THREE.BufferAttribute(concatFloat32(shellNormParts), 3));
            shellGeometry.computeBoundingSphere();

            pedwayShellMesh = new THREE.Mesh(shellGeometry, pedwayShellMaterial);
            pedwayShellMesh.matrixAutoUpdate = false;
            pedwayShellMesh.renderOrder = 0;
            pedwayShellMesh.updateMatrix();
            pedwayShellMesh.updateMatrixWorld(true);
            scene.add(pedwayShellMesh);
        }
        if (glassOff > 0) {
            const glassGeometry = new THREE.BufferGeometry();
            glassGeometry.setAttribute('position', new THREE.BufferAttribute(concatFloat32(glassPosParts), 3));
            glassGeometry.setAttribute('normal', new THREE.BufferAttribute(concatFloat32(glassNormParts), 3));
            glassGeometry.computeBoundingSphere();

            pedwayGlassMesh = new THREE.Mesh(glassGeometry, pedwayGlassMaterial);
            pedwayGlassMesh.matrixAutoUpdate = false;
            pedwayGlassMesh.renderOrder = 2;
            pedwayGlassMesh.visible = false;
            pedwayGlassMesh.updateMatrix();
            pedwayGlassMesh.updateMatrixWorld(true);
            scene.add(pedwayGlassMesh);
        }
        if (ribOff > 0) {
            const ribGeometry = new THREE.BufferGeometry();
            ribGeometry.setAttribute('position', new THREE.BufferAttribute(concatFloat32(ribPosParts), 3));
            ribGeometry.computeBoundingSphere();

            pedwayRibLines = new THREE.LineSegments(ribGeometry, pedwayRibMaterial);
            pedwayRibLines.matrixAutoUpdate = false;
            pedwayRibLines.renderOrder = 3;
            pedwayRibLines.visible = false;
            pedwayRibLines.updateMatrix();
            pedwayRibLines.updateMatrixWorld(true);
            scene.add(pedwayRibLines);
        }

        if (pendingTrees) {
            const queued = pendingTrees;
            pendingTrees = null;
            addTrees(queued);
        }
        if (routeLines.length) updateRouteOverlay();
        setOpacity(opacity);
        applyColours();
        elevationsSettled = false;
        syncElevations(false);
        // Data that arrives after the tilt-in still fades in.
        if (shown && !fadeAnimation) { setOpacity(0); void animateOpacity(1, ENTER_MS); }
    }

    // --- fading in and out ----------------------------------------------
    function setOpacity(value: number): void {
        opacity = value;
        const transparent = opacity < 0.999;
        for (const material of allBuildingMaterials) {
            if (material.transparent !== transparent) {
                material.transparent = transparent;
                material.depthWrite = !transparent;
                material.needsUpdate = true;
            }
            material.opacity = opacity;
        }
        const visible = opacity > 0.001;
        if (pedwayShellMaterial.transparent !== transparent) {
            pedwayShellMaterial.transparent = transparent;
            pedwayShellMaterial.depthWrite = !transparent;
            pedwayShellMaterial.needsUpdate = true;
        }
        pedwayShellMaterial.opacity = opacity;
        if (pedwayShellMesh) pedwayShellMesh.visible = visible;
        pedwayGlassMaterial.opacity = PEDWAY_GLASS_OPACITY * opacity;
        if (pedwayGlassMesh) pedwayGlassMesh.visible = visible;
        pedwayRibMaterial.opacity = PEDWAY_RIB_OPACITY * opacity;
        if (pedwayRibLines) pedwayRibLines.visible = visible;
        edgeMaterial.opacity = EDGE_OPACITY * opacity;
        edgeGroup.visible = visible;
        routeOverlayMaterial.opacity = ROUTE_HIDDEN_OPACITY * opacity;
        if (routeOverlayMesh) routeOverlayMesh.visible = visible;
        treesLayer?.setOpacity(opacity);
        applyFlatOpacity();
        map.triggerRepaint();
    }

    // --- 2D look, restored as the buildings fade -----------------------
    /** Basemap fills with a fake-3D offset (`building-top`): the 2D map draws it,
     *  the 3D view (real buildings) doesn't, so the offset fades in with the 2D look. */
    const translated: { id: string; value: unknown }[] = [];
    /** Scale every [x, y] offset in a fill-translate value or expression by `k`. */
    const scaleOffsets = (value: unknown, k: number): unknown => {
        if (!Array.isArray(value)) return value;
        if (value.length === 2 && value.every(n => typeof n === 'number')) return value.map(n => n * k);
        if (value[0] === 'literal') return ['literal', scaleOffsets(value[1], k)];
        return value.map(item => scaleOffsets(item, k));
    };
    // Quantize MapLibre paint updates during 2D<->3D fades so we don't trigger MapLibre's
    // terrain RTT cache invalidation (`freeRtt`) 60 times/second.
    let lastFlatStep = -1;
    function applyFlatOpacity(force = false): void {
        if (!loaded) return;
        const rawFlat = 1 - opacity;
        const flat = rawFlat <= 0.001 ? 0 : rawFlat >= 0.999 ? 1 : Math.round(rawFlat * 6) / 6;
        if (!force && flat === lastFlatStep) return;
        lastFlatStep = flat;
        for (const { id, value } of translated) map.setPaintProperty(id, 'fill-translate', scaleOffsets(value, flat));
    }
    let fadeAnimation: { frame: number; finish: () => void } | null = null;
    /** Animate `opacity` to `to`; resolves when done or when another animation replaces it. */
    function animateOpacity(to: number, duration: number): Promise<void> {
        fadeAnimation?.finish();
        if (!motion() || opacity === to) { setOpacity(to); return Promise.resolve(); }
        const from = opacity, start = performance.now();
        return new Promise(resolve => {
            const animation = {
                frame: 0,
                finish: () => { cancelAnimationFrame(animation.frame); if (fadeAnimation === animation) fadeAnimation = null; resolve(); }
            };
            const step = (now: number) => {
                const t = Math.min(1, (now - start) / duration);
                setOpacity(from + (to - from) * ease(t));
                if (t < 1) animation.frame = requestAnimationFrame(step);
                else animation.finish();
            };
            fadeAnimation = animation;
            animation.frame = requestAnimationFrame(step);
        });
    }

    // --- picking --------------------------------------------------------
    const raycaster = new THREE.Raycaster();
    const pickNear = new THREE.Vector3();
    const pickFar = new THREE.Vector3();
    const pickCandidates: THREE.Object3D[] = [];

    function intersectBuildings(): THREE.Intersection<THREE.Object3D> | undefined {
        pickCandidates.length = 0;
        const ray = raycaster.ray;
        for (let i = 0; i < buildings.length; i++) {
            const b = buildings[i];
            if (ray.intersectsBox(b.worldBox)) pickCandidates.push(b.mesh);
        }
        if (!pickCandidates.length) return undefined;
        return raycaster.intersectObjects(pickCandidates, false)[0];
    }

    /** The building under a screen point: the nearest mesh along the camera ray. */
    function pick(point: { x: number; y: number }): Hit | null {
        if (!haveMatrix || !buildings.length || opacity <= 0.001) return null;
        const canvas = map.getCanvas();
        const x = (point.x / canvas.clientWidth) * 2 - 1, y = 1 - (point.y / canvas.clientHeight) * 2;
        pickNear.set(x, y, -1).applyMatrix4(camera.projectionMatrixInverse);
        pickFar.set(x, y, 1).applyMatrix4(camera.projectionMatrixInverse);
        raycaster.set(pickNear, pickFar.sub(pickNear).normalize());
        const hit = intersectBuildings();
        const building = hit && meshToBuilding.get(hit.object);
        return building ? { building, lngLat: toLngLat(hit.point.x, hit.point.y) } : null;
    }

    /** The building whose footprint contains a point: cast straight down onto its roof. */
    function buildingAt(lat: number, lon: number): BuildingMesh | undefined {
        if (!origin) return undefined;
        const at = toModel(lon, lat);
        pickNear.set(at.x, at.y, 2000);
        pickFar.set(0, 0, -1);
        raycaster.set(pickNear, pickFar);
        const hit = intersectBuildings();
        return hit && meshToBuilding.get(hit.object);
    }

    // --- colours --------------------------------------------------------
    let hovered: BuildingMesh | null = null;
    let targets: { start?: HighlightTarget | null; end?: HighlightTarget | null } = {};
    const resolve = (target: HighlightTarget | null | undefined): BuildingMesh | undefined => {
        if (!target) return undefined;
        const key = normalizeName(target.name);
        return (key && buildings.find(building => building.key === key)) || buildingAt(target.lat, target.lon);
    };
    function applyColours(): void {
        const start = resolve(targets.start), end = resolve(targets.end);
        for (const building of buildings) {
            const tone: BuildingTone = building === end ? 'end'
                : building === start ? 'start'
                    : building.indoor ? 'indoor'
                        : 'base';
            building.tone = tone;
            building.mesh.material = buildingMaterials[tone][building === hovered ? 1 : 0];
        }
        map.triggerRepaint();
    }

    // --- hover and click ------------------------------------------------
    const tip = document.createElement('div');
    tip.className = 'map3d-tip';
    tip.hidden = true;
    container.appendChild(tip);
    const showTip = (text: string, point: { x: number; y: number }) => {
        tip.textContent = text;
        tip.style.transform = `translate(${Math.round(point.x)}px, ${Math.round(point.y) - 14}px) translate(-50%, -100%)`;
        tip.hidden = false;
    };
    let pendingPoint: { x: number; y: number } | null = null;
    const hover = (point: { x: number; y: number } | null) => {
        if (point && map.isMoving()) {
            tip.hidden = true;
            return;
        }
        if (point && loaded && labelFilters.entrances && map.getZoom() >= ENTRANCE_MIN_ZOOM_3D && map.getLayer('entrances3d')) {
            const entrance = map.queryRenderedFeatures([point.x, point.y], { layers: ['entrances3d'] })[0];
            const label = entrance?.properties?.label;
            if (typeof label === 'string' && label) {
                if (hovered) {
                    hovered.mesh.material = buildingMaterials[hovered.tone][0];
                    hovered = null;
                    map.triggerRepaint();
                }
                map.getCanvas().style.cursor = 'pointer';
                showTip(label, point);
                return;
            }
        }
        const hit = point ? pick(point) : null;
        const building = hit?.building.data.name ? hit.building : null;
        if (building !== hovered) {
            const prev = hovered;
            hovered = building;
            if (prev) prev.mesh.material = buildingMaterials[prev.tone][0];
            if (hovered) hovered.mesh.material = buildingMaterials[hovered.tone][1];
            map.triggerRepaint();
        }
        map.getCanvas().style.cursor = building ? 'pointer' : '';
        if (!building || !point) { tip.hidden = true; return; }
        showTip(building.indoor ? `${building.data.name} · Indoor map` : building.data.name!, point);
    };
    // Attach hover directly on the canvas and stop bubble-phase mousemove propagation when no
    // mouse button is pressed: prevents MapLibre's BlockableMapEventHandler from running
    // map.unproject() -> terrain.pointCoordinate() -> synchronous gl.readPixels() on every mousemove!
    const canvasEl = map.getCanvas();
    canvasEl.addEventListener('mousemove', event => {
        if (event.buttons === 0) {
            event.stopPropagation();
            const next = { x: event.offsetX, y: event.offsetY };
            if (!pendingPoint) {
                requestAnimationFrame(() => {
                    const pt = pendingPoint;
                    pendingPoint = null;
                    hover(pt);
                });
            }
            pendingPoint = next;
        }
    });
    canvasEl.addEventListener('mouseleave', () => { pendingPoint = null; hover(null); });
    map.on('movestart', () => { pendingPoint = null; tip.hidden = true; });
    map.on('click', event => {
        const hit = pick(event.point);
        if (hit) {
            // Unnamed buildings are not selectable, but still block what is behind them.
            const name = hit.building.data.name;
            if (name) options.onSelectBuilding(name, hit.lngLat);
            return;
        }
        options.onSelectPoint({ lat: event.lngLat.lat, lng: event.lngLat.lng });
    });

    // --- style, route, entrances and markers ---------------------------
    let routeData = routeGeoJSON([]);
    let entranceData: GeoJSON.FeatureCollection<GeoJSON.Point> = { type: 'FeatureCollection', features: [] };
    let labelFilters: LabelFilterState = defaultLabelFilters();
    const baseFilters = new Map<string, unknown>();
    let streetData: StreetDetailsData | null = null;
    let streetDetails: StreetDetailsController | null = null;
    let loaded = false;

    const registerEntranceImage = () => {
        if (map.hasImage('campus-entrance')) return;
        const pixelRatio = Math.max(2, Math.ceil(window.devicePixelRatio || 1));
        map.addImage('campus-entrance', drawBadge(OVERLAY_STYLES.entrance, 22, pixelRatio), { pixelRatio });
    };

    function applyFilters(): void {
        if (!loaded) return;
        applyMaplibreFilters(map, labelFilters, baseFilters);
        if (map.getLayer('entrances3d')) map.setLayoutProperty('entrances3d', 'visibility', labelFilters.entrances ? 'visible' : 'none');
    }

    function syncRouteLayerVisibility(): void {
        if (!loaded) return;
        const vis = routeData.features.length ? 'visible' : 'none';
        map.setLayoutProperty('route3d-casing', 'visibility', vis);
        map.setLayoutProperty('route3d-line', 'visibility', vis);
    }
    map.on('load', () => {
        loaded = true;
        registerEntranceImage();
        styleBasemapPois(map);
        const style = map.getStyle();
        const firstSymbol = style.layers.find(item => item.type === 'symbol')?.id;
        for (const item of style.layers) {
            if (!('source-layer' in item) || item['source-layer'] !== 'building') continue;
            // OSM footprints stay as a flat ground fill under the meshes (drawn
            // first, so they cannot z-fight); only fake-3D effects are removed.
            if (item.type === 'fill-extrusion') map.setLayoutProperty(item.id, 'visibility', 'none');
            else if (item.type === 'fill' && item.paint && 'fill-translate' in item.paint) translated.push({ id: item.id, value: item.paint['fill-translate'] });
        }
        // Cap vector basemap overscaling at z18 (all style layers including z17 POIs stay active,
        // while z19-21 zooming avoids worker reparses, freeRtt() wipes, and 16x symbol/elevation storms).
        for (const [sourceId, sourceSpec] of Object.entries(style.sources)) {
            if (sourceSpec.type === 'vector') capSourceZoom(sourceId, VECTOR_OVERSCALE_MAX_ZOOM);
        }
        // Single AWS Terrarium DEM source (z14 maxzoom) — avoids dual-DEM decoding and
        // offscreen hillshade passes so terrain stays responsive at 60 FPS.
        map.addSource(TERRAIN_SOURCE, {
            type: 'raster-dem',
            tiles: TERRAIN_TILES,
            encoding: 'terrarium',
            tileSize: 256,
            maxzoom: TERRAIN_MAX_ZOOM,
            bounds: TERRAIN_BOUNDS
        });
        capSourceZoom(TERRAIN_SOURCE, TERRAIN_RTT_MAX_ZOOM);
        try {
            map.setSky({
                'sky-color': '#bdd9f2',
                'horizon-color': '#edf2f5',
                'fog-color': '#e8ede9',
                'sky-horizon-blend': 0.55,
                'horizon-fog-blend': 0.7,
                'fog-ground-blend': 0.72
            });
        } catch (error) {
            console.warn('3D sky unavailable', error);
        }
        streetDetails = installStreetDetails(map, { beforeId: firstSymbol, initialData: streetData });
        applyFlatOpacity(true);
        map.addSource('route3d', { type: 'geojson', data: routeData });
        const line = { type: 'line', source: 'route3d', layout: { 'line-join': 'round', 'line-cap': 'round', visibility: 'none' } } as const;
        // All ground route layers stay before `firstSymbol` so MapLibre keeps strictly 1 RTT stack.
        // Occluded/indoor route dashes are rendered inside the Three.js custom layer above buildings.
        map.addLayer({ ...line, id: 'route3d-casing', paint: { 'line-color': '#ffffff', 'line-width': 9, 'line-opacity': 0.92 } }, firstSymbol);
        map.addLayer({ ...line, id: 'route3d-line', paint: { 'line-color': ROUTE_COLOR, 'line-width': 5 } }, firstSymbol);
        syncRouteLayerVisibility();
        map.addLayer(layer, firstSymbol);
        map.addSource('entrances3d', { type: 'geojson', data: entranceData });
        map.addLayer({ id: 'entrances3d', type: 'symbol', source: 'entrances3d', minzoom: ENTRANCE_MIN_ZOOM_3D,
            layout: { 'icon-image': 'campus-entrance', 'icon-allow-overlap': true, 'icon-ignore-placement': true } }, firstSymbol);
        applyFilters();
        if (terrainActive) setTerrainEnabled(true);
    });
    map.on('sourcedata', event => {
        if (event.sourceId !== TERRAIN_SOURCE || !terrainActive) return;
        if (!elevationsSettled) {
            scheduleElevationSync(false);
        } else if (event.isSourceLoaded) {
            const targetZoom = Math.min(TERRAIN_MAX_ZOOM, Math.floor(map.getZoom()));
            if (targetZoom > lastRefinedZoom) scheduleElevationSync(true);
        }
    });
    map.on('terrain', () => {
        if (!terrainActive || !elevationsSettled) scheduleElevationSync(false);
    });
    map.on('idle', () => {
        if (terrainActive && !elevationsSettled) scheduleElevationSync(false);
    });
    fetch(options.dataUrl ?? DATA_URL)
        .then(response => {
            if (!response.ok) throw new Error(`3D buildings failed to load (${response.status})`);
            return response.json() as Promise<RawCampusBuildings>;
        })
        .then(addBuildings)
        .catch((error: unknown) => console.error(error));
    fetch(options.treesUrl ?? TREES_URL)
        .then(response => {
            if (!response.ok) throw new Error(`3D trees failed to load (${response.status})`);
            return response.json() as Promise<RawCampusTrees>;
        })
        .then(addTrees)
        .catch((error: unknown) => console.warn(error));

    const markerOf = (html: string, anchor: 'center' | 'bottom', offset: [number, number]) => {
        const element = document.createElement('div');
        element.className = 'selection-marker';
        element.innerHTML = html;
        return new maplibregl.Marker({ element, anchor, offset });
    };
    const markers = {
        start: markerOf(options.markerHtml.start, 'center', [0, 0]),
        end: markerOf(options.markerHtml.end, 'bottom', [0, 2])
    };

    /** The camera before leaving 3D, for `restore()`. */
    let returnTo: { center: [number, number]; zoom: number; pitch: number; bearing: number } | null = null;
    /** Ends the flatten or fade in progress: true when cut short by `restore()`. */
    let settleLeave: ((cancelled: boolean) => void) | null = null;
    /** Visible and interactive again (fading back in if a fade-out was under way). */
    function resetContainer(): void {
        container.classList.remove('is-idle');
        container.style.pointerEvents = '';
        if (container.style.opacity === '0') {
            container.style.transition = `opacity ${FADE_MS}ms ease`;
            container.style.opacity = '1';
            setTimeout(() => { if (container.style.opacity === '1') container.style.transition = container.style.opacity = ''; }, FADE_MS);
        }
        map.resize();
    }

    return {
        get visible() { return shown; },
        show(view) {
            settleLeave?.(true);
            returnTo = null;
            shown = true;
            resetContainer();
            const { center, zoom } = leafletToMaplibre(view);
            map.jumpTo({ center: clampCenter(center, campusBounds), zoom, pitch: 0, bearing: view.bearing ?? 0 });
            setTerrainEnabled(true);
            setOpacity(0);
            map.easeTo({ pitch: PITCH, duration: ENTER_MS, easing: ease, animate: motion() });
            void animateOpacity(1, ENTER_MS);
        },
        flatten(snapZoom = zoom => zoom) {
            settleLeave?.(true);
            pinchZoom?.stop(); // a throw would fight the flattening camera
            rotate.stop();
            map.stop();
            hover(null);
            container.style.pointerEvents = 'none';
            returnTo = { center: map.getCenter().toArray() as [number, number], zoom: map.getZoom(), pitch: map.getPitch(), bearing: map.getBearing() };
            // The 2D map turns too, so the bearing stays: only the tilt goes.
            const current = (): LeafletView => {
                const view = maplibreToLeaflet({ center: clampCenter(map.getCenter().toArray() as [number, number], campusBounds), zoom: map.getZoom() });
                return { ...view, zoom: snapZoom(view.zoom), bearing: map.getBearing() };
            };
            const target = current();
            const { center, zoom } = leafletToMaplibre(target);
            if (!motion()) {
                setTerrainEnabled(false);
                map.jumpTo({ center, zoom, pitch: 0 });
                setOpacity(0);
                return Promise.resolve(target);
            }
            const flat = map.getPitch() < 0.5 && Math.abs(map.getZoom() - zoom) < 0.01;
            // Part-way into 3D (an interrupted tilt-in), the way back is shorter.
            const duration = Math.max(250, (flat ? FADE_OUT_MS : FLATTEN_MS) * opacity);
            return new Promise(resolve => {
                const settle = (cancelled: boolean) => {
                    if (settleLeave !== settle) return;
                    settleLeave = null;
                    clearTimeout(timer);
                    map.off('moveend', onEnd);
                    if (!cancelled) setTerrainEnabled(false);
                    resolve(cancelled ? null : current());
                };
                const onEnd = () => settle(false);
                const timer = setTimeout(onEnd, duration * 2 + 500); // only if moveend never comes
                settleLeave = settle;
                if (flat) { void animateOpacity(0, duration).then(onEnd); return; }
                void animateOpacity(0, duration);
                map.once('moveend', onEnd);
                map.easeTo({ center, zoom, pitch: 0, duration, easing: ease });
            });
        },
        async hide(fade = false) {
            settleLeave?.(true);
            rotate.stop();
            map.stop();
            hover(null);
            container.style.pointerEvents = 'none'; // the 2D map underneath takes input right away
            if (fade && motion()) {
                container.style.transition = `opacity ${FADE_MS}ms ease`;
                container.style.opacity = '0';
                const finished = await new Promise<boolean>(resolve => {
                    const settle = (cancelled: boolean) => {
                        if (settleLeave !== settle) return;
                        settleLeave = null;
                        clearTimeout(timer);
                        resolve(!cancelled);
                    };
                    const timer = setTimeout(() => settle(false), FADE_MS);
                    settleLeave = settle;
                });
                if (!finished) return false;
            }
            setTerrainEnabled(false);
            shown = false;
            container.classList.add('is-idle');
            container.style.transition = container.style.opacity = container.style.pointerEvents = '';
            return true;
        },
        restore() {
            settleLeave?.(true);
            map.stop();
            shown = true;
            resetContainer();
            setTerrainEnabled(true);
            // Reverse in about the time already spent leaving.
            const duration = Math.max(250, ENTER_MS * (1 - opacity));
            map.easeTo({ ...(returnTo ?? { pitch: PITCH }), duration, easing: ease, animate: motion() });
            returnTo = null;
            void animateOpacity(1, duration);
        },
        setEntrances(entrances) {
            entranceData = entrances;
            if (loaded) (map.getSource('entrances3d') as GeoJSONSource | undefined)?.setData(entranceData);
        },
        setLabelFilters(filters) {
            labelFilters = { ...filters };
            if (loaded) applyFilters();
        },
        setStreetData(data) {
            streetData = data;
            streetDetails?.setData(data);
        },
        setRoute(lines) {
            routeLines = lines;
            routeData = routeGeoJSON(lines);
            if (loaded) {
                (map.getSource('route3d') as GeoJSONSource | undefined)?.setData(routeData);
                syncRouteLayerVisibility();
            }
            updateRouteOverlay();
            map.triggerRepaint();
        },
        setMarkers(start, end) {
            for (const [marker, point] of [[markers.start, start], [markers.end, end]] as const) {
                if (point) marker.setLngLat([point.lon, point.lat]).addTo(map);
                else marker.remove();
            }
        },
        setHighlights(next) {
            targets = next;
            applyColours();
        },
        flyToPoint(point) {
            glide({
                center: [point.lon, point.lat], zoom: Math.max(map.getZoom(), 17.5),
                pitch: Math.max(map.getPitch(), 50), bearing: map.getBearing()
            });
        },
        flyToBounds(points, padding, maxZoom = 18.5) {
            if (!points.length) return;
            const bounds = new maplibregl.LngLatBounds();
            for (const [lat, lng] of points) bounds.extend([lng, lat]);
            const bearing = map.getBearing();
            const camera = map.cameraForBounds(bounds, { padding, bearing, maxZoom });
            if (!camera) return;
            // cameraForBounds fits a flat view; tilted, the near half grows, so back off.
            glide({ ...camera, zoom: Math.min((camera.zoom ?? map.getZoom()) - 0.8, maxZoom), pitch: 45, bearing });
        }
    };
}
