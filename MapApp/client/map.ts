import { createSubMap } from './sub-map.mjs';
import { createCscMap } from './csc-map.mjs';
import { createUcommMap } from './ucomm-map.mjs';
import { requestCampusRoute } from './route-client.mjs';
import type { CampusRoute } from './route-client.mjs';
import type { IndoorBuilding, IndoorOption, RouteResult, RouteSegment, RouteTransition, SelectedPoint } from './indoor-building.mjs';
import type * as GeoJSON from 'geojson';
import type { Map as MaplibreMap } from 'maplibre-gl';
import { toPadding } from './map3d-data.mjs';
import type { Map3d } from './map3d.mjs';
import { buildLrtDetails, buildStreetDetails, installStreetDetails } from './street-details.mjs';
import type { LrtDetailsData, StreetDetailsController, StreetDetailsData } from './street-details.mjs';

const centerLimit = L.latLngBounds(
    [53.5170, -113.5350], // Southwest corner (University Ave / 116 St)
    [53.5310, -113.5150]  // Northeast corner (Saskatchewan Dr / 112 St)
).pad(0.2); // campus + a bit extra; applies to the center so it never changes with zoom

const el = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const labelFor = (value: string): HTMLSpanElement => {
    const span = document.createElement('span');
    span.textContent = value; // plain text: tooltips would otherwise parse names as HTML
    return span;
};

const map = L.map('map', {
    minZoom: 15, maxZoom: 22,
    zoomSnap: 0.25, zoomDelta: 0.5,
    wheelPxPerZoomLevel: 90, wheelDebounceTime: 25,
    zoomAnimationThreshold: 10
}).setView([53.5264, -113.5255], 16); // Start closer
map.on('moveend', () => {
    const center = map.getCenter();
    const clamped = L.latLng(
        Math.min(Math.max(center.lat, centerLimit.getSouth()), centerLimit.getNorth()),
        Math.min(Math.max(center.lng, centerLimit.getWest()), centerLimit.getEast())
    );
    if (!center.equals(clamped)) map.setView(clamped, map.getZoom(), { animate: false });
});
map.zoomControl!.setPosition('bottomright');

const addFallbackTiles = () => L.tileLayer(
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
    {
        maxNativeZoom: 19,
        maxZoom: 22,
        attribution: '&copy; Esri &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    }
).addTo(map);

let streetDetails2d: StreetDetailsController | null = null;
const maplibreGL = (L as unknown as { maplibreGL?: (options: Record<string, unknown>) => L.Layer }).maplibreGL;
if (maplibreGL) {
    try {
        const glLayer = maplibreGL({
            style: 'https://tiles.openfreemap.org/styles/bright',
            updateInterval: 0,
            padding: 0.15
        }).addTo(map) as L.Layer & { _container?: HTMLElement; _glMap?: MaplibreMap; _zooming?: boolean; _update?: () => void };
        if (glLayer._glMap) {
            streetDetails2d = installStreetDetails(glLayer._glMap);
        }
        // Keep the GL container pinned to the viewport during Leaflet flyTo zoom frames.
        map.on('zoom', () => {
            if (!glLayer._container || !glLayer._zooming) return;
            const offset = map.getSize().multiplyBy(0.15);
            const topLeft = map.containerPointToLayerPoint([0, 0]).subtract(offset);
            L.DomUtil.setPosition(glLayer._container, L.point(Math.round(topLeft.x), Math.round(topLeft.y)));
        });
    } catch {
        addFallbackTiles();
    }
} else {
    addFallbackTiles();
}

let locations: Record<string, [number, number]> = {};
const indoorBuildings: IndoorBuilding[] = [];
const campusEntrances: L.Marker[] = [];
let startPoint: SelectedPoint | null = null, endPoint: SelectedPoint | null = null, routeResult: RouteResult | null = null;
let requestVersion = 0;
let lastVisKey = '';
interface StepRow { transition: RouteTransition; building: IndoorBuilding; button: HTMLButtonElement }
let stepRows: StepRow[] = [];
let returnRow: { button: HTMLButtonElement; building: IndoorBuilding; floor: number } | null = null;
/** The 3D view, created (and three.js downloaded) on the first switch to 3D. */
let view3d: Map3d | null = null;
/** The building outlines and pedways, for the 3D view to cross-fade with its buildings. */
let outlines3d: GeoJSON.FeatureCollection | null = null;
/** High-zoom campus street details shared between the 2D and 3D MapLibre maps. */
let streetDetailsData: StreetDetailsData | null = null;
let lrtDetailsData: LrtDetailsData | null = null;
const routeLayer = L.layerGroup().addTo(map);
const markerLayer = L.layerGroup().addTo(map);
// Shared with the 3D map's markers.
const START_MARKER = '<svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">'
    + '<circle cx="13" cy="13" r="10.5" fill="#fff" stroke="#fff" stroke-width="2"/>'
    + '<circle cx="13" cy="13" r="8" fill="#fff" stroke="#1b6b4b" stroke-width="3.5"/>'
    + '<circle cx="13" cy="13" r="3.5" fill="#1b6b4b"/></svg>';
const END_MARKER = '<svg width="34" height="44" viewBox="0 0 36 46" aria-hidden="true">'
    + '<path d="M18 2C10 2 4 8 4 16c0 10 14 26 14 26s14-16 14-26C32 8 26 2 18 2Z" fill="#d9483b" stroke="#fff" stroke-width="2.5"/>'
    + '<circle cx="18" cy="16" r="6" fill="#fff"/></svg>';
const startIcon = L.divIcon({ className: 'selection-marker', iconSize: [26, 26], iconAnchor: [13, 13], html: START_MARKER });
const endIcon = L.divIcon({ className: 'selection-marker', iconSize: [34, 44], iconAnchor: [17, 42], html: END_MARKER });
map.createPane('routes'); map.getPane('routes')!.style.zIndex = '450';
for (const create of [createSubMap, createCscMap, createUcommMap]) {
    try {
        indoorBuildings.push(await create(map, selectPoint, renderRoute));
    } catch (error) {
        console.error(error);
    }
}
if (!indoorBuildings.length) el<HTMLInputElement>('showStairs').disabled = true;

const buildingOf = (key: string | null | undefined): IndoorBuilding | undefined =>
    key ? indoorBuildings.find(building => building.building === key) : undefined;
const buildingFor = (point: SelectedPoint | null | undefined): IndoorBuilding | undefined => buildingOf(point?.building);
const visKey = (): string => indoorBuildings.map(building => `${building.building}:${building.visible}:${building.floor}`).join('|');
lastVisKey = visKey();

function setupAutocomplete(input: HTMLInputElement) {
    let matches: string[] = [];
    let activeIndex = -1;

    const list = document.createElement('div');
    list.className = 'ac-list';
    list.style.display = 'none';
    input.parentElement!.appendChild(list);

    const close = () => {
        list.style.display = 'none';
        activeIndex = -1;
    };

    const render = () => {
        list.innerHTML = '';
        matches.forEach((name, i) => {
            const item = document.createElement('div');
            item.className = 'ac-item' + (i === activeIndex ? ' ac-active' : '');
            item.textContent = name;
            item.addEventListener('mousedown', (e) => {
                e.preventDefault(); // keep focus on the input
                input.value = name;
                close();
                updateClear();
            });
            list.appendChild(item);
        });
        list.style.display = matches.length ? 'block' : 'none';
    };

    input.addEventListener('input', () => {
        const q = input.value.trim().toLowerCase();
        if (!q) { matches = []; close(); return; }
        matches = Object.keys(locations)
            .filter(n => n.toLowerCase().includes(q))
            .sort((a, b) => a.toLowerCase().indexOf(q) - b.toLowerCase().indexOf(q))
            .slice(0, 10);
        activeIndex = matches.length ? 0 : -1; // highlight top result by default
        render();
    });

    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            if (!matches.length) return;
            e.preventDefault();
            input.value = matches[activeIndex >= 0 ? activeIndex : 0];
            close();
            updateClear();
        } else if (e.key === 'ArrowDown' && matches.length) {
            e.preventDefault();
            activeIndex = (activeIndex + 1) % matches.length;
            render();
        } else if (e.key === 'ArrowUp' && matches.length) {
            e.preventDefault();
            activeIndex = (activeIndex - 1 + matches.length) % matches.length;
            render();
        } else if (e.key === 'Escape') {
            close();
        }
    });

    input.addEventListener('blur', close);
}

