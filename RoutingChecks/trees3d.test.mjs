import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import {
    SUN_DIRECTION,
    TREE_ARCHETYPES,
    TREE_FLAG_PALE_BARK,
    TREE_PALETTE,
    classifyTreeArchetype,
    classifyTreeColorIndex,
    computeTreeShadowProjection,
    deterministicTreeVariation,
    estimateTreeDimensions,
    hasPaleBark,
    parseCampusTrees
} from '../MapApp/wwwroot/trees3d-data.mjs';

test('species and genus classification maps to accurate 3D archetypes', () => {
    assert.equal(classifyTreeArchetype('Ulmus', 'Ulmus americana', 'Elm, American'), 'elm');
    assert.equal(classifyTreeArchetype('Picea', 'Picea pungens', 'Spruce, Colorado'), 'spruce');
    assert.equal(classifyTreeArchetype('Abies', 'Abies balsamea', 'Balsam Fir'), 'spruce');
    assert.equal(classifyTreeArchetype('Pseudotsuga', 'Pseudotsuga menziesii', 'Douglas Fir'), 'spruce');
    assert.equal(classifyTreeArchetype('Pinus', 'Pinus sylvestris', 'Pine, Scots'), 'pine');
    assert.equal(classifyTreeArchetype('Larix', 'Larix sibirica', 'Larch, Siberian'), 'pine');
    assert.equal(classifyTreeArchetype('Fraxinus', 'Fraxinus pennsylvanica', 'Ash, Green'), 'broadleaf');
    assert.equal(classifyTreeArchetype('Acer', 'Acer negundo', 'Maple, Manitoba'), 'broadleaf');
    assert.equal(classifyTreeArchetype('Quercus', 'Quercus macrocarpa', 'Oak, Bur'), 'broadleaf');
    assert.equal(classifyTreeArchetype('Tilia', 'Tilia americana', 'Linden, American'), 'broadleaf');
    assert.equal(classifyTreeArchetype('Populus', 'Populus tremuloides', 'Aspen, Trembling'), 'poplar');
    assert.equal(classifyTreeArchetype('Betula', 'Betula papyrifera', 'Birch, Paper'), 'poplar');
    assert.equal(classifyTreeArchetype('Malus', 'Malus baccata', 'Crabapple, Siberian'), 'ornamental');
    assert.equal(classifyTreeArchetype('Syringa', 'Syringa reticulata', 'Lilac, Japanese Tree'), 'ornamental');
    assert.equal(classifyTreeArchetype('Sorbus', 'Sorbus decora', 'Ash, Showy Mountain'), 'ornamental');
    assert.equal(classifyTreeArchetype('Prunus', 'Prunus padus', 'Mayday Tree'), 'ornamental');

    // Fallbacks when genus is omitted (e.g. OSM tags).
    assert.equal(classifyTreeArchetype('', 'Ulmus pumila', ''), 'elm');
    assert.equal(classifyTreeArchetype(null, null, 'Showy Mountain Ash'), 'ornamental');
    assert.equal(classifyTreeArchetype(null, null, 'Colorado Blue Spruce'), 'spruce');
    assert.equal(classifyTreeArchetype(null, null, 'Unknown Street Tree'), 'broadleaf');
});

test('species colour variants and pale bark detection work', () => {
    assert.equal(classifyTreeColorIndex('spruce', 'Picea', 'Picea pungens', 'Colorado Blue Spruce'), 3);
    assert.equal(classifyTreeColorIndex('spruce', 'Picea', 'Picea glauca', 'White Spruce'), 2);
    assert.equal(classifyTreeColorIndex('pine', 'Larix', 'Larix sibirica', 'Siberian Larch'), 5);
    assert.equal(classifyTreeColorIndex('pine', 'Pinus', 'Pinus contorta', 'Lodgepole Pine'), 4);
    assert.equal(classifyTreeColorIndex('ornamental', 'Prunus', 'Prunus virginiana', 'Schubert Chokecherry'), 13);

    assert.equal(hasPaleBark('Betula', 'Betula papyrifera', 'Paper Birch'), true);
    assert.equal(hasPaleBark('Populus', 'Populus tremuloides', 'Trembling Aspen'), true);
    assert.equal(hasPaleBark('Ulmus', 'Ulmus americana', 'American Elm'), false);
    assert.equal(hasPaleBark('Picea', 'Picea glauca', 'White Spruce'), false);
});

