/** Sculpted instanced 3D botanical tree meshes for the MapLibre/Three.js campus view.
 *  Builds 6 distinct smooth-shaded organic archetypes (~180–240 tris/tree, strictly
 *  normalized to radius <= 1.0 & height == 1.0) with baked per-vertex canopy & trunk
 *  ambient occlusion and 1 single instanced draw call for terrain-hugging soft ground
 *  shadows projected away from the south-west afternoon sun. */
import * as THREE from 'three';
import {
    TREE_ARCHETYPES,
    computeTreeShadowProjection,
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
    /** Cull off-screen tree cells and archetype buckets against the current camera frustum.
     *  Returns true if at least one tree or ground shadow is visible. */
    updateFrustum(frustum: THREE.Frustum): boolean;
    /** Re-enable all tree meshes (e.g. for shader warm-up). */
    resetCulling(): void;
    /** Update tree base Z coordinates (and ground shadow slope tilt) from a ground-elevation
     *  sampler (metres ASL, or null when flat). Skips already-resolved trees unless `force` is true. */
    syncElevations(
        sampleElevation: (lon: number, lat: number) => number | null,
        terrainActive: boolean,
        force?: boolean
    ): ElevationSyncResult;
    dispose(): void;
}

const BARK_STANDARD = new THREE.Color('#6b5848');
const BARK_CONIFER = new THREE.Color('#574436');
const BARK_PALE = new THREE.Color('#cbc6bc'); // Paper Birch & Trembling Aspen

// Root the trunk slightly underground (in normalized height) so downhill trunks on
// sloped river-valley terrain never hover above the DEM surface.
const ROOT_DEPTH = -0.18;
const ELEV_EPSILON = 0.05; // metres; skip redundant GPU matrix uploads below 5 cm
const SHADOW_MAX_OPACITY = 0.36;
const SHADOW_BASE_LIFT = 0.14; // metres above terrain surface (+ polygonOffset)
const SLOPE_SAMPLE_M = 4.0;
const MAX_SHADOW_TILT_RAD = 0.56; // ~32 deg clamp against noisy DEM spikes
const UP = new THREE.Vector3(0, 0, 1);
const Y_AXIS = new THREE.Vector3(0, 1, 0);

const clamp = (value: number, min: number, max: number): number =>
    value < min ? min : value > max ? max : value;

const smoothstep = (edge0: number, edge1: number, x: number): number => {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
};

interface LobeSpec {
    cx: number;
    cy: number;
    cz: number;
    rx: number;
    ry: number;
    rz: number;
}

interface WhorlSpec {
    z0: number;
    z1: number;
    rBot: number;
    rTop: number;
}

interface FoliagePart {
    geom: THREE.BufferGeometry;
    lobe?: LobeSpec;
    whorl?: WhorlSpec;
}

/** Merge indexed or non-indexed BufferGeometries preserving position, normal, and optional color. */
function mergeIndexedGeometries(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
    let totalVerts = 0;
    let totalIndices = 0;
    let hasColors = true;

    for (const part of parts) {
        const pos = part.getAttribute('position');
        if (!pos) continue;
        totalVerts += pos.count;
        totalIndices += part.index ? part.index.count : pos.count;
        if (!part.getAttribute('color')) hasColors = false;
    }

    const positions = new Float32Array(totalVerts * 3);
    const normals = new Float32Array(totalVerts * 3);
    const colors = hasColors ? new Float32Array(totalVerts * 3) : null;
    const indices = totalVerts > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices);

    let vOffset = 0;
    let iOffset = 0;

    for (const part of parts) {
        const pos = part.getAttribute('position');
        if (!pos) {
            part.dispose();
            continue;
        }
        if (!part.getAttribute('normal')) part.computeVertexNormals();
        const norm = part.getAttribute('normal');
        const col = colors ? part.getAttribute('color') : null;

        positions.set(pos.array as Float32Array, vOffset * 3);
        normals.set(norm.array as Float32Array, vOffset * 3);
        if (colors && col) colors.set(col.array as Float32Array, vOffset * 3);

        if (part.index) {
            const src = part.index.array;
            for (let i = 0; i < src.length; i++) indices[iOffset++] = src[i] + vOffset;
        } else {
            for (let i = 0; i < pos.count; i++) indices[iOffset++] = vOffset + i;
        }

        vOffset += pos.count;
        part.dispose();
    }

    const merged = new THREE.BufferGeometry();
    merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    if (colors) merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    merged.setIndex(new THREE.BufferAttribute(indices, 1));
    merged.computeBoundingSphere();
    merged.computeBoundingBox();
    return merged;
}

