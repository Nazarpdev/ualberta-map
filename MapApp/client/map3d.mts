/** The 3D campus view: a MapLibre map (pitch/rotate) with the real building
 *  meshes drawn by three.js in a custom layer. Loaded on demand by map.ts. */
import * as THREE from 'three';
import type { CustomLayerInterface, CustomRenderMethodInput, GeoJSONSource, Map as MaplibreMap, MapMouseEvent } from 'maplibre-gl';
import {
    clampCenter, computeSmoothNormals, leafletToMaplibre, maplibreToLeaflet, normalizeName, parseCampusBuildings, routeGeoJSON
} from './map3d-data.mjs';
import type { Bounds, BuildingCategory, CampusBuilding, LeafletView, RawCampusBuildings } from './map3d-data.mjs';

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
    styleUrl?: string;
}

export interface Map3d {
    /** Show the 3D map at a Leaflet view and tilt into it. */
    show(view: LeafletView): void;
    /** Ease to the flat, north-up camera the 2D map shows (at a zoom it can show,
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
    /** The 2D map's building outlines and pedways (features tagged `kind` and
     *  `mapped`), drawn on the ground and cross-faded with the 3D buildings. */
    setOutlines(outlines: GeoJSON.FeatureCollection): void;
    flyToPoint(point: LatLon): void;
    flyToBounds(points: [number, number][], padding: Padding, maxZoom?: number): void;
}

const STYLE_URL = 'https://tiles.openfreemap.org/styles/bright';
const DATA_URL = '/3d/campus-buildings.json';
const ROUTE_COLOR = '#1b6b4b';
const COLORS = { base: '#ece7df', indoor: '#c9e3d1', start: '#3f9a70', end: '#d9483b' } as const;
const ROOF_COLORS = { base: '#cfc7bc', indoor: '#a9ccb4', start: '#2c7754', end: '#b5362c' } as const;
const HOVER_EMISSIVE = 0x303030;
const EDGE_OPACITY = 0.25;
const SHADOW_OPACITY = 0.22;
const SUN_DIR = new THREE.Vector3(-0.45, -0.7, 1).normalize();
const CATEGORY_INDEX: Record<BuildingCategory, number> = {
    default: 0,
    modern: 1,
    historic: 2,
    residential: 3,
    parking: 4
};
const MIN_ZOOM = 14, MAX_ZOOM = 21, PITCH = 60;
const ENTER_MS = 900, FLATTEN_MS = 800, FADE_OUT_MS = 450, FADE_MS = 250;
/** One curve for both the camera and the buildings, so they move together. */
const ease = (t: number): number => t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
const LAYER_ID = 'campus-buildings-3d';
const BUILDING_SHADER_CACHE_KEY = () => 'campus-building-std-v2';

interface BuildingUniforms {
    uRoofColor: { value: THREE.Color };
    uBuildingHeight: { value: number };
    uLevels: { value: number };
    uCategory: { value: number };
    uStateTintStrength: { value: number };
}
interface BuildingMesh { data: CampusBuilding; mesh: THREE.Mesh; material: THREE.MeshStandardMaterial; uniforms: BuildingUniforms; indoor: boolean; key: string }
interface Hit { building: BuildingMesh; lngLat: { lat: number; lng: number } }