test('DBH allometry produces true-to-scale campus heights, crown radii, and clamping', () => {
    const matureElm = estimateTreeDimensions(70, 'elm');
    assert.ok(matureElm.height >= 12.0 && matureElm.height <= 14.5, `mature elm height ${matureElm.height}`);
    assert.ok(matureElm.radius >= 4.2 && matureElm.radius <= 4.8, `mature elm radius ${matureElm.radius}`);

    const typicalBroadleaf = estimateTreeDimensions(32, 'broadleaf');
    assert.ok(typicalBroadleaf.height >= 7.5 && typicalBroadleaf.height <= 11.5, `broadleaf height ${typicalBroadleaf.height}`);
    assert.ok(typicalBroadleaf.radius >= 2.6 && typicalBroadleaf.radius <= 4.2, `broadleaf radius ${typicalBroadleaf.radius}`);

    const matureSpruce = estimateTreeDimensions(36, 'spruce');
    assert.ok(matureSpruce.height >= 8.5 && matureSpruce.height <= 12.5, `spruce height ${matureSpruce.height}`);
    assert.ok(matureSpruce.radius >= 1.8 && matureSpruce.radius <= 3.0, `spruce radius ${matureSpruce.radius}`);

    const crabapple = estimateTreeDimensions(25, 'ornamental');
    assert.ok(crabapple.height >= 4.5 && crabapple.height <= 6.5, `crabapple height ${crabapple.height}`);
    assert.ok(crabapple.radius >= 2.0 && crabapple.radius <= 3.0, `crabapple radius ${crabapple.radius}`);

    // Extreme values stay cleanly clamped to campus-realistic ceilings.
    const tiny = estimateTreeDimensions(1, 'spruce');
    assert.ok(tiny.height >= 4.0 && tiny.radius >= 1.3);
    const huge = estimateTreeDimensions(500, 'elm');
    assert.ok(huge.height <= 14.5 && huge.radius <= 4.8);
    const hugeOrnamental = estimateTreeDimensions(200, 'ornamental');
    assert.ok(hugeOrnamental.height <= 7.0 && hugeOrnamental.radius <= 3.1);

    // Missing or invalid DBH falls back gracefully to archetype default.
    const fallback = estimateTreeDimensions(null, 'broadleaf');
    assert.deepEqual(fallback, estimateTreeDimensions(NaN, 'broadleaf'));
    assert.ok(fallback.height >= 7.5 && fallback.height <= 10.5);
});

test('ground shadow projection casts away from the SW afternoon sun with soft elliptical stretch', () => {
    const proj = computeTreeShadowProjection(10.0, 3.6);
    // Opposite SW sun (-0.45, -0.7) => positive NE offset (+X, +Y).
    assert.ok(proj.offsetX > 0 && proj.offsetY > 0, `expected NE shadow offset, got (${proj.offsetX}, ${proj.offsetY})`);
    // Dot product with horizontal sun vector must be strictly negative.
    assert.ok(proj.offsetX * SUN_DIRECTION.x + proj.offsetY * SUN_DIRECTION.y < 0);
    assert.ok(proj.scaleAlong > proj.scaleAcross && proj.scaleAcross >= 3.6);
    assert.ok(Math.hypot(proj.offsetX, proj.offsetY) <= 3.6 * 0.75);
});

test('deterministic tree variation is stable and bounded', () => {
    const a = deterministicTreeVariation(-113.5255, 53.5264);
    const b = deterministicTreeVariation(-113.5255, 53.5264);
    const c = deterministicTreeVariation(-113.5260, 53.5270);
    assert.deepEqual(a, b);
    assert.notDeepEqual(a, c);
    assert.ok(a.yaw >= 0 && a.yaw < Math.PI * 2);
    assert.ok(Math.abs(a.leanX) <= 0.04 && Math.abs(a.leanY) <= 0.04);
    assert.ok(a.tintScale >= 0.90 && a.tintScale <= 1.10);
});