fetch('/api/locations')
    .then(res => res.json())
    .then((data: Record<string, [number, number]>) => {
        locations = Object.assign({}, data, ...indoorBuildings.map(building => building.locations));
        setupAutocomplete(el<HTMLInputElement>('startLoc'));
        setupAutocomplete(el<HTMLInputElement>('endLoc'));
    });

const entranceLayer = L.layerGroup();
let entrancesOn = false;
const entranceIcon = L.divIcon({
    className: 'entrance-icon',
    html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 21V3h14v18M3 21h18M8 21V6l8-1v16"/><path d="M12 13h1"/></svg>',
    iconSize: [22, 22],
    iconAnchor: [11, 11]
});
const isEntrance = (feature: GeoJSON.Feature): boolean => feature.geometry?.type === 'Point'
    && Boolean(feature.properties?.entrance) && feature.properties!.entrance !== 'no';
const isBuildingOutline = (feature: GeoJSON.Feature): boolean =>
    (feature.geometry?.type === 'Polygon' || feature.geometry?.type === 'MultiPolygon') && Boolean(feature.properties?.building);
/** Bridges, tunnels and indoor corridors that join buildings. */
const isPedway = (feature: GeoJSON.Feature): boolean => {
    const tags = feature.properties ?? {};
    return feature.geometry?.type === 'LineString' && (['yes', 'corridor'].includes(tags.indoor)
        || ['yes', 'pedestrian'].includes(tags.bridge) || tags.man_made === 'bridge' || ['yes', 'covered'].includes(tags.tunnel));
};

/** Entrances only help once the map is close enough to tell them apart. */
function syncEntrances(): void {
    const wanted = el<HTMLInputElement>('showEntrances').checked && map.getZoom() >= 17.5;
    if (wanted === entrancesOn) return;
    entrancesOn = wanted;
    if (wanted) entranceLayer.addTo(map);
    else map.removeLayer(entranceLayer);
}
el<HTMLInputElement>('showEntrances').addEventListener('change', syncEntrances);

function resolveName(name: string): SelectedPoint | null {
    const indoor = indoorBuildings.map(building => building.endpoint(name)).find(Boolean);
    if (indoor) return indoor;
    const location = locations[name];
    return location ? { lat: location[0], lon: location[1], name } : null;
}

