import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { validateStyleMin } from '@maplibre/maplibre-gl-style-spec';
import {
    buildLrtDetails,
    buildStreetDetails,
    classifyCrosswalk,
    classifyPedestrianUnderpass,
    classifySurface,
    isPedwayFeature,
    lineLengthMetres,
    offsetLineString,
    parseWidthMetres,
    pxPerMetre
} from '../MapApp/wwwroot/street-details-data.mjs';
import { emptyStreetDetails, installStreetDetails } from '../MapApp/wwwroot/street-details.mjs';

const nsLine = (lat0 = 53.520, lat1 = 53.521, lon = -113.526) => ({
    type: 'LineString',
    coordinates: [[lon, lat0], [lon, lat1]]
});

const fc = (...features) => ({ type: 'FeatureCollection', features });

test('parseWidthMetres parses numeric, unit-suffixed, and delimited OSM widths', () => {
    assert.equal(parseWidthMetres('12'), 12);
    assert.equal(parseWidthMetres('12 m'), 12);
    assert.equal(parseWidthMetres('14.4m'), 14.4);
    assert.equal(parseWidthMetres('10.5 metres'), 10.5);
    assert.equal(parseWidthMetres('8.2;9.0'), 8.2);
    assert.equal(parseWidthMetres(7.5), 7.5);
    assert.equal(parseWidthMetres('0'), null);
    assert.equal(parseWidthMetres('-5'), null);
    assert.equal(parseWidthMetres('wide'), null);
    assert.equal(parseWidthMetres(undefined), null);
});

test('pxPerMetre doubles with every zoom level', () => {
    const z15 = pxPerMetre(15);
    const z18 = pxPerMetre(18);
    const z21 = pxPerMetre(21);
    assert.ok(z15 > 0.65 && z15 < 0.76);
    assert.ok(Math.abs(z18 / z15 - 8) < 1e-9);
    assert.ok(Math.abs(z21 / z15 - 64) < 1e-9);
});

test('offsetLineString shifts right for positive metres and clamps sharp bends', () => {
    // Travelling north along lon = -113.526: positive offset moves east (+lon).
    const base = [[-113.526, 53.520], [-113.526, 53.521]];
    const right = offsetLineString(base, 3.5);
    const left = offsetLineString(base, -3.5);
    assert.ok(right[0][0] > base[0][0] && right[1][0] > base[1][0]);
    assert.ok(left[0][0] < base[0][0] && left[1][0] < base[1][0]);
    const dist = lineLengthMetres([base[0], right[0]]);
    assert.ok(Math.abs(dist - 3.5) < 0.05, `expected ~3.5m offset, got ${dist}`);

    // Sharp 90-degree corner keeps finite coordinates without spike explosion.
    const corner = [[-113.526, 53.520], [-113.526, 53.521], [-113.525, 53.521]];
    const shifted = offsetLineString(corner, 2.0);
    assert.equal(shifted.length, 3);
    assert.ok(shifted.every(([lon, lat]) => Number.isFinite(lon) && Number.isFinite(lat)));
    const cornerShift = lineLengthMetres([corner[1], shifted[1]]);
    assert.ok(cornerShift > 2.5 && cornerShift < 3.1, `expected ~2.83m miter shift, got ${cornerShift}`);
});

test('road widths follow explicit width > lanes * 3.3 > class defaults', () => {
    const out = buildStreetDetails(fc(
        { type: 'Feature', properties: { highway: 'secondary', width: '14.4 m', lanes: '4', oneway: 'yes' }, geometry: nsLine() },
        { type: 'Feature', properties: { highway: 'secondary', lanes: '3' }, geometry: nsLine() },
        { type: 'Feature', properties: { highway: 'secondary' }, geometry: nsLine() },
        { type: 'Feature', properties: { highway: 'tertiary' }, geometry: nsLine() },
        { type: 'Feature', properties: { highway: 'unclassified' }, geometry: nsLine() },
        { type: 'Feature', properties: { highway: 'residential' }, geometry: nsLine() },
        { type: 'Feature', properties: { highway: 'service', service: 'alley' }, geometry: nsLine() }
    ));

    const widths = out.roads.features.map(f => f.properties.widthM);
    assert.deepEqual(widths, [14.4, 9.9, 11.5, 9.5, 7.5, 7.5, 4.5]);
    assert.equal(out.roads.features[0].properties.isDivided, true);
    assert.equal(out.roads.features[0].properties.hasCurb, true);
    assert.equal(out.roads.features[6].properties.isService, true);
    assert.equal(out.roads.features[6].properties.hasCurb, false);
});