test('parseCampusTrees keeps valid trees and skips malformed entries', () => {
    const warnings = [];
    const parsed = parseCampusTrees({
        version: 1,
        sources: ['edmonton', 'osm', 'woodland'],
        origin: [-113.525, 53.524],
        archetypes: [...TREE_ARCHETYPES],
        palette: [...TREE_PALETTE],
        species: ['American Elm', 'Paper Birch'],
        trees: [
            [-113.5255, 53.5264, 0, 17.5, 7.1, 0, 0, 0, 0],
            [-113.5261, 53.5290, 4, 13.0, 2.6, 10, 1, 2, TREE_FLAG_PALE_BARK],
            [NaN, 53.526, 0, 10, 4, 0],                  // non-finite lon
            [-113.525, 53.526, 99, 10, 4, 0],             // bad archetype index
            [-113.525, 53.526, 0, -5, 4, 0],              // negative height
            [-113.525, 53.526, 0]                         // too short
        ]
    }, msg => warnings.push(msg));

    assert.equal(parsed.trees.length, 2);
    assert.equal(warnings.length, 4);
    assert.equal(parsed.trees[0].archetype, 'elm');
    assert.equal(parsed.trees[0].species, 'American Elm');
    assert.equal(parsed.trees[0].source, 'edmonton');
    assert.equal(parsed.trees[0].paleBark, false);
    assert.equal(parsed.trees[1].archetype, 'poplar');
    assert.equal(parsed.trees[1].species, 'Paper Birch');
    assert.equal(parsed.trees[1].source, 'woodland');
    assert.equal(parsed.trees[1].paleBark, true);

    assert.throws(() => parseCampusTrees({ version: 2, origin: [0, 0], archetypes: ['elm'], palette: ['#000'], trees: [] }));
});

function pointInRing(x, y, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[i][0], yi = ring[i][1];
        const xj = ring[j][0], yj = ring[j][1];
        if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
}

function pointInPolygon(x, y, rings) {
    if (!pointInRing(x, y, rings[0])) return false;
    for (let i = 1; i < rings.length; i++) {
        if (pointInRing(x, y, rings[i])) return false;
    }
    return true;
}

function loadCampusBuildingPolygons() {
    const mapData = JSON.parse(readFileSync(new URL('../MapApp/wwwroot/map.geojson', import.meta.url), 'utf8'));
    const overrides = JSON.parse(readFileSync(new URL('../MapApp/wwwroot/routing-overrides.geojson', import.meta.url), 'utf8'));
    const replaced = new Set(overrides.features.map(f => f.properties?.['@id']).filter(Boolean));
    const features = [...mapData.features.filter(f => !replaced.has(f.properties?.['@id'])), ...overrides.features];
    const polygons = [];
    for (const f of features) {
        if (!f.properties?.building) continue;
        const g = f.geometry;
        if (!g) continue;
        const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
        for (const rings of polys) {
            let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
            for (const [x, y] of rings[0]) {
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
            }
            polygons.push({ rings, minX, maxX, minY, maxY, name: f.properties.name || f.properties['@id'] });
        }
    }
    return polygons;
}

const treesUrl = new URL('../MapApp/wwwroot/3d/campus-trees.json', import.meta.url);
const TRIS_PER_ARCHETYPE = { elm: 238, spruce: 206, pine: 216, broadleaf: 226, poplar: 192, ornamental: 184 };

