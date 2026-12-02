import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
    buildPedwayGeometry, buildPedwaysGeometry,
    clampCenter, computeSmoothNormals, decodeFloat32, decodeUint8, leafletToMaplibre, maplibreToLeaflet,
    normalizeName, parseCampusBuildings, routeGeoJSON, toPadding
} from '../MapApp/wwwroot/map3d-data.mjs';
import {
    applyMaplibreFilters, buildPoiFilter, defaultLabelFilters, entranceLabel, entrancesGeoJSON, LABEL_FILTERS
} from '../MapApp/wwwroot/label-filters.mjs';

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

test('parseCampusBuildings parses pedways with backwards compatibility and validation', () => {
    const tri = [0, 0, 0, 10, 0, 0, 10, 10, 0];

    // Omitted pedways defaults to []
    const omitted = parseCampusBuildings({
        version: 2,
        origin: [-113.5255, 53.5264],
        buildings: [{ id: 'way/1', name: 'Hall', center: [-113.5255, 53.5264], height: 10, positions: encode(tri) }]
    });
    assert.deepEqual(omitted.pedways, []);

    // Non-array pedways warns and falls back to []
    const nonArrayWarnings = [];
    const nonArray = parseCampusBuildings({
        version: 2,
        origin: [-113.5255, 53.5264],
        buildings: [],
        pedways: 'invalid'
    }, msg => nonArrayWarnings.push(msg));
    assert.deepEqual(nonArray.pedways, []);
    assert.equal(nonArrayWarnings.length, 1);

    // Valid and malformed pedway entries
    const warnings = [];
    const parsed = parseCampusBuildings({
        version: 2,
        origin: [-113.5255, 53.5264],
        buildings: [],
        pedways: [
            { id: 'ped/ok-1', name: 'CAB-SAB Link', points: [[0, 0], [20, 0]], width: 4.5, zBottom: 4.5, zTop: 8.0 },
            { id: 'ped/ok-2', name: '', points: [[0, 0], [5, 5], [10, 5]], width: 3.0, zBottom: 5.0, zTop: 8.5 },
            { id: 'ped/too-few', name: null, points: [[0, 0]], width: 4, zBottom: 4, zTop: 8 },
            { id: 'ped/nan-pt', name: null, points: [[0, 0], [NaN, 5]], width: 4, zBottom: 4, zTop: 8 },
            { id: 'ped/zero-width', name: null, points: [[0, 0], [5, 0]], width: 0, zBottom: 4, zTop: 8 },
            { id: 'ped/bad-z', name: null, points: [[0, 0], [5, 0]], width: 4, zBottom: 8, zTop: 8 }
        ]
    }, msg => warnings.push(msg));

    assert.deepEqual(parsed.pedways.map(p => p.id), ['ped/ok-1', 'ped/ok-2']);
    assert.equal(parsed.pedways[0].name, 'CAB-SAB Link');
    assert.equal(parsed.pedways[1].name, null);
    assert.deepEqual(parsed.pedways[0].points, [[0, 0], [20, 0]]);
    assert.equal(warnings.length, 4);
});

const triCrossNormal = (pos, base) => {
    const ax = pos[base + 3] - pos[base];
    const ay = pos[base + 4] - pos[base + 1];
    const az = pos[base + 5] - pos[base + 2];
    const bx = pos[base + 6] - pos[base];
    const by = pos[base + 7] - pos[base + 1];
    const bz = pos[base + 8] - pos[base + 2];
    const cx = ay * bz - az * by;
    const cy = az * bx - ax * bz;
    const cz = ax * by - ay * bx;
    const len = Math.hypot(cx, cy, cz);
    return [cx / len, cy / len, cz / len, len];
};

