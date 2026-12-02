/** Ultra-lightweight instanced 3D botanical tree meshes for the MapLibre/Three.js
 *  campus view. Builds 6 distinct sculpted low-poly archetypes (~42-50 tris/tree,
 *  < 35K triangles total across campus, 12 instanced draw calls) with deterministic
 *  rotation, subtle lean, species tints, and settled terrain-elevation caching. */
import * as THREE from 'three';
import {
    TREE_ARCHETYPES,
    deterministicTreeVariation
} from './trees3d-data.mjs';
import type { CampusTree, TreeArchetype } from './trees3d-data.mjs';

export interface ArchetypeGeometry {
    trunk: THREE.BufferGeometry;
    foliage: THREE.BufferGeometry;
}

/** Optional hook to supply custom per-archetype meshes (e.g. from loaded .glb assets). */
export type TreeAssetProvider = Partial<Record<TreeArchetype, ArchetypeGeometry>>;

export interface TreeModelCoord {
    x: number;
    y: number;
}

export interface ElevationSyncResult {
    changed: boolean;
    unresolved: number;
}

export interface CampusTreesLayer {
    readonly group: THREE.Group;
    readonly count: number;
    readonly triangleCount: number;
    setOpacity(opacity: number): void;
    /** Update tree base Z coordinates from a ground-elevation sampler (metres ASL, or null when flat).
     *  Skips already-resolved trees unless `force` is true (e.g. after higher-zoom DEM tiles load). */
    syncElevations(
        sampleElevation: (lon: number, lat: number) => number | null,
        terrainActive: boolean,
        force?: boolean
    ): ElevationSyncResult;
    dispose(): void;
}

const BARK_STANDARD = new THREE.Color('#6b5848');
const BARK_CONIFER = new THREE.Color('#574436');
const BARK_PALE = new THREE.Color('#c5c0b5'); // Paper Birch & Trembling Aspen

// Root the trunk slightly underground (in normalized height) so downhill trunks on
// sloped river-valley terrain never hover above the DEM surface.
const ROOT_DEPTH = -0.16;
const ELEV_EPSILON = 0.05; // metres; skip redundant GPU matrix uploads below 5 cm

/** Merge geometries into one flat-shaded non-indexed BufferGeometry (no external addons). */
function mergeGeometries(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
    const normalized = parts.map(part => (part.index ? part.toNonIndexed() : part));
    let totalFloats = 0;
    for (const g of normalized) {
        const attr = g.getAttribute('position');
        if (attr) totalFloats += attr.array.length;
    }
    const positions = new Float32Array(totalFloats);
    let offset = 0;
    for (const g of normalized) {
        const attr = g.getAttribute('position');
        if (attr) {
            positions.set(attr.array as Float32Array, offset);
            offset += attr.array.length;
        }
        g.dispose();
    }
    const merged = new THREE.BufferGeometry();
    merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    merged.computeVertexNormals();
    merged.computeBoundingSphere();
    return merged;
}

/** 5-sided open tapered Z-up trunk (10 triangles). */
function makeTrunk(z0: number, z1: number, rBottom: number, rTop: number): THREE.BufferGeometry {
    const height = z1 - z0;
    const geom = new THREE.CylinderGeometry(rTop, rBottom, height, 5, 1, true);
    geom.rotateX(Math.PI / 2);
    geom.translate(0, 0, z0 + height * 0.5);
    return geom;
}

/** 6-sided closed Z-up conical whorl (12 triangles). */
function makeConeWhorl(z0: number, z1: number, radius: number, twist = 0): THREE.BufferGeometry {
    const height = z1 - z0;
    const geom = new THREE.ConeGeometry(radius, height, 6, 1, false);
    geom.rotateX(Math.PI / 2);
    if (twist) geom.rotateZ(twist);
    geom.translate(0, 0, z0 + height * 0.5);
    return geom;
}

