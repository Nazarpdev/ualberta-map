import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
    clampCenter, computeSmoothNormals, decodeFloat32, decodeUint8, leafletToMaplibre, maplibreToLeaflet,
    normalizeName, parseCampusBuildings, routeGeoJSON, toPadding
} from '../MapApp/wwwroot/map3d-data.mjs';

const encode = values => Buffer.from(new Float32Array(values).buffer).toString('base64');
const encodeUint8 = values => Buffer.from(Uint8Array.from(values)).toString('base64');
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

test('base64 uint8 data decodes losslessly', () => {
    const values = [0, 1, 127, 128, 255];
    const decoded = decodeUint8(encodeUint8(values));
    assert.ok(decoded instanceof Uint8Array);
    assert.deepEqual([...decoded], values);
    assert.equal(decodeUint8('').length, 0);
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
    assert.throws(() => parseCampusBuildings({ version: 0, origin: [0, 0], buildings: [] }));
    assert.throws(() => parseCampusBuildings({ version: 3, origin: [0, 0], buildings: [] }));
});

test('parseCampusBuildings keeps v1 backwards compatibility', () => {
    const tri = [0, 0, 0, 10, 0, 0, 10, 10, 0];
    const parsed = parseCampusBuildings({
        version: 1,
        origin: [-113.5255, 53.5264],
        buildings: [
            { id: 'way/1', name: 'Old Hall', center: [-113.5255, 53.5264], height: 11.4, positions: encode(tri) },
            { id: 'way/2', name: null, center: [-113.5255, 53.5264], height: 1.0, positions: encode(tri) }
        ]
    });
    assert.equal(parsed.buildings.length, 2);
    assert.ok(parsed.buildings[0].ao instanceof Uint8Array);
    assert.deepEqual([...parsed.buildings[0].ao], [255, 255, 255]);
    assert.equal(parsed.buildings[0].levels, 3);
    assert.equal(parsed.buildings[0].category, 'default');
    assert.equal(parsed.buildings[1].levels, 1);
});

test('parseCampusBuildings decodes v2 metadata and validates ao, levels, category', () => {
    const tri = [0, 0, 0, 10, 0, 0, 10, 10, 0];
    const warnings = [];
    const parsed = parseCampusBuildings({
        version: 2,
        origin: [-113.5255, 53.5264],
        buildings: [
            {
                id: 'way/valid',
                name: 'Historic Hall',
                center: [-113.5255, 53.5264],
                height: 16,
                positions: encode(tri),
                ao: encodeUint8([90, 180, 255]),
                levels: 4,
                category: 'historic'
            },
            {
                id: 'way/bad-ao-len',
                name: 'Bad AO',
                center: [-113.5255, 53.5264],
                height: 10,
                positions: encode(tri),
                ao: encodeUint8([255, 255])
            },
            {
                id: 'way/bad-ao-type',
                name: 'Bad AO Type',
                center: [-113.5255, 53.5264],
                height: 10,
                positions: encode(tri),
                ao: 123
            },
            {
                id: 'way/fallbacks',
                name: 'Fallback Hall',
                center: [-113.5255, 53.5264],
                height: 15.2,
                positions: encode(tri),
                ao: encodeUint8([200, 210, 220]),
                levels: 0,
                category: 'futuristic'
            },
            {
                id: 'way/rounded-levels',
                name: 'Modern Lab',
                center: [-113.5255, 53.5264],
                height: 10,
                positions: encode(tri),
                levels: 4.6,
                category: 'modern'
            }
        ]
    }, message => warnings.push(message));

    assert.deepEqual(parsed.buildings.map(b => b.id), ['way/valid', 'way/fallbacks', 'way/rounded-levels']);
    assert.equal(warnings.length, 2);

    const [valid, fallbacks, rounded] = parsed.buildings;
    assert.deepEqual([...valid.ao], [90, 180, 255]);
    assert.equal(valid.levels, 4);
    assert.equal(valid.category, 'historic');

    assert.deepEqual([...fallbacks.ao], [200, 210, 220]);
    assert.equal(fallbacks.levels, 4);
    assert.equal(fallbacks.category, 'default');

    assert.deepEqual([...rounded.ao], [255, 255, 255]);
    assert.equal(rounded.levels, 5);
    assert.equal(rounded.category, 'modern');
});