fetch('/campus-lrt.geojson')
    .then(res => (res.ok ? res.json() as Promise<GeoJSON.FeatureCollection> : null))
    .then(raw => {
        if (!raw) return;
        lrtDetailsData = buildLrtDetails(raw);
        if (streetDetailsData) {
            streetDetailsData = { ...streetDetailsData, ...lrtDetailsData };
            streetDetails2d?.setData(streetDetailsData);
            view3d?.setStreetData(streetDetailsData);
        } else {
            streetDetails2d?.setLrtData(lrtDetailsData);
        }
    })
    .catch((error: unknown) => console.warn('LRT track details skipped:', error));

fetch('/map.geojson')
    .then(res => {
        if (!res.ok) throw new Error(`Map data failed to load (${res.status})`);
        return res.json();
    })
    .then(async (data: GeoJSON.FeatureCollection) => {
        // Show the same corrected doors and connections used by campus routing.
        const response = await fetch('/routing-overrides.geojson');
        if (!response.ok) throw new Error(`Map corrections failed to load (${response.status})`);
        const corrections = (await response.json()) as { features: GeoJSON.Feature[] };
        const replaced = new Set(corrections.features.map(feature => feature.properties?.['@id']).filter(Boolean));
        return { ...data, features: [
            ...data.features.filter(feature => !replaced.has(feature.properties?.['@id'])),
            ...corrections.features
        ] } as GeoJSON.FeatureCollection;
    })
    .then((data: GeoJSON.FeatureCollection) => {
        indoorBuildings.forEach(building => building.setFootprints(data.features));
        streetDetailsData = buildStreetDetails(data);
        if (lrtDetailsData) streetDetailsData = { ...streetDetailsData, ...lrtDetailsData };
        streetDetails2d?.setData(streetDetailsData);
        view3d?.setStreetData(streetDetailsData);
        const mapped = new Set(indoorBuildings.map(building => building.buildingName));
        outlines3d = { type: 'FeatureCollection', features: data.features.flatMap(feature => {
            const kind = isBuildingOutline(feature) ? 'building' : isPedway(feature) ? 'pedway' : null;
            return kind ? [{ ...feature, properties: { kind, mapped: mapped.has(feature.properties?.name) } }] : [];
        }) };
        view3d?.setOutlines(outlines3d);
        // Only buildings, pedways and entrances are drawn; raw road and path
        // geometry would just be noise on top of the basemap.
        const buildings: L.GeoJSON = L.geoJSON(data, {
            filter: isBuildingOutline,
            style: (feature?: GeoJSON.Feature): L.PathOptions => mapped.has(feature?.properties?.name)
                ? { color: '#2c7a56', weight: 1.6, fillColor: '#edf2ef', fillOpacity: 0.22 }
                : { color: '#b2c2ba', weight: 1.1, fillColor: '#edf2ef', fillOpacity: 0.35 },
            onEachFeature: (feature: GeoJSON.Feature, layer: L.Layer) => {
                const name = feature.properties?.name as string | undefined;
                if (!name) return;
                layer.bindTooltip(labelFor(mapped.has(name) ? `${name} · Indoor map` : name), { sticky: true, direction: 'top' });
                layer.on({
                    mouseover: () => { if (map.getZoom() < 19) (layer as L.Path).setStyle({ weight: 2, fillOpacity: 0.6 }); },
                    mouseout: () => buildings.resetStyle(layer),
                    click: (event: L.LeafletMouseEvent) => {
                        // Zoomed in, clicks belong to the indoor plan and the map handler.
                        if (map.getZoom() >= 19) return;
                        L.DomEvent.stopPropagation(event);
                        selectPoint(resolveName(name) ?? { lat: event.latlng.lat, lon: event.latlng.lng, name });
                    }
                });
            }
        }).addTo(map);
        L.geoJSON(data, {
            filter: isPedway,
            style: { color: '#2d7a5b', weight: 2.5, opacity: 0.55, dashArray: '4 5', interactive: false }
        }).addTo(map);
        L.geoJSON(data, {
            filter: isEntrance,
            pointToLayer: (feature: GeoJSON.Feature, latlng: L.LatLng) => {
                const type = feature.properties!.entrance as string;
                const label = feature.properties!.name || (type === 'yes' ? 'Entrance' : `${type.charAt(0).toUpperCase()}${type.slice(1)} entrance`);
                const marker = L.marker(latlng, {
                    icon: entranceIcon,
                    title: label,
                    keyboard: false,
                    zIndexOffset: -1000,
                    bubblingMouseEvents: true
                }).bindTooltip(labelFor(label), { direction: 'top', offset: [0, -10] });
                campusEntrances.push(marker);
                return marker;
            }
        }).addTo(entranceLayer);
        syncEntrances();
        renderRoute();
    })
    .catch((error: unknown) => {
        console.error(error);
        const toggle = el<HTMLInputElement>('showEntrances');
        toggle.checked = false;
        toggle.disabled = true;
        toggle.parentElement!.title = 'Entrance data could not be loaded. Refresh to try again.';
    });

