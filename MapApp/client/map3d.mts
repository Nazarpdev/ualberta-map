/** The 3D campus view: a MapLibre map (pitch/rotate) with the real building
 *  meshes drawn by three.js in a custom layer. Loaded on demand by map.ts. */
import * as THREE from 'three';
import type { CustomLayerInterface, CustomRenderMethodInput, GeoJSONSource, Map as MaplibreMap, MapMouseEvent } from 'maplibre-gl';
import {
    clampCenter, leafletToMaplibre, maplibreToLeaflet, normalizeName, parseCampusBuildings, routeGeoJSON
} from './map3d-data.mjs';
import type { Bounds, CampusBuilding, LeafletView, RawCampusBuildings } from './map3d-data.mjs';
import {
    applyMaplibreFilters, defaultLabelFilters, ENTRANCE_MIN_ZOOM_3D
} from './label-filters.mjs';
import { drawBadge, OVERLAY_STYLES, styleBasemapPois } from './poi-icons.mjs';
import type { LabelFilterState } from './label-filters.mjs';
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
    flyToPoint(point: LatLon): void;
    flyToBounds(points: [number, number][], padding: Padding, maxZoom?: number): void;
}

const STYLE_URL = 'https://tiles.openfreemap.org/styles/bright';
const DATA_URL = '/3d/campus-buildings.json';
const ROUTE_COLOR = '#1b6b4b';
const COLORS = { base: '#ece7df', indoor: '#c9e3d1', start: '#3f9a70', end: '#d9483b' } as const;
const HOVER_EMISSIVE = 0x3a3a3a;
const MIN_ZOOM = 14, MAX_ZOOM = 21, PITCH = 60;
const ENTER_MS = 900, FLATTEN_MS = 800, FADE_OUT_MS = 450, FADE_MS = 250;
/** One curve for both the camera and the buildings, so they move together. */
const ease = (t: number): number => t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
const LAYER_ID = 'campus-buildings-3d';