test('lane dividers compute accurate centerlines and lane offsets for 2–5 lanes', () => {
    // 2-lane two-way: 1 single centerline at 0
    const twoWay2 = buildStreetDetails(fc(
        { type: 'Feature', properties: { highway: 'tertiary', lanes: '2', width: '8' }, geometry: nsLine() }
    ));
    assert.equal(twoWay2.laneDividers.features.length, 1);
    assert.equal(twoWay2.laneDividers.features[0].properties.kind, 'center');
    assert.equal(twoWay2.laneDividers.features[0].properties.offsetM, 0);

    // 2-lane one-way: 1 dashed white lane divider at 0
    const oneWay2 = buildStreetDetails(fc(
        { type: 'Feature', properties: { highway: 'tertiary', lanes: '2', oneway: 'yes', width: '8' }, geometry: nsLine() }
    ));
    assert.equal(oneWay2.laneDividers.features.length, 1);
    assert.equal(oneWay2.laneDividers.features[0].properties.kind, 'lane');

    // 3-lane two-way with asymmetric split (1 forward, 2 backward): centerline at +1.75m, dashed lane at -1.75m
    const twoWay3 = buildStreetDetails(fc(
        { type: 'Feature', properties: { highway: 'residential', lanes: '3', 'lanes:forward': '1', 'lanes:backward': '2', width: '10.5' }, geometry: nsLine() }
    ));
    assert.deepEqual(
        twoWay3.laneDividers.features.map(f => [f.properties.kind, f.properties.offsetM]),
        [['lane', -1.75], ['center', 1.75]]
    );

    // 4-lane one-way: 3 dashed white lane dividers at -3.5, 0, +3.5
    const oneWay4 = buildStreetDetails(fc(
        { type: 'Feature', properties: { highway: 'secondary', lanes: '4', oneway: 'yes', width: '14' }, geometry: nsLine() }
    ));
    assert.deepEqual(
        oneWay4.laneDividers.features.map(f => [f.properties.kind, f.properties.offsetM]),
        [['lane', -3.5], ['lane', 0], ['lane', 3.5]]
    );

    // 4-lane two-way: double centerline (±0.14) + 2 dashed white lane dividers (±3.5)
    const twoWay4 = buildStreetDetails(fc(
        { type: 'Feature', properties: { highway: 'secondary', lanes: '4', width: '14' }, geometry: nsLine() }
    ));
    assert.deepEqual(
        twoWay4.laneDividers.features.map(f => [f.properties.kind, f.properties.offsetM]),
        [['lane', -3.5], ['center-double', -0.14], ['center-double', 0.14], ['lane', 3.5]]
    );

    // 5-lane two-way with shared center turn lane (lanes=5, fwd=2, bwd=2)
    const turnLane5 = buildStreetDetails(fc(
        { type: 'Feature', properties: { highway: 'secondary', lanes: '5', 'lanes:forward': '2', 'lanes:backward': '2', width: '18' }, geometry: nsLine() }
    ));
    assert.deepEqual(
        turnLane5.laneDividers.features.map(f => f.properties.kind),
        ['lane', 'center', 'center', 'lane']
    );

    // 5-lane two-way asymmetric (lanes=5, fwd=2, bwd=3)
    const asym5 = buildStreetDetails(fc(
        { type: 'Feature', properties: { highway: 'secondary', lanes: '5', 'lanes:forward': '2', 'lanes:backward': '3', width: '17.5' }, geometry: nsLine() }
    ));
    assert.deepEqual(
        asym5.laneDividers.features.map(f => f.properties.kind),
        ['lane', 'lane', 'center-double', 'center-double', 'lane']
    );
});