test('generated campus-trees.json is compact, true-to-scale, on-campus, and free of roof collisions', {
    skip: !existsSync(treesUrl) && 'campus-trees.json not built'
}, () => {
    const sizeBytes = statSync(treesUrl).size;
    assert.ok(sizeBytes < 100_000, `campus-trees.json is ${(sizeBytes / 1024).toFixed(1)} KB (expected < 100 KB)`);

    const raw = JSON.parse(readFileSync(treesUrl, 'utf8'));
    const warnings = [];
    const { origin, trees } = parseCampusTrees(raw, msg => warnings.push(msg));
    assert.deepEqual(warnings, []);
    assert.equal(trees.length, raw.trees.length);
    assert.ok(trees.length >= 450 && trees.length <= 850, `expected 450..850 trees, got ${trees.length}`);
    assert.ok(origin[0] >= -113.5345 && origin[0] <= -113.5145);
    assert.ok(origin[1] >= 53.5165 && origin[1] <= 53.5315);

    const archetypes = new Set();
    const sources = new Set();
    const byArchetype = new Map(TREE_ARCHETYPES.map(a => [a, { heights: [], radii: [] }]));
    const buildings = loadCampusBuildingPolygons();
    let roofHits = 0;
    let mainQuadCount = 0;
    let totalTriangles = 0;

    for (const tree of trees) {
        // Strictly inside tight campus + river-valley top-edge rim bounds (no Windsor Park/Garneau/valley-floor sprawl).
        assert.ok(tree.lon >= -113.5345 && tree.lon <= -113.5145, `lon outside tight campus mask: ${tree.lon}`);
        assert.ok(tree.lat >= 53.5165 && tree.lat <= 53.5315, `lat outside tight campus+rim mask: ${tree.lat}`);
        assert.ok(tree.height >= 3.2 && tree.height <= 14.5, `height out of true-to-scale range: ${tree.height}`);
        assert.ok(tree.radius >= 1.2 && tree.radius <= 4.8, `radius out of true-to-scale range: ${tree.radius}`);
        archetypes.add(tree.archetype);
        sources.add(tree.source);
        byArchetype.get(tree.archetype).heights.push(tree.height);
        byArchetype.get(tree.archetype).radii.push(tree.radius);
        totalTriangles += TRIS_PER_ARCHETYPE[tree.archetype] + 2; // sculpted archetype + ground shadow quad

        if (tree.lat >= 53.5255 && tree.lat <= 53.5285 && tree.lon >= -113.527 && tree.lon <= -113.522) {
            mainQuadCount++;
        }

        for (const b of buildings) {
            if (tree.lon < b.minX || tree.lon > b.maxX || tree.lat < b.minY || tree.lat > b.maxY) continue;
            if (pointInPolygon(tree.lon, tree.lat, b.rings)) {
                roofHits++;
                break;
            }
        }
    }

    const median = arr => [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)];
    assert.ok(median(byArchetype.get('elm').heights) <= 12.0, 'elm median height should be <= 12 m');
    assert.ok(median(byArchetype.get('elm').radii) <= 4.3, 'elm median radius should be <= 4.3 m');
    assert.ok(median(byArchetype.get('broadleaf').heights) <= 10.5, 'broadleaf median height should be <= 10.5 m');
    assert.ok(median(byArchetype.get('ornamental').heights) <= 6.2, 'ornamental median height should be <= 6.2 m');

    assert.equal(roofHits, 0, `${roofHits} trees fell inside campus building footprints`);
    assert.ok(mainQuadCount >= 25, `expected >= 25 trees in Main Quad area, got ${mainQuadCount}`);
    assert.ok(totalTriangles >= 100_000 && totalTriangles <= 200_000, `sculpted GPU-instanced triangles ${totalTriangles} outside expected 100k..200k range`);
    for (const arch of TREE_ARCHETYPES) assert.ok(archetypes.has(arch), `missing archetype ${arch}`);
    assert.ok(sources.has('edmonton'), 'missing City of Edmonton campus-perimeter trees');
    assert.ok(sources.has('campus-canopy'), 'missing aerial-detected on-campus trees');
    assert.ok(sources.has('rim-woodland'), 'missing river-valley top-edge rim trees');
});

test('3D rendering modules enforce single RTT stack, AO vertex colors, and terrain-hugging ground shadows', () => {
    const map3dJs = readFileSync(new URL('../MapApp/wwwroot/map3d.mjs', import.meta.url), 'utf8');
    const trees3dJs = readFileSync(new URL('../MapApp/wwwroot/trees3d.mjs', import.meta.url), 'utf8');

    // No redundant dual-DEM hillshade source or post-symbol route3d-hidden RTT stack splitter.
    assert.ok(!map3dJs.includes('hillshade-dem'), 'hillshade-dem dual raster-dem source should be removed');
    assert.ok(!map3dJs.includes('terrain-hillshade'), 'terrain-hillshade layer should be removed');
    assert.ok(!map3dJs.includes('route3d-hidden'), 'post-symbol route3d-hidden MapLibre layer must not split RTT stacks');

    // High-zoom terrain/RTT/vector overscale caps, shared building shader materials, and spatial tree frustum culling.
    assert.ok(map3dJs.includes('TERRAIN_RTT_MAX_ZOOM'), 'map3d must cap terrain RTT tile zoom to avoid RenderPool thrashing at z19-21');
    assert.ok(map3dJs.includes('TERRAIN_MESH_SIZE'), 'map3d must cap terrain mesh subdivision size');
    assert.ok(map3dJs.includes('VECTOR_OVERSCALE_MAX_ZOOM'), 'map3d must cap vector tile overscaling at high zoom');
    assert.ok(map3dJs.includes('aBuildingHeight'), 'map3d must share building materials using per-vertex aBuildingHeight');

    // Sculpted trees use smooth shading, baked vertex AO, strict bound normalization, frustum culling, and instanced ground shadows.
    assert.ok(trees3dJs.includes('vertexColors'), 'trees3d must enable vertexColors for baked AO');
    assert.ok(trees3dJs.includes('normalizePartsBounds'), 'trees3d must strictly normalize archetype bounds to <= 1.0');
    assert.ok(trees3dJs.includes('createGroundShadowTexture'), 'trees3d must render soft instanced ground shadows');
    assert.ok(trees3dJs.includes('updateFrustum'), 'trees3d must frustum-cull off-screen tree cells');
});
