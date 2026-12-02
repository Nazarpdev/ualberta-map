import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
    clampCenter, decodeFloat32, leafletToMaplibre, maplibreToLeaflet, normalizeName, parseCampusBuildings, routeGeoJSON, toPadding
} from '../MapApp/wwwroot/map3d-data.mjs';
import {
    applyMaplibreFilters, buildPoiFilter, defaultLabelFilters, entranceLabel, entrancesGeoJSON, LABEL_FILTERS
} from '../MapApp/wwwroot/label-filters.mjs';

const encode = values => Buffer.from(new Float32Array(values).buffer).toString('base64');
// Same bounds as the 2D map's centre clamp (centerLimit padded by 20%).
const campus = { west: -113.539, south: 53.5142, east: -113.511, north: 53.5338 };

test('base64 float32 data decodes losslessly', () => {
    const values = [0, 1.5, -2.25, 1234.5, 3.4e38, -1e-7, 12.345678];
    assert.deepEqual([...decodeFloat32(encode(values))], [...new Float32Array(values)]);
    assert.equal(decodeFloat32('').length, 0);
    assert.throws(() => decodeFloat32(Buffer.from([1, 2, 3]).toString('base64')));
});

test('views convert between Leaflet and MapLibre zoom and axis order', () => {
    const leaflet = { lat: 53.5264, lng: -113.5255, zoom: 17.25 };
    const maplibre = leafletToMaplibre(leaflet);
    assert.deepEqual(maplibre, { center: [-113.5255, 53.5264], zoom: 16.25 });
    assert.deepEqual(maplibreToLeaflet(maplibre), leaflet);
    // 2D zoom limits 15–22 map to 14–21.
    assert.equal(leafletToMaplibre({ ...leaflet, zoom: 15 }).zoom, 14);
    assert.equal(maplibreToLeaflet({ center: [0, 0], zoom: 21 }).zoom, 22);
});

test('centre clamp and padding conversion', () => {
    assert.deepEqual(clampCenter([-113.6, 53.6], campus), [campus.west, campus.north]);
    assert.deepEqual(clampCenter([-113.52, 53.52], campus), [-113.52, 53.52]);
    assert.deepEqual(toPadding({ paddingTopLeft: [400, 60], paddingBottomRight: [70, 50] }), { top: 60, right: 70, bottom: 50, left: 400 });
});

test('route lines become one MultiLineString in [lng, lat] order', () => {
    const data = routeGeoJSON([[[53.52, -113.52], [53.53, -113.53]], [[53.5, -113.5]]]);
    assert.equal(data.features.length, 1);
    assert.deepEqual(data.features[0].geometry.coordinates, [[[-113.52, 53.52], [-113.53, 53.53]]]);
    assert.equal(routeGeoJSON([]).features.length, 0);
});

test('names match across quote styles and spacing', () => {
    assert.equal(normalizeName('Students’ Union  Building'), normalizeName("students' union building"));
    assert.equal(normalizeName(null), '');
});

test('parsing keeps valid buildings and skips malformed ones', () => {
    const box = [0, 0, 0, 10, 0, 0, 10, 10, 0];
    const warnings = [];
    const parsed = parseCampusBuildings({
        version: 1, origin: [-113.5255, 53.5264],
        buildings: [
            { id: 'way/1', name: 'Test Hall', center: [-113.5255, 53.5264], height: 10, positions: encode(box) },
            { id: 'way/2', name: null, center: [-113.5256, 53.5265], height: 5, positions: encode(box.slice(0, 6)) },
            { id: 'way/3', name: '', center: [-113.5256, 53.5265], height: 5, positions: encode([NaN, ...box.slice(1)]) }
        ]
    }, message => warnings.push(message));
    assert.deepEqual(parsed.buildings.map(building => building.id), ['way/1']);
    assert.deepEqual([...parsed.buildings[0].positions], box);
    assert.equal(warnings.length, 2);
    assert.throws(() => parseCampusBuildings({ version: 2, origin: [0, 0], buildings: [] }));
});

const dataUrl = new URL('../MapApp/wwwroot/3d/campus-buildings.json', import.meta.url);
test('campus building data is sane', { skip: !existsSync(dataUrl) && 'campus-buildings.json not built' }, () => {
    const raw = JSON.parse(readFileSync(dataUrl, 'utf8'));
    const warnings = [];
    const { origin, buildings } = parseCampusBuildings(raw, message => warnings.push(message));
    assert.deepEqual(warnings, []);
    assert.equal(buildings.length, raw.buildings.length);
    assert.ok(buildings.length > 0);
    assert.equal(new Set(buildings.map(building => building.id)).size, buildings.length, 'ids are unique');
    const inside = ([lng, lat]) => lng >= campus.west && lng <= campus.east && lat >= campus.south && lat <= campus.north;
    assert.ok(inside(origin), 'origin is on campus');
    for (const building of buildings) {
        assert.ok(inside(building.center), `${building.id} centre is on campus`);
        assert.ok(building.height > 0 && building.height <= 120, `${building.id} height ${building.height}`);
        assert.equal(building.positions.length % 9, 0);
        // Mesh heights stay within the stated building height (small tolerance for rounding).
        let top = -Infinity;
        for (let i = 2; i < building.positions.length; i += 3) top = Math.max(top, building.positions[i]);
        assert.ok(top <= building.height + 0.5, `${building.id} mesh top ${top} vs height ${building.height}`);
    }
    // The indoor-mapped buildings are tinted by name, so they must be present.
    const names = new Set(buildings.map(building => normalizeName(building.name)));
    for (const name of ["Students' Union Building", 'Computing Science Centre', 'University Commons'])
        assert.ok(names.has(normalizeName(name)), `${name} has a 3D mesh`);
});