const assertVecClose = (actual, expected, eps = 1e-5, label = '') => {
    for (let i = 0; i < 3; i++) {
        assert.ok(Math.abs(actual[i] - expected[i]) <= eps, `${label} component ${i}: ${actual[i]} vs ${expected[i]}`);
    }
};

test('computeSmoothNormals keeps sharp 90-degree corners crisp', () => {
    // Top quad (z = 10, outward normal +Z) + East quad (x = 10, outward normal +X)
    const positions = new Float32Array([
        // Top tri 0, 1
        0, 0, 10, 10, 0, 10, 10, 10, 10,
        0, 0, 10, 10, 10, 10, 0, 10, 10,
        // East tri 2, 3
        10, 0, 0, 10, 10, 0, 10, 10, 10,
        10, 0, 0, 10, 10, 10, 10, 0, 10
    ]);
    const normals = computeSmoothNormals(positions, 30);
    assert.equal(normals.length, positions.length);
    for (let v = 0; v < 6; v++) {
        assertVecClose(normals.slice(v * 3, v * 3 + 3), [0, 0, 1], 1e-5, `top vertex ${v}`);
    }
    for (let v = 6; v < 12; v++) {
        assertVecClose(normals.slice(v * 3, v * 3 + 3), [1, 0, 0], 1e-5, `east vertex ${v}`);
    }
});

test('computeSmoothNormals blends curved wall seams within crease angle', () => {
    const r = 10;
    const h = 5;
    const deg = d => (d * Math.PI) / 180;
    const pt = (angleDeg, z) => [r * Math.cos(deg(angleDeg)), r * Math.sin(deg(angleDeg)), z];

    const p0b = pt(0, 0), p0t = pt(0, h);
    const p1b = pt(15, 0), p1t = pt(15, h);
    const p2b = pt(30, 0), p2t = pt(30, h);

    // Segment A (0° -> 15°) and Segment B (15° -> 30°), outward radial normals at 7.5° and 22.5° (15° apart).
    // Symmetric diagonals meet at the seam so both segments contribute equal triangle area at p1b and p1t.
    const positions = new Float32Array([
        ...p0b, ...p1b, ...p1t,
        ...p0b, ...p1t, ...p0t,
        ...p1b, ...p2b, ...p1t,
        ...p1t, ...p2b, ...p2t
    ]);
    const normals = computeSmoothNormals(positions, 30);
    const bisector = [Math.cos(deg(15)), Math.sin(deg(15)), 0];
    const segANormal = [Math.cos(deg(7.5)), Math.sin(deg(7.5)), 0];
    const segBNormal = [Math.cos(deg(22.5)), Math.sin(deg(22.5)), 0];

    // Shared seam vertices at 15°: tri 0 v1/v2, tri 1 v1, tri 2 v0/v2, tri 3 v0
    for (const vIdx of [1, 2, 4, 6, 8, 9]) {
        const n = normals.slice(vIdx * 3, vIdx * 3 + 3);
        const len = Math.hypot(n[0], n[1], n[2]);
        assert.ok(Math.abs(len - 1) <= 1e-5, `seam vertex ${vIdx} unit length ${len}`);
        assertVecClose(n, bisector, 1e-5, `seam vertex ${vIdx}`);
    }
    // Outer unshared edge vertices keep their own segment normals
    assertVecClose(normals.slice(0, 3), segANormal, 1e-5, 'outer 0°');
    assertVecClose(normals.slice(7 * 3, 7 * 3 + 3), segBNormal, 1e-5, 'outer 30°');

    // Tighter crease angle (10° < 15°) disables blending across the seam
    const crisp = computeSmoothNormals(positions, 10);
    assertVecClose(crisp.slice(1 * 3, 1 * 3 + 3), segANormal, 1e-5, 'crisp segA seam');
    assertVecClose(crisp.slice(6 * 3, 6 * 3 + 3), segBNormal, 1e-5, 'crisp segB seam');
});

test('computeSmoothNormals handles degenerate triangles and empty input', () => {
    assert.equal(computeSmoothNormals(new Float32Array(0)).length, 0);
    assert.throws(() => computeSmoothNormals(new Float32Array([0, 0, 0, 1, 0, 0])));

    const degenerate = new Float32Array([
        0, 0, 0, 1, 0, 0, 2, 0, 0,
        1, 1, 1, 1, 1, 1, 1, 1, 1
    ]);
    const normals = computeSmoothNormals(degenerate);
    assert.equal(normals.length, degenerate.length);
    for (let i = 0; i < normals.length; i += 3) {
        const n = normals.slice(i, i + 3);
        assert.ok(n.every(Number.isFinite), 'no NaN in degenerate normals');
        assertVecClose(n, [0, 0, 1], 1e-5, `degenerate vertex ${i / 3}`);
    }
});