test('crosswalk classification handles zebra, ladder, lines, fallback marked, cycleways, and excludes no', () => {
    assert.equal(classifyCrosswalk({ highway: 'footway', footway: 'crossing', 'crossing:markings': 'zebra' }), 'zebra');
    assert.equal(classifyCrosswalk({ highway: 'footway', footway: 'crossing', 'crossing:markings': 'ladder' }), 'ladder');
    assert.equal(classifyCrosswalk({ highway: 'footway', footway: 'crossing', 'crossing:markings': 'lines' }), 'lines');
    assert.equal(classifyCrosswalk({ highway: 'footway', footway: 'crossing', 'crossing:markings': 'yes' }), 'lines');
    assert.equal(classifyCrosswalk({ highway: 'footway', footway: 'crossing', 'crossing:markings': 'surface' }), 'surface');
    assert.equal(classifyCrosswalk({ highway: 'footway', footway: 'crossing', crossing: 'marked' }), 'lines');
    assert.equal(classifyCrosswalk({ highway: 'footway', footway: 'crossing', crossing: 'traffic_signals' }), 'lines');
    assert.equal(classifyCrosswalk({ highway: 'footway', footway: 'crossing', crossing: 'pedestrian_signals' }), 'lines');
    assert.equal(classifyCrosswalk({ highway: 'footway', footway: 'crossing', crossing: 'marked', 'crossing:markings': 'no' }), null);
    assert.equal(classifyCrosswalk({ highway: 'footway', footway: 'crossing', crossing: 'unmarked' }), null);
    assert.equal(classifyCrosswalk({ highway: 'cycleway', cycleway: 'crossing' }), 'cycleway-crossing');
    assert.equal(classifyCrosswalk({ highway: 'cycleway', cycleway: 'crossing', 'crossing:markings': 'no' }), null);

    // Ladder and lines emit twin outer rails; zebra emits bars only; unmarked crossings don't leak into paths.
    const out = buildStreetDetails(fc(
        { type: 'Feature', properties: { highway: 'footway', footway: 'crossing', 'crossing:markings': 'zebra' }, geometry: nsLine() },
        { type: 'Feature', properties: { highway: 'footway', footway: 'crossing', 'crossing:markings': 'ladder' }, geometry: nsLine() },
        { type: 'Feature', properties: { highway: 'footway', footway: 'crossing', 'crossing:markings': 'lines' }, geometry: nsLine() },
        { type: 'Feature', properties: { highway: 'footway', footway: 'crossing', 'crossing:markings': 'no' }, geometry: nsLine() }
    ));
    assert.equal(out.crosswalks.features.length, 3);
    assert.equal(out.crosswalkRails.features.length, 4); // 2 for ladder + 2 for lines
    assert.equal(out.paths.features.length, 0);
});