test('entrancesGeoJSON and entranceLabel filter and format entrances', () => {
    const point = (props, coords = [-113.525, 53.526]) => ({
        type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: coords }
    });
    const features = [
        point({ entrance: 'yes' }),
        point({ entrance: 'main' }),
        point({ entrance: 'staircase' }),
        point({ entrance: 'yes', name: 'North Doors' }),
        point({ entrance: 'no' }),
        point({}),
        { type: 'Feature', properties: { entrance: 'yes' }, geometry: { type: 'Polygon', coordinates: [] } }
    ];
    assert.equal(entranceLabel(features[0]), 'Entrance');
    assert.equal(entranceLabel(features[1]), 'Main entrance');
    assert.equal(entranceLabel(features[2]), 'Staircase entrance');
    assert.equal(entranceLabel(features[3]), 'North Doors');

    const collection = entrancesGeoJSON(features);
    assert.equal(collection.type, 'FeatureCollection');
    assert.deepEqual(collection.features.map(f => f.properties.label), [
        'Entrance', 'Main entrance', 'Staircase entrance', 'North Doors'
    ]);
});

test('buildPoiFilter preserves base filter or wraps with class exclusion', () => {
    const base = ['all', ['==', '$type', 'Point']];
    assert.equal(buildPoiFilter(base, []), base);
    assert.equal(buildPoiFilter(undefined, []), undefined);
    assert.deepEqual(buildPoiFilter(base, ['parking', 'toilets']), [
        'all', base, ['match', ['get', 'class'], ['parking', 'toilets'], false, true]
    ]);
    assert.deepEqual(buildPoiFilter(undefined, ['toilets']), [
        'match', ['get', 'class'], ['toilets'], false, true
    ]);
});

test('applyMaplibreFilters toggles POI, transit and street layers and restores base filters', () => {
    const layers = [
        { id: 'poi_r1', type: 'symbol', 'source-layer': 'poi', filter: ['==', ['get', 'rank'], 1] },
        { id: 'poi_r7', type: 'symbol', 'source-layer': 'poi', filter: ['==', ['get', 'rank'], 7] },
        { id: 'poi_r20', type: 'symbol', 'source-layer': 'poi', filter: undefined },
        { id: 'poi_transit', type: 'symbol', 'source-layer': 'poi' },
        { id: 'road_label', type: 'symbol', 'source-layer': 'transportation_name' },
        { id: 'place_city', type: 'symbol', 'source-layer': 'place' },
        { id: 'water_label', type: 'symbol', 'source-layer': 'water_name' },
        { id: 'road_line', type: 'line', 'source-layer': 'transportation' }
    ];
    const byId = new Map(layers.map(l => [l.id, l]));
    const filters = new Map(layers.map(l => [l.id, l.filter]));
    const visibility = new Map();
    const fakeMap = {
        getStyle: () => ({ layers }),
        getLayer: id => byId.get(id),
        getFilter: id => filters.get(id),
        setFilter: (id, filter) => filters.set(id, filter),
        setLayoutProperty: (id, name, value) => { if (name === 'visibility') visibility.set(id, value); }
    };
    const baseFilters = new Map();

    // Hide parking, washrooms, transit and streets.
    const state = { ...defaultLabelFilters(), parking: false, washrooms: false, transit: false, streets: false };
    applyMaplibreFilters(fakeMap, state, baseFilters);

    const hidden = ['parking', 'bicycle_parking', 'toilets', 'bus', 'rail', 'railway', 'airport'];
    assert.equal(visibility.get('poi_r1'), 'visible');
    assert.deepEqual(filters.get('poi_r1'), buildPoiFilter(['==', ['get', 'rank'], 1], hidden));
    assert.deepEqual(filters.get('poi_r20'), buildPoiFilter(undefined, hidden));
    assert.equal(visibility.get('poi_transit'), 'none');
    assert.equal(visibility.get('road_label'), 'none');
    assert.equal(visibility.get('place_city'), 'none');
    assert.equal(visibility.get('water_label'), 'none');
    assert.equal(visibility.has('road_line'), false);

    // Restore everything on -> original base filters and visible layers.
    applyMaplibreFilters(fakeMap, defaultLabelFilters(), baseFilters);
    assert.deepEqual(filters.get('poi_r1'), ['==', ['get', 'rank'], 1]);
    assert.deepEqual(filters.get('poi_r7'), ['==', ['get', 'rank'], 7]);
    assert.equal(filters.get('poi_r20'), undefined);
    assert.equal(visibility.get('poi_transit'), 'visible');
    assert.equal(visibility.get('road_label'), 'visible');
    assert.equal(visibility.get('place_city'), 'visible');
    assert.equal(visibility.get('water_label'), 'visible');

    // Turn off all POI categories -> POI layers hidden completely.
    const noPoi = defaultLabelFilters();
    for (const def of LABEL_FILTERS) if (def.poiClasses) noPoi[def.id] = false;
    applyMaplibreFilters(fakeMap, noPoi, baseFilters);
    assert.equal(visibility.get('poi_r1'), 'none');
    assert.equal(visibility.get('poi_r7'), 'none');
    assert.equal(visibility.get('poi_r20'), 'none');
    assert.equal(visibility.get('poi_transit'), 'none');
});