/** 6-sided faceted bipyramid tuft (12 triangles) for pine boughs & ornamental accents. */
function makeBipyramid(
    cx: number,
    cy: number,
    cz: number,
    rx: number,
    ry: number,
    rzTop: number,
    rzBot: number,
    twist = 0
): THREE.BufferGeometry {
    const top = new THREE.ConeGeometry(1, rzTop, 6, 1, true);
    top.rotateX(Math.PI / 2);
    top.translate(0, 0, rzTop * 0.5);

    const bot = new THREE.ConeGeometry(1, rzBot, 6, 1, true);
    bot.rotateX(-Math.PI / 2);
    bot.translate(0, 0, -rzBot * 0.5);

    const merged = mergeGeometries([top, bot]);
    if (twist) merged.rotateZ(twist);
    merged.scale(rx, ry, 1);
    merged.translate(cx, cy, cz);
    return merged;
}

/** 20-triangle sculpted icosahedron crown lobe. */
function makeIcoLobe(
    cx: number,
    cy: number,
    cz: number,
    rx: number,
    ry: number,
    rz: number,
    rotZ = 0,
    rotX = 0
): THREE.BufferGeometry {
    const geom = new THREE.IcosahedronGeometry(1, 0);
    if (rotX) geom.rotateX(rotX);
    if (rotZ) geom.rotateZ(rotZ);
    geom.scale(rx, ry, rz);
    geom.translate(cx, cy, cz);
    return geom;
}

/** Build ultra-lightweight sculpted geometry (base z=0, top z=1, radius=1; 42-50 tris/tree). */
function buildArchetypeGeometry(archetype: TreeArchetype): ArchetypeGeometry {
    switch (archetype) {
        case 'elm': {
            // Iconic wide arching umbrella dome over a tall tapered vase trunk (50 tris).
            const trunk = mergeGeometries([makeTrunk(ROOT_DEPTH, 0.58, 0.085, 0.042)]);
            const foliage = mergeGeometries([
                makeIcoLobe(0.0, 0.0, 0.77, 1.02, 0.96, 0.24, 0.25, 0.08),
                makeIcoLobe(0.14, -0.10, 0.85, 0.68, 0.64, 0.16, 1.2, -0.06)
            ]);
            return { trunk, foliage };
        }

        case 'spruce': {
            // Classic 3-tiered alternating conical evergreen reaching low toward ground (46 tris).
            const trunk = mergeGeometries([makeTrunk(ROOT_DEPTH, 0.42, 0.095, 0.035)]);
            const foliage = mergeGeometries([
                makeConeWhorl(0.14, 0.52, 1.00, 0.0),
                makeConeWhorl(0.38, 0.78, 0.76, 0.52),
                makeConeWhorl(0.62, 1.00, 0.46, 0.26)
            ]);
            return { trunk, foliage };
        }

        case 'pine': {
            // Tall exposed lower trunk + 3 asymmetric flattened upper bough tufts (46 tris).
            const trunk = mergeGeometries([makeTrunk(ROOT_DEPTH, 0.78, 0.088, 0.032)]);
            const foliage = mergeGeometries([
                makeBipyramid(0.32, 0.16, 0.64, 0.68, 0.60, 0.18, 0.11, 0.2),
                makeBipyramid(-0.30, -0.18, 0.76, 0.66, 0.58, 0.17, 0.10, 1.3),
                makeBipyramid(0.02, 0.06, 0.90, 0.56, 0.52, 0.12, 0.10, 2.2)
            ]);
            return { trunk, foliage };
        }

        case 'poplar': {
            // Tall slender columnar/upright canopy for Aspen & Paper Birch (50 tris).
            const trunk = mergeGeometries([makeTrunk(ROOT_DEPTH, 0.58, 0.075, 0.028)]);
            const foliage = mergeGeometries([
                makeIcoLobe(0.05, -0.04, 0.54, 0.86, 0.80, 0.30, 0.3, 0.06),
                makeIcoLobe(-0.06, 0.05, 0.78, 0.68, 0.64, 0.24, 1.4, -0.08)
            ]);
            return { trunk, foliage };
        }

        case 'ornamental': {
            // Compact low-branching rounded/spreading ornamental crown (42 tris).
            const trunk = mergeGeometries([makeTrunk(ROOT_DEPTH, 0.38, 0.085, 0.044)]);
            const foliage = mergeGeometries([
                makeIcoLobe(-0.04, 0.03, 0.63, 0.92, 0.88, 0.37, 0.4, 0.08),
                makeBipyramid(0.28, -0.20, 0.60, 0.60, 0.56, 0.24, 0.18, 1.1)
            ]);
            return { trunk, foliage };
        }

        case 'broadleaf':
        default: {
            // Classic asymmetric two-lobe sculpted shade crown for Ash/Maple/Oak/Linden (50 tris).
            const trunk = mergeGeometries([makeTrunk(ROOT_DEPTH, 0.50, 0.088, 0.044)]);
            const foliage = mergeGeometries([
                makeIcoLobe(-0.08, 0.06, 0.66, 0.92, 0.86, 0.34, 0.2, 0.08),
                makeIcoLobe(0.24, -0.18, 0.73, 0.66, 0.62, 0.26, 1.5, -0.10)
            ]);
            return { trunk, foliage };
        }
    }
}

