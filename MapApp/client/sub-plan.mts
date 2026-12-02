// Hand-traced room geometry. Leaflet renders SVG paths, while labels are ordinary
// upright text at screen resolution; there is no PDF/image layer to rotate.
import { badgeHtml, OVERLAY_STYLES } from './poi-icons.mjs';
import type { IndoorFloor, IndoorRouter, IndoorSpace, XY } from './indoor-router.mjs';

export const spaceColors: Record<string, string> = {
    'Student Space': '#dcecd0', Food: '#fbe4ca', Services: '#d8eaf6',
    Businesses: '#d4eadf', Venues: '#f5d9da', Offices: '#e4e8ee', Corridors: '#f7f8f6'
};

export interface PlanPanes { plans: string; details: string; labels: string }

interface Rect { left: number; right: number; top: number; bottom: number }

export interface SubPlan {
    draw(floor: IndoorFloor): void;
    clear(): void;
    /** Lay out labels for the current view; a no-op while hidden or when the
     *  floor and zoom are unchanged, unless `force` is set. */
    refreshLabels(force?: boolean): void;
    /** Lay out labels for the destination of a zoom animation. */
    zoomTo(zoom: number, center: L.LatLng): void;
    /** Labels are only laid out while the plan is visible (zoom 19 and up). */
    setVisible(visible: boolean): void;
    /** Mark the rooms with these ids (`data-room`) as selected. */
    setHighlightedRooms(ids: Set<string>): void;
    closeTooltips(): void;
}

interface LabelEntry { marker: L.Marker; key: string }
interface WantedMarker { key: string; make(): L.Marker }
interface LabelCandidate {
    /** The room's label box in unrotated pixels; `w` is the label width tried in it. */
    space: IndoorSpace; width: number; height: number; w: number; center: [number, number];
    element: HTMLDivElement; h: number; fits: boolean;
}