function smoothCoords(coords: [number, number][], radius = 5, arcSteps = 8): [number, number][] {
    if (coords.length < 3) return coords;
    const smooth: [number, number][] = [coords[0]];
    for (let i = 1; i < coords.length - 1; i++) {
        const [lat0, lon0] = coords[i - 1];
        const [lat1, lon1] = coords[i];
        const [lat2, lon2] = coords[i + 1];
        // Work in metres around the vertex so the curve size stays fixed
        // instead of scaling with the adjoining segment lengths.
        const kx = 111320 * Math.cos(lat1 * Math.PI / 180), ky = 111320;
        const v1x = (lon1 - lon0) * kx, v1y = (lat1 - lat0) * ky;
        const v2x = (lon2 - lon1) * kx, v2y = (lat2 - lat1) * ky;
        const len1 = Math.hypot(v1x, v1y), len2 = Math.hypot(v2x, v2y);
        if (len1 < 1e-6 || len2 < 1e-6) {
            smooth.push(coords[i]);
            continue;
        }
        const angle = Math.abs(Math.atan2(v1x * v2y - v1y * v2x, v1x * v2x + v1y * v2y));
        if (angle < 0.15) {
            smooth.push(coords[i]);
            continue;
        }
        const r = Math.min(radius, len1 / 2, len2 / 2);
        const ax = -v1x / len1 * r, ay = -v1y / len1 * r;
        const bx = v2x / len2 * r, by = v2y / len2 * r;
        // Quadratic bezier with the original vertex as control: tangent-smooth
        // and hugging the corner instead of cutting across it.
        for (let j = 0; j <= arcSteps; j++) {
            const t = j / arcSteps;
            const mx = (1 - t) * (1 - t) * ax + 2 * (1 - t) * t * 0 + t * t * bx;
            const my = (1 - t) * (1 - t) * ay + 2 * (1 - t) * t * 0 + t * t * by;
            smooth.push([lat1 + my / ky, lon1 + mx / kx]);
        }
    }
    smooth.push(coords[coords.length - 1]);
    return smooth;
}
const ROUTE_COLOR = '#1b6b4b';
const compact = (): boolean => window.matchMedia('(max-width: 640px)').matches;
const arrowOf = (transition: RouteTransition): string => transition.direction === 'up' ? '↑' : '↓';

/** A clickable label centred on a map coordinate, drawn above the route. */
function pill(latlng: L.LatLngExpression, className: string, text: string, tip: string, onClick: () => void): void {
    const label = document.createElement('span');
    label.className = className;
    label.textContent = text;
    L.marker(latlng, {
        pane: 'routes', zIndexOffset: 500,
        icon: L.divIcon({ className: 'pill-anchor', iconSize: [0, 0], html: label })
    }).on('click', onClick).bindTooltip(labelFor(tip), { direction: 'top', offset: [0, -14] }).addTo(routeLayer);
}

function renderRoute(): void {
    lastVisKey = visKey();
    routeLayer.clearLayers(); markerLayer.clearLayers();
    for (const marker of campusEntrances) {
        const point = marker.getLatLng();
        const hidden = indoorBuildings.some(building => building.visible && building.floor !== 1 && building.contains(point.lat, point.lng));
        marker.setOpacity(hidden ? 0 : 1);
        const element = marker.getElement();
        if (element) element.style.pointerEvents = hidden ? 'none' : '';
    }
    const segments = routeResult?.segments ?? [], transitions = routeResult?.transitions ?? [];
    for (const segment of segments) {
        const building = buildingOf(segment.building);
        // Indoors, a tight radius keeps corners hugging the hallway.
        const coords = smoothCoords(segment.coords, segment.floor != null ? 1.0 : 3.5);
        const line: L.PolylineOptions = { pane: 'routes', interactive: false, lineJoin: 'round', lineCap: 'round' };
        if (segment.floor != null && building?.visible && segment.floor !== building.floor) {
            // Another floor of the visible plan: a faint ghost, not a second route.
            L.polyline(coords, { ...line, color: ROUTE_COLOR, weight: 3.5, opacity: 0.22, dashArray: '4 7' }).addTo(routeLayer);
        } else {
            L.polyline(coords, { ...line, color: '#ffffff', weight: 8, opacity: 0.92 }).addTo(routeLayer);
            L.polyline(coords, { ...line, color: ROUTE_COLOR, weight: 4.5 }).addTo(routeLayer);
        }
    }
    for (const t of transitions) {
        const building = buildingOf(t.building);
        if (!building?.visible) continue;
        if (t.from === building.floor) {
            const to = building.floorName(t.to);
            pill([t.lat, t.lon], 'route-stair-badge', `${arrowOf(t)} ${to}`,
                `${t.stairName}: go ${t.direction} to ${to} — click to switch`, () => building.focusPoint(t.to, t.toLat, t.toLon));
        }
        if (t.to === building.floor) {
            const from = building.floorName(t.from);
            pill([t.toLat, t.toLon], 'route-stair-badge route-stair-arrival', `${arrowOf(t)} From ${from}`,
                `${t.stairName}: arrive from ${from} — click to go back`, () => building.focusPoint(t.from, t.lat, t.lon));
        }
    }
    for (const [point, icon, label, kind] of [[startPoint, startIcon, 'Start', 'start'], [endPoint, endIcon, 'Dest', 'end']] as const) {
        if (!point) continue;
        const building = buildingFor(point), floor = point.floor ?? null;
        if (floor == null || !building?.visible || floor === building.floor)
            L.marker([point.lat, point.lon], { icon, title: point.name ?? 'Selected location' }).addTo(markerLayer);
        else
            pill([point.lat, point.lon], `route-floor-pill is-${kind}`, `${label} · ${building.floorName(floor)}`,
                `${kind === 'start' ? 'Start' : 'Destination'} is on ${building.floorName(floor)} — click to switch`,
                () => building.focusPoint(floor, point.lat, point.lon));
    }
    for (const building of indoorBuildings) {
        building.setRouteFloors(new Set(segments.flatMap(s => s.building === building.building && s.floor != null ? [s.floor] : [])));
        building.setHighlightedRooms(new Set([startPoint, endPoint]
            .flatMap(p => p?.building === building.building ? [p.spaceId ?? p.nodeId] : [])
            .filter((id): id is string => Boolean(id))));
        building.refreshLabels(true);
    }
    updateSteps(); updateClear();
    sync3d();
}