/** Build a smooth tapered limb/trunk segment from (x0,y0,z0) to (x1,y1,z1) with open ends. */
function makeTaperedLimb(
    x0: number, y0: number, z0: number,
    x1: number, y1: number, z1: number,
    r0: number, r1: number,
    segs = 6,
    heightSegs = 1
): THREE.BufferGeometry {
    const dir = new THREE.Vector3(x1 - x0, y1 - y0, z1 - z0);
    const len = dir.length();
    const geom = new THREE.CylinderGeometry(r1, r0, len, segs, heightSegs, true);
    const quat = new THREE.Quaternion().setFromUnitVectors(Y_AXIS, dir.normalize());
    geom.applyQuaternion(quat);
    geom.translate((x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5);
    geom.computeVertexNormals();
    return geom;
}

/** Build a smooth, organically rippled crown lobe with a slightly flattened leafy underside. */
function makeOrganicLobe(
    cx: number, cy: number, cz: number,
    rx: number, ry: number, rz: number,
    segW: number, segH: number,
    seed: number,
    squashBot = 0.78
): FoliagePart {
    const geom = new THREE.SphereGeometry(1, segW, segH);
    geom.rotateX(Math.PI / 2); // poles along Z-up
    const pos = geom.getAttribute('position');
    for (let i = 0; i < pos.count; i++) {
        const ux = pos.getX(i);
        const uy = pos.getY(i);
        const uz = pos.getZ(i);
        // Function strictly of unit direction (ux, uy, uz) so the sphere seam stays watertight.
        const ripple = 1.0
            + 0.085 * Math.sin(ux * 3.6 + seed * 1.7) * Math.cos(uy * 3.2 - seed * 1.1)
            + 0.055 * Math.sin(uz * 4.2 + ux * 2.4 + seed * 2.3);
        const zSquash = uz < 0 ? uz * squashBot : uz;
        pos.setXYZ(
            i,
            cx + ux * rx * ripple,
            cy + uy * ry * ripple,
            cz + zSquash * rz * ripple
        );
    }
    pos.needsUpdate = true;
    geom.computeVertexNormals();
    return { geom, lobe: { cx, cy, cz, rx, ry, rz } };
}

/** Build a sculpted drooping evergreen spruce whorl with scalloped radial bough sprays and closed underside. */
function makeFlutedWhorl(
    z0: number, z1: number,
    rBot: number, rTop: number,
    segs: number,
    boughs: number,
    droop: number,
    twist: number,
    seed: number
): FoliagePart {
    const zMid = z0 + (z1 - z0) * 0.52;
    const rMid = rBot * 0.62 + rTop * 0.38;
    const vertCount = segs * 3 + 2; // bottom rim, mid ring, top ring/apex, underside center, top center
    const positions = new Float32Array(vertCount * 3);
    const indices: number[] = [];

    const setV = (idx: number, x: number, y: number, z: number) => {
        positions[idx * 3] = x;
        positions[idx * 3 + 1] = y;
        positions[idx * 3 + 2] = z;
    };

    for (let i = 0; i < segs; i++) {
        const a = twist + (i / segs) * Math.PI * 2;
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        const scallop = Math.cos(a * boughs + seed);
        const rB = rBot * (1.0 + 0.13 * scallop);
        const zB = z0 - droop * Math.max(0, scallop);
        const rM = rMid * (1.0 + 0.08 * Math.cos(a * boughs + seed + 0.35));
        const rT = rTop * (1.0 + 0.04 * scallop);

        setV(i, ca * rB, sa * rB, zB);
        setV(segs + i, ca * rM, sa * rM, zMid);
        setV(segs * 2 + i, ca * rT, sa * rT, z1);
    }

    const botCenter = segs * 3;
    const topCenter = segs * 3 + 1;
    // Slightly recessed underside center enhances natural under-whorl shading.
    setV(botCenter, 0, 0, z0 + (z1 - z0) * 0.14);
    setV(topCenter, 0, 0, z1 + (rTop < 0.04 ? 0.015 : 0));

    for (let i = 0; i < segs; i++) {
        const next = (i + 1) % segs;
        // Lower skirt band (bot -> mid)
        indices.push(i, next, segs + next);
        indices.push(i, segs + next, segs + i);
        // Upper cone band (mid -> top)
        if (rTop < 0.04) {
            indices.push(segs + i, segs + next, topCenter);
        } else {
            indices.push(segs + i, segs + next, segs * 2 + next);
            indices.push(segs + i, segs * 2 + next, segs * 2 + i);
        }
        // Closed underside disc (normal points down -Z for deep under-tier shadow)
        indices.push(botCenter, next, i);
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setIndex(indices);
    geom.computeVertexNormals();
    return { geom, whorl: { z0, z1, rBot, rTop } };
}

/** Strictly normalize an archetype's XY bounding radius to 1.0 and top Z vertex to 1.0,
 *  scaling trunk + foliage together and updating normals via inverse-transpose. */
function normalizePartsBounds(
    trunkParts: THREE.BufferGeometry[],
    foliageParts: FoliagePart[]
): void {
    let maxR = 0;
    let maxZ = 0;
    const scan = (g: THREE.BufferGeometry) => {
        const pos = g.getAttribute('position');
        for (let i = 0; i < pos.count; i++) {
            const r = Math.hypot(pos.getX(i), pos.getY(i));
            const z = pos.getZ(i);
            if (r > maxR) maxR = r;
            if (z > maxZ) maxZ = z;
        }
    };
    for (const part of foliageParts) scan(part.geom);
    for (const part of trunkParts) scan(part);

    const scaleXY = maxR > 1e-5 ? 1.0 / maxR : 1.0;
    const scaleZ = maxZ > 1e-5 ? 1.0 / maxZ : 1.0;

    const applyScale = (g: THREE.BufferGeometry) => {
        const pos = g.getAttribute('position');
        const norm = g.getAttribute('normal');
        const invXY = 1.0 / scaleXY;
        const invZ = 1.0 / scaleZ;
        for (let i = 0; i < pos.count; i++) {
            const x = pos.getX(i) * scaleXY;
            const y = pos.getY(i) * scaleXY;
            const z = pos.getZ(i);
            // Keep subterranean root skirt untouched below z = 0.
            pos.setXYZ(i, x, y, z > 0 ? z * scaleZ : z);
            if (norm) {
                const nx = norm.getX(i) * invXY;
                const ny = norm.getY(i) * invXY;
                const nz = norm.getZ(i) * invZ;
                const len = Math.hypot(nx, ny, nz) || 1;
                norm.setXYZ(i, nx / len, ny / len, nz / len);
            }
        }
        pos.needsUpdate = true;
        if (norm) norm.needsUpdate = true;
    };

    for (const part of trunkParts) applyScale(part);
    for (const part of foliageParts) {
        applyScale(part.geom);
        if (part.lobe) {
            part.lobe.cx *= scaleXY;
            part.lobe.cy *= scaleXY;
            part.lobe.cz *= scaleZ;
            part.lobe.rx *= scaleXY;
            part.lobe.ry *= scaleXY;
            part.lobe.rz *= scaleZ;
        }
        if (part.whorl) {
            part.whorl.z0 *= scaleZ;
            part.whorl.z1 *= scaleZ;
            part.whorl.rBot *= scaleXY;
            part.whorl.rTop *= scaleXY;
        }
    }
}

/** Bake linear per-vertex ambient occlusion + subtle warm-top/cool-shadow shift onto foliage parts. */
function bakeFoliageAO(foliageParts: FoliagePart[]): number {
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const part of foliageParts) {
        const pos = part.geom.getAttribute('position');
        for (let i = 0; i < pos.count; i++) {
            const z = pos.getZ(i);
            if (z < minZ) minZ = z;
            if (z > maxZ) maxZ = z;
        }
    }
    const spanZ = Math.max(0.05, maxZ - minZ);

    for (let idx = 0; idx < foliageParts.length; idx++) {
        const part = foliageParts[idx];
        const pos = part.geom.getAttribute('position');
        const norm = part.geom.getAttribute('normal');
        const colors = new Float32Array(pos.count * 3);

        for (let i = 0; i < pos.count; i++) {
            const x = pos.getX(i);
            const y = pos.getY(i);
            const z = pos.getZ(i);
            const nx = norm.getX(i);
            const ny = norm.getY(i);
            const nz = norm.getZ(i);

            const hNorm = clamp((z - minZ) / spanZ, 0, 1);
            // Sky-facing upper faces catch open sky; undersides sit in deep canopy shadow.
            const skyAo = 0.56 + 0.44 * smoothstep(-0.65, 0.72, nz);
            const heightAo = 0.68 + 0.32 * Math.pow(hNorm, 0.75);

            // Inter-lobe / inter-whorl crevice occlusion.
            let creviceAo = 1.0;
            for (let j = 0; j < foliageParts.length; j++) {
                if (j === idx) continue;
                const other = foliageParts[j];
                if (other.lobe) {
                    const l = other.lobe;
                    const d = Math.hypot((x - l.cx) / l.rx, (y - l.cy) / l.ry, (z - l.cz) / l.rz);
                    if (d < 1.38) {
                        creviceAo *= 0.60 + 0.40 * smoothstep(0.52, 1.38, d);
                    }
                } else if (other.whorl && other.whorl.z0 >= z - 0.08) {
                    // Overhanging upper evergreen tier shadows lower whorl neck & inner boughs.
                    const w = other.whorl;
                    const dz = w.z0 - z;
                    const r = Math.hypot(x, y);
                    if (dz >= -0.08 && dz < 0.22 && r < w.rBot * 1.08) {
                        const radFactor = 1.0 - smoothstep(w.rBot * 0.35, w.rBot * 1.08, r);
                        const vertFactor = 1.0 - smoothstep(0.0, 0.22, Math.max(0, dz));
                        creviceAo *= 1.0 - 0.40 * radFactor * vertFactor;
                    }
                }
            }

            // Slight interior radial darkening for multi-lobe volume.
            const radialDist = Math.hypot(x, y);
            const coreAo = part.whorl ? 1.0 : (0.86 + 0.14 * smoothstep(0.12, 0.85, radialDist));

            const ao = clamp(skyAo * heightAo * creviceAo * coreAo, 0.44, 1.05);
            // Subtle warm sunlit crown lift on upper faces and cool shadow shift in crevices.
            const sunLift = smoothstep(0.42, 0.95, hNorm) * smoothstep(0.10, 0.80, nz);
            const shadowCool = smoothstep(0.76, 0.46, ao);

            colors[i * 3] = ao * (1.0 + 0.05 * sunLift - 0.06 * shadowCool);
            colors[i * 3 + 1] = ao * (1.0 + 0.04 * sunLift - 0.01 * shadowCool);
            colors[i * 3 + 2] = ao * (1.0 - 0.03 * sunLift + 0.06 * shadowCool);
        }
        part.geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    }
    return minZ;
}

/** Bake ground-contact & under-canopy ambient occlusion onto trunk and limb parts. */
function bakeTrunkAO(trunkParts: THREE.BufferGeometry[], canopyBaseZ: number): void {
    for (const part of trunkParts) {
        const pos = part.getAttribute('position');
        const colors = new Float32Array(pos.count * 3);
        for (let i = 0; i < pos.count; i++) {
            const z = pos.getZ(i);
            const groundAo = 0.56 + 0.44 * smoothstep(0.0, 0.18, z);
            const canopyShade = 1.0 - 0.46 * smoothstep(canopyBaseZ - 0.14, canopyBaseZ + 0.12, z);
            const ao = clamp(groundAo * canopyShade, 0.45, 1.0);
            colors[i * 3] = ao;
            colors[i * 3 + 1] = ao;
            colors[i * 3 + 2] = ao * (1.0 + 0.03 * (1.0 - ao));
        }
        part.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    }
}

/** Build sculpted, smooth-shaded, AO-baked archetype geometry (exact bounds: radius <= 1.0, top z == 1.0). */
export function buildTreeArchetypeGeometry(archetype: TreeArchetype): ArchetypeGeometry {
    let trunkParts: THREE.BufferGeometry[];
    let foliageParts: FoliagePart[];

    switch (archetype) {
        case 'elm': {
            // Iconic UAlberta American Elm: flared trunk, 3 arching V-forked primary limbs,
            // and a wide vaulted umbrella crown (~236 tris).
            trunkParts = [
                makeTaperedLimb(0, 0, ROOT_DEPTH, 0, 0, 0.43, 0.115, 0.068, 6, 1),
                makeTaperedLimb(0, 0, 0.38, 0.34, 0.18, 0.72, 0.054, 0.026, 6, 1),
                makeTaperedLimb(0, 0, 0.38, -0.30, 0.22, 0.71, 0.052, 0.025, 6, 1),
                makeTaperedLimb(0, 0, 0.39, -0.05, -0.34, 0.70, 0.050, 0.024, 6, 1)
            ];
            foliageParts = [
                makeOrganicLobe(0.0, 0.0, 0.80, 0.82, 0.78, 0.21, 8, 5, 1.1, 0.64),
                makeOrganicLobe(0.42, 0.22, 0.74, 0.56, 0.52, 0.19, 7, 4, 2.4, 0.68),
                makeOrganicLobe(-0.38, 0.24, 0.75, 0.55, 0.52, 0.19, 7, 4, 3.7, 0.68),
                makeOrganicLobe(-0.06, -0.40, 0.72, 0.54, 0.50, 0.18, 7, 4, 5.1, 0.68)
            ];
            break;
        }

        case 'spruce': {
            // Lush 5-tiered fluted drooping conical evergreen reaching low toward ground (~210 tris).
            trunkParts = [
                makeTaperedLimb(0, 0, ROOT_DEPTH, 0, 0, 0.38, 0.12, 0.05, 7, 1)
            ];
            foliageParts = [
                makeFlutedWhorl(0.11, 0.38, 0.96, 0.42, 8, 5, 0.036, 0.00, 0.4),
                makeFlutedWhorl(0.28, 0.56, 0.82, 0.34, 8, 5, 0.032, 0.38, 1.6),
                makeFlutedWhorl(0.45, 0.73, 0.65, 0.25, 8, 5, 0.028, 0.78, 2.9),
                makeFlutedWhorl(0.62, 0.88, 0.46, 0.14, 8, 5, 0.022, 1.15, 4.1),
                makeFlutedWhorl(0.77, 1.00, 0.27, 0.01, 8, 4, 0.014, 1.55, 5.3)
            ];
            break;
        }

        case 'pine': {
            // Tall exposed lower trunk + 2 upper boughs + 4 sculpted irregular flattened upper pine bough pads (~204 tris).
            trunkParts = [
                makeTaperedLimb(0, 0, ROOT_DEPTH, 0.02, -0.01, 0.76, 0.115, 0.044, 6, 2),
                makeTaperedLimb(0.01, 0, 0.54, 0.36, 0.18, 0.68, 0.042, 0.020, 6, 1),
                makeTaperedLimb(0.01, 0, 0.62, -0.34, -0.20, 0.76, 0.038, 0.018, 6, 1)
            ];
            foliageParts = [
                makeOrganicLobe(0.38, 0.20, 0.68, 0.56, 0.50, 0.15, 7, 4, 1.3, 0.65),
                makeOrganicLobe(-0.36, -0.20, 0.78, 0.54, 0.50, 0.15, 7, 4, 2.8, 0.65),
                makeOrganicLobe(-0.18, 0.34, 0.84, 0.48, 0.44, 0.14, 7, 4, 4.2, 0.68),
                makeOrganicLobe(0.06, -0.04, 0.92, 0.50, 0.46, 0.13, 7, 4, 5.6, 0.68)
            ];
            break;
        }

        case 'poplar': {
            // Graceful upright columnar Aspen & Paper Birch with slender visible lower stem (~192 tris).
            trunkParts = [
                makeTaperedLimb(0, 0, ROOT_DEPTH, 0.01, 0, 0.68, 0.095, 0.034, 7, 1),
                makeTaperedLimb(0, 0, 0.44, 0.14, -0.10, 0.68, 0.036, 0.016, 5, 1)
            ];
            foliageParts = [
                makeOrganicLobe(0.08, -0.06, 0.46, 0.80, 0.74, 0.23, 7, 4, 0.9, 0.82),
                makeOrganicLobe(-0.10, 0.08, 0.65, 0.78, 0.74, 0.23, 7, 4, 2.3, 0.84),
                makeOrganicLobe(0.05, 0.06, 0.82, 0.64, 0.60, 0.20, 7, 4, 3.8, 0.84),
                makeOrganicLobe(-0.04, -0.03, 0.93, 0.44, 0.42, 0.15, 7, 4, 5.2, 0.85)
            ];
            break;
        }

        case 'ornamental': {
            // Compact rounded low-branching Crabapple, Mountain Ash, Lilac & Mayday (~184 tris).
            trunkParts = [
                makeTaperedLimb(0, 0, ROOT_DEPTH, 0, 0, 0.34, 0.105, 0.062, 6, 1),
                makeTaperedLimb(0, 0, 0.28, 0.26, -0.16, 0.52, 0.046, 0.022, 6, 1),
                makeTaperedLimb(0, 0, 0.29, -0.24, 0.18, 0.54, 0.044, 0.022, 6, 1)
            ];
            foliageParts = [
                makeOrganicLobe(-0.05, 0.04, 0.68, 0.76, 0.72, 0.30, 8, 5, 1.5, 0.76),
                makeOrganicLobe(0.36, -0.22, 0.60, 0.54, 0.50, 0.25, 7, 4, 3.1, 0.78),
                makeOrganicLobe(-0.30, 0.24, 0.63, 0.52, 0.50, 0.24, 7, 4, 4.7, 0.78)
            ];
            break;
        }

        case 'broadleaf':
        default: {
            // Full, rounded multi-lobe architectural shade crown for Ash/Maple/Oak/Linden (~226 tris).
            trunkParts = [
                makeTaperedLimb(0, 0, ROOT_DEPTH, 0, 0, 0.45, 0.112, 0.066, 6, 1),
                makeTaperedLimb(0, 0, 0.39, 0.26, -0.18, 0.65, 0.050, 0.024, 6, 1),
                makeTaperedLimb(0, 0, 0.40, -0.24, 0.20, 0.66, 0.048, 0.024, 6, 1)
            ];
            foliageParts = [
                makeOrganicLobe(-0.04, 0.04, 0.72, 0.76, 0.72, 0.28, 8, 5, 0.7, 0.74),
                makeOrganicLobe(0.36, -0.24, 0.66, 0.54, 0.50, 0.24, 7, 4, 2.2, 0.76),
                makeOrganicLobe(-0.34, 0.24, 0.68, 0.54, 0.52, 0.24, 7, 4, 3.6, 0.76),
                makeOrganicLobe(0.10, 0.28, 0.80, 0.48, 0.46, 0.21, 7, 4, 4.9, 0.78)
            ];
            break;
        }
    }

    normalizePartsBounds(trunkParts, foliageParts);
    const canopyBaseZ = bakeFoliageAO(foliageParts);
    bakeTrunkAO(trunkParts, canopyBaseZ);

    const trunk = mergeIndexedGeometries(trunkParts);
    const foliage = mergeIndexedGeometries(foliageParts.map(p => p.geom));
    return { trunk, foliage };
}

/** Generate a 64×64 procedural soft radial-gradient DataTexture (no DOM/Canvas needed). */
function createGroundShadowTexture(): THREE.DataTexture {
    const size = 64;
    const data = new Uint8Array(size * size * 4);
    const half = (size - 1) * 0.5;
    for (let y = 0; y < size; y++) {
        const dy = (y - half) / half;
        for (let x = 0; x < size; x++) {
            const dx = (x - half) / half;
            const r2 = dx * dx + dy * dy;
            // Smooth core umbra + soft Gaussian-like feathered penumbra reaching exact 0 at r = 1.
            const falloff = r2 >= 1.0 ? 0.0 : Math.pow(1.0 - r2, 1.75);
            const alpha = Math.round(clamp(falloff, 0, 1) * 255);
            const idx = (y * size + x) * 4;
            data[idx] = 255;
            data[idx + 1] = 255;
            data[idx + 2] = 255;
            data[idx + 3] = alpha;
        }
    }
    const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
    texture.magFilter = THREE.LinearFilter;
    texture.minFilter = THREE.LinearFilter;
    texture.wrapS = THREE.ClampToEdgeWrapping;
    texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.generateMipmaps = false;
    texture.needsUpdate = true;
    return texture;
}

interface TreeCullCell {
    records: TreeInstanceRecord[];
    sphere: THREE.Sphere;
    dirty: boolean;
}

interface TreeInstanceRecord {
    tree: CampusTree;
    archetypeIndex: number;
    shadowIndex: number;
    x: number;
    y: number;
    z: number;
    resolved: boolean;
    quaternion: THREE.Quaternion;
    scale: THREE.Vector3;
    shadowOffsetX: number;
    shadowOffsetY: number;
    shadowScale: THREE.Vector3;
    shadowYawQuat: THREE.Quaternion;
    shadowTiltQuat: THREE.Quaternion;
    cullOffsetX: number;
    cullOffsetY: number;
    cullOffsetZ: number;
    cullRadius: number;
    cell: TreeCullCell | null;
}

const TREE_CULL_CELL_SIZE = 100; // metres per spatial frustum-cull cell

function updateCullCellSphere(cell: TreeCullCell): void {
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const rec of cell.records) {
        const cx = rec.x + rec.cullOffsetX;
        const cy = rec.y + rec.cullOffsetY;
        const cz = rec.z + rec.cullOffsetZ;
        const r = rec.cullRadius;
        if (cx - r < minX) minX = cx - r;
        if (cy - r < minY) minY = cy - r;
        if (cz - r < minZ) minZ = cz - r;
        if (cx + r > maxX) maxX = cx + r;
        if (cy + r > maxY) maxY = cy + r;
        if (cz + r > maxZ) maxZ = cz + r;
    }
    if (!Number.isFinite(minX)) {
        cell.sphere.center.set(0, 0, 0);
        cell.sphere.radius = 0;
    } else {
        const mx = (minX + maxX) * 0.5;
        const my = (minY + maxY) * 0.5;
        const mz = (minZ + maxZ) * 0.5;
        cell.sphere.center.set(mx, my, mz);
        cell.sphere.radius = Math.hypot(maxX - mx, maxY - my, maxZ - mz);
    }
    cell.dirty = false;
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
    if (geom.index) return Math.floor(geom.index.count / 3);
    const pos = geom.getAttribute('position');
    return pos ? Math.floor(pos.count / 3) : 0;
};