test('paths respect surface hierarchy, route pedestrian underpasses separately, and exclude indoor corridors, bridges, and service tunnels', () => {
    assert.equal(classifySurface({ surface: 'paving_stones' }, 'footway'), 'paving_stones');
    assert.equal(classifySurface({ surface: 'concrete' }, 'footway'), 'concrete');
    assert.equal(classifySurface({ surface: 'asphalt' }, 'footway'), 'asphalt');
    assert.equal(classifySurface({ surface: 'grass' }, 'path'), 'unpaved');

    assert.equal(classifyPedestrianUnderpass({ highway: 'footway', tunnel: 'yes', layer: '-1' }), 'tunnel');
    assert.equal(classifyPedestrianUnderpass({ highway: 'footway', tunnel: 'covered', layer: '-1' }), 'covered');
    assert.equal(classifyPedestrianUnderpass({ highway: 'footway', tunnel: 'building_passage' }), 'building_passage');
    assert.equal(classifyPedestrianUnderpass({ highway: 'footway', covered: 'yes', layer: '-1' }), 'covered');
    assert.equal(classifyPedestrianUnderpass({ highway: 'service', tunnel: 'yes', layer: '-1' }), null);
    assert.equal(classifyPedestrianUnderpass({ highway: 'service', tunnel: 'building_passage' }), null);
    assert.equal(classifyPedestrianUnderpass({ highway: 'footway', indoor: 'corridor', tunnel: 'yes' }), null);
    assert.equal(classifyPedestrianUnderpass({ highway: 'footway', layer: '-1' }), null);

    const cabSabUnderpass = { type: 'Feature', properties: { '@id': 'way/317637265', highway: 'footway', tunnel: 'yes', layer: '-1', surface: 'concrete' }, geometry: nsLine(53.5262, 53.5263, -113.5248) };
    const coveredPassage = { type: 'Feature', properties: { highway: 'footway', tunnel: 'covered' }, geometry: nsLine(53.5207, 53.5208, -113.5266) };
    const buildingPassage = { type: 'Feature', properties: { highway: 'footway', tunnel: 'building_passage' }, geometry: nsLine(53.5267, 53.5268, -113.5207) };
    const indoorCorridor = { type: 'Feature', properties: { '@id': 'way/1312307217', highway: 'footway', indoor: 'corridor', man_made: 'bridge', layer: '1' }, geometry: nsLine() };
    const skybridge = { type: 'Feature', properties: { highway: 'footway', bridge: 'yes', layer: '1' }, geometry: nsLine() };
    const serviceTunnel = { type: 'Feature', properties: { highway: 'service', tunnel: 'yes', layer: '-1' }, geometry: nsLine() };

    assert.equal(isPedwayFeature(cabSabUnderpass), false);
    assert.equal(isPedwayFeature(coveredPassage), false);
    assert.equal(isPedwayFeature(buildingPassage), false);
    assert.equal(isPedwayFeature(serviceTunnel), false);
    assert.equal(isPedwayFeature(indoorCorridor), true);
    assert.equal(isPedwayFeature(skybridge), true);

    const out = buildStreetDetails(fc(
        { type: 'Feature', properties: { highway: 'footway', surface: 'paving_stones' }, geometry: nsLine() },
        { type: 'Feature', properties: { highway: 'footway', footway: 'sidewalk', surface: 'concrete' }, geometry: nsLine() },
        { type: 'Feature', properties: { highway: 'steps' }, geometry: nsLine() },
        cabSabUnderpass,
        coveredPassage,
        buildingPassage,
        indoorCorridor,
        skybridge,
        { type: 'Feature', properties: { highway: 'footway', bridge: 'pedestrian' }, geometry: nsLine() },
        serviceTunnel,
        { type: 'Feature', properties: { highway: 'service', layer: '-1' }, geometry: nsLine() }
    ));

    assert.equal(out.paths.features.length, 3);
    assert.equal(out.roads.features.length, 0);
    assert.equal(out.underpasses.features.length, 3);
    assert.equal(out.underpassRails.features.length, 6);
    assert.equal(out.underpassPortals.features.length, 6);
    assert.deepEqual(
        out.underpasses.features.map(f => [f.properties.kind, f.properties.tunnelKind, f.properties.widthM]),
        [
            ['underpass', 'tunnel', 2.6],
            ['underpass', 'covered', 2.6],
            ['underpass', 'building_passage', 2.6]
        ]
    );
    assert.deepEqual(
        out.paths.features.map(f => [f.properties.surfaceKind, f.properties.isSidewalk, f.properties.isSteps, f.properties.widthM]),
        [
            ['paving_stones', false, false, 3.2],
            ['concrete', true, false, 2.0],
            ['concrete', false, true, 2.4]
        ]
    );

    // Connected underpass T-junction skips placing a portal at the shared interior junction.
    const tJunction = buildStreetDetails(fc(
        { type: 'Feature', properties: { highway: 'footway', tunnel: 'covered', layer: '-1' }, geometry: { type: 'LineString', coordinates: [[-113.5268, 53.52075], [-113.5266, 53.52075], [-113.5264, 53.52075]] } },
        { type: 'Feature', properties: { highway: 'footway', tunnel: 'covered', layer: '-1' }, geometry: { type: 'LineString', coordinates: [[-113.5266, 53.52075], [-113.5266, 53.52068]] } }
    ));
    assert.equal(tJunction.underpasses.features.length, 2);
    assert.equal(tJunction.underpassPortals.features.length, 3);
});

