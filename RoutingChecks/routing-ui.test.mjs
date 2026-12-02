import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const subData = JSON.parse(readFileSync(new URL('../MapApp/wwwroot/indoor/sub/map.json', import.meta.url)));
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };

// Exercise the real map event handlers, SUB adapter, and shared request client.
// Leaflet/DOM drawing is stubbed; routing and preference propagation are not.
for (const withSub of [true, false]) {
    test(`checkbox reaches the API and recalculates marker routes (SUB loaded: ${withSub})`, async () => {
        const saved = Object.fromEntries(['L', 'document', 'window', 'fetch', 'requestAnimationFrame', 'cancelAnimationFrame']
            .map(key => [key, globalThis[key]]));
        const elements = new Map(), mapEvents = new Map(), requests = [];
        let rejectPreference = false;
        const element = () => ({
            value: '', checked: false, style: {}, events: new Map(),
            addEventListener(type, handler) { this.events.set(type, handler); },
            appendChild() {}, replaceChildren() {}, querySelector: () => null, querySelectorAll: () => [],
            classList: { add() {}, remove() {} }, setAttribute() {},
            parentElement: { appendChild() {} }
        });
        // Any drawing call (bindTooltip, setStyle, eachLayer, ...) is a chainable no-op.
        const layer = () => {
            const self = new Proxy({}, { get: (_, key) => key === 'then' ? undefined : () => self });
            return self;
        };
        const map = {
            setView() { return this; }, zoomControl: { setPosition() {} },
            createPane: () => ({ style: {} }), getPane: () => ({ style: {} }),
            on(events, callback) { for (const event of events.split(' ')) mapEvents.set(event, callback); },
            getZoom: () => 16, getBounds: () => ({ intersects: () => true }),
            fitBounds() {}, removeLayer() {}
        };
        try {
            globalThis.document = {
                getElementById(id) { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); },
                createElement: element
            };
            globalThis.window = { matchMedia: () => ({ matches: false }), addEventListener() {} };
            globalThis.requestAnimationFrame = () => 1;
            globalThis.cancelAnimationFrame = () => {};
            globalThis.L = {
                map: () => map, layerGroup: layer, tileLayer: layer, svg: () => ({}),
                latLngBounds: () => ({ pad() { return this; } }), divIcon: () => ({}), geoJSON: layer,
                marker: layer, polyline: layer, polygon: layer,
                latLng: (lat, lng) => ({ lat, lng }), point: (x, y) => ({ x, y }),
                Control: class { addTo() { return this; } }, DomEvent: { disableClickPropagation() {} }
            };
            globalThis.fetch = async (url, options) => {
                if (url === '/indoor/sub/map.json') return { ok: withSub, json: async () => subData };
                if (url === '/api/locations') return { json: async () => ({}) };
                if (url === '/map.geojson') return { ok: true, json: async () => ({ features: [] }) };
                // Other buildings and optional assets: report them missing, as
                // the app tolerates; only campus route calls are recorded.
                if (!url.startsWith('/api/route')) return { ok: false, json: async () => ({}) };
                const params = new URL(url, 'http://localhost').searchParams;
                requests.push({ params, options });
                return { ok: true, json: async () => ({
                    coordinates: [[53.525262, -113.523927], [53.528026, -113.525568]],
                    cost: 400,
                    preferIndoor: rejectPreference ? false : params.get('preferIndoor') === 'true'
                }) };
            };
            await import(`../MapApp/wwwroot/map.js?ui-test=${withSub}`);
            await settle();
            const click = mapEvents.get('click');
            click({ latlng: { lat: 53.525262, lng: -113.523927 } });
            click({ latlng: { lat: 53.528026, lng: -113.525568 } });
            await settle();
            assert.equal(requests.at(-1).params.get('preferIndoor'), 'false');
            const checkbox = elements.get('preferIndoor');
            checkbox.checked = true;
            checkbox.events.get('change')();
            await settle();
            assert.equal(requests.length, 2);
            assert.equal(requests.at(-1).params.get('preferIndoor'), 'true');
            // Plain campus routes may cross SUB; throughBuildings() swaps any
            // cut through a mapped building for its indoor route.
            assert.equal(requests.at(-1).params.get('avoidSub'), 'false');
            assert.equal(requests.at(-1).params.get('includeCost'), 'true');
            assert.equal(requests.at(-1).options.cache, 'no-store');
            checkbox.checked = false;
            checkbox.events.get('change')();
            await settle();
            assert.equal(requests.at(-1).params.get('preferIndoor'), 'false');
            rejectPreference = true;
            checkbox.checked = true;
            checkbox.events.get('change')();
            // A response that ignores the preference is rejected without
            // throwing out of the handler (the route is cleared, not drawn).
            await settle();
            assert.equal(requests.length, 4);
            assert.equal(requests.at(-1).params.get('preferIndoor'), 'true');
        } finally {
            for (const [key, value] of Object.entries(saved)) {
                if (value === undefined) delete globalThis[key];
                else globalThis[key] = value;
            }
        }
    });
}