interface BuildingMesh { data: CampusBuilding; mesh: THREE.Mesh; material: THREE.MeshLambertMaterial; indoor: boolean; key: string }
interface Hit { building: BuildingMesh; lngLat: { lat: number; lng: number } }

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
    });

    const motion = () => !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    /** flyTo, with a floor on the duration of short hops (see glide.mts). */
    const glide = (camera: maplibregl.FlyToOptions & { zoom: number }) => {
        const canvas = map.getCanvas();
        const viewport = Math.max(canvas.clientWidth, canvas.clientHeight);
        const from = map.project(map.getCenter()), to = map.project(camera.center ? maplibregl.LngLat.convert(camera.center) : map.getCenter());
        const duration = glideDuration(Math.hypot(to.x - from.x, to.y - from.y), camera.zoom - map.getZoom(), viewport);
        map.flyTo({ ...camera, ...(duration ? { duration } : {}), animate: motion() });
    };

    // --- three.js scene -------------------------------------------------
    const scene = new THREE.Scene();
    const camera = new THREE.Camera();
    const hemi = new THREE.HemisphereLight(0xffffff, 0x8d8a83, 1.9);
    hemi.position.set(0, 0, 1); // model space is z-up
    const sun = new THREE.DirectionalLight(0xffffff, 1.5);
    sun.position.set(-0.45, -0.7, 1); // from the south-west, as the afternoon sun
    scene.add(hemi, sun);
    const buildings: BuildingMesh[] = [];
    const modelMatrix = new THREE.Matrix4();
    /** Building opacity: 0 invisible, 1 solid. */
    let opacity = 0;
    // While fading, a depth-only pass first, so only the front-most surfaces
    // blend (otherwise back walls show through front walls mid-fade).
    const depthOnly = new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide });
    let origin: maplibregl.MercatorCoordinate | null = null, metre = 1;
    let renderer: THREE.WebGLRenderer | null = null;
    let haveMatrix = false;

    /** Compile every shader variant up front (while preloading, invisibly), so the
     *  first switch to 3D doesn't stall on it. */
    let needsWarmUp = true;
    function warmUp(target: THREE.WebGLRenderer): void {
        needsWarmUp = false;
        const sample = buildings[0].material;
        target.resetState();
        for (const transparent of [false, true]) {
            sample.transparent = transparent;
            sample.needsUpdate = true;
            target.compile(scene, camera);
        }
        sample.transparent = opacity < 1;
        sample.needsUpdate = true;
        scene.overrideMaterial = depthOnly;
        target.compile(scene, camera);
        scene.overrideMaterial = null;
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
            camera.projectionMatrix.fromArray(args.defaultProjectionData.mainMatrix as unknown as number[]).multiply(modelMatrix);
            camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
            haveMatrix = true;
            renderer.resetState();
            if (opacity < 1) {
                scene.overrideMaterial = depthOnly;
                renderer.render(scene, camera);
                scene.overrideMaterial = null;
            }
            renderer.render(scene, camera);
        },
        onRemove() { renderer?.dispose(); }
    };

    const toModel = (lng: number, lat: number): THREE.Vector2 => {
        const point = maplibregl.MercatorCoordinate.fromLngLat([lng, lat], 0);
        return new THREE.Vector2((point.x - origin!.x) / metre, -(point.y - origin!.y) / metre);
    };
    const toLngLat = (x: number, y: number): { lat: number; lng: number } => {
        const lngLat = new maplibregl.MercatorCoordinate(origin!.x + x * metre, origin!.y - y * metre, 0).toLngLat();
        return { lat: lngLat.lat, lng: lngLat.lng };
    };

    function addBuildings(raw: RawCampusBuildings): void {
        const data = parseCampusBuildings(raw, message => console.warn(message));
        origin = maplibregl.MercatorCoordinate.fromLngLat(data.origin, 0);
        metre = origin.meterInMercatorCoordinateUnits();
        // Mercator y points south; flipping it here keeps the meshes in
        // east/north/up metres and the overall transform right-handed.
        modelMatrix.makeTranslation(origin.x, origin.y, 0).scale(new THREE.Vector3(metre, -metre, metre));
        for (const item of data.buildings) {
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.BufferAttribute(item.positions, 3));
            geometry.computeVertexNormals(); // non-indexed: one flat normal per face
            geometry.computeBoundingSphere();
            const key = normalizeName(item.name);
            const material = new THREE.MeshLambertMaterial({ color: COLORS.base, side: THREE.DoubleSide });
            const mesh = new THREE.Mesh(geometry, material);
            mesh.matrixAutoUpdate = false;
            scene.add(mesh);
            buildings.push({ data: item, mesh, material, indoor: Boolean(key) && indoorKeys.has(key), key });
        }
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
    function applyFlatOpacity(): void {
        if (!loaded) return;
        const flat = 1 - opacity;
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
            const colour = building === end ? COLORS.end : building === start ? COLORS.start
                : building.indoor ? COLORS.indoor : COLORS.base;
            building.material.color.set(colour);
            building.material.emissive.setHex(building === hovered ? HOVER_EMISSIVE : 0);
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
    let pending: MapMouseEvent | null = null;
    const hover = (event: MapMouseEvent | null) => {
        if (event && loaded && labelFilters.entrances && map.getLayer('entrances3d')) {
            const entrance = map.queryRenderedFeatures(event.point, { layers: ['entrances3d'] })[0];
            const label = entrance?.properties?.label;
            if (typeof label === 'string' && label) {
                if (hovered) { hovered = null; applyColours(); }
                map.getCanvas().style.cursor = 'pointer';
                showTip(label, event.point);
                return;
            }
        }
        const hit = event ? pick(event.point) : null;
        const building = hit?.building.data.name ? hit.building : null;
        if (building !== hovered) {
            hovered = building;
            applyColours();
        }
        map.getCanvas().style.cursor = building ? 'pointer' : '';
        if (!building || !event) { tip.hidden = true; return; }
        showTip(building.indoor ? `${building.data.name} · Indoor map` : building.data.name!, event.point);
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

    // --- style, route, entrances and markers ---------------------------
    let routeData = routeGeoJSON([]);
    let entranceData: GeoJSON.FeatureCollection<GeoJSON.Point> = { type: 'FeatureCollection', features: [] };
    let labelFilters: LabelFilterState = defaultLabelFilters();
    const baseFilters = new Map<string, unknown>();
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
        applyFlatOpacity();
        map.addSource('route3d', { type: 'geojson', data: routeData });
        const line = { type: 'line', source: 'route3d', layout: { 'line-join': 'round', 'line-cap': 'round' } } as const;
        // The route sits on the ground below the buildings, so walls hide it naturally...
        map.addLayer({ ...line, id: 'route3d-casing', paint: { 'line-color': '#ffffff', 'line-width': 9, 'line-opacity': 0.92 } }, firstSymbol);
        map.addLayer({ ...line, id: 'route3d-line', paint: { 'line-color': ROUTE_COLOR, 'line-width': 5 } }, firstSymbol);
        map.addLayer(layer, firstSymbol);
        map.addSource('entrances3d', { type: 'geojson', data: entranceData });
        map.addLayer({ id: 'entrances3d', type: 'symbol', source: 'entrances3d', minzoom: ENTRANCE_MIN_ZOOM_3D,
            layout: { 'icon-image': 'campus-entrance', 'icon-allow-overlap': true, 'icon-ignore-placement': true } }, firstSymbol);
        // ...and a faint dashed copy above everything shows the parts that run
        // indoors or behind a building (MapLibre draws layers above 3D ones without depth).
        map.addLayer({ ...line, id: 'route3d-hidden', layout: { 'line-join': 'round', 'line-cap': 'butt' },
            paint: { 'line-color': ROUTE_COLOR, 'line-width': 3, 'line-opacity': 0.55, 'line-dasharray': [1.2, 1.4] } });
        applyFilters();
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
            map.jumpTo({ center: clampCenter(center, campusBounds), zoom, pitch: 0, bearing: view.bearing ?? 0 });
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
        setEntrances(entrances) {
            entranceData = entrances;
            if (loaded) (map.getSource('entrances3d') as GeoJSONSource | undefined)?.setData(entranceData);
        },
        setLabelFilters(filters) {
            labelFilters = { ...filters };
            if (loaded) applyFilters();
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