interface TreeInstanceRecord {
    tree: CampusTree;
    x: number;
    y: number;
    z: number;
    resolved: boolean;
    quaternion: THREE.Quaternion;
    scale: THREE.Vector3;
}

interface ArchetypeBucket {
    trunkMesh: THREE.InstancedMesh;
    foliageMesh: THREE.InstancedMesh;
    trunkMaterial: THREE.MeshLambertMaterial;
    foliageMaterial: THREE.MeshLambertMaterial;
    trunkGeometry: THREE.BufferGeometry;
    foliageGeometry: THREE.BufferGeometry;
    records: TreeInstanceRecord[];
}

const geometryTriangles = (geom: THREE.BufferGeometry): number => {
    const pos = geom.getAttribute('position');
    return pos ? Math.floor(pos.count / 3) : 0;
};

/** Build the instanced 3D tree group for a list of decoded trees. */
export function createCampusTreesLayer(
    trees: CampusTree[],
    toModel: (lon: number, lat: number) => TreeModelCoord,
    customAssets?: TreeAssetProvider
): CampusTreesLayer {
    const group = new THREE.Group();
    group.name = 'campus-trees';

    const byArchetype = new Map<TreeArchetype, CampusTree[]>();
    for (const archetype of TREE_ARCHETYPES) byArchetype.set(archetype, []);
    for (const tree of trees) byArchetype.get(tree.archetype)!.push(tree);

    const buckets: ArchetypeBucket[] = [];
    const matrix = new THREE.Matrix4();
    const position = new THREE.Vector3();
    const euler = new THREE.Euler();
    const foliageColor = new THREE.Color();
    const barkColor = new THREE.Color();
    let totalTriangles = 0;

    for (const archetype of TREE_ARCHETYPES) {
        const list = byArchetype.get(archetype)!;
        if (!list.length) continue;

        const geom = customAssets?.[archetype] ?? buildArchetypeGeometry(archetype);
        const trunkMaterial = new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: true });
        const foliageMaterial = new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: true });

        const trunkMesh = new THREE.InstancedMesh(geom.trunk, trunkMaterial, list.length);
        const foliageMesh = new THREE.InstancedMesh(geom.foliage, foliageMaterial, list.length);
        trunkMesh.frustumCulled = false;
        foliageMesh.frustumCulled = false;
        trunkMesh.matrixAutoUpdate = false;
        foliageMesh.matrixAutoUpdate = false;
        trunkMesh.updateMatrix();
        foliageMesh.updateMatrix();

        totalTriangles += list.length * (geometryTriangles(geom.trunk) + geometryTriangles(geom.foliage));

        const baseBark = (archetype === 'spruce' || archetype === 'pine') ? BARK_CONIFER : BARK_STANDARD;
        const records: TreeInstanceRecord[] = [];

        for (let i = 0; i < list.length; i++) {
            const tree = list[i];
            const coord = toModel(tree.lon, tree.lat);
            const v = deterministicTreeVariation(tree.lon, tree.lat);
            euler.set(v.leanX, v.leanY, v.yaw, 'ZXY');
            const quaternion = new THREE.Quaternion().setFromEuler(euler);
            const scale = new THREE.Vector3(tree.radius, tree.radius, tree.height);
            position.set(coord.x, coord.y, 0);
            matrix.compose(position, quaternion, scale);

            trunkMesh.setMatrixAt(i, matrix);
            foliageMesh.setMatrixAt(i, matrix);

            foliageColor.set(tree.color).multiplyScalar(v.tintScale);
            foliageMesh.setColorAt(i, foliageColor);

            barkColor.copy(tree.paleBark ? BARK_PALE : baseBark).multiplyScalar(0.95 + (v.tintScale - 0.91) * 0.55);
            trunkMesh.setColorAt(i, barkColor);

            records.push({ tree, x: coord.x, y: coord.y, z: 0, resolved: false, quaternion, scale });
        }

        trunkMesh.instanceMatrix.needsUpdate = true;
        foliageMesh.instanceMatrix.needsUpdate = true;
        if (trunkMesh.instanceColor) trunkMesh.instanceColor.needsUpdate = true;
        if (foliageMesh.instanceColor) foliageMesh.instanceColor.needsUpdate = true;

        group.add(trunkMesh, foliageMesh);
        buckets.push({
            trunkMesh,
            foliageMesh,
            trunkMaterial,
            foliageMaterial,
            trunkGeometry: geom.trunk,
            foliageGeometry: geom.foliage,
            records
        });
    }

    return {
        group,
        count: trees.length,
        triangleCount: totalTriangles,
        setOpacity(opacity: number) {
            const transparent = opacity < 1;
            for (const bucket of buckets) {
                for (const material of [bucket.trunkMaterial, bucket.foliageMaterial]) {
                    if (material.transparent !== transparent) {
                        material.transparent = transparent;
                        material.needsUpdate = true;
                    }
                    material.opacity = opacity;
                }
            }
        },
        syncElevations(sampleElevation, terrainActive, force = false) {
            let anyChanged = false;
            let unresolved = 0;

            for (const bucket of buckets) {
                let bucketChanged = false;
                for (let i = 0; i < bucket.records.length; i++) {
                    const rec = bucket.records[i];
                    if (!terrainActive) {
                        rec.resolved = false;
                        if (Math.abs(rec.z) <= ELEV_EPSILON) continue;
                        rec.z = 0;
                    } else {
                        if (!force && rec.resolved) continue;
                        const sampled = sampleElevation(rec.tree.lon, rec.tree.lat);
                        if (sampled !== null && Number.isFinite(sampled) && Math.abs(sampled) > 1e-3) {
                            rec.resolved = true;
                            if (Math.abs(sampled - rec.z) <= ELEV_EPSILON) continue;
                            rec.z = sampled;
                        } else {
                            unresolved++;
                            continue;
                        }
                    }
                    position.set(rec.x, rec.y, rec.z);
                    matrix.compose(position, rec.quaternion, rec.scale);
                    bucket.trunkMesh.setMatrixAt(i, matrix);
                    bucket.foliageMesh.setMatrixAt(i, matrix);
                    bucketChanged = true;
                }
                if (bucketChanged) {
                    bucket.trunkMesh.instanceMatrix.needsUpdate = true;
                    bucket.foliageMesh.instanceMatrix.needsUpdate = true;
                    anyChanged = true;
                }
            }
            return { changed: anyChanged, unresolved };
        },
        dispose() {
            for (const bucket of buckets) {
                group.remove(bucket.trunkMesh, bucket.foliageMesh);
                bucket.trunkMesh.dispose();
                bucket.foliageMesh.dispose();
                bucket.trunkMaterial.dispose();
                bucket.foliageMaterial.dispose();
                bucket.trunkGeometry.dispose();
                bucket.foliageGeometry.dispose();
            }
            buckets.length = 0;
        }
    };
}
