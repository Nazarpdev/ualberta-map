import { IndoorRouter, floorSegments } from './indoor-router.mjs';
import type { GeoPoint, IndoorMapData, IndoorNode, IndoorRoute, RouterPoint } from './indoor-router.mjs';
import { createSubPlan } from './sub-plan.mjs';
import { glideDuration } from './glide.mjs';
import { badgeHtml, OVERLAY_STYLES } from './poi-icons.mjs';
import type { PlanPanes } from './sub-plan.mjs';
import { requestCampusRoute } from './route-client.mjs';
import type { CampusRoute } from './route-client.mjs';
import type * as GeoJSON from 'geojson';

/** A marker the user chose: a campus point, an indoor node or space, or a
 *  click inside a building plan. Only `lat`/`lon` are always present. */
export interface SelectedPoint {
    lat: number;
    lon: number;
    name?: string;
    building?: string;
    floor?: number | null;
    nodeId?: string;
    spaceId?: string;
}

/** One drawn or hidden leg of a full route, in geographic coordinates. */
export interface RouteSegment { floor: number | null; coords: [number, number][]; building: string | null }

/** A floor change on a route: where the stairs are and where they lead. */
export interface RouteTransition {
    building: string;
    from: number;
    to: number;
    text: string;
    stairName: string;
    direction: 'up' | 'down';
    lat: number;
    lon: number;
    toLat: number;
    toLon: number;
}

export interface RouteResult { segments: RouteSegment[]; transitions: RouteTransition[] }

/** An indoor leg from `point` to one entrance portal of the building. */
export interface IndoorOption { portal: RouterPoint; indoor: IndoorRoute; cost: number }

interface EntranceOption { indoor: IndoorRoute; outdoor: [number, number][]; portal: RouterPoint; cost: number }

/** The public shape of a building created by `createIndoorBuilding`. */
export interface IndoorBuilding {
    readonly building: string;
    /** The building's name in the campus data (`IndoorMapData.building`). */
    readonly buildingName: string;
    readonly bounds: L.LatLngBounds;
    readonly avoidSub: boolean;
    readonly router: IndoorRouter;
    readonly floor: number;
    readonly visible: boolean;
    readonly locations: Record<string, [number, number]>;
    route(start: SelectedPoint, end: SelectedPoint, options?: { preferIndoor?: boolean }): Promise<RouteResult>;
    floorName(floor: number): string;
    contains(lat: number, lon: number): boolean;
    refreshLabels(force?: boolean): void;
    indoorOptions(point: SelectedPoint, isStart: boolean): IndoorOption[];
    /** The entrance whose campus door is at (lat, lon), within a couple of metres. */
    portalAt(lat: number, lon: number): RouterPoint | undefined;
    /** The indoor route between two entrance portals, for routes passing through. */
    portalRoute(from: RouterPoint, to: RouterPoint): IndoorRoute | null;
    campusPoint(portal: RouterPoint): GeoPoint;
    indoorSegments(points: RouterPoint[]): RouteSegment[];
    transitionsFor(points: RouterPoint[]): RouteTransition[];
    setFloor(floor: number): void;
    focus(floor?: number): void;
    /** Show `floor` and fly to (lat, lon), or to the whole building without a point. */
    focusPoint(floor: number, lat?: number, lon?: number): void;
    /** Mark floors that carry part of the current route. */
    setRouteFloors(floors: Set<number>): void;
    /** Mark rooms (node or space ids) as selected on the plan. */
    setHighlightedRooms(ids: Set<string>): void;
    setFootprints(features: GeoJSON.Feature[]): void;
    endpoint(name: string): SelectedPoint | null;
    click(lat: number, lon: number): SelectedPoint;
}

export interface IndoorBuildingOptions {
    key: string;
    dataUrl: string;
    panel: HTMLElement | null;
    panes: PlanPanes;
    titlePrefix: string;
    avoidSub: boolean;
}