test('bikeways detect standalone cycleways, segregated bike paths, road bike lanes, and crossings', () => {
    const out = buildStreetDetails(fc(
        { type: 'Feature', properties: { highway: 'cycleway', width: '3' }, geometry: nsLine() },
        { type: 'Feature', properties: { highway: 'footway', segregated: 'yes', bicycle: 'designated' }, geometry: nsLine() },
        { type: 'Feature', properties: { highway: 'tertiary', lanes: '2', cycleway: 'lane' }, geometry: nsLine() },
        { type: 'Feature', properties: { highway: 'unclassified', oneway: 'yes', 'cycleway:left': 'opposite_lane' }, geometry: nsLine() },
        { type: 'Feature', properties: { highway: 'cycleway', cycleway: 'crossing' }, geometry: nsLine() }
    ));

    assert.equal(out.bikeways.features.length, 6); // 1 standalone + 1 segregated + 2 two-way road lanes + 1 left road lane + 1 crossing
    assert.equal(out.bikeways.features.filter(f => !f.properties.isCrossing && !f.properties.isRoadLane).length, 2);
    assert.equal(out.bikeways.features.filter(f => f.properties.isRoadLane).length, 3);
    assert.equal(out.bikeways.features.filter(f => f.properties.isCrossing).length, 1);
});

test('buildLrtDetails excludes tunnel tracks, offsets standard-gauge twin rails, and preserves platforms', () => {
    const lrt = buildLrtDetails(fc(
        { type: 'Feature', properties: { railway: 'light_rail', name: 'Capital Line' }, geometry: nsLine() },
        { type: 'Feature', properties: { railway: 'light_rail', tunnel: 'yes', layer: '-1' }, geometry: nsLine() },
        {
            type: 'Feature',
            properties: { railway: 'platform', public_transport: 'platform', name: 'Health Sciences/Jubilee' },
            geometry: {
                type: 'Polygon',
                coordinates: [[[-113.526, 53.519], [-113.5258, 53.519], [-113.5258, 53.520], [-113.526, 53.520], [-113.526, 53.519]]]
            }
        }
    ));

    assert.equal(lrt.lrtTracks.features.length, 1);
    assert.equal(lrt.lrtRails.features.length, 2);
    assert.equal(lrt.lrtPlatforms.features.length, 1);
    const gauge = lineLengthMetres([
        lrt.lrtRails.features[0].geometry.coordinates[0],
        lrt.lrtRails.features[1].geometry.coordinates[0]
    ]);
    assert.ok(Math.abs(gauge - 1.44) < 0.05, `expected ~1.44m rail gauge, got ${gauge}`);
});

const mapUrl = new URL('../MapApp/wwwroot/map.geojson', import.meta.url);
const overridesUrl = new URL('../MapApp/wwwroot/routing-overrides.geojson', import.meta.url);
const lrtUrl = new URL('../MapApp/wwwroot/campus-lrt.geojson', import.meta.url);