export function createSubPlan(
    map: L.Map,
    router: IndoorRouter,
    onSelect: (id: string) => void,
    panes: PlanPanes = { plans: 'subPlans', details: 'subDetails', labels: 'subLabels' }
): SubPlan {
    const shapes = L.layerGroup();
    const labels = L.layerGroup();
    const amenities = L.layerGroup();
    // Leaflet only draws vectors inside the view plus `padding` (a fraction of
    // the view per side). 0.5 covers a one-level zoom-out, so the area that
    // was off-screen is already drawn when the animation reveals it.
    const renderer = L.svg({ pane: panes.plans, padding: 0.5 });
    const clipId = `${panes.plans}-building-clip`;
    let current: IndoorFloor | null = null;
    let frame = 0;
    let visible = false;
    let lastLayoutKey = '';
    let highlighted = new Set<string>();
    // Surviving markers are reused across layouts so Leaflet animates them
    // through zooms instead of rebuilding (and flashing) them.
    const labelMarkers = new Map<IndoorSpace, LabelEntry>();
    const amenityMarkers = new Map<IndoorSpace, LabelEntry>();
    const roomPaths = new Map<string, SVGPathElement[]>();
    let clipPath: SVGPathElement | null = null;
    // Line widths are stored as drawn at REFERENCE_ZOOM and scaled with the map,
    // like the geometry. Leaflet stretches the SVG during a zoom animation, so a
    // to-scale width matches that stretch and nothing snaps when the zoom ends.
    const REFERENCE_ZOOM = 19.5;
    const baseWeights = new Map<L.Path, number>();
    function applyWeights() {
        const k = 2 ** (map.getZoom() - REFERENCE_ZOOM);
        for (const [layer, weight] of baseWeights) if (weight) layer.setStyle({ weight: weight * k });
    }
    map.on('zoomend viewreset', applyWeights);
    const geo = (floor: number, [x, y]: XY): [number, number] => {
        const point = router.toGeo({ floor, x, y });
        return [point.lat, point.lon];
    };
    const text = (value: string): HTMLSpanElement => { const span = document.createElement('span'); span.textContent = value; return span; };
    const geoLine = (floor: number, points: XY[], closed = false): [number, number][] =>
        router.toGeoPath(floor, closed ? [...points, points[0] as XY] : points).map(p => [p.lat, p.lon] as [number, number]);
    // Geographic footprint pairs ([lon, lat]), when the data supplies them.
    const footprint = router.data.footprint?.map(([lon, lat]): [number, number] => [lat, lon]);
    function updateClip() {
        if (!clipPath || !footprint) return;
        clipPath.setAttribute('d', footprint.map((p, i) => {
            const pixel = map.latLngToLayerPoint(p);
            return `${i ? 'L' : 'M'}${pixel.x},${pixel.y}`;
        }).join(' ') + ' Z');
    }
    function withinBuilding(lat: number, lon: number): boolean {
        if (!footprint) return true;
        const inside = (a: [number, number], b: [number, number]) => {
            const [ay, ax] = a, [by, bx] = b;
            return (ay > lat) !== (by > lat) && lon < (bx - ax) * (lat - ay) / (by - ay) + ax;
        };
        let result = false;
        for (let i = 0, j = footprint.length - 1; i < footprint.length; j = i++) {
            if (inside(footprint[i], footprint[j])) result = !result;
        }
        return result;
    }
    map.on('zoomend moveend viewreset', updateClip);
    const select = (layer: L.Layer, id?: string) => {
        if (id) layer.on('click', () => onSelect(id));
    };
    const destination = (space: IndoorSpace): string => {
        const floor = current as IndoorFloor;
        return space.node ?? space.destination ?? `${floor.id}:space:${floor.spaces.indexOf(space)}`;
    };

    function draw(floor: IndoorFloor) {
        clear(); current = floor;
        shapes.addTo(map); labels.addTo(map); amenities.addTo(map);
        const outline = L.polygon(footprint ?? geoLine(floor.id, floor.footprint as XY[], true), {
            renderer, pane: panes.plans, className: 'sub-footprint',
            fillColor: floor.background ?? spaceColors.Corridors, fillOpacity: 1,
            color: floor.outline ? 'transparent' : '#87988d', weight: floor.outline ? 0 : 2,
            interactive: false
        }).addTo(shapes);
        if (footprint) {
            const svg = (outline.getElement() as SVGPathElement).ownerSVGElement as SVGSVGElement;
            let clip = svg.querySelector(`#${clipId}`) as SVGClipPathElement | null;
            if (!clip) {
                clip = document.createElementNS('http://www.w3.org/2000/svg', 'clipPath') as SVGClipPathElement;
                clip.id = clipId; clip.setAttribute('clipPathUnits', 'userSpaceOnUse');
                clip.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'path'));
                const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
                defs.appendChild(clip); svg.prepend(defs);
            }
            clipPath = clip.firstElementChild as SVGPathElement;
            updateClip();
        }
        for (const space of floor.spaces) {
            const box = space.labelBox;
            const polygon = space.polygon ?? (box ? [[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]]] as XY[] : undefined);
            if (!polygon) continue;
            const layer = L.polygon(geoLine(floor.id, polygon, true), {
                renderer, pane: panes.plans, className: 'sub-space',
                color: space.fill ? 'transparent' : '#b8c5be', weight: space.fill ? 0 : 1,
                fillColor: space.fill === 'dark' ? '#3c413e' : space.fill === 'light' ? '#b6b5ae' : spaceColors[space.category],
                fillOpacity: space.polygon ? 1 : 0, stroke: Boolean(space.polygon) && !space.fill, bubblingMouseEvents: false
            }).bindTooltip(text(`${space.code ? `${space.code} · ` : ''}${space.name}${space.note ? ` · ${space.note}` : ''}`)).addTo(shapes);
            if (clipPath) layer.getElement()!.setAttribute('clip-path', `url(#${clipId})`);
            const path = layer.getElement() as SVGPathElement, room = destination(space);
            path.dataset.room = room;
            roomPaths.set(room, [...roomPaths.get(room) ?? [], path]);
            if (highlighted.has(room)) path.classList?.add?.('sub-space-selected');
            select(layer, room);

            // Cut a small opening in the wall at the traced room access point.
            const door = router.nodes.get(space.node as string);
            if (!door || !space.polygon) continue;
            let closest: { x: number; y: number; dx: number; dy: number; distance: number } | undefined;
            for (let i = 0; i < space.polygon.length; i++) {
                const a = space.polygon[i], b = space.polygon[(i + 1) % space.polygon.length];
                const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
                if (!length) continue;
                const t = Math.max(0, Math.min(1, ((door.x - a[0]) * dx + (door.y - a[1]) * dy) / length ** 2));
                const x = a[0] + dx * t, y = a[1] + dy * t, doorDistance = Math.hypot(x - door.x, y - door.y);
                if (!closest || doorDistance < closest.distance) closest = { x, y, dx: dx / length, dy: dy / length, distance: doorDistance };
            }
            if (closest && closest.distance <= 8) {
                const { x, y, dx, dy } = closest;
                const opening = L.polyline(geoLine(floor.id, [[x - dx * 3, y - dy * 3], [x + dx * 3, y + dy * 3]]), {
                    renderer, pane: panes.plans, color: spaceColors.Corridors, weight: 3, lineCap: 'butt', interactive: false
                }).addTo(shapes);
                if (clipPath) opening.getElement()!.setAttribute('clip-path', `url(#${clipId})`);
            }
        }
        for (const line of floor.partitions ?? []) {
            const wall = L.polyline(geoLine(floor.id, line), {
                renderer, pane: panes.plans, color: '#9daea3', weight: 1.2, interactive: false
            }).addTo(shapes);
            if (clipPath) wall.getElement()!.setAttribute('clip-path', `url(#${clipId})`);
        }
        // Atrium stairs: broad seating steps with a narrow walking flight,
        // following the PDF pattern and aligned to the corrected south wing.
        for (const stair of floor.staircases ?? []) {
            const [a, b, c, d] = stair.corners;
            const mix = (p: XY, q: XY, t: number): XY => p.map((value, i) => value + (q[i] - value) * t) as unknown as XY;
            // Follow the actual wall slope rather than an inset rectangle.
            const point = (across: number, along: number): XY => mix(mix(a, d, along), mix(b, c, along), across);
            const outline = L.polygon(geoLine(floor.id, stair.corners, true), {
                renderer, pane: panes.plans, color: '#9daea3', weight: 1.2,
                fillColor: '#e7ece7', fillOpacity: 1, interactive: false
            }).addTo(shapes);
            if (clipPath) outline.getElement()!.setAttribute('clip-path', `url(#${clipId})`);
            const lines: XY[][] = [];
            for (let i = 0; i < stair.flights; i++) {
                const along = i / stair.flights;
                if (i) lines.push([point(0, along), point(1, along)]);
                for (let j = 1; j <= 3; j++) {
                    const tread = (i + j / 4) / stair.flights;
                    lines.push([point(0, tread), point(1 / 3, tread)]);
                }
            }
            lines.push([point(1 / 3, 0), point(1 / 3, 1)]);
            for (const line of lines) {
                const tread = L.polyline(geoLine(floor.id, line), {
                    renderer, pane: panes.plans, color: '#9daea3', weight: 1, interactive: false
                }).addTo(shapes);
                if (clipPath) tread.getElement()!.setAttribute('clip-path', `url(#${clipId})`);
            }
        }
        // Grey interior partitions and the black exterior wall are separate
        // layers on plans, such as CSC, that draw their own wall language.
        // Mid grey reads against both the pale corridors and the dark rooms.
        for (const line of floor.walls ?? []) {
            const wall = L.polyline(geoLine(floor.id, line), {
                renderer, pane: panes.plans, color: '#8b8f8a', weight: 2,
                lineCap: 'square', lineJoin: 'miter', interactive: false
            }).addTo(shapes);
            if (clipPath) wall.getElement()!.setAttribute('clip-path', `url(#${clipId})`);
        }
        for (const line of floor.outline ?? []) {
            const wall = L.polyline(geoLine(floor.id, line), {
                renderer, pane: panes.plans, color: '#232422', weight: 3.5,
                lineCap: 'square', lineJoin: 'miter', interactive: false
            }).addTo(shapes);
            if (clipPath) wall.getElement()!.setAttribute('clip-path', `url(#${clipId})`);
        }
        shapes.eachLayer(layer => { if (layer instanceof L.Path) baseWeights.set(layer, layer.options.weight ?? 0); });
        applyWeights();
    }


    const overlaps = (a: Rect, b: Rect) => a.left < b.right + 3 && a.right + 3 > b.left && a.top < b.bottom + 3 && a.bottom + 3 > b.top;
    /** The map's clockwise turn (leaflet-rotate), in degrees: labels stay upright on screen. */
    const bearing = () => map.getBearing?.() ?? 0;
    const layoutKey = (zoom: number) => `${(current as IndoorFloor).id}@${Math.round(zoom * 4)}@${Math.round(bearing() / 3)}`;
    /** Keep markers whose key is unchanged, drop the rest, and add what is new. */
    function reconcile(group: L.LayerGroup, shown: Map<IndoorSpace, LabelEntry>, wanted: Map<IndoorSpace, WantedMarker>): L.Marker[] {
        for (const [space, entry] of shown) {
            if (wanted.get(space)?.key === entry.key) continue;
            group.removeLayer(entry.marker); shown.delete(space);
        }
        const added: L.Marker[] = [];
        for (const [space, item] of wanted) {
            if (shown.has(space)) continue;
            const marker = item.make().addTo(group);
            shown.set(space, { marker, key: item.key }); added.push(marker);
        }
        return added;
    }
    /** Lay out labels and icons for `view`: the current view, or the target of
     *  a zoom animation so text updates as the zoom starts, not after it. */
    function layoutLabels(view?: { zoom: number; center: L.LatLng }) {
        const zoom = view?.zoom ?? map.getZoom();
        if (!current || !visible || zoom < 19) return;
        const currentFloor: IndoorFloor = current;
        lastLayoutKey = layoutKey(zoom);
        const container = map.getContainer(), mapRect = container.getBoundingClientRect();
        const viewCenter = view?.center ?? map.getCenter();
        // Container pixels in the target view (equal to the current view when idle),
        // turned with the map: labels are laid out upright, as they are drawn.
        const centerPixel = map.project(viewCenter, zoom), half = map.getSize().divideBy(2);
        const turn = bearing() * Math.PI / 180, cos = Math.cos(turn), sin = Math.sin(turn);
        const layoutPoint = (latlng: L.LatLngExpression) => {
            const p = map.project(latlng, zoom).subtract(centerPixel);
            return L.point(half.x + p.x * cos - p.y * sin, half.y + p.x * sin + p.y * cos);
        };
        // An upright w×h label fits a room box turned by the bearing when its own
        // bounding box, turned back into the room's frame, fits the box.
        const absCos = Math.abs(cos), absSin = Math.abs(sin);
        const fitsRoom = (w: number, h: number, width: number, height: number) =>
            w * absCos + h * absSin <= width - 2 && w * absSin + h * absCos <= height - 2;
        /** The widest label (at least one line tall) a room box can take. */
        const widest = (width: number, height: number) =>
            Math.min(absCos > 1e-3 ? (width - 13 * absSin) / absCos : Infinity, absSin > 1e-3 ? (height - 13 * absCos) / absSin : Infinity);
        // Other markers are read from the DOM in the current view, then moved to the target view.
        const occupied: Rect[] = [...container.querySelectorAll<HTMLElement>('.leaflet-marker-icon:not(.sub-room-label):not(.sub-amenity-icon)')]
            .filter(el => Number(getComputedStyle(el).opacity) > 0)
            .map(el => {
                const r = el.getBoundingClientRect();
                const p = layoutPoint(map.containerPointToLatLng([(r.left + r.right) / 2 - mapRect.left, (r.top + r.bottom) / 2 - mapRect.top]));
                return { left: p.x - r.width / 2, right: p.x + r.width / 2, top: p.y - r.height / 2, bottom: p.y + r.height / 2 };
            });
        const filterOn = (id: string) => document.querySelector?.<HTMLInputElement>(`input[data-filter="${id}"]`)?.checked !== false;
        const wantedAmenities = new Map<IndoorSpace, WantedMarker>();
        for (const space of currentFloor.spaces.filter(s => s.iconPoint).sort((a, b) => Number(a.icon === 'lift') - Number(b.icon === 'lift'))) {
            if (space.icon === 'washroom' && !filterOn('washrooms')) continue;
            if (space.icon === 'pedway' && !filterOn('pedways')) continue;
            const iconCenter = geo(currentFloor.id, space.iconPoint as XY);
            if (!withinBuilding(iconCenter[0], iconCenter[1])) continue;
            const p = layoutPoint(iconCenter);
            const rect = { left: p.x - 10, right: p.x + 10, top: p.y - 10, bottom: p.y + 10 };
            if (occupied.some(other => overlaps(rect, other))) continue;
            occupied.push(rect);
            wantedAmenities.set(space, { key: `${space.icon}|${space.arrow}|${space.name}`, make: () => {
                const symbol = space.icon === 'washroom' ? badgeHtml(OVERLAY_STYLES.washroom)
                    : space.icon === 'lift' ? badgeHtml(OVERLAY_STYLES.lift)
                    : badgeHtml({ glyph: 'dot', category: 'pedway' }, space.arrow ?? '→');
                const marker = L.marker(iconCenter, {
                    pane: panes.details, icon: L.divIcon({ className: `sub-amenity-icon sub-${space.icon as string}`, html: symbol, iconSize: [20, 20], iconAnchor: [10, 10] }),
                    title: space.name, keyboard: true, bubblingMouseEvents: false
                }).bindTooltip(text(`${space.name}${space.note ? ` · ${space.note}` : ''}`));
                select(marker, destination(space));
                return marker;
            } });
        }
        const roomNodeRects = new Map<string, Rect>();
        for (const node of router.nodes.values()) {
            if (node.floor !== currentFloor.id || node.kind !== 'room' || node.amenity || !node.id) continue;
            const p = layoutPoint([node.lat, node.lon]);
            const rect = { left: p.x - 6, right: p.x + 6, top: p.y - 6, bottom: p.y + 6 };
            occupied.push(rect); roomNodeRects.set(node.id, rect);
        }
        // Labels are constrained to an interior rectangle traced for each room.
        // At small zooms, fall back to room numbers; hide anything that cannot fit.
        const candidates: LabelCandidate[] = [];
        for (const space of currentFloor.spaces) {
            if (!space.labelBox) continue;
            const [x0, y0, x1, y1] = space.labelBox;
            const a = map.project(geo(currentFloor.id, [x0, y0]), zoom), b = map.project(geo(currentFloor.id, [x1, y1]), zoom);
            const width = Math.abs(a.x - b.x), height = Math.abs(a.y - b.y);
            const center = geo(currentFloor.id, [(x0 + x1) / 2, (y0 + y1) / 2]);
            const w = Math.min(150, Math.floor(widest(width, height) - 4));
            if (!withinBuilding(center[0], center[1]) || w < 22 || height < 13) continue;
            const element = document.createElement('div');
            element.className = 'sub-label-content';
            if (space.fill === 'dark') element.classList.add('sub-label-inverse');
            if (space.fill === 'light') element.classList.add('sub-label-on-light');
            const name = document.createElement('span'); name.className = 'sub-label-name';
            name.textContent = space.label ?? space.name; element.appendChild(name);
            const redundantCode = space.code && space.name === `Room ${space.code}`;
            if (!space.icon && !redundantCode && (space.code || space.note)) {
                const code = document.createElement('span'); code.className = 'sub-label-code';
                code.textContent = space.code ?? space.note ?? ''; element.appendChild(code);
            }
            candidates.push({ space, width, height, w, center, element, h: 0, fits: false });
        }
        candidates.sort((a, b) => b.width * b.height - a.width * a.height);
        // Measure every candidate in one offscreen container: each pass reads all
        // sizes before the next pass rewrites text, so layout is computed once per pass.
        const offscreen = document.createElement('div');
        offscreen.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;top:-9999px;left:-9999px';
        for (const { element, w } of candidates) {
            const probe = document.createElement('div');
            probe.className = 'sub-room-label'; probe.style.width = `${w}px`;
            probe.appendChild(element); offscreen.appendChild(probe);
        }
        container.appendChild(offscreen);
        const measure = (batch: LabelCandidate[]) => {
            const sizes = batch.map(c => [Math.ceil(c.element.getBoundingClientRect().height), c.element.scrollWidth]);
            batch.forEach((c, i) => { c.h = sizes[i][0]; c.fits = fitsRoom(c.w, c.h, c.width, c.height) && sizes[i][1] <= c.w; });
        };
        measure(candidates);
        const shortened = candidates.filter(c => !c.fits && c.space.shortLabel);
        for (const c of shortened) c.element.replaceChildren(text(c.space.shortLabel as string));
        if (shortened.length) measure(shortened);
        const coded = candidates.filter(c => !c.fits && c.space.code);
        for (const c of coded) { c.element.replaceChildren(text(c.space.code as string)); c.element.classList.add('sub-code-only'); }
        if (coded.length) measure(coded);
        offscreen.remove();
        const wantedLabels = new Map<IndoorSpace, WantedMarker>();
        for (const { space, center, element, w, h, fits } of candidates) {
            if (!fits) continue;
            const p = layoutPoint(center);
            const rect = { left: p.x - w / 2, right: p.x + w / 2, top: p.y - h / 2, bottom: p.y + h / 2 };
            const ownNodeRect = space.node ? roomNodeRects.get(space.node) : undefined;
            if (occupied.some(other => other !== ownNodeRect && overlaps(rect, other))) continue;
            occupied.push(rect);
            // A relaid-out label must not restart its fade-in.
            if (labelMarkers.has(space)) element.style.animation = 'none';
            wantedLabels.set(space, { key: `${element.textContent}|${w}|${element.className}|${h}`, make: () => {
                const marker = L.marker(center, {
                    pane: panes.labels, icon: L.divIcon({ className: 'sub-room-label', html: element, iconSize: [w, h], iconAnchor: [w / 2, h / 2] }),
                    title: space.name, keyboard: true, interactive: true, bubblingMouseEvents: false
                });
                select(marker, destination(space));
                return marker;
            } });
        }
        const added = [...reconcile(amenities, amenityMarkers, wantedAmenities), ...reconcile(labels, labelMarkers, wantedLabels)];
        // Markers added during a zoom animation start at the old position; move
        // them to the target so they glide with the rest of the map.
        if (view && added.length) {
            added[0].getElement()?.getBoundingClientRect(); // commit the start positions so the moves transition
            for (const marker of added)
                (marker as unknown as { _animateZoom(e: { zoom: number; center: L.LatLng }): void })._animateZoom({ zoom, center: viewCenter });
        }
    }
    function refreshLabels(force = false) {
        if (!current || !visible || (!force && lastLayoutKey === layoutKey(map.getZoom()))) return;
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => layoutLabels());
    }
    function zoomTo(zoom: number, center: L.LatLng) {
        if (!current || !visible || zoom < 19 || lastLayoutKey === layoutKey(zoom)) return;
        cancelAnimationFrame(frame);
        layoutLabels({ zoom, center });
    }
    function setVisible(value: boolean) {
        if (value === visible) return;
        visible = value;
        // Hidden labels stay mounted so they fade out with the pane.
        if (value) refreshLabels(true);
        else { cancelAnimationFrame(frame); lastLayoutKey = ''; }
    }
    function setHighlightedRooms(ids: Set<string>) {
        if (ids.size === highlighted.size && [...ids].every(id => highlighted.has(id))) return;
        highlighted = new Set(ids);
        for (const [room, paths] of roomPaths)
            for (const path of paths) {
                if (highlighted.has(room)) path.classList?.add?.('sub-space-selected');
                else path.classList?.remove?.('sub-space-selected');
            }
    }
    function closeTooltips() {
        for (const group of [shapes, labels, amenities]) group.eachLayer(layer => layer.closeTooltip());
    }
    function clear() {
        cancelAnimationFrame(frame); current = null; lastLayoutKey = '';
        labelMarkers.clear(); amenityMarkers.clear(); roomPaths.clear(); baseWeights.clear();
        shapes.clearLayers(); labels.clearLayers(); amenities.clearLayers();
        map.removeLayer(shapes); map.removeLayer(labels); map.removeLayer(amenities);
    }
    return { draw, clear, refreshLabels, zoomTo, setVisible, setHighlightedRooms, closeTooltips };
}
