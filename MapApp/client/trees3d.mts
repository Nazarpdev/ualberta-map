/** Instanced 3D botanical tree meshes for the MapLibre/Three.js campus view.
 *  Builds 6 sculpted low-poly archetypes (trunk + foliage per archetype = 12 draw calls
 *  for thousands of trees), with deterministic rotation, subtle lean and species tints. */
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

export interface CampusTreesLayer {
    readonly group: THREE.Group;
    readonly count: number;
    setOpacity(opacity: number): void;
    /** Update tree base Z coordinates from a ground-elevation sampler (metres ASL, or null/0 when flat).
     *  Returns true if any instance matrix changed. */
    syncElevations(sampleElevation: (lon: number, lat: number) => number | null): boolean;
    dispose(): void;
}

const BARK_STANDARD = new THREE.Color('#6b5848');
const BARK_CONIFER = new THREE.Color('#574436');
const BARK_PALE = new THREE.Color('#c5c0b5'); // Paper Birch & Trembling Aspen

// Root the trunk slightly underground (in normalized height) so downhill trunks on
// sloped river-valley terrain never hover above the DEM surface.
const ROOT_DEPTH = -0.16;
const ELEV_EPSILON = 0.05; // metres; skip redundant GPU matrix uploads below 5 cm

/** Merge non-indexed geometries into one flat-shaded BufferGeometry (no external addons). */
function mergeGeometries(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
    const normalized = parts.map(part => {
        const g = part.index ? part.toNonIndexed() : part;
        return g;
    });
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

/** Create a Z-up tapered cylinder spanning [z0, z1] with optional tilt along (tiltX, tiltY). */
function makeLimb(
    z0: number,
    z1: number,
    rBottom: number,
    rTop: number,
    radialSegments = 6,
    dx = 0,
    dy = 0
): THREE.BufferGeometry {
    const dz = z1 - z0;
    const length = Math.hypot(dx, dy, dz);
    const geom = new THREE.CylinderGeometry(rTop, rBottom, length, radialSegments, 1);
    // CylinderGeometry is Y-up; align +Y with the segment vector (dx, dy, dz).
    const dir = new THREE.Vector3(dx, dy, dz).normalize();
    const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
    geom.applyQuaternion(quat);
    geom.translate(dx * 0.5, dy * 0.5, z0 + dz * 0.5);
    return geom;
}

/** Create a Z-up conical whorl spanning [z0, z1]. */
function makeConeWhorl(
    z0: number,
    z1: number,
    rBottom: number,
    rTop: number,
    radialSegments = 7,
    twist = 0
): THREE.BufferGeometry {
    const height = z1 - z0;
    const geom = new THREE.CylinderGeometry(rTop, rBottom, height, radialSegments, 1);
    geom.rotateX(Math.PI / 2);
    if (twist) geom.rotateZ(twist);
    geom.translate(0, 0, z0 + height * 0.5);
    return geom;
}

/** Create an organic faceted lobe (dodecahedron) scaled by (rx, ry, rz) at (cx, cy, cz). */
function makeLobe(
    cx: number,
    cy: number,
    cz: number,
    rx: number,
    ry: number,
    rz: number,
    rotZ = 0,
    rotX = 0
): THREE.BufferGeometry {
    const geom = new THREE.DodecahedronGeometry(1, 0);
    if (rotX) geom.rotateX(rotX);
    if (rotZ) geom.rotateZ(rotZ);
    geom.scale(rx, ry, rz);
    geom.translate(cx, cy, cz);
    return geom;
}

/** Build sculpted low-poly normalized geometry (base z=0, top z=1, crown radius=1) for each archetype. */
function buildArchetypeGeometry(archetype: TreeArchetype): ArchetypeGeometry {
    switch (archetype) {
        case 'elm': {
            // Iconic vase/umbrella arching canopy with visible V-forked primary limbs.
            const trunkParts: THREE.BufferGeometry[] = [
                makeLimb(ROOT_DEPTH, 0.44, 0.08, 0.048, 6)
            ];
            for (let i = 0; i < 3; i++) {
                const a = (i * Math.PI * 2) / 3 + 0.35;
                trunkParts.push(makeLimb(0.37, 0.68, 0.036, 0.018, 5, Math.cos(a) * 0.28, Math.sin(a) * 0.28));
            }
            const foliageParts: THREE.BufferGeometry[] = [
                makeLobe(0, 0, 0.80, 0.60, 0.58, 0.21, 0.2, 0.1),
                makeLobe(0.08, -0.05, 0.90, 0.40, 0.38, 0.12, 1.1, 0.2)
            ];
            const ringCount = 5;
            for (let i = 0; i < ringCount; i++) {
                const a = (i * Math.PI * 2) / ringCount;
                const r = 0.55 + (i % 2) * 0.06;
                const z = 0.72 + (i % 2) * 0.05;
                foliageParts.push(makeLobe(
                    Math.cos(a) * r,
                    Math.sin(a) * r,
                    z,
                    0.48,
                    0.44,
                    0.20,
                    a + 0.4,
                    0.18
                ));
            }
            return { trunk: mergeGeometries(trunkParts), foliage: mergeGeometries(foliageParts) };
        }

        case 'spruce': {
            // Classic tiered conical evergreen with scalloped alternating whorls.
            const trunk = mergeGeometries([makeLimb(ROOT_DEPTH, 0.55, 0.095, 0.032, 6)]);
            const foliage = mergeGeometries([
                makeConeWhorl(0.12, 0.44, 1.00, 0.20, 7, 0.0),
                makeConeWhorl(0.30, 0.60, 0.86, 0.16, 7, 0.45),
                makeConeWhorl(0.47, 0.75, 0.68, 0.12, 7, 0.90),
                makeConeWhorl(0.63, 0.88, 0.48, 0.07, 7, 1.35),
                makeConeWhorl(0.77, 1.00, 0.28, 0.00, 6, 0.22)
            ]);
            return { trunk, foliage };
        }

        case 'pine': {
            // Exposed lower trunk + irregular upper-tufted pine bough clusters.
            const trunk = mergeGeometries([
                makeLimb(ROOT_DEPTH, 0.72, 0.088, 0.034, 6),
                makeLimb(0.52, 0.66, 0.034, 0.016, 5, 0.26, 0.14),
                makeLimb(0.58, 0.74, 0.030, 0.015, 5, -0.24, -0.18)
            ]);
            const foliage = mergeGeometries([
                makeLobe(0.36, 0.18, 0.60, 0.56, 0.50, 0.16, 0.3, 0.12),
                makeLobe(-0.34, -0.22, 0.68, 0.58, 0.52, 0.17, 1.4, -0.1),
                makeLobe(-0.18, 0.34, 0.77, 0.54, 0.48, 0.16, 2.3, 0.15),
                makeLobe(0.24, -0.26, 0.84, 0.50, 0.46, 0.15, 0.9, -0.12),
                makeLobe(-0.04, 0.05, 0.92, 0.46, 0.44, 0.13, 1.9, 0.08)
            ]);
            return { trunk, foliage };
        }

        case 'poplar': {
            // Tall, slender columnar/upright canopy (Aspen & Paper Birch).
            const trunk = mergeGeometries([makeLimb(ROOT_DEPTH, 0.64, 0.078, 0.028, 6)]);
            const foliage = mergeGeometries([
                makeLobe(0.06, -0.04, 0.42, 0.76, 0.72, 0.20, 0.2, 0.1),
                makeLobe(-0.07, 0.06, 0.58, 0.86, 0.80, 0.22, 1.1, -0.08),
                makeLobe(0.08, 0.05, 0.74, 0.74, 0.70, 0.20, 2.1, 0.12),
                makeLobe(-0.04, -0.05, 0.88, 0.48, 0.46, 0.15, 0.7, -0.05),
                makeLobe(-0.28, -0.18, 0.52, 0.42, 0.38, 0.16, 1.7, 0.15),
                makeLobe(0.26, 0.18, 0.66, 0.40, 0.38, 0.15, 2.6, -0.12)
            ]);
            return { trunk, foliage };
        }

        case 'ornamental': {
            // Compact low-branching rounded/spreading crown (Crabapple, Lilac, Mayday).
            const trunk = mergeGeometries([
                makeLimb(ROOT_DEPTH, 0.34, 0.085, 0.046, 6),
                makeLimb(0.24, 0.44, 0.04, 0.022, 5, 0.18, 0.12),
                makeLimb(0.24, 0.44, 0.04, 0.022, 5, -0.17, -0.13)
            ]);
            const foliageParts: THREE.BufferGeometry[] = [
                makeLobe(0, 0, 0.58, 0.68, 0.66, 0.33, 0.4, 0.1),
                makeLobe(0.05, -0.04, 0.78, 0.52, 0.50, 0.22, 1.3, 0.12)
            ];
            for (let i = 0; i < 4; i++) {
                const a = (i * Math.PI) / 2 + 0.3;
                foliageParts.push(makeLobe(
                    Math.cos(a) * 0.44,
                    Math.sin(a) * 0.44,
                    0.54 + (i % 2) * 0.07,
                    0.52,
                    0.48,
                    0.26,
                    a + 0.5,
                    0.15
                ));
            }
            return { trunk, foliage: mergeGeometries(foliageParts) };
        }

        case 'broadleaf':
        default: {
            // Sculpted multi-lobe rounded/oval shade-tree crown (Ash, Maple, Oak, Linden).
            const trunk = mergeGeometries([
                makeLimb(ROOT_DEPTH, 0.46, 0.085, 0.046, 6),
                makeLimb(0.36, 0.56, 0.042, 0.022, 5, 0.16, -0.12),
                makeLimb(0.36, 0.56, 0.042, 0.022, 5, -0.15, 0.14)
            ]);
            const foliageParts: THREE.BufferGeometry[] = [
                makeLobe(0, 0, 0.66, 0.66, 0.64, 0.31, 0.15, 0.1),
                makeLobe(0.06, -0.06, 0.84, 0.48, 0.46, 0.18, 1.4, -0.08)
            ];
            for (let i = 0; i < 5; i++) {
                const a = (i * Math.PI * 2) / 5 + 0.2;
                const r = 0.44 + (i % 2) * 0.05;
                foliageParts.push(makeLobe(
                    Math.cos(a) * r,
                    Math.sin(a) * r,
                    0.60 + (i % 3) * 0.06,
                    0.50,
                    0.46,
                    0.25,
                    a + 0.6,
                    0.14
                ));
            }
            return { trunk, foliage: mergeGeometries(foliageParts) };
        }
    }
}

interface TreeInstanceRecord {
    tree: CampusTree;
    x: number;
    y: number;
    z: number;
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

    for (const archetype of TREE_ARCHETYPES) {
        const list = byArchetype.get(archetype)!;
        if (!list.length) continue;

        const geom = customAssets?.[archetype] ?? buildArchetypeGeometry(archetype);
        const trunkMaterial = new THREE.MeshLambertMaterial({ color: 0xffffff });
        const foliageMaterial = new THREE.MeshLambertMaterial({ color: 0xffffff });

        const trunkMesh = new THREE.InstancedMesh(geom.trunk, trunkMaterial, list.length);
        const foliageMesh = new THREE.InstancedMesh(geom.foliage, foliageMaterial, list.length);
        trunkMesh.frustumCulled = false;
        foliageMesh.frustumCulled = false;
        trunkMesh.matrixAutoUpdate = false;
        foliageMesh.matrixAutoUpdate = false;
        trunkMesh.updateMatrix();
        foliageMesh.updateMatrix();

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

            records.push({ tree, x: coord.x, y: coord.y, z: 0, quaternion, scale });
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
        syncElevations(sampleElevation) {
            let anyChanged = false;
            for (const bucket of buckets) {
                let bucketChanged = false;
                for (let i = 0; i < bucket.records.length; i++) {
                    const rec = bucket.records[i];
                    const sampled = sampleElevation(rec.tree.lon, rec.tree.lat);
                    const nextZ = (sampled !== null && Number.isFinite(sampled)) ? sampled : 0;
                    if (Math.abs(nextZ - rec.z) <= ELEV_EPSILON) continue;
                    rec.z = nextZ;
                    position.set(rec.x, rec.y, nextZ);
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
            return anyChanged;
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