function setStatus(message: string, isError = false): void {
    const status = el('routeStatus');
    status.textContent = message;
    status.hidden = !message;
    status.className = isError ? 'route-status is-error' : 'route-status';
}

function updateClear(): void {
    el('clearBtn').hidden = !(startPoint || endPoint || el<HTMLInputElement>('startLoc').value || el<HTMLInputElement>('endLoc').value);
}

function clearSteps(): void {
    el('routeSteps').replaceChildren();
    stepRows = []; returnRow = null;
}

function routeMetres(segments: RouteSegment[]): number {
    let total = 0;
    for (const { coords } of segments) {
        for (let i = 1; i < coords.length; i++) {
            const [lat0, lon0] = coords[i - 1], [lat1, lon1] = coords[i];
            total += Math.hypot((lat1 - lat0) * 111320, (lon1 - lon0) * 111320 * Math.cos(lat1 * Math.PI / 180));
        }
    }
    return total;
}

/** The distance, walking time and one button per stair or lift change. */
function buildSteps(result: RouteResult): void {
    clearSteps();
    const container = el('routeSteps');
    const metres = routeMetres(result.segments);
    // Walk at ~80 m/min, with each floor change costing about 12 m.
    const minutes = Math.max(1, Math.round((metres + 12 * result.transitions.length) / 80));
    const summary = document.createElement('div');
    summary.className = 'route-summary';
    summary.textContent = `${metres >= 1000 ? `${(metres / 1000).toFixed(1)} km` : `${Math.max(10, Math.round(metres / 10) * 10)} m`} · ${minutes} min walk`;
    container.appendChild(summary);
    for (const transition of result.transitions) {
        const building = buildingOf(transition.building);
        if (!building) continue;
        const button = document.createElement('button');
        button.className = 'route-step';
        button.textContent = `${arrowOf(transition)} ${transition.stairName} · ${building.floorName(transition.from)} → ${building.floorName(transition.to)}`;
        button.onclick = () => in2d(() => building.focusPoint(transition.to, transition.toLat, transition.toLon));
        container.appendChild(button);
        stepRows.push({ transition, building, button });
    }
    const building = buildingFor(startPoint);
    if (building && startPoint?.floor != null && stepRows.length) {
        const floor = startPoint.floor, point = startPoint;
        const button = document.createElement('button');
        button.className = 'route-return';
        button.textContent = `Return to ${building.floorName(floor)}`;
        button.onclick = () => in2d(() => building.focusPoint(floor, point.lat, point.lon));
        container.appendChild(button);
        returnRow = { button, building, floor };
    }
}

/** Mark the stair to take next on the floor being viewed. */
function updateSteps(): void {
    const next = stepRows.find(({ transition, building }) => building.visible && transition.from === building.floor);
    for (const row of stepRows) {
        if (row === next) row.button.classList.add('is-next');
        else row.button.classList.remove('is-next');
        row.button.setAttribute('aria-current', row === next ? 'step' : 'false');
    }
    if (returnRow) returnRow.button.hidden = !returnRow.building.visible || returnRow.building.floor === returnRow.floor;
}

/** The campus router treats buildings as open space and cuts straight between
 *  doors. Where an outdoor leg enters a mapped building at one entrance and
 *  leaves by another, replace that cut with the indoor route between them. */
function throughBuildings(result: RouteResult): RouteResult {
    const segments: RouteSegment[] = [], transitions: RouteTransition[] = [];
    const pending = [...result.transitions];
    let previous: RouteSegment | undefined;
    for (const segment of result.segments) {
        // Consecutive floors of one building's own route are joined by the next listed transition.
        if (segment.floor !== null && previous?.floor != null && previous.building === segment.building && pending.length)
            transitions.push(pending.shift()!);
        previous = segment;
        if (segment.floor !== null) { segments.push(segment); continue; }
        const coords = segment.coords;
        let outdoor: [number, number][] = [];
        for (let i = 0; i < coords.length; i++) {
            outdoor.push(coords[i]);
            const passage = passageFrom(coords, i);
            if (!passage) continue;
            const { building, from, to, indoor, end } = passage;
            outdoor.push([from.lat, from.lon]);
            segments.push({ ...segment, coords: outdoor });
            segments.push(...building.indoorSegments(indoor.points));
            transitions.push(...building.transitionsFor(indoor.points));
            // Resume at the exit door; the next iteration re-adds coords[end] and may
            // start another passage there, e.g. into an adjoining building.
            outdoor = [[to.lat, to.lon]];
            i = end - 1;
        }
        if (outdoor.length) segments.push({ ...segment, coords: outdoor });
    }
    return { segments, transitions: [...transitions, ...pending] };
}