test('buildPedwayGeometry produces watertight outward-wound geometry for straight pedway', () => {
    const pedway = {
        id: 'ped/straight',
        name: 'Straight Link',
        points: [[0, 0], [14, 0]],
        width: 4,
        zBottom: 4.5,
        zTop: 8.0
    };
    const mesh = buildPedwayGeometry(pedway);

    assert.ok(mesh.shellPositions.length > 0);
    assert.equal(mesh.shellPositions.length, mesh.shellNormals.length);
    assert.equal(mesh.shellPositions.length % 9, 0);

    assert.ok(mesh.glassPositions.length > 0);
    assert.equal(mesh.glassPositions.length, mesh.glassNormals.length);
    assert.equal(mesh.glassPositions.length % 9, 0);

    assert.ok(mesh.ribPositions.length > 0);
    assert.equal(mesh.ribPositions.length % 6, 0);

    for (const buf of [mesh.shellPositions, mesh.shellNormals, mesh.glassPositions, mesh.glassNormals, mesh.ribPositions]) {
        assert.ok(buf.every(Number.isFinite));
    }

    for (let i = 2; i < mesh.shellPositions.length; i += 3) {
        assert.ok(mesh.shellPositions[i] >= pedway.zBottom - 1e-5 && mesh.shellPositions[i] <= pedway.zTop + 1e-5);
    }
    for (let i = 2; i < mesh.ribPositions.length; i += 3) {
        assert.ok(mesh.ribPositions[i] >= pedway.zBottom - 1e-5 && mesh.ribPositions[i] <= pedway.zTop + 1e-5);
    }
    for (let i = 2; i < mesh.glassPositions.length; i += 3) {
        assert.ok(mesh.glassPositions[i] > pedway.zBottom + 1e-4 && mesh.glassPositions[i] < pedway.zTop - 1e-4);
    }

    let roofCount = 0;
    let undersideCount = 0;
    let sideShellCount = 0;
    let capCount = 0;

    for (let b = 0; b < mesh.shellPositions.length; b += 9) {
        const [gx, gy, gz, area2] = triCrossNormal(mesh.shellPositions, b);
        assert.ok(area2 > 1e-4, 'non-degenerate shell triangle');
        for (let v = 0; v < 3; v++) {
            const sn = mesh.shellNormals.slice(b + v * 3, b + v * 3 + 3);
            assertVecClose(sn, [gx, gy, gz], 1e-5, `shell tri ${b / 9} v${v}`);
        }
        const z0 = mesh.shellPositions[b + 2];
        const z1 = mesh.shellPositions[b + 5];
        const z2 = mesh.shellPositions[b + 8];
        if (Math.abs(z0 - pedway.zTop) < 1e-4 && Math.abs(z1 - pedway.zTop) < 1e-4 && Math.abs(z2 - pedway.zTop) < 1e-4) {
            roofCount++;
            assertVecClose([gx, gy, gz], [0, 0, 1], 1e-5, 'roof normal');
        } else if (Math.abs(z0 - pedway.zBottom) < 1e-4 && Math.abs(z1 - pedway.zBottom) < 1e-4 && Math.abs(z2 - pedway.zBottom) < 1e-4) {
            undersideCount++;
            assertVecClose([gx, gy, gz], [0, 0, -1], 1e-5, 'underside normal');
        } else if (Math.abs(gx) > 0.9) {
            capCount++;
        } else {
            sideShellCount++;
            assert.ok(Math.abs(gy) > 0.9 && Math.abs(gz) < 1e-5);
        }
    }

    assert.equal(roofCount, 2);
    assert.equal(undersideCount, 2);
    assert.equal(capCount, 4);
    assert.equal(sideShellCount, 8);

    // Glass walls along +Y (left) and -Y (right)
    assert.equal(mesh.glassPositions.length / 9, 4);
    for (let b = 0; b < mesh.glassPositions.length; b += 9) {
        const [gx, gy, gz, area2] = triCrossNormal(mesh.glassPositions, b);
        assert.ok(area2 > 1e-4, 'non-degenerate glass triangle');
        assert.ok(Math.abs(gy) > 0.99 && Math.abs(gx) < 1e-5 && Math.abs(gz) < 1e-5);
        for (let v = 0; v < 3; v++) {
            const gn = mesh.glassNormals.slice(b + v * 3, b + v * 3 + 3);
            assertVecClose(gn, [gx, gy, gz], 1e-5, `glass tri ${b / 9} v${v}`);
        }
    }
});