function createBuildingMaterial(uCameraPos: { value: THREE.Vector3 }, uniforms: BuildingUniforms): THREE.MeshStandardMaterial {
    const material = new THREE.MeshStandardMaterial({
        color: COLORS.base,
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
        shader.uniforms.uRoofColor = uniforms.uRoofColor;
        shader.uniforms.uBuildingHeight = uniforms.uBuildingHeight;
        shader.uniforms.uLevels = uniforms.uLevels;
        shader.uniforms.uCategory = uniforms.uCategory;
        shader.uniforms.uStateTintStrength = uniforms.uStateTintStrength;

        shader.vertexShader = shader.vertexShader
            .replace('#include <common>', `#include <common>
attribute float aAo;
uniform vec3 uCameraPos;
varying vec3 vModelPos;
varying vec3 vModelNormal;
varying float vAo;`)
            .replace('#include <begin_vertex>', `#include <begin_vertex>
vModelPos = transformed;
float bldgNormLen = length(objectNormal);
vModelNormal = bldgNormLen > 1e-6 ? objectNormal / bldgNormLen : vec3(0.0, 0.0, 1.0);
vAo = aAo;`)
            .replace('vViewPosition = - mvPosition.xyz;', 'vViewPosition = uCameraPos - transformed;');

        shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', `#include <common>
uniform vec3 uRoofColor;
uniform float uBuildingHeight;
uniform float uLevels;
uniform float uCategory;
uniform float uStateTintStrength;
varying vec3 vModelPos;
varying vec3 vModelNormal;
varying float vAo;`)
            .replace('#include <color_fragment>', `#include <color_fragment>
float bldgFragNormLen = length(vModelNormal);
vec3 bldgNorm = bldgFragNormLen > 1e-6 ? vModelNormal / bldgFragNormLen : vec3(0.0, 0.0, 1.0);
float bldgIsRoof = smoothstep(0.55, 0.72, abs(bldgNorm.z));
float bldgWallMask = 1.0 - bldgIsRoof;

diffuseColor.rgb = mix(diffuseColor.rgb, uRoofColor, bldgIsRoof);
float bldgParapetGate = step(4.0, uBuildingHeight);
float bldgTopDist = max(0.0, uBuildingHeight - vModelPos.z);
float bldgParapet = bldgWallMask * bldgParapetGate * (1.0 - smoothstep(0.45, 0.65, bldgTopDist));
float bldgReveal = bldgWallMask * bldgParapetGate * smoothstep(0.55, 0.70, bldgTopDist) * (1.0 - smoothstep(1.05, 1.25, bldgTopDist));
diffuseColor.rgb = mix(diffuseColor.rgb, uRoofColor * 0.92, bldgParapet * 0.85);
diffuseColor.rgb *= mix(1.0, 0.90, bldgReveal);

vec3 bldgFaceCross = cross(dFdx(vModelPos), dFdy(vModelPos));
vec3 bldgFaceNorm = length(bldgFaceCross) > 1e-8 ? normalize(bldgFaceCross) : bldgNorm;
vec2 bldgHNorm = length(bldgFaceNorm.xy) > 1e-4 ? normalize(bldgFaceNorm.xy) : (length(bldgNorm.xy) > 1e-4 ? normalize(bldgNorm.xy) : vec2(1.0, 0.0));
float bldgWallU = dot(vModelPos.xy, vec2(-bldgHNorm.y, bldgHNorm.x));
float bldgWallZ = vModelPos.z;
float bldgFloorH = clamp(uBuildingHeight / max(uLevels, 1.0), 2.8, 5.2);

float bldgBayW = 3.4;
float bldgWinW = 0.56;
float bldgWinH = 0.50;
bool bldgIsModern = uCategory > 0.5 && uCategory < 1.5;
bool bldgIsHistoric = uCategory > 1.5 && uCategory < 2.5;
bool bldgIsResidential = uCategory > 2.5 && uCategory < 3.5;
bool bldgIsParking = uCategory > 3.5;
if (bldgIsModern) {
    bldgBayW = 3.6; bldgWinW = 0.76; bldgWinH = 0.58;
} else if (bldgIsHistoric) {
    bldgBayW = 3.0; bldgWinW = 0.46; bldgWinH = 0.52;
} else if (bldgIsResidential) {
    bldgBayW = 3.2; bldgWinW = 0.50; bldgWinH = 0.48;
} else if (bldgIsParking) {
    bldgBayW = 4.0; bldgWinW = 1.0; bldgWinH = 0.42;
}

float bldgUCell = fract(bldgWallU / bldgBayW);
float bldgZCell = fract(bldgWallZ / bldgFloorH);
float bldgPxHoriz = max(max(length(dFdx(vModelPos.xy)), length(dFdy(vModelPos.xy))), 1e-4);
float bldgDu = bldgPxHoriz / bldgBayW;
float bldgDz = max(fwidth(bldgWallZ), 1e-4) / bldgFloorH;
float bldgAaFade = 1.0 - smoothstep(0.32, 1.05, max(bldgDu, bldgDz));

float bldgUMask = bldgIsParking ? 1.0 : (1.0 - smoothstep(bldgWinW * 0.5 - bldgDu, bldgWinW * 0.5 + bldgDu, abs(bldgUCell - 0.5)));
float bldgZMask = 1.0 - smoothstep(bldgWinH * 0.5 - bldgDz, bldgWinH * 0.5 + bldgDz, abs(bldgZCell - 0.52));

float bldgPlinthEnd = smoothstep(bldgFloorH * 0.72, bldgFloorH * 1.02, bldgWallZ);
float bldgTopEnd = smoothstep(0.55, 1.25, uBuildingHeight - bldgWallZ);
float bldgHeightGate = smoothstep(4.5, 6.0, uBuildingHeight);
float bldgFacadeZone = bldgWallMask * bldgPlinthEnd * bldgTopEnd * bldgHeightGate * bldgAaFade;

float bldgPlinthDark = bldgWallMask * bldgHeightGate * (1.0 - smoothstep(bldgFloorH * 0.65, bldgFloorH * 0.95, bldgWallZ));
diffuseColor.rgb *= mix(1.0, 0.87, bldgPlinthDark);

float bldgSpandrelDist = min(bldgZCell, 1.0 - bldgZCell);
float bldgSpandrel = bldgFacadeZone * (1.0 - smoothstep(0.03, 0.03 + bldgDz * 1.5, bldgSpandrelDist));
diffuseColor.rgb *= mix(1.0, bldgIsHistoric ? 0.90 : 0.93, bldgSpandrel);

float bldgOpeningMask = bldgFacadeZone * bldgUMask * bldgZMask;
float bldgWinMask = bldgIsParking ? 0.0 : bldgOpeningMask;
float bldgParkingSlit = bldgIsParking ? bldgOpeningMask : 0.0;

vec3 bldgGlassTint = bldgIsModern ? vec3(0.085, 0.140, 0.215) : vec3(0.095, 0.145, 0.205);
float bldgGlassMix = clamp(uStateTintStrength + (bldgIsModern ? 0.14 : 0.0), 0.0, 0.75);
vec3 bldgGlassColor = mix(diffuseColor.rgb * 0.42, bldgGlassTint, bldgGlassMix);
diffuseColor.rgb = mix(diffuseColor.rgb, bldgGlassColor, bldgWinMask * 0.88);
diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.24, bldgParkingSlit * 0.88);

float bldgGroundAo = mix(0.76, 1.0, smoothstep(0.0, 6.0, vModelPos.z));
float bldgHFrac = clamp(vModelPos.z / max(uBuildingHeight, 1.0), 0.0, 1.0);
float bldgTallLift = smoothstep(10.0, 45.0, uBuildingHeight);
vec3 bldgHeightGrad = mix(vec3(1.0), vec3(1.045, 1.038, 1.022), bldgHFrac * (0.45 + 0.55 * bldgTallLift));
diffuseColor.rgb *= bldgGroundAo * bldgHeightGrad;`)
            .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
roughnessFactor = mix(0.78, 0.90, bldgIsRoof);
roughnessFactor = mix(roughnessFactor, 0.24, bldgWinMask);
roughnessFactor = mix(roughnessFactor, 0.94, bldgParkingSlit);`)
            .replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>
metalnessFactor = mix(0.02, 0.16, bldgWinMask);`)
            .replace('#include <aomap_fragment>', `#include <aomap_fragment>
float bldgBakedAo = mix(0.55, 1.0, vAo);
reflectedLight.indirectDiffuse *= bldgBakedAo;
reflectedLight.directDiffuse *= mix(0.84, 1.0, vAo);`);
    };
    return material;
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
        canvasContextAttributes: { antialias: true },
        attributionControl: { compact: true }
    });
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');

    // Same rule as Leaflet: clamp the centre (not the viewport) so zoom limits still apply.
    map.on('moveend', () => {
        const center = map.getCenter().toArray() as [number, number];
        const clamped = clampCenter(center, campusBounds);
        if (clamped[0] !== center[0] || clamped[1] !== center[1]) map.jumpTo({ center: clamped });
    });

    const motion = () => !window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // --- three.js scene -------------------------------------------------
    const scene = new THREE.Scene();
    const camera = new THREE.Camera();
    const uCameraPos = { value: new THREE.Vector3(0, -300, 300) };
    const hemi = new THREE.HemisphereLight(0xf6f8fc, 0x9b9388, 1.35);
    hemi.position.set(0, 0, 1); // model space is z-up
    const sun = new THREE.DirectionalLight(0xfff7eb, 2.05);
    sun.position.set(-0.45, -0.7, 1); // from the south-west, as the afternoon sun
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.25;
    sun.shadow.camera.up.set(0, 0, 1);
    const fill = new THREE.DirectionalLight(0xdbe7f6, 0.42);
    fill.position.set(0.55, 0.65, 0.6);
    fill.castShadow = false;
    scene.add(hemi, sun, sun.target, fill);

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
    scene.add(edgeGroup);

    const shadowMaterial = new THREE.ShadowMaterial({
        color: 0x1a1e24,
        opacity: 0,
        transparent: true,
        depthWrite: false
    });
    let shadowCatcher: THREE.Mesh | null = null;
    let shadowDirty = false;

    const buildings: BuildingMesh[] = [];
    const modelMatrix = new THREE.Matrix4();
    /** Building opacity: 0 invisible, 1 solid. */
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

    /** Compile every shader variant up front (while preloading, invisibly), so the
     *  first switch to 3D doesn't stall on it. */
    let needsWarmUp = true;
    function warmUp(target: THREE.WebGLRenderer): void {
        needsWarmUp = false;
        const sample = buildings[0].material;
        const prevEdgeVisible = edgeGroup.visible;
        const prevShadowVisible = shadowCatcher?.visible ?? false;
        edgeGroup.visible = true;
        if (shadowCatcher) shadowCatcher.visible = true;
        target.resetState();
        for (const transparent of [false, true]) {
            sample.transparent = transparent;
            sample.needsUpdate = true;
            target.compile(scene, camera);
        }
        sample.transparent = opacity < 1;
        sample.needsUpdate = true;
        edgeGroup.visible = false;
        if (shadowCatcher) shadowCatcher.visible = false;
        scene.overrideMaterial = depthOnly;
        target.compile(scene, camera);
        scene.overrideMaterial = null;
        edgeGroup.visible = prevEdgeVisible;
        if (shadowCatcher) shadowCatcher.visible = prevShadowVisible;
    }

    function bakeShadows(gl: WebGLRenderingContext | WebGL2RenderingContext): void {
        if (!renderer || !shadowDirty || !buildings.length) return;
        shadowDirty = false;
        const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
        const prevViewport = gl.getParameter(gl.VIEWPORT) as Int32Array;
        const prevScissorTest = gl.isEnabled(gl.SCISSOR_TEST);
        const prevScissorBox = gl.getParameter(gl.SCISSOR_BOX) as Int32Array;
        renderer.resetState();
        sun.updateMatrixWorld();
        sun.target.updateMatrixWorld();
        renderer.shadowMap.needsUpdate = true;
        renderer.shadowMap.render([sun], scene, camera);
        gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
        gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
        gl.scissor(prevScissorBox[0], prevScissorBox[1], prevScissorBox[2], prevScissorBox[3]);
        if (prevScissorTest) gl.enable(gl.SCISSOR_TEST);
        else gl.disable(gl.SCISSOR_TEST);
        renderer.resetState();
    }

    const layer: CustomLayerInterface = {
        id: LAYER_ID,
        type: 'custom',
        renderingMode: '3d',
        onAdd(_map, gl) {
            try {
                renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl as WebGL2RenderingContext, antialias: true });
                renderer.autoClear = false;
                renderer.shadowMap.enabled = true;
                renderer.shadowMap.type = THREE.PCFSoftShadowMap;
                renderer.shadowMap.autoUpdate = false;
                renderer.shadowMap.needsUpdate = false;
            } catch (error) {
                console.error('3D buildings need WebGL 2', error);
            }
        },
        render(gl, args: CustomRenderMethodInput) {
            if (renderer && needsWarmUp && buildings.length) {
                warmUp(renderer);
                bakeShadows(gl);
            } else if (renderer && shadowDirty && buildings.length) {
                bakeShadows(gl);
            }
            if (!renderer || !origin || opacity <= 0.001) return;
            camera.projectionMatrix.fromArray(args.defaultProjectionData.mainMatrix as unknown as number[]).multiply(modelMatrix);
            camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
            const e = camera.projectionMatrixInverse.elements;
            if (Math.abs(e[11]) > 1e-12) uCameraPos.value.set(e[8] / e[11], e[9] / e[11], e[10] / e[11]);
            haveMatrix = true;
            renderer.resetState();
            if (opacity < 1) {
                edgeGroup.visible = false;
                if (shadowCatcher) shadowCatcher.visible = false;
                scene.overrideMaterial = depthOnly;
                renderer.render(scene, camera);
                scene.overrideMaterial = null;
                edgeGroup.visible = true;
                if (shadowCatcher) shadowCatcher.visible = true;
            }
            renderer.render(scene, camera);
        },
        onRemove() {
            for (const { mesh, material } of buildings) {
                mesh.geometry.dispose();
                material.dispose();
            }
            for (const child of edgeGroup.children) (child as THREE.LineSegments).geometry.dispose();
            edgeMaterial.dispose();
            shadowCatcher?.geometry.dispose();
            shadowMaterial.dispose();
            depthOnly.dispose();
            sun.shadow.map?.dispose();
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

    function fitSunShadows(campusBox: THREE.Box3): void {
        const center = campusBox.getCenter(new THREE.Vector3());
        const size = campusBox.getSize(new THREE.Vector3());
        const dist = 0.5 * size.length() * 2.5 + 300;
        sun.target.position.set(center.x, center.y, 0);
        sun.target.updateMatrixWorld();
        sun.position.set(center.x, center.y, 0).addScaledVector(SUN_DIR, dist);
        sun.updateMatrixWorld();

        const shadowCam = sun.shadow.camera;
        shadowCam.position.copy(sun.position);
        shadowCam.lookAt(sun.target.position);
        shadowCam.updateMatrixWorld();
        shadowCam.matrixWorldInverse.copy(shadowCam.matrixWorld).invert();

        let minX = Infinity, maxX = -Infinity;
        let minY = Infinity, maxY = -Infinity;
        let minZ = Infinity, maxZ = -Infinity;
        const corner = new THREE.Vector3();
        for (let ix = 0; ix < 2; ix++) {
            for (let iy = 0; iy < 2; iy++) {
                for (let iz = 0; iz < 2; iz++) {
                    corner.set(
                        ix ? campusBox.max.x : campusBox.min.x,
                        iy ? campusBox.max.y : campusBox.min.y,
                        iz ? campusBox.max.z : campusBox.min.z
                    ).applyMatrix4(shadowCam.matrixWorldInverse);
                    if (corner.x < minX) minX = corner.x;
                    if (corner.x > maxX) maxX = corner.x;
                    if (corner.y < minY) minY = corner.y;
                    if (corner.y > maxY) maxY = corner.y;
                    if (corner.z < minZ) minZ = corner.z;
                    if (corner.z > maxZ) maxZ = corner.z;
                }
            }
        }
        shadowCam.left = minX - 25;
        shadowCam.right = maxX + 25;
        shadowCam.bottom = minY - 25;
        shadowCam.top = maxY + 25;
        shadowCam.near = Math.max(1, -maxZ - 40);
        shadowCam.far = -minZ + 40;
        shadowCam.updateProjectionMatrix();

        shadowCatcher?.geometry.dispose();
        if (shadowCatcher) scene.remove(shadowCatcher);
        shadowCatcher = new THREE.Mesh(
            new THREE.PlaneGeometry(size.x + 240, size.y + 240),
            shadowMaterial
        );
        shadowCatcher.position.set(center.x, center.y, 0.02);
        shadowCatcher.receiveShadow = true;
        shadowCatcher.castShadow = false;
        shadowCatcher.renderOrder = 1;
        shadowCatcher.matrixAutoUpdate = false;
        shadowCatcher.updateMatrix();
        shadowCatcher.updateMatrixWorld(true);
        scene.add(shadowCatcher);
        shadowDirty = true;
    }

    function addBuildings(raw: RawCampusBuildings): void {
        const data = parseCampusBuildings(raw, message => console.warn(message));
        origin = maplibregl.MercatorCoordinate.fromLngLat(data.origin, 0);
        metre = origin.meterInMercatorCoordinateUnits();
        // Mercator y points south; flipping it here keeps the meshes in
        // east/north/up metres and the overall transform right-handed.
        modelMatrix.makeTranslation(origin.x, origin.y, 0).scale(new THREE.Vector3(metre, -metre, metre));
        const campusBox = new THREE.Box3();
        for (const item of data.buildings) {
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.BufferAttribute(item.positions, 3));
            geometry.setAttribute('normal', new THREE.BufferAttribute(computeSmoothNormals(item.positions, 30), 3));
            geometry.setAttribute('aAo', new THREE.BufferAttribute(item.ao, 1, true));
            geometry.computeBoundingSphere();
            geometry.computeBoundingBox();
            if (geometry.boundingBox) campusBox.union(geometry.boundingBox);

            const key = normalizeName(item.name);
            const uniforms: BuildingUniforms = {
                uRoofColor: { value: new THREE.Color(ROOF_COLORS.base) },
                uBuildingHeight: { value: item.height },
                uLevels: { value: item.levels },
                uCategory: { value: CATEGORY_INDEX[item.category] ?? 0 },
                uStateTintStrength: { value: 0.46 }
            };
            const material = createBuildingMaterial(uCameraPos, uniforms);
            const mesh = new THREE.Mesh(geometry, material);
            mesh.matrixAutoUpdate = false;
            mesh.castShadow = true;
            mesh.receiveShadow = true;
            scene.add(mesh);

            const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geometry, 28), edgeMaterial);
            edges.matrixAutoUpdate = false;
            edges.castShadow = false;
            edges.receiveShadow = false;
            edgeGroup.add(edges);

            buildings.push({ data: item, mesh, material, uniforms, indoor: Boolean(key) && indoorKeys.has(key), key });
        }
        if (!campusBox.isEmpty()) fitSunShadows(campusBox);
        setOpacity(opacity);
        applyColours();
        // Data that arrives after the tilt-in still fades in.
        if (shown && !fadeAnimation) { setOpacity(0); void animateOpacity(1, ENTER_MS); }
    }

    // --- fading in and out ----------------------------------------------
    function setOpacity(value: number): void {
        opacity = value;
        const transparent = opacity < 1;
        for (const { material } of buildings) {
            if (material.transparent !== transparent) { material.transparent = transparent; material.needsUpdate = true; }
            material.opacity = opacity;
        }
        const visible = opacity > 0.001;
        edgeMaterial.opacity = EDGE_OPACITY * opacity;
        edgeGroup.visible = visible;
        shadowMaterial.opacity = SHADOW_OPACITY * opacity;
        if (shadowCatcher) shadowCatcher.visible = visible;
        applyOutlineOpacity();
        map.triggerRepaint();
    }

    // --- 2D outlines, shown as the buildings fade -----------------------
    // Same look as the Leaflet layers in map.ts, so the hand-over is seamless.
    let outlineData: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
    /** Basemap fills with a fake-3D offset (`building-top`): the 2D map draws it,
     *  the 3D view (real buildings) doesn't, so it fades with the 2D outlines. */
    const translated: { id: string; value: unknown }[] = [];
    /** Scale every [x, y] offset in a fill-translate value or expression by `k`. */
    const scaleOffsets = (value: unknown, k: number): unknown => {
        if (!Array.isArray(value)) return value;
        if (value.length === 2 && value.every(n => typeof n === 'number')) return value.map(n => n * k);
        if (value[0] === 'literal') return ['literal', scaleOffsets(value[1], k)];
        return value.map(item => scaleOffsets(item, k));
    };
    function applyOutlineOpacity(): void {
        if (!loaded) return;
        const flat = 1 - opacity;
        map.setPaintProperty('outlines3d-fill', 'fill-opacity', ['*', flat, ['case', ['get', 'mapped'], 0.22, 0.35]]);
        map.setPaintProperty('outlines3d-line', 'line-opacity', flat);
        map.setPaintProperty('pedways3d', 'line-opacity', 0.55 * flat);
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
    const meshes = () => buildings.map(building => building.mesh);
    const byMesh = (object: THREE.Object3D) => buildings.find(building => building.mesh === object);

    /** The building under a screen point: the nearest mesh along the camera ray. */
    function pick(point: { x: number; y: number }): Hit | null {
        if (!haveMatrix || !buildings.length || opacity <= 0.001) return null;
        const canvas = map.getCanvas();
        const x = (point.x / canvas.clientWidth) * 2 - 1, y = 1 - (point.y / canvas.clientHeight) * 2;
        const near = new THREE.Vector3(x, y, -1).applyMatrix4(camera.projectionMatrixInverse);
        const far = new THREE.Vector3(x, y, 1).applyMatrix4(camera.projectionMatrixInverse);
        raycaster.set(near, far.sub(near).normalize());
        const hit = raycaster.intersectObjects(meshes(), false)[0];
        const building = hit && byMesh(hit.object);
        return building ? { building, lngLat: toLngLat(hit.point.x, hit.point.y) } : null;
    }

    /** The building whose footprint contains a point: cast straight down onto its roof. */
    function buildingAt(lat: number, lon: number): BuildingMesh | undefined {
        if (!origin) return undefined;
        const at = toModel(lon, lat);
        raycaster.set(new THREE.Vector3(at.x, at.y, 2000), new THREE.Vector3(0, 0, -1));
        const hit = raycaster.intersectObjects(meshes(), false)[0];
        return hit && byMesh(hit.object);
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
            const state = building === end ? 'end'
                : building === start ? 'start'
                    : building.indoor ? 'indoor'
                        : 'base';
            building.material.color.set(COLORS[state]);
            building.material.emissive.setHex(building === hovered ? HOVER_EMISSIVE : 0);
            building.uniforms.uRoofColor.value.set(ROOF_COLORS[state]);
            building.uniforms.uStateTintStrength.value = (state === 'start' || state === 'end') ? 0.30 : 0.46;
        }
        map.triggerRepaint();
    }

    // --- hover and click ------------------------------------------------
    const tip = document.createElement('div');
    tip.className = 'map3d-tip';
    tip.hidden = true;
    container.appendChild(tip);
    let pending: MapMouseEvent | null = null;
    const hover = (event: MapMouseEvent | null) => {
        const hit = event ? pick(event.point) : null;
        const building = hit?.building.data.name ? hit.building : null;
        if (building !== hovered) {
            hovered = building;
            applyColours();
        }
        map.getCanvas().style.cursor = building ? 'pointer' : '';
        if (!building || !event) { tip.hidden = true; return; }
        tip.textContent = building.indoor ? `${building.data.name} · Indoor map` : building.data.name;
        tip.style.transform = `translate(${Math.round(event.point.x)}px, ${Math.round(event.point.y) - 14}px) translate(-50%, -100%)`;
        tip.hidden = false;
    };
    map.on('mousemove', event => {
        if (!pending) requestAnimationFrame(() => { const next = pending; pending = null; hover(next); });
        pending = event;
    });
    map.on('mouseout', () => { pending = null; hover(null); });
    map.on('movestart', () => { tip.hidden = true; });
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

    // --- style, route and markers --------------------------------------
    let routeData = routeGeoJSON([]);
    let loaded = false;
    map.on('load', () => {
        loaded = true;
        const style = map.getStyle();
        const firstSymbol = style.layers.find(item => item.type === 'symbol')?.id;
        for (const item of style.layers) {
            if (!('source-layer' in item) || item['source-layer'] !== 'building') continue;
            // OSM footprints stay as a flat ground fill under the meshes (drawn
            // first, so they cannot z-fight); only fake-3D effects are removed.
            if (item.type === 'fill-extrusion') map.setLayoutProperty(item.id, 'visibility', 'none');
            else if (item.type === 'fill' && item.paint && 'fill-translate' in item.paint) translated.push({ id: item.id, value: item.paint['fill-translate'] });
        }
        map.addSource('outlines3d', { type: 'geojson', data: outlineData });
        const building = ['==', ['get', 'kind'], 'building'] as maplibregl.FilterSpecification;
        map.addLayer({ id: 'outlines3d-fill', type: 'fill', source: 'outlines3d', filter: building,
            paint: { 'fill-color': '#edf2ef' } }, firstSymbol);
        const round = { 'line-join': 'round', 'line-cap': 'round' } as const;
        map.addLayer({ id: 'outlines3d-line', type: 'line', source: 'outlines3d', filter: building, layout: round,
            paint: { 'line-color': ['case', ['get', 'mapped'], '#2c7a56', '#b2c2ba'], 'line-width': ['case', ['get', 'mapped'], 1.6, 1.1] } }, firstSymbol);
        map.addLayer({ id: 'pedways3d', type: 'line', source: 'outlines3d', filter: ['==', ['get', 'kind'], 'pedway'], layout: round,
            paint: { 'line-color': '#2d7a5b', 'line-width': 2.5, 'line-dasharray': [1.6, 2] } }, firstSymbol);
        applyOutlineOpacity();
        map.addSource('route3d', { type: 'geojson', data: routeData });
        const line = { type: 'line', source: 'route3d', layout: { 'line-join': 'round', 'line-cap': 'round' } } as const;
        // The route sits on the ground below the buildings, so walls hide it naturally...
        map.addLayer({ ...line, id: 'route3d-casing', paint: { 'line-color': '#ffffff', 'line-width': 9, 'line-opacity': 0.92 } }, firstSymbol);
        map.addLayer({ ...line, id: 'route3d-line', paint: { 'line-color': ROUTE_COLOR, 'line-width': 5 } }, firstSymbol);
        map.addLayer(layer, firstSymbol);
        // ...and a faint dashed copy above everything shows the parts that run
        // indoors or behind a building (MapLibre draws layers above 3D ones without depth).
        map.addLayer({ ...line, id: 'route3d-hidden', layout: { 'line-join': 'round', 'line-cap': 'butt' },
            paint: { 'line-color': ROUTE_COLOR, 'line-width': 3, 'line-opacity': 0.55, 'line-dasharray': [1.2, 1.4] } });
    });
    fetch(options.dataUrl ?? DATA_URL)
        .then(response => {
            if (!response.ok) throw new Error(`3D buildings failed to load (${response.status})`);
            return response.json() as Promise<RawCampusBuildings>;
        })
        .then(addBuildings)
        .catch((error: unknown) => console.error(error));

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
            map.jumpTo({ center: clampCenter(center, campusBounds), zoom, pitch: 0, bearing: 0 });
            setOpacity(0);
            map.easeTo({ pitch: PITCH, duration: ENTER_MS, easing: ease, animate: motion() });
            void animateOpacity(1, ENTER_MS);
        },
        flatten(snapZoom = zoom => zoom) {
            settleLeave?.(true);
            map.stop();
            hover(null);
            container.style.pointerEvents = 'none';
            returnTo = { center: map.getCenter().toArray() as [number, number], zoom: map.getZoom(), pitch: map.getPitch(), bearing: map.getBearing() };
            const current = (): LeafletView => {
                const view = maplibreToLeaflet({ center: clampCenter(map.getCenter().toArray() as [number, number], campusBounds), zoom: map.getZoom() });
                return { ...view, zoom: snapZoom(view.zoom) };
            };
            const target = current();
            const { center, zoom } = leafletToMaplibre(target);
            if (!motion()) {
                map.jumpTo({ center, zoom, pitch: 0, bearing: 0 });
                setOpacity(0);
                return Promise.resolve(target);
            }
            const flat = map.getPitch() < 0.5 && Math.abs(map.getBearing()) < 0.5 && Math.abs(map.getZoom() - zoom) < 0.01;
            // Part-way into 3D (an interrupted tilt-in), the way back is shorter.
            const duration = Math.max(250, (flat ? FADE_OUT_MS : FLATTEN_MS) * opacity);
            return new Promise(resolve => {
                const settle = (cancelled: boolean) => {
                    if (settleLeave !== settle) return;
                    settleLeave = null;
                    clearTimeout(timer);
                    map.off('moveend', onEnd);
                    resolve(cancelled ? null : current());
                };
                const onEnd = () => settle(false);
                const timer = setTimeout(onEnd, duration * 2 + 500); // only if moveend never comes
                settleLeave = settle;
                if (flat) { void animateOpacity(0, duration).then(onEnd); return; }
                void animateOpacity(0, duration);
                map.once('moveend', onEnd);
                map.easeTo({ center, zoom, pitch: 0, bearing: 0, duration, easing: ease });
            });
        },
        async hide(fade = false) {
            settleLeave?.(true);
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
            // Reverse in about the time already spent leaving.
            const duration = Math.max(250, ENTER_MS * (1 - opacity));
            map.easeTo({ ...(returnTo ?? { pitch: PITCH }), duration, easing: ease, animate: motion() });
            returnTo = null;
            void animateOpacity(1, duration);
        },
        setOutlines(outlines) {
            outlineData = outlines;
            if (loaded) (map.getSource('outlines3d') as GeoJSONSource | undefined)?.setData(outlineData);
        },
        setRoute(lines) {
            routeData = routeGeoJSON(lines);
            if (loaded) (map.getSource('route3d') as GeoJSONSource | undefined)?.setData(routeData);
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
            map.flyTo({
                center: [point.lon, point.lat], zoom: Math.max(map.getZoom(), 17.5),
                pitch: Math.max(map.getPitch(), 50), bearing: map.getBearing(), animate: motion()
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
            map.flyTo({ ...camera, zoom: Math.min((camera.zoom ?? map.getZoom()) - 0.8, maxZoom), pitch: 45, bearing, animate: motion() });
        }
    };
}