const VALID_CATEGORIES = new Set(['modern', 'historic', 'residential', 'parking', 'default']);
const dataUrl = new URL('../MapApp/wwwroot/3d/campus-buildings.json', import.meta.url);
test('campus building data is sane', { skip: !existsSync(dataUrl) && 'campus-buildings.json not built' }, () => {
    const raw = JSON.parse(readFileSync(dataUrl, 'utf8'));
    assert.equal(raw.version, 2);
    const warnings = [];
    const { origin, buildings } = parseCampusBuildings(raw, message => warnings.push(message));
    assert.deepEqual(warnings, []);
    assert.equal(buildings.length, raw.buildings.length);
    assert.ok(buildings.length > 0);
    assert.equal(new Set(buildings.map(building => building.id)).size, buildings.length, 'ids are unique');
    const inside = ([lng, lat]) => lng >= campus.west && lng <= campus.east && lat >= campus.south && lat <= campus.north;
    assert.ok(inside(origin), 'origin is on campus');

    let aoMin = 255;
    let aoMax = 0;
    let totalRoofTris = 0;
    let upwardRoofTris = 0;

    for (const building of buildings) {
        assert.ok(inside(building.center), `${building.id} centre is on campus`);
        assert.ok(building.height > 0 && building.height <= 120, `${building.id} height ${building.height}`);
        assert.equal(building.positions.length % 9, 0);
        assert.equal(building.ao.length, building.positions.length / 3);
        assert.ok(Number.isInteger(building.levels) && building.levels >= 1, `${building.id} levels ${building.levels}`);
        assert.ok(VALID_CATEGORIES.has(building.category), `${building.id} category ${building.category}`);

        for (let i = 0; i < building.ao.length; i++) {
            const v = building.ao[i];
            if (v < aoMin) aoMin = v;
            if (v > aoMax) aoMax = v;
        }

        // Mesh heights stay within the stated building height (small tolerance for rounding).
        let top = -Infinity;
        for (let i = 2; i < building.positions.length; i += 3) top = Math.max(top, building.positions[i]);
        assert.ok(top <= building.height + 0.5, `${building.id} mesh top ${top} vs height ${building.height}`);

        const normals = computeSmoothNormals(building.positions);
        for (let i = 0; i < normals.length; i++) {
            assert.ok(Number.isFinite(normals[i]), `${building.id} normal ${i} is finite`);
        }
        const roofCutoff = Math.max(0.5, building.height * 0.5);
        for (let b = 0; b < building.positions.length; b += 9) {
            const z0 = building.positions[b + 2];
            const z1 = building.positions[b + 5];
            const z2 = building.positions[b + 8];
            if ((z0 + z1 + z2) / 3 < roofCutoff) continue;
            const ax = building.positions[b + 3] - building.positions[b];
            const ay = building.positions[b + 4] - building.positions[b + 1];
            const az = z1 - z0;
            const bx = building.positions[b + 6] - building.positions[b];
            const by = building.positions[b + 7] - building.positions[b + 1];
            const bz = z2 - z0;
            const cx = ay * bz - az * by;
            const cy = az * bx - ax * bz;
            const cz = ax * by - ay * bx;
            const len = Math.hypot(cx, cy, cz);
            if (len > 1e-6 && Math.abs(cz) > 0.5 * len) {
                totalRoofTris++;
                if (cz > 0) upwardRoofTris++;
            }
        }
    }
    assert.ok(aoMin < aoMax, `ao should vary across campus (min=${aoMin}, max=${aoMax})`);
    assert.ok(totalRoofTris > 0 && upwardRoofTris > totalRoofTris * 0.5, `majority of top-roof triangles should face +Z (${upwardRoofTris}/${totalRoofTris})`);

    // The indoor-mapped buildings are tinted by name, so they must be present.
    const names = new Set(buildings.map(building => normalizeName(building.name)));
    for (const name of ["Students' Union Building", 'Computing Science Centre', 'University Commons'])
        assert.ok(names.has(normalizeName(name)), `${name} has a 3D mesh`);
});