const distPointToSegment2D = (px, py, ax, ay, bx, by) => {
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return Math.hypot(px - ax, py - ay);
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
};

test('buildPedwayGeometry clamps miters on sharp bends and places mullions', () => {
    const pts = [
        [0, 0],
        [14, 0],
        [14, 14], // 90° bend
        [14 - 14 * Math.cos(Math.PI / 6), 14 - 14 * Math.sin(Math.PI / 6)] // 150° sharp bend
    ];
    const pedway = {
        id: 'ped/bent',
        name: 'Bent Link',
        points: pts,
        width: 4,
        zBottom: 5,
        zTop: 8.5
    };
    const mesh = buildPedwayGeometry(pedway);
    assert.ok(mesh.shellPositions.length > 0);
    assert.ok(mesh.shellPositions.every(Number.isFinite));
    assert.ok(mesh.glassPositions.every(Number.isFinite));
    assert.ok(mesh.ribPositions.every(Number.isFinite));

    // Miter clamping keeps all vertex offsets within <= 2 * (width / 2) = width
    const maxOffset = pedway.width + 1e-4;
    for (let i = 0; i < mesh.shellPositions.length; i += 3) {
        const x = mesh.shellPositions[i];
        const y = mesh.shellPositions[i + 1];
        let minDist = Infinity;
        for (let s = 0; s < pts.length - 1; s++) {
            minDist = Math.min(minDist, distPointToSegment2D(x, y, pts[s][0], pts[s][1], pts[s + 1][0], pts[s + 1][1]));
        }
        assert.ok(minDist <= maxOffset, `miter distance ${minDist} exceeds ${maxOffset}`);
    }

    // Check intermediate vertical mullions along segments (14m -> steps=4 -> 3 mullions/side/seg = 18 mullion segments)
    const H = pedway.zTop - pedway.zBottom;
    const zFT = pedway.zBottom + Math.min(0.45, H * 0.18);
    const zRB = pedway.zTop - Math.min(0.40, H * 0.16);
    let mullionSegments = 0;
    for (let i = 0; i < mesh.ribPositions.length; i += 6) {
        const x0 = mesh.ribPositions[i], y0 = mesh.ribPositions[i + 1], z0 = mesh.ribPositions[i + 2];
        const x1 = mesh.ribPositions[i + 3], y1 = mesh.ribPositions[i + 4], z1 = mesh.ribPositions[i + 5];
        if (Math.hypot(x1 - x0, y1 - y0) < 1e-5 && Math.abs(z0 - zFT) < 1e-4 && Math.abs(z1 - zRB) < 1e-4) {
            mullionSegments++;
        }
    }
    assert.equal(mullionSegments, 18);
});

test('buildPedwayGeometry handles degenerate inputs and buildPedwaysGeometry concatenates meshes', () => {
    const degenerate = buildPedwayGeometry({
        id: 'ped/short',
        name: null,
        points: [[0, 0], [0.1, 0.1], [0.15, 0.1]],
        width: 4,
        zBottom: 4,
        zTop: 8
    });
    assert.equal(degenerate.shellPositions.length, 0);
    assert.equal(degenerate.shellNormals.length, 0);
    assert.equal(degenerate.glassPositions.length, 0);
    assert.equal(degenerate.glassNormals.length, 0);
    assert.equal(degenerate.ribPositions.length, 0);

    const p1 = { id: 'p1', name: null, points: [[0, 0], [10, 0]], width: 4, zBottom: 4, zTop: 7.5 };
    const p2 = { id: 'p2', name: null, points: [[0, 10], [8, 10], [8, 18]], width: 3.5, zBottom: 5, zTop: 8.5 };
    const m1 = buildPedwayGeometry(p1);
    const m2 = buildPedwayGeometry(p2);
    const combined = buildPedwaysGeometry([p1, p2]);

    assert.equal(combined.shellPositions.length, m1.shellPositions.length + m2.shellPositions.length);
    assert.equal(combined.shellNormals.length, m1.shellNormals.length + m2.shellNormals.length);
    assert.equal(combined.glassPositions.length, m1.glassPositions.length + m2.glassPositions.length);
    assert.equal(combined.glassNormals.length, m1.glassNormals.length + m2.glassNormals.length);
    assert.equal(combined.ribPositions.length, m1.ribPositions.length + m2.ribPositions.length);
    assert.deepEqual([...combined.shellPositions], [...m1.shellPositions, ...m2.shellPositions]);
});