export async function createIndoorBuilding(
    map: L.Map,
    opts: IndoorBuildingOptions,
    onSelect: (point: SelectedPoint) => void,
    onFloorChange: () => void
): Promise<IndoorBuilding> {
    const { key, dataUrl, panel, panes, titlePrefix, avoidSub } = opts;
    const response = await fetch(dataUrl);
    if (!response.ok) throw new Error(`${titlePrefix} floor plans could not be loaded`);
    const data = (await response.json()) as IndoorMapData;
    const router = new IndoorRouter(data);
    const bounds = L.latLngBounds(data.bounds);
    const routeFloors = new Set<number>();
    let floor = data.floors[0].id, visible = false, outline: [number, number][][] = [], drawnFloor: number | undefined;
    const details = (panel?.querySelector('details') ?? null) as HTMLDetailsElement | null;
    if (window.matchMedia('(max-width: 480px)').matches && details) details.open = false;
    const stairs = L.layerGroup();
    // On a rotatable map (leaflet-rotate), plans turn with the map; icons and labels stay upright.
    map.createPane(panes.plans, map.getPane('rotatePane')).style.zIndex = '410';
    map.createPane(panes.details, map.getPane('norotatePane')).style.zIndex = '430';
    map.createPane(panes.labels, map.getPane('norotatePane')).style.zIndex = '440';
    for (const name of Object.values(panes)) {
        const pane = map.getPane(name)!;
        pane.style.transition = 'opacity 260ms cubic-bezier(0.22, 1, 0.36, 1)';
        pane.style.opacity = '0';
        pane.inert = true;
    }
    const setPlanOpacity = (value: string) => {
        for (const name of Object.values(panes)) {
            const pane = map.getPane(name)!;
            pane.style.opacity = value;
            // Fading rooms must not reopen tooltips as they pass under the pointer.
            pane.inert = value === '0';
        }
    };
    const plan = createSubPlan(map, router, selectRoom, panes);
    function selectRoom(id: string) {
        const node = router.nodes.get(id) ?? router.spaces.get(id);
        if (!node) return;
        if (node.floor !== floor) setFloor(node.floor);
        onSelect({ building: key, nodeId: node.id, spaceId: node.spaceId, floor: node.floor, lat: node.lat, lon: node.lon, name: title(node) });
    }
    const stairsIcon = L.divIcon({ className: 'entrance-icon stair-icon', iconSize: [24, 24], iconAnchor: [12, 12],
        html: badgeHtml(OVERLAY_STYLES.stairs) });
    const text = (value: string): HTMLSpanElement => { const span = document.createElement('span'); span.textContent = value; return span; };
    const title = (node: RouterPoint) => `${titlePrefix}${node.code ? ` ${node.code}` : ''} · ${node.name}`;
    const floorName = (value: number) => data.floors.find(f => f.id === value)!.name;
    function setFloor(value: number) {
        floor = value;
        render(); onFloorChange();
    }
    panel?.querySelectorAll<HTMLElement>('[data-floor]').forEach(button => button.addEventListener('click', () => setFloor(Number(button.dataset.floor))));
    function syncFloorUI() {
        if (!panel) return;
        panel.querySelectorAll<HTMLElement>('[data-floor]').forEach(button => {
            const id = Number(button.dataset.floor);
            button.setAttribute('aria-pressed', String(id === floor));
            if (routeFloors.has(id)) button.classList.add('has-route');
            else button.classList.remove('has-route');
        });
        const label = document.getElementById(`${key}FloorName`) ?? panel.querySelector('strong');
        if (label) label.textContent = `${titlePrefix} · ${floorName(floor)}`;
    }
    function drawShapes() {
        plan.draw(data.floors.find(f => f.id === floor)!);
        syncFloorUI();
    }
    function drawMarkers() {
        stairs.clearLayers();
        for (const node of router.nodes.values()) {
            if (node.floor !== floor) continue;
            if (node.kind === 'stairs') {
                L.marker([node.lat, node.lon], { pane: panes.details, icon: stairsIcon, title: node.name, keyboard: false })
                    .bindTooltip(text(`${node.name} · ${floorName(floor)}`)).addTo(stairs);
            }
        }
        if ((document.getElementById('showStairs') as HTMLInputElement).checked) stairs.addTo(map);
        else map.removeLayer(stairs);
        plan.refreshLabels(true);
    }
    function fadeInPanes() {
        // Labels lay out a frame later, so fade after to include them, not pop them.
        requestAnimationFrame(() => requestAnimationFrame(() => { if (visible) setPlanOpacity('1'); }));
    }
    function render() {
        // Keep hidden layers mounted so Leaflet positions them before zoomanim.
        if (drawnFloor !== floor) {
            drawShapes();
            drawMarkers();
            drawnFloor = floor;
        }
        plan.setVisible(visible);
        if (!visible) {
            panel?.classList.remove('show');
            setPlanOpacity('0');
            plan.closeTooltips();
            stairs.eachLayer(layer => layer.closeTooltip());
            return;
        }
        panel?.classList.add('show');
        const fadingIn = map.getPane(panes.plans)!.style.opacity === '0';
        if (fadingIn) setPlanOpacity('0');
        if (fadingIn) fadeInPanes();
        else setPlanOpacity('1');
    }
    function update() {
        const next = map.getZoom() >= 19 && map.getBounds().intersects(bounds);
        if (next !== visible) { visible = next; render(); }
    }
    map.on('moveend', update);
    map.on('zoom', update);
    map.on('zoomstart', () => {
        // Close rather than just CSS-hide tooltips, so they stay faded after zoom.
        plan.closeTooltips();
        stairs.eachLayer(layer => layer.closeTooltip());
    });
    map.on('zoomend', update);
    // Use the destination view so both fades start during the animation.
    // getBounds() still reports the pre-zoom view here, which can include
    // other buildings when zooming in, so derive the destination bounds.
    map.on('zoomanim', (event: L.ZoomAnimEvent) => {
        const half = map.getSize().divideBy(2);
        const centerPx = map.project(event.center, event.zoom);
        const target = L.latLngBounds(
            map.unproject(centerPx.subtract(half), event.zoom),
            map.unproject(centerPx.add(half), event.zoom));
        const next = event.zoom >= 19 && target.intersects(bounds);
        if (next !== visible) { visible = next; render(); }
        // After setVisible, so labels are only laid out for a visible plan.
        if (visible) plan.zoomTo(event.zoom, event.center);
    });
    document.getElementById('showStairs')!.addEventListener('change', drawMarkers);
    function focusPoint(value: number = floor, lat?: number, lon?: number) {
        if (value !== floor) setFloor(value);
        const target = lat !== undefined && lon !== undefined;
        const center = target ? L.latLng(lat, lon) : bounds.getCenter?.();
        if (!center) return;
        const zoom = target ? Math.max(19.5, map.getZoom?.() ?? 19.5)
            : Math.max(19.25, Math.min(20.25, map.getBoundsZoom ? map.getBoundsZoom(bounds, false, L.point(120, 120)) : 19.5));
        if (map.flyTo) {
            const size = map.getSize?.();
            const ms = size && map.latLngToContainerPoint ? glideDuration(map.latLngToContainerPoint(center).distanceTo(size.divideBy(2)),
                zoom - map.getZoom(), Math.max(size.x, size.y)) : undefined;
            map.flyTo(center, zoom, ms ? { duration: ms / 1000 } : {});
        }
        else map.setView(center, zoom, { animate: true });
    }
    const focus = (value: number = floor) => focusPoint(value);
    map.on('resize', () => { if (window.matchMedia('(max-width: 480px)').matches && details) details.open = false; });
    render();
    update();

    const names = new Map([...router.nodes.values()].filter(n => n.kind === 'room').concat([...router.spaces.values()]).map(n => [title(n), n] as const));
    function inside(lat: number, lon: number): boolean {
        // Use the actual campus footprint rather than its bounding rectangle.
        return outline.some(ring => {
            let result = false;
            for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
                const [xi, yi] = ring[i], [xj, yj] = ring[j];
                if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) result = !result;
            }
            return result;
        });
    }
    async function campusRoute(start: SelectedPoint, end: SelectedPoint, preferIndoor: boolean): Promise<CampusRoute> {
        return requestCampusRoute(start, end, { preferIndoor, avoidSub, avoidBuildings: [data.building] });
    }
    const campusPoint = (portal: RouterPoint): GeoPoint => ({ lat: portal.campus![0], lon: portal.campus![1] });
    const indoorSegments = (points: RouterPoint[]): RouteSegment[] =>
        floorSegments(points, router).map(segment => ({ ...segment, building: key }));
    function transitionsFor(points: RouterPoint[]): RouteTransition[] {
        const transitions: RouteTransition[] = [];
        for (let i = 1; i < points.length; i++) {
            const a = points[i - 1], b = points[i];
            if (a.floor !== b.floor) transitions.push({ building: key, from: a.floor, to: b.floor,
                text: `${a.name}: ${floorName(a.floor)} → ${floorName(b.floor)}`,
                stairName: a.name, direction: b.floor > a.floor ? 'up' : 'down',
                lat: a.lat, lon: a.lon, toLat: b.lat, toLon: b.lon });
        }
        return transitions;
    }
    // Indoor legs from a point on this building to each entrance, ordered from
    // the route start towards the route end. Used for mixed and cross-building
    // routes assembled by the caller.
    function indoorOptions(point: SelectedPoint, isStart: boolean): IndoorOption[] {
        return [...router.nodes.values()].filter(n => n.kind === 'entrance').map(portal => {
            const indoor = isStart ? router.route(point, { nodeId: portal.id }) : router.route({ nodeId: portal.id }, point);
            return indoor ? { portal, indoor, cost: indoor.cost } : null;
        }).filter((option): option is IndoorOption => option !== null);
    }
    const portals = [...router.nodes.values()].filter(n => n.kind === 'entrance' && n.campus);
    function portalAt(lat: number, lon: number): RouterPoint | undefined {
        const metres = (p: RouterPoint) => Math.hypot((p.campus![0] - lat) * 111320,
            (p.campus![1] - lon) * 111320 * Math.cos(lat * Math.PI / 180));
        return portals.find(portal => metres(portal) < 2);
    }
    const portalRoute = (from: RouterPoint, to: RouterPoint) => router.route({ nodeId: from.id }, { nodeId: to.id });
    async function route(start: SelectedPoint, end: SelectedPoint, { preferIndoor = false }: { preferIndoor?: boolean } = {}): Promise<RouteResult> {
        const startIndoor = start.floor != null, endIndoor = end.floor != null;
        if (!startIndoor && !endIndoor) {
            const { coordinates: coords } = await campusRoute(start, end, preferIndoor);
            return { segments: [{ floor: null, coords, building: key }], transitions: [] };
        }
        let indoor: IndoorRoute | undefined;
        let outdoor: [number, number][] = [], entry: RouterPoint | undefined;
        if (startIndoor && endIndoor) indoor = router.route(start, end) ?? undefined;
        else {
            const options = await Promise.all([...router.nodes.values()].filter(n => n.kind === 'entrance').map(async portal => {
                const indoor = startIndoor ? router.route(start, { nodeId: portal.id }) : router.route({ nodeId: portal.id }, end);
                if (!indoor) return null;
                const point = campusPoint(portal);
                const campus = await campusRoute(startIndoor ? point : start, startIndoor ? end : point, preferIndoor);
                const outdoor = campus.coordinates;
                if (!outdoor.length) return null;
                // Compare all entrances using the same indoor preference as the campus leg.
                const cost = indoor.cost + campus.cost;
                return { indoor, outdoor, portal, cost };
            }));
            const best = options.filter((option): option is EntranceOption => option !== null).sort((a, b) => a.cost - b.cost)[0];
            if (best) { indoor = best.indoor; outdoor = best.outdoor; entry = best.portal; }
        }
        if (!indoor) throw new Error(`No mapped route. Select a ${titlePrefix} room or a point on a corridor.`);
        const segments = indoorSegments(indoor.points);
        if (outdoor.length) {
            const connector = [entry!.lat, entry!.lon] as [number, number];
            if (startIndoor) { outdoor.unshift(connector); segments.push({ floor: null, coords: outdoor, building: null }); }
            else { outdoor.push(connector); segments.unshift({ floor: null, coords: outdoor, building: null }); }
        }
        return { segments, transitions: transitionsFor(indoor.points) };
    }
    return {
        building: key, buildingName: data.building, bounds, avoidSub, router, route, floorName, contains: inside, refreshLabels: plan.refreshLabels,
        indoorOptions, portalAt, portalRoute, campusPoint, indoorSegments, transitionsFor,
        get floor() { return floor; },
        get visible() { return visible; },
        setFloor,
        focus,
        focusPoint,
        setRouteFloors(floors) { routeFloors.clear(); floors.forEach(id => routeFloors.add(id)); syncFloorUI(); },
        setHighlightedRooms: plan.setHighlightedRooms,
        setFootprints(features) { outline = features.filter(f => f.properties?.name === data.building && f.geometry.type === 'Polygon').map(f => (f.geometry as GeoJSON.Polygon).coordinates[0] as [number, number][]); },
        locations: Object.fromEntries([...names].map(([name, n]) => [name, [n.lat, n.lon]] as const)),
        endpoint(name) {
            const node = names.get(name);
            return node ? { building: key, nodeId: node.id, spaceId: node.spaceId, floor: node.floor, lat: node.lat, lon: node.lon, name } : null;
        },
        click(lat, lon) {
            if (!inside(lat, lon)) return { lat, lon };
            // Zoomed out, the building is just another campus destination.
            if (!visible) return { lat, lon, name: data.building };
            const point = { building: key, lat, lon, floor, name: `${titlePrefix} · ${floorName(floor)}` };
            if (router.locate(point)) return point;
            const found = router.findSpaceAt(floor, lat, lon);
            if (!found) throw new Error('Select a room or an open indoor area.');
            return { building: key, nodeId: found.id, spaceId: found.spaceId, floor: found.floor, lat: found.lat, lon: found.lon, name: title(found) };
        }
    };
}