/** A building passage starting at entrance coords[i]: the route stays inside
 *  the building until it reaches a different entrance of the same building. */
function passageFrom(coords: [number, number][], i: number) {
    for (const building of indoorBuildings) {
        const from = building.portalAt(...coords[i]);
        if (!from || i + 1 >= coords.length) continue;
        const [a, b] = [coords[i], coords[i + 1]];
        if (!building.contains((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)) continue;
        for (let j = i + 1; j < coords.length; j++) {
            const to = building.portalAt(...coords[j]);
            if (to && to.id !== from.id) {
                const indoor = building.portalRoute(from, to);
                return indoor ? { building, from, to, indoor, end: j } : null;
            }
            if (!building.contains(...coords[j])) break;
        }
    }
    return null;
}

interface CrossOption { start: IndoorOption; end: IndoorOption; campus: CampusRoute; cost: number }

async function crossBuildingRoute(startBuilding: IndoorBuilding, endBuilding: IndoorBuilding, preferIndoor: boolean): Promise<RouteResult> {
    const starts = startBuilding.indoorOptions(startPoint as SelectedPoint, true);
    const ends = endBuilding.indoorOptions(endPoint as SelectedPoint, false);
    const options = await Promise.all(starts.flatMap(start =>
        ends.map(async (end): Promise<CrossOption | null> => {
            const from = startBuilding.campusPoint(start.portal);
            const to = endBuilding.campusPoint(end.portal);
            const campus = await requestCampusRoute(from, to, {
                preferIndoor, avoidSub: startBuilding.avoidSub || endBuilding.avoidSub,
                avoidBuildings: [startBuilding.buildingName, endBuilding.buildingName]
            });
            if (!campus.coordinates.length) return null;
            return { start, end, campus, cost: start.cost + campus.cost + end.cost };
        })));
    const best = options.filter((option): option is CrossOption => option !== null).sort((a, b) => a.cost - b.cost)[0];
    if (!best) throw new Error('No mapped route found.');
    const outdoor = [[best.start.portal.lat, best.start.portal.lon], ...best.campus.coordinates,
        [best.end.portal.lat, best.end.portal.lon]] as [number, number][];
    return {
        segments: [
            ...startBuilding.indoorSegments(best.start.indoor.points),
            { floor: null, coords: outdoor, building: null },
            ...endBuilding.indoorSegments(best.end.indoor.points)
        ],
        transitions: [
            ...startBuilding.transitionsFor(best.start.indoor.points),
            ...endBuilding.transitionsFor(best.end.indoor.points)
        ]
    };
}

/** Padding that keeps the route clear of the planner card (and the floor panel). */
function fitPadding(indoor: boolean): { paddingTopLeft: [number, number]; paddingBottomRight: [number, number] } {
    return compact()
        ? { paddingTopLeft: [24, 250], paddingBottomRight: [24, 70] }
        : { paddingTopLeft: [400, 60], paddingBottomRight: [indoor ? 290 : 70, 60] };
}

function frame(bounds: L.LatLngBounds, maxZoom: number, indoor: boolean): void {
    const options: L.FitBoundsOptions = { ...fitPadding(indoor), maxZoom };
    if (typeof map.flyToBounds === 'function') map.flyToBounds(bounds, options);
    else map.fitBounds(bounds, options);
}

function frameRoute(result: RouteResult, startBuilding?: IndoorBuilding, endBuilding?: IndoorBuilding): void {
    const bounds = L.latLngBounds(result.segments.flatMap(segment => segment.coords));
    const showFloor = (building: IndoorBuilding | undefined, point: SelectedPoint | null) => {
        if (building && point?.floor != null) building.setFloor(point.floor);
    };
    const indoor = startBuilding ?? endBuilding;
    if (!indoor) return frame(bounds, 19, false);
    if (startBuilding && endBuilding && startBuilding !== endBuilding) {
        showFloor(startBuilding, startPoint); showFloor(endBuilding, endPoint);
        return frame(bounds, 19, true);
    }
    const floor = (startBuilding ? startPoint : endPoint)?.floor ?? undefined;
    if (!startBuilding || !endBuilding) {
        // Campus to building: show the whole walk, ending on the building's floor.
        showFloor(indoor, startBuilding ? startPoint : endPoint);
        return frame(bounds, 19.5, true);
    }
    const { paddingTopLeft: [left, top], paddingBottomRight: [right, bottom] } = fitPadding(true);
    const zoom = typeof map.getBoundsZoom === 'function' ? map.getBoundsZoom(bounds, false, L.point(left + right, top + bottom)) : 0;
    if (zoom < 19.25) return indoor.focus(floor);
    showFloor(indoor, startPoint);
    frame(bounds, 20.25, true);
}

async function calculateRoute(): Promise<void> {
    const version = ++requestVersion;
    routeResult = null; clearSteps(); renderRoute();
    setStatus('Calculating route…');
    try {
        let result: RouteResult;
        const preferIndoor = el<HTMLInputElement>('preferIndoor').checked;
        const startBuilding = buildingFor(startPoint), endBuilding = buildingFor(endPoint);
        if (startBuilding && endBuilding && startBuilding !== endBuilding)
            result = await crossBuildingRoute(startBuilding, endBuilding, preferIndoor);
        else if (startBuilding || endBuilding)
            result = await (startBuilding ?? endBuilding!).route(startPoint as SelectedPoint, endPoint as SelectedPoint, { preferIndoor });
        else {
            const route = await requestCampusRoute(startPoint as SelectedPoint, endPoint as SelectedPoint, { preferIndoor });
            result = { segments: [{ floor: null, coords: route.coordinates, building: null }], transitions: [] };
        }
        if (version !== requestVersion) return;
        routeResult = throughBuildings(result);
        if (!routeResult.segments.some(segment => segment.coords.length)) throw new Error('No mapped route found.');
        buildSteps(routeResult);
        setStatus('');
        if (in3d()) frame3d(routeResult);
        else frameRoute(routeResult, startBuilding, endBuilding);
        renderRoute();
    } catch (error) {
        if (version !== requestVersion) return;
        routeResult = null; clearSteps(); renderRoute();
        setStatus(error instanceof Error && error.message ? error.message : 'No mapped route found.', true);
    }
}

function samePoint(a: SelectedPoint, b: SelectedPoint): boolean {
    if (a.building !== b.building || a.floor !== b.floor) return false;
    const aId = a.nodeId ?? a.spaceId, bId = b.nodeId ?? b.spaceId;
    if (aId && bId) return aId === bId;
    const dLat = (a.lat - b.lat) * 111320;
    const dLon = (a.lon - b.lon) * 111320 * Math.cos(a.lat * Math.PI / 180);
    return Math.hypot(dLat, dLon) < (a.floor != null ? 0.5 : 10);
}

function selectPoint(point: SelectedPoint): void {
    setStatus('');
    if (startPoint && !endPoint && samePoint(point, startPoint)) {
        ++requestVersion;
        startPoint = null; routeResult = null;
        el<HTMLInputElement>('startLoc').value = '';
        clearSteps();
        renderRoute();
        return;
    }
    if (!startPoint || endPoint) {
        ++requestVersion;
        startPoint = point; endPoint = null; routeResult = null;
        el<HTMLInputElement>('startLoc').value = point.name ?? '';
        el<HTMLInputElement>('endLoc').value = '';
        clearSteps();
        renderRoute();
        if (in3d()) view3d?.flyToPoint(point);
    } else {
        endPoint = point;
        el<HTMLInputElement>('endLoc').value = point.name ?? '';
        void calculateRoute();
    }
}

function clearAll(): void {
    ++requestVersion;
    startPoint = null; endPoint = null; routeResult = null;
    el<HTMLInputElement>('startLoc').value = '';
    el<HTMLInputElement>('endLoc').value = '';
    clearSteps(); setStatus('');
    renderRoute();
}

function clickAt(lat: number, lng: number): void {
    try {
        const building = indoorBuildings.find(item => item.contains(lat, lng));
        selectPoint(building ? building.click(lat, lng) : { lat, lon: lng });
    } catch (error) {
        setStatus(error instanceof Error ? error.message : 'Select a room or an open indoor area.', true);
    }
}
map.on('click', (event: L.LeafletMouseEvent) => clickAt(event.latlng.lat, event.latlng.lng));

/** Mirror the route, markers and start/destination buildings into the 3D view. */
function sync3d(): void {
    if (!view3d) return;
    view3d.setRoute((routeResult?.segments ?? []).map(segment => smoothCoords(segment.coords, segment.floor != null ? 1.0 : 3.5)));
    view3d.setMarkers(startPoint, endPoint);
    const target = (point: SelectedPoint | null) => point && { lat: point.lat, lon: point.lon, name: buildingFor(point)?.buildingName ?? point.name };
    view3d.setHighlights({ start: target(startPoint), end: target(endPoint) });
}

function frame3d(result: RouteResult): void {
    view3d?.flyToBounds(result.segments.flatMap(segment => segment.coords), toPadding(fitPadding(false)), 18);
}

const toggle3d = el<HTMLButtonElement>('toggle3d');
function updateToggle(on: boolean): void {
    toggle3d.setAttribute('aria-pressed', String(on));
    toggle3d.title = on ? 'Back to the 2D map' : 'Show 3D buildings';
}

async function load3d(): Promise<Map3d> {
    const { createMap3d } = await import('./map3d.mjs');
    const view = createMap3d({
        container: el('map3d'),
        campusBounds: { west: centerLimit.getWest(), south: centerLimit.getSouth(), east: centerLimit.getEast(), north: centerLimit.getNorth() },
        indoorNames: indoorBuildings.map(building => building.buildingName),
        markerHtml: { start: START_MARKER, end: END_MARKER },
        // The same effect as clicking a building outline in 2D.
        onSelectBuilding: (name, at) => selectPoint(resolveName(name) ?? { lat: at.lat, lon: at.lng, name }),
        // Floor plans are 2D-only, so ground clicks are plain campus points.
        onSelectPoint: at => selectPoint({ lat: at.lat, lon: at.lng })
    });
    if (outlines3d) view.setOutlines(outlines3d);
    if (streetDetailsData) view.setStreetData(streetDetailsData);
    return view;
}

/** Leaflet only shows zooms on its 0.25 snap grid within its zoom limits. */
const snapZoom = (zoom: number): number => Math.min(map.getMaxZoom(), Math.max(map.getMinZoom(), Math.round(zoom * 4) / 4));

/** The 3D view, loaded once (in the background after page load, see below). */
let loading3d: Promise<Map3d> | null = null;
const ensure3d = (): Promise<Map3d> => loading3d ??= load3d().then(view => (view3d = view));

/** '3d' covers the tilt-in too: clicking during it simply leaves again. */
let mode: '2d' | '3d' | 'leaving' = '2d';
/** The current switch to 2D, so floor-plan actions can wait for it. */
let leaving: Promise<void> | null = null;
const in3d = (): boolean => mode === '3d';

async function enter3d(): Promise<void> {
    mode = '3d';
    updateToggle(true);
    try {
        // Usually already preloaded; only a very early click waits here.
        if (!view3d) toggle3d.disabled = true;
        const view = await ensure3d();
        if (mode !== '3d') return;
        document.body.classList.add('is-3d');
        sync3d();
        const center = map.getCenter();
        view.show({ lat: center.lat, lng: center.lng, zoom: map.getZoom() });
    } catch (error) {
        console.error(error);
        mode = '2d';
        updateToggle(false);
        document.body.classList.remove('is-3d');
        setStatus('The 3D view could not be started in this browser.', true);
    } finally {
        toggle3d.disabled = false;
    }
}

/** Flatten the 3D camera to exactly what Leaflet will show, swap Leaflet in
 *  underneath, then fade the 3D layer out over it. Clicking 3D meanwhile reverses it. */
function leave3d(): Promise<void> {
    mode = 'leaving';
    updateToggle(false);
    const run = (async () => {
        const view = await view3d!.flatten(snapZoom);
        if (!view || mode !== 'leaving') return;
        map.setView([view.lat, view.lng], view.zoom, { animate: false });
        document.body.classList.remove('is-3d');
        if (await view3d!.hide(true) && mode === 'leaving') mode = '2d';
    })();
    leaving = run.finally(() => { if (leaving === tracked) leaving = null; });
    const tracked = leaving;
    return tracked;
}

/** Back into 3D from part-way through leaving it. */
function reenter3d(): void {
    mode = '3d';
    updateToggle(true);
    document.body.classList.add('is-3d');
    view3d!.restore();
}

function toggle3dView(): void {
    if (mode === '2d') void enter3d();
    else if (mode === '3d') void leave3d();
    else reenter3d();
}

/** Floor plans only exist in 2D: leave 3D (after its animation) before showing one. */
async function in2d(action: () => void): Promise<void> {
    if (mode === '3d') void leave3d();
    if (leaving) await leaving;
    if (mode === '2d') action();
}
toggle3d.onclick = toggle3dView;

// Load the 3D view (three.js, the buildings, the map and its shaders) in the
// background once the page has settled, so the first switch is instant.
const preload3d = () => { ensure3d().catch(error => console.error(error)); };
const whenIdle = (task: () => void): void => {
    const idle = (window as Partial<Window>).requestIdleCallback; // not in every browser
    if (idle) idle.call(window, task, { timeout: 3000 }); else setTimeout(task, 1500);
};
if (document.readyState === 'complete') whenIdle(preload3d);
else window.addEventListener('load', () => whenIdle(preload3d), { once: true });
// Plans fade in and out with zoom; redraw the route only when that or a floor changed.
map.on('zoomend moveend', () => {
    syncEntrances();
    if (visKey() !== lastVisKey) renderRoute();
});
el<HTMLInputElement>('preferIndoor').addEventListener('change', () => {
    if (startPoint && endPoint) void calculateRoute();
});
for (const id of ['startLoc', 'endLoc']) el(id).addEventListener('input', updateClear);

el<HTMLButtonElement>('routeBtn').onclick = () => {
    const resolve = (id: string, previous: SelectedPoint | null): SelectedPoint => {
        const name = el<HTMLInputElement>(id).value.trim();
        if (!name && previous) return previous;
        if (previous && name === previous.name) return previous;
        const point = resolveName(name);
        if (!point) throw new Error('Choose a location from suggestions or click the map.');
        return point;
    };
    try {
        const start = resolve('startLoc', startPoint), end = resolve('endLoc', endPoint);
        startPoint = start; endPoint = end;
        void calculateRoute();
    } catch (error) {
        setStatus((error as Error).message, true);
    }
};
el('clearBtn').addEventListener('click', clearAll);
el('swapBtn').addEventListener('click', () => {
    const from = el<HTMLInputElement>('startLoc'), to = el<HTMLInputElement>('endLoc');
    [from.value, to.value] = [to.value, from.value];
    [startPoint, endPoint] = [endPoint, startPoint];
    if (startPoint && endPoint) { void calculateRoute(); return; }
    ++requestVersion; routeResult = null; clearSteps(); setStatus('');
    renderRoute();
});
el('togglePanel').addEventListener('click', () => {
    const collapsed = el('routePanel').classList.toggle('collapsed');
    el('togglePanel').setAttribute('aria-expanded', String(!collapsed));
});
for (const [id, name] of [['jumpSub', "Students' Union Building"], ['jumpCsc', 'Computing Science Centre']] as const) {
    const building = indoorBuildings.find(item => item.buildingName === name);
    const button = el<HTMLButtonElement>(id);
    button.hidden = !building;
    button.onclick = () => in2d(() => building?.focus());
}
updateClear();
