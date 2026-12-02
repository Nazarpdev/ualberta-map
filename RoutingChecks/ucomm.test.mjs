import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { IndoorRouter } from '../MapApp/wwwroot/indoor-router.mjs';

const data = JSON.parse(readFileSync(new URL('../MapApp/wwwroot/indoor/ucomm/map.json', import.meta.url)));
const router = new IndoorRouter(data);
const floor = data.floors[0];
const route = (a, b) => router.route({ nodeId: a }, { nodeId: b });
const entrances = data.nodes.filter(node => node.kind === 'entrance').map(node => node.id);

const inside = ([x, y], polygon) => {
    let result = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const [ax, ay] = polygon[i], [bx, by] = polygon[j];
        if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) result = !result;
    }
    return result;
};

const intersect = (a, b, c, d) => {
    const cross = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
    if ([0, 1].some(axis => Math.max(a[axis], b[axis]) < Math.min(c[axis], d[axis])
        || Math.max(c[axis], d[axis]) < Math.min(a[axis], b[axis]))) return false;
    return cross(a, b, c) * cross(a, b, d) <= 0 && cross(c, d, a) * cross(c, d, b) <= 0;
};

test('every UComm room is reachable from each mapped entrance', () => {
    for (const entrance of entrances) {
        for (const node of router.nodes.values()) {
            if (node.kind !== 'room') continue;
            const path = route(entrance, node.id);
            assert.ok(path, `${entrance} → ${node.id}`);
            assert.equal(path.points.at(-1).id, node.id);
            assert.ok(path.points.every(point => point.floor === 1));
        }
    }
});

test('the atrium stairs and both lecture theatres are routable destinations', () => {
    for (const destination of ['1:atrium-stairs', '1:theatre-w', '1:theatre-e', '1:daily-grind']) {
        const path = route('1:entry-north', destination);
        assert.ok(path, destination);
        assert.equal(path.points.at(-1).id, destination);
    }
});

test('UComm routes follow corridors instead of cutting through other rooms', () => {
    const rooms = floor.spaces.filter(space => space.polygon && space.category !== 'Corridors' && space.node && !space.passage);
    for (const entrance of entrances) {
        for (const node of router.nodes.values()) {
            if (node.kind !== 'room') continue;
            const path = route(entrance, node.id);
            for (let i = 1; i < path.points.length; i++) {
                const a = path.points[i - 1], b = path.points[i];
                if (b.id === node.id) continue;
                for (const space of rooms) {
                    if (space.node === node.id) continue;
                    const aInside = inside([a.x, a.y], space.polygon);
                    const bInside = inside([b.x, b.y], space.polygon);
                    assert.ok(!aInside && !bInside, `${entrance} → ${node.id} entered ${space.name}`);
                }
            }
        }
    }
});

test('UComm corridor legs do not cross a solid drawn wall', () => {
    for (const entrance of entrances) {
        for (const node of router.nodes.values()) {
            if (node.kind !== 'room') continue;
            const path = route(entrance, node.id);
            for (let i = 1; i < path.points.length; i++) {
                const a = path.points[i - 1], b = path.points[i];
                if (b.id === node.id) continue;
                for (const wall of floor.walls ?? []) {
                    for (let j = 1; j < wall.length; j++) {
                        assert.ok(!intersect([a.x, a.y], [b.x, b.y], wall[j - 1], wall[j]),
                            `${entrance} → ${node.id} crossed a wall`);
                    }
                }
            }
        }
    }
});

test('UComm rooms have vector spaces and valid coordinate boxes', () => {
    const [x0, y0, x1, y1] = floor.crop;
    for (const node of router.nodes.values()) {
        if (node.kind !== 'room') continue;
        assert.ok(floor.spaces.some(space => space.node === node.id || space.destination === node.id), `Missing ${node.id}`);
    }
    for (const space of floor.spaces) {
        if (space.destination) assert.ok(router.nodes.has(space.destination));
        for (const [x, y] of space.polygon ?? []) {
            assert.ok(x >= x0 && x <= x1 && y >= y0 && y <= y1, `${space.name} outside crop`);
        }
        if (space.labelBox) {
            const [left, top, right, bottom] = space.labelBox;
            assert.ok(left < right && top < bottom, `${space.name}: invalid label area`);
        }
    }
    assert.equal(floor.image, undefined, 'UComm must stay vector-only');
    assert.ok(floor.walls.length > 0 && floor.outline.length > 0);
});

test('UComm georeferencing round-trips through the crop', () => {
    for (const node of router.nodes.values()) {
        const point = router.toPlan({ floor: node.floor, ...router.toGeo(node) });
        assert.ok(Math.abs(point.x - node.x) < 1e-6);
        assert.ok(Math.abs(point.y - node.y) < 1e-6);
    }
});

test('UComm entrance portals keep their campus coordinates', () => {
    for (const entrance of entrances) {
        const node = router.nodes.get(entrance);
        assert.ok(node?.campus, entrance);
        assert.equal(node.campus.length, 2);
    }
});

test('UComm entrances hand off at OSM entrance nodes', () => {
    const geo = JSON.parse(readFileSync(new URL('../MapApp/wwwroot/map.geojson', import.meta.url)));
    const doors = geo.features.filter(f => f.geometry.type === 'Point' && f.properties?.entrance
        && !['no', 'emergency', 'exit'].includes(f.properties.entrance));
    for (const entrance of entrances) {
        const [lat, lon] = router.nodes.get(entrance).campus;
        assert.ok(doors.some(f => f.geometry.coordinates[0] === lon && f.geometry.coordinates[1] === lat),
            `${entrance} campus point is not an OSM entrance`);
    }
});

test('UComm footprint is the OSM building outline', () => {
    const geo = JSON.parse(readFileSync(new URL('../MapApp/wwwroot/map.geojson', import.meta.url)));
    const osm = geo.features.find(f => f.properties?.name === data.building).geometry.coordinates[0];
    assert.equal(floor.footprint.length, osm.length - 1);
    floor.footprint.forEach((point, i) => {
        const { lat, lon } = router.toGeo({ floor: 1, x: point[0], y: point[1] });
        assert.ok(Math.abs(lat - osm[i][1]) < 2e-6 && Math.abs(lon - osm[i][0]) < 2e-6, `vertex ${i}`);
    });
});