/** Build the instanced 3D tree group (6 sculpted archetypes + 1 soft ground shadow layer). */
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

    const shadowTexture = createGroundShadowTexture();
    const shadowGeometry = new THREE.PlaneGeometry(2, 2); // unit radius 1.0, 2 triangles
    const shadowMaterial = new THREE.MeshBasicMaterial({
        map: shadowTexture,
        color: 0x16211b,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -2
    });
    const shadowMesh = new THREE.InstancedMesh(shadowGeometry, shadowMaterial, Math.max(1, trees.length));
    shadowMesh.count = trees.length;
    shadowMesh.frustumCulled = false;
    shadowMesh.matrixAutoUpdate = false;
    shadowMesh.renderOrder = 1;
    shadowMesh.visible = false;
    shadowMesh.updateMatrix();

    const buckets: ArchetypeBucket[] = [];
    const cullCellMap = new Map<string, TreeCullCell>();
    const cullCells: TreeCullCell[] = [];
    const testSphere = new THREE.Sphere();
    const matrix = new THREE.Matrix4();
    const position = new THREE.Vector3();
    const euler = new THREE.Euler();
    const slopeNormal = new THREE.Vector3();
    const combinedShadowQuat = new THREE.Quaternion();
    const foliageColor = new THREE.Color();
    const barkColor = new THREE.Color();
    let totalTriangles = trees.length * 2; // shadow quads
    let shadowCursor = 0;
    let currentOpacity = 0;

    for (const archetype of TREE_ARCHETYPES) {
        const list = byArchetype.get(archetype)!;
        if (!list.length) continue;

        const archetypeIndex = buckets.length;
        const geom = customAssets?.[archetype] ?? buildTreeArchetypeGeometry(archetype);
        const hasTrunkAo = Boolean(geom.trunk.getAttribute('color'));
        const hasFoliageAo = Boolean(geom.foliage.getAttribute('color'));

        const trunkMaterial = new THREE.MeshLambertMaterial({
            color: 0xffffff,
            vertexColors: hasTrunkAo,
            flatShading: false
        });
        const foliageMaterial = new THREE.MeshLambertMaterial({
            color: 0xffffff,
            vertexColors: hasFoliageAo,
            flatShading: false
        });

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

            const proj = computeTreeShadowProjection(tree.height, tree.radius);
            const shadowYawQuat = new THREE.Quaternion().setFromAxisAngle(UP, proj.angleRad);
            const shadowTiltQuat = new THREE.Quaternion();
            const shadowScale = new THREE.Vector3(proj.scaleAlong, proj.scaleAcross, 1);
            const shadowIndex = shadowCursor++;

            position.set(coord.x + proj.offsetX, coord.y + proj.offsetY, SHADOW_BASE_LIFT);
            matrix.compose(position, shadowYawQuat, shadowScale);
            shadowMesh.setMatrixAt(shadowIndex, matrix);

            // Tight bounding sphere covering both the 3D crown/root skirt and projected ground shadow.
            const shExt = Math.max(proj.scaleAlong, proj.scaleAcross);
            const bMinX = Math.min(-tree.radius, proj.offsetX - shExt);
            const bMaxX = Math.max(tree.radius, proj.offsetX + shExt);
            const bMinY = Math.min(-tree.radius, proj.offsetY - shExt);
            const bMaxY = Math.max(tree.radius, proj.offsetY + shExt);
            const bMinZ = ROOT_DEPTH * tree.height - 1.5;
            const bMaxZ = tree.height + 0.5;
            const cullOffsetX = (bMinX + bMaxX) * 0.5;
            const cullOffsetY = (bMinY + bMaxY) * 0.5;
            const cullOffsetZ = (bMinZ + bMaxZ) * 0.5;
            const cullRadius = Math.hypot(bMaxX - cullOffsetX, bMaxY - cullOffsetY, bMaxZ - cullOffsetZ) + 0.5;

            const cellKey = `${Math.floor(coord.x / TREE_CULL_CELL_SIZE)},${Math.floor(coord.y / TREE_CULL_CELL_SIZE)}`;
            let cell = cullCellMap.get(cellKey);
            if (!cell) {
                cell = { records: [], sphere: new THREE.Sphere(), dirty: true };
                cullCellMap.set(cellKey, cell);
                cullCells.push(cell);
            }

            const rec: TreeInstanceRecord = {
                tree,
                archetypeIndex,
                shadowIndex,
                x: coord.x,
                y: coord.y,
                z: 0,
                resolved: false,
                quaternion,
                scale,
                shadowOffsetX: proj.offsetX,
                shadowOffsetY: proj.offsetY,
                shadowScale,
                shadowYawQuat,
                shadowTiltQuat,
                cullOffsetX,
                cullOffsetY,
                cullOffsetZ,
                cullRadius,
                cell
            };
            cell.records.push(rec);
            records.push(rec);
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

    for (const cell of cullCells) updateCullCellSphere(cell);
    const allArchetypeMask = (1 << buckets.length) - 1;

    shadowMesh.instanceMatrix.needsUpdate = true;
    group.add(shadowMesh);

    return {
        group,
        count: trees.length,
        triangleCount: totalTriangles,
        setOpacity(opacity: number) {
            currentOpacity = opacity;
            const transparent = opacity < 0.999;
            for (const bucket of buckets) {
                for (const material of [bucket.trunkMaterial, bucket.foliageMaterial]) {
                    if (material.transparent !== transparent) {
                        material.transparent = transparent;
                        material.depthWrite = !transparent;
                        material.needsUpdate = true;
                    }
                    material.opacity = opacity;
                }
            }
            shadowMaterial.opacity = SHADOW_MAX_OPACITY * opacity;
            shadowMesh.visible = trees.length > 0 && opacity > 0.001;
            if (opacity <= 0.001) group.visible = false;
        },
        updateFrustum(frustum: THREE.Frustum): boolean {
            if (!trees.length || currentOpacity <= 0.001) {
                group.visible = false;
                return false;
            }
            let visibleMask = 0;
            let anyVisible = false;
            for (let c = 0; c < cullCells.length; c++) {
                const cell = cullCells[c];
                if (!frustum.intersectsSphere(cell.sphere)) continue;
                const recs = cell.records;
                for (let i = 0; i < recs.length; i++) {
                    const rec = recs[i];
                    const bit = 1 << rec.archetypeIndex;
                    if (anyVisible && (visibleMask & bit)) continue;
                    testSphere.center.set(rec.x + rec.cullOffsetX, rec.y + rec.cullOffsetY, rec.z + rec.cullOffsetZ);
                    testSphere.radius = rec.cullRadius;
                    if (frustum.intersectsSphere(testSphere)) {
                        anyVisible = true;
                        visibleMask |= bit;
                        if (visibleMask === allArchetypeMask) break;
                    }
                }
                if (visibleMask === allArchetypeMask) break;
            }
            group.visible = anyVisible;
            if (anyVisible) {
                for (let b = 0; b < buckets.length; b++) {
                    const vis = Boolean(visibleMask & (1 << b));
                    buckets[b].trunkMesh.visible = vis;
                    buckets[b].foliageMesh.visible = vis;
                }
                shadowMesh.visible = true;
            }
            return anyVisible;
        },
        resetCulling() {
            const visible = trees.length > 0 && currentOpacity > 0.001;
            group.visible = visible;
            for (const bucket of buckets) {
                bucket.trunkMesh.visible = true;
                bucket.foliageMesh.visible = true;
            }
            shadowMesh.visible = visible;
        },
        syncElevations(sampleElevation, terrainActive, force = false) {
            let anyChanged = false;
            let shadowsChanged = false;
            let unresolved = 0;

            for (const bucket of buckets) {
                let bucketChanged = false;
                for (let i = 0; i < bucket.records.length; i++) {
                    const rec = bucket.records[i];
                    if (!terrainActive) {
                        rec.resolved = false;
                        if (Math.abs(rec.z) <= ELEV_EPSILON) continue;
                        rec.z = 0;
                        rec.shadowTiltQuat.identity();
                    } else {
                        if (!force && rec.resolved) continue;
                        const sampled = sampleElevation(rec.tree.lon, rec.tree.lat);
                        if (sampled !== null && Number.isFinite(sampled) && Math.abs(sampled) > 1e-3) {
                            rec.resolved = true;
                            if (Math.abs(sampled - rec.z) <= ELEV_EPSILON) continue;
                            rec.z = sampled;

                            // Compute local terrain slope so the ground shadow hugs river-valley & campus slopes cleanly.
                            const dLat = SLOPE_SAMPLE_M / 111320.0;
                            const dLon = dLat / Math.max(0.2, Math.cos((rec.tree.lat * Math.PI) / 180));
                            const zE = sampleElevation(rec.tree.lon + dLon, rec.tree.lat);
                            const zN = sampleElevation(rec.tree.lon, rec.tree.lat + dLat);
                            if (zE !== null && zN !== null && Math.abs(zE) > 1e-3 && Math.abs(zN) > 1e-3) {
                                const dzdx = (zE - sampled) / SLOPE_SAMPLE_M;
                                const dzdy = (zN - sampled) / SLOPE_SAMPLE_M;
                                const slopeMag = Math.hypot(dzdx, dzdy);
                                const maxSlope = Math.tan(MAX_SHADOW_TILT_RAD);
                                const clampFactor = slopeMag > maxSlope ? maxSlope / slopeMag : 1.0;
                                slopeNormal.set(-dzdx * clampFactor, -dzdy * clampFactor, 1.0).normalize();
                                rec.shadowTiltQuat.setFromUnitVectors(UP, slopeNormal);
                            } else {
                                rec.shadowTiltQuat.identity();
                            }
                        } else {
                            unresolved++;
                            continue;
                        }
                    }

                    if (rec.cell) rec.cell.dirty = true;
                    position.set(rec.x, rec.y, rec.z);
                    matrix.compose(position, rec.quaternion, rec.scale);
                    bucket.trunkMesh.setMatrixAt(i, matrix);
                    bucket.foliageMesh.setMatrixAt(i, matrix);

                    // Place shadow directly on the terrain surface under its projected center.
                    let shadowZ = rec.z + SHADOW_BASE_LIFT;
                    if (terrainActive) {
                        const zOff = sampleElevation(
                            rec.tree.lon + rec.shadowOffsetX / (111320.0 * Math.max(0.2, Math.cos((rec.tree.lat * Math.PI) / 180))),
                            rec.tree.lat + rec.shadowOffsetY / 111320.0
                        );
                        if (zOff !== null && Math.abs(zOff) > 1e-3) {
                            shadowZ = zOff + SHADOW_BASE_LIFT;
                        }
                    }
                    position.set(rec.x + rec.shadowOffsetX, rec.y + rec.shadowOffsetY, shadowZ);
                    combinedShadowQuat.copy(rec.shadowTiltQuat).multiply(rec.shadowYawQuat);
                    matrix.compose(position, combinedShadowQuat, rec.shadowScale);
                    shadowMesh.setMatrixAt(rec.shadowIndex, matrix);

                    bucketChanged = true;
                    shadowsChanged = true;
                }
                if (bucketChanged) {
                    bucket.trunkMesh.instanceMatrix.needsUpdate = true;
                    bucket.foliageMesh.instanceMatrix.needsUpdate = true;
                    anyChanged = true;
                }
            }

            if (shadowsChanged) {
                shadowMesh.instanceMatrix.needsUpdate = true;
                for (const cell of cullCells) {
                    if (cell.dirty) updateCullCellSphere(cell);
                }
                anyChanged = true;
            }
            return { changed: anyChanged, unresolved };
        },
        dispose() {
            cullCells.length = 0;
            cullCellMap.clear();
            group.remove(shadowMesh);
            shadowMesh.dispose();
            shadowGeometry.dispose();
            shadowMaterial.dispose();
            shadowTexture.dispose();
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