test('real campus GeoJSON + LRT data produces clean, sane street detail layers', {
    skip: (!existsSync(mapUrl) || !existsSync(lrtUrl)) && 'campus GeoJSON files missing'
}, () => {
    const raw = JSON.parse(readFileSync(mapUrl, 'utf8'));
    const overrides = JSON.parse(readFileSync(overridesUrl, 'utf8'));
    const lrtRaw = JSON.parse(readFileSync(lrtUrl, 'utf8'));
    const replaced = new Set(overrides.features.map(f => f.properties?.['@id']).filter(Boolean));
    const merged = {
        type: 'FeatureCollection',
        features: [
            ...raw.features.filter(f => !replaced.has(f.properties?.['@id'])),
            ...overrides.features
        ]
    };

    // LRT file stays compact (< 25 KB) and contains Health Sciences/Jubilee platform.
    assert.ok(statSync(lrtUrl).size < 25_000, 'campus-lrt.geojson stays compact');

    const details = buildStreetDetails(merged, lrtRaw);
    assert.ok(details.roads.features.length >= 300, 'campus roads extracted');
    assert.ok(details.laneDividers.features.length >= 150, 'lane dividers & centerlines generated');
    assert.ok(details.crosswalks.features.length >= 100, 'marked crosswalks extracted');
    assert.ok(details.crosswalks.features.some(f => f.properties.markingStyle === 'zebra'), 'zebra crosswalks present');
    assert.ok(details.crosswalks.features.some(f => f.properties.markingStyle === 'ladder'), 'ladder crosswalks present');
    assert.ok(details.paths.features.length >= 700, 'surface campus paths extracted');
    assert.ok(details.paths.features.filter(f => f.properties.isSteps).length >= 50, 'campus stairs extracted');
    assert.ok(details.paths.features.filter(f => f.properties.isSidewalk).length >= 100, 'campus sidewalks extracted');
    assert.ok(details.paths.features.some(f => f.properties.surfaceKind === 'paving_stones'), 'paving_stones paths present');
    assert.ok(details.underpasses.features.length >= 6, 'campus pedestrian underpasses extracted');
    assert.equal(details.underpassRails.features.length, details.underpasses.features.length * 2, 'twin rails per underpass');
    assert.ok(details.underpassPortals.features.length >= details.underpasses.features.length, 'portal brackets generated for underpass mouths');
    const cabSabUnderpass = details.underpasses.features.find(f => f.properties.id === 'way/317637265');
    assert.ok(cabSabUnderpass, 'CAB-SAB underpass way/317637265 extracted');
    assert.equal(cabSabUnderpass.properties.kind, 'underpass');
    assert.equal(cabSabUnderpass.properties.tunnelKind, 'tunnel');
    assert.equal(cabSabUnderpass.properties.widthM, 2.6);
    assert.ok(details.underpasses.features.some(f => f.properties.id === 'way/317635980'), 'Tory underpass extracted');
    assert.ok(details.underpasses.features.some(f => f.properties.id === 'way/328042837'), 'HUB building passage extracted');
    assert.ok(details.underpasses.features.every(f => f.properties.highway !== 'service'), 'service tunnels excluded from underpasses');

    // CAB-SAB outdoor underpass is NOT a green pedway, while CAB-SAB indoor corridor stays one.
    const rawCabSabUnderpass = merged.features.find(f => f.properties?.['@id'] === 'way/317637265');
    const rawCabSabIndoor = merged.features.find(f => f.properties?.['@id'] === 'way/1312307217');
    const rawServiceTunnel = merged.features.find(f => f.properties?.['@id'] === 'way/432827550');
    assert.ok(rawCabSabUnderpass && rawCabSabIndoor && rawServiceTunnel);
    assert.equal(isPedwayFeature(rawCabSabUnderpass), false, 'CAB-SAB underpass not misclassified as pedway');
    assert.equal(isPedwayFeature(rawCabSabIndoor), true, 'CAB-SAB indoor corridor stays a pedway');
    assert.equal(isPedwayFeature(rawServiceTunnel), false, 'service road tunnel not misclassified as pedway');

    assert.ok(details.bikeways.features.length >= 25, 'campus bikeways extracted');
    assert.ok(details.lrtTracks.features.length >= 10, 'surface/bridge LRT tracks extracted');
    assert.equal(details.lrtRails.features.length, details.lrtTracks.features.length * 2, 'twin rails per track');
    assert.ok(
        details.lrtPlatforms.features.some(f => f.properties.name?.includes('Health Sciences')),
        'Health Sciences/Jubilee LRT platform present'
    );

    // Every generated LineString coordinate must be finite and in the Edmonton campus region.
    const lineCollections = [
        details.roads, details.laneDividers, details.crosswalks,
        details.crosswalkRails, details.paths, details.underpasses,
        details.underpassRails, details.underpassPortals, details.bikeways,
        details.lrtTracks, details.lrtRails
    ];
    for (const collection of lineCollections) {
        for (const feature of collection.features) {
            assert.ok(feature.geometry.coordinates.length >= 2);
            for (const [lon, lat] of feature.geometry.coordinates) {
                assert.ok(Number.isFinite(lon) && Number.isFinite(lat));
                assert.ok(lon > -113.56 && lon < -113.49 && lat > 53.50 && lat < 53.55, `coord in campus area: ${lon},${lat}`);
            }
        }
    }
});