const VALID_CATEGORIES = new Set(['modern', 'historic', 'residential', 'parking', 'default']);
const dataUrl = new URL('../MapApp/wwwroot/3d/campus-buildings.json', import.meta.url);
test('campus building data is sane', { skip: !existsSync(dataUrl) && 'campus-buildings.json not built' }, () => {
    const raw = JSON.parse(readFileSync(dataUrl, 'utf8'));
    assert.equal(raw.version, 2);
    const warnings = [];
    const { origin, buildings, pedways } = parseCampusBuildings(raw, message => warnings.push(message));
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

    // Pedways are present, valid, and produce non-empty finite 3D geometry.
    assert.ok(Array.isArray(raw.pedways), 'raw.pedways is an array');
    assert.equal(pedways.length, raw.pedways.length);
    assert.equal(pedways.length, 26, 'expected 26 elevated skybridges (excluding ground-level CAB-SAB corridor)');
    assert.equal(new Set(pedways.map(p => p.id)).size, pedways.length, 'pedway ids are unique');
    assert.ok(!pedways.some(p => p.id === 'way/1312307217'), 'ground-level CAB-SAB passage way/1312307217 must not be a floating skybridge');
    assert.ok(pedways.some(p => p.id === 'way/317635976'), 'elevated CAB-Cameron pedway way/317635976 must be present');

    // CAB retains its solid south ground connector to SAB while staying clear of the east CAB-Cameron skybridge gap.
    const cab = buildings.find(b => b.id === 'way/51063097');
    assert.ok(cab, 'CAB mesh present');
    let cabMinY = Infinity;
    let cabEastGapTris = 0;
    for (let b = 0; b < cab.positions.length; b += 9) {
        const y0 = cab.positions[b + 1], y1 = cab.positions[b + 4], y2 = cab.positions[b + 7];
        const xMax = Math.max(cab.positions[b], cab.positions[b + 3], cab.positions[b + 6]);
        const yMid = (y0 + y1 + y2) / 3;
        cabMinY = Math.min(cabMinY, y0, y1, y2);
        if (xMax > -22 && yMid > 366 && yMid < 376) cabEastGapTris++;
    }
    assert.ok(cabMinY <= 300, `CAB south connector should reach SAB (minY=${cabMinY})`);
    assert.equal(cabEastGapTris, 0, 'CAB east gap over CAB-Cameron pedway should stay stripped');
    for (const pedway of pedways) {
        assert.ok(pedway.points.length >= 2, `${pedway.id} has >= 2 points`);
        for (const [x, y] of pedway.points) {
            assert.ok(Number.isFinite(x) && Number.isFinite(y), `${pedway.id} point finite`);
        }
        assert.ok(pedway.width > 0 && pedway.width <= 20, `${pedway.id} width ${pedway.width}`);
        assert.ok(pedway.zBottom > 0, `${pedway.id} zBottom ${pedway.zBottom}`);
        assert.ok(pedway.zTop > pedway.zBottom, `${pedway.id} zTop ${pedway.zTop} > zBottom ${pedway.zBottom}`);
    }
    const pedwayMesh = buildPedwaysGeometry(pedways);
    assert.ok(pedwayMesh.shellPositions.length > 0 && pedwayMesh.shellPositions.length % 9 === 0);
    assert.ok(pedwayMesh.glassPositions.length > 0 && pedwayMesh.glassPositions.length % 9 === 0);
    assert.ok(pedwayMesh.ribPositions.length > 0 && pedwayMesh.ribPositions.length % 6 === 0);
    for (const buf of [
        pedwayMesh.shellPositions, pedwayMesh.shellNormals,
        pedwayMesh.glassPositions, pedwayMesh.glassNormals,
        pedwayMesh.ribPositions
    ]) {
        assert.ok(buf.every(Number.isFinite), 'pedway mesh buffers are finite');
    }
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