test('installStreetDetails produces valid MapLibre style layers inserted below symbols', () => {
    const sources = { openmaptiles: { type: 'vector', tiles: ['https://example.com/{z}/{x}/{y}.pbf'] } };
    const layers = [
        { id: 'highway-secondary-tertiary-casing', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', paint: { 'line-color': '#e9ac77' } },
        { id: 'highway-secondary-tertiary', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', paint: { 'line-color': '#fea' } },
        { id: 'highway-path', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', paint: { 'line-color': '#cba' } },
        { id: 'road_oneway', type: 'symbol', source: 'openmaptiles', 'source-layer': 'transportation' }
    ];
    let loaded = false;
    const listeners = {};
    const pushed = {};
    const fakeMap = {
        isStyleLoaded: () => loaded,
        getStyle: () => ({ version: 8, sources, layers }),
        getLayer: id => layers.find(l => l.id === id),
        getSource: id => sources[id] ? { setData: data => { pushed[id] = data; } } : undefined,
        addSource: (id, spec) => { sources[id] = spec; },
        addLayer: (layer, beforeId) => {
            const idx = beforeId ? layers.findIndex(item => item.id === beforeId) : -1;
            if (idx >= 0) layers.splice(idx, 0, layer);
            else layers.push(layer);
        },
        setPaintProperty: (id, prop, val) => {
            const layer = layers.find(item => item.id === id);
            if (layer) { layer.paint = layer.paint || {}; layer.paint[prop] = val; }
        },
        once: (event, cb) => { (listeners[event] ??= []).push(cb); }
    };

    const controller = installStreetDetails(fakeMap);
    const sample = buildStreetDetails(fc(
        { type: 'Feature', properties: { highway: 'secondary', lanes: '4' }, geometry: nsLine() },
        { type: 'Feature', properties: { '@id': 'way/317637265', highway: 'footway', tunnel: 'yes', layer: '-1' }, geometry: nsLine() }
    ));
    // Data arriving before style load is retained and applied on load.
    controller.setData(sample);
    assert.equal(layers.length, 4);

    loaded = true;
    for (const cb of listeners.load ?? []) cb();

    assert.equal(layers[layers.length - 1].id, 'road_oneway', 'symbol layer stays on top');
    assert.ok(layers.some(l => l.id === 'sd-roads-fill'));
    assert.ok(layers.some(l => l.id === 'sd-crosswalks-zebra'));
    assert.ok(layers.some(l => l.id === 'sd-steps-treads'));
    assert.ok(layers.some(l => l.id === 'sd-underpasses-fill'));
    assert.ok(layers.some(l => l.id === 'sd-underpasses-rails'));
    assert.ok(layers.some(l => l.id === 'sd-underpasses-portals'));
    assert.ok(layers.some(l => l.id === 'sd-lrt-rails'));
    assert.equal(sources['sd-roads'].data.features.length, 1);
    assert.equal(sources['sd-underpasses'].data.features.length, 1);
    assert.equal(sources['sd-underpass-rails'].data.features.length, 2);
    assert.equal(sources['sd-underpass-portals'].data.features.length, 2);

    // Subsequent updates push live data to existing sources.
    controller.setData(emptyStreetDetails());
    assert.equal(pushed['sd-roads'].features.length, 0);
    assert.equal(pushed['sd-underpasses'].features.length, 0);
    assert.equal(pushed['sd-underpass-rails'].features.length, 0);
    assert.equal(pushed['sd-underpass-portals'].features.length, 0);

    const errors = validateStyleMin({ version: 8, sources, layers });
    assert.deepEqual(errors, []);
});

