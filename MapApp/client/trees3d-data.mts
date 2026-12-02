/** Pure helpers for the 3D campus trees: species classification, DBH allometry,
 *  deterministic per-tree variation, and compact JSON decoding/validation.
 *  Kept free of three.js, MapLibre and the DOM so node tests can import it. */

export const TREE_ARCHETYPES = ['elm', 'spruce', 'pine', 'broadleaf', 'poplar', 'ornamental'] as const;
export type TreeArchetype = (typeof TREE_ARCHETYPES)[number];
export type TreeSource = 'edmonton' | 'campus-canopy' | 'osm' | 'rim-woodland' | 'woodland';

/** Curated botanical foliage palette harmonized with the warm campus basemap. */
export const TREE_PALETTE = [
    '#4f7848', // 0: elm deep canopy green
    '#5c8552', // 1: elm sunlit green
    '#345c46', // 2: spruce deep forest green
    '#476e6a', // 3: Colorado blue spruce glaucous green
    '#3e6945', // 4: pine rich needle green
    '#6f944d', // 5: Siberian larch fresh olive-green
    '#557e4b', // 6: broadleaf (ash/maple/oak) classic green
    '#648b53', // 7: broadleaf warm olive-sage green
    '#497043', // 8: broadleaf deep oak green
    '#6e9150', // 9: aspen / poplar luminous sage-green
    '#799a59', // 10: birch airy green
    '#658656', // 11: ornamental soft sage green
    '#7d8d5b', // 12: ornamental warm olive-sage
    '#886974'  // 13: purple-leaf chokecherry / crabapple muted accent
] as const;

export const TREE_FLAG_PALE_BARK = 1;

/** Compact tuple stored in `3d/campus-trees.json`:
 *  `[lon, lat, archetypeIdx, heightM, radiusM, colorIdx, speciesIdx?, sourceIdx?, flags?]` */
export type RawCampusTreeTuple = readonly [
    number, number, number, number, number, number,
    number?, number?, number?
];

export interface RawCampusTrees {
    version: number;
    sources?: string[];
    origin: [number, number];
    archetypes: string[];
    palette: string[];
    species?: string[];
    trees: RawCampusTreeTuple[];
}

export interface CampusTree {
    lon: number;
    lat: number;
    archetype: TreeArchetype;
    height: number;
    radius: number;
    color: string;
    species: string;
    source: TreeSource;
    paleBark: boolean;
}

export interface CampusTrees {
    origin: [number, number];
    trees: CampusTree[];
}

export interface TreeDimensions {
    height: number;
    radius: number;
}

export interface TreeVariation {
    /** Deterministic rotation around Z in radians [0, 2π). */
    yaw: number;
    /** Subtle trunk lean on X and Y in radians (~±0.035 rad). */
    leanX: number;
    leanY: number;
    /** Subtle lightness multiplier [0.91, 1.09] applied to foliage color. */
    tintScale: number;
}

export interface GroundShadowProjection {
    /** Model-space XY offset (metres) shifting the shadow away from the SW sun. */
    offsetX: number;
    offsetY: number;
    /** Elliptical shadow half-axes along and perpendicular to the sun cast direction (metres). */
    scaleAlong: number;
    scaleAcross: number;
    /** Azimuth angle (radians) of the cast shadow axis in model XY space. */
    angleRad: number;
}

/** Afternoon south-west sun vector in model space (matches map3d.mts directional sun). */
export const SUN_DIRECTION = { x: -0.45, y: -0.7, z: 1.0 } as const;

const SHADOW_AXIS_LEN = Math.hypot(-SUN_DIRECTION.x, -SUN_DIRECTION.y);
const SHADOW_DIR_X = -SUN_DIRECTION.x / SHADOW_AXIS_LEN;
const SHADOW_DIR_Y = -SUN_DIRECTION.y / SHADOW_AXIS_LEN;
const SHADOW_ANGLE_RAD = Math.atan2(SHADOW_DIR_Y, SHADOW_DIR_X);

/** Project a tree's soft ground shadow along the direction opposite the afternoon SW sun. */
export function computeTreeShadowProjection(height: number, radius: number): GroundShadowProjection {
    const castDist = Math.min(radius * 0.72, height * 0.16);
    return {
        offsetX: SHADOW_DIR_X * castDist,
        offsetY: SHADOW_DIR_Y * castDist,
        scaleAlong: radius * 1.26,
        scaleAcross: radius * 1.04,
        angleRad: SHADOW_ANGLE_RAD
    };
}

const ARCHETYPE_SET = new Set<string>(TREE_ARCHETYPES);

const SPRUCE_GENERA = new Set(['picea', 'abies', 'pseudotsuga', 'thuja', 'juniperus', 'tsuga']);
const PINE_GENERA = new Set(['pinus', 'larix']);
const POPLAR_GENERA = new Set(['populus', 'betula']);
const ORNAMENTAL_GENERA = new Set([
    'malus', 'syringa', 'sorbus', 'prunus', 'crataegus', 'eleagnus', 'elaeagnus',
    'pyrus', 'maackia', 'amelanchier', 'caragana', 'cotoneaster', 'viburnum', 'cornus'
]);
const BROADLEAF_GENERA = new Set([
    'fraxinus', 'acer', 'quercus', 'tilia', 'aesculus', 'salix',
    'gleditsia', 'alnus', 'juglans', 'celtis', 'fagus', 'catalpa', 'ostrya'
]);

const clean = (value: string | null | undefined): string =>
    (value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

/** Map botanical genus / species / common name to one of the 6 3D archetypes. */
export function classifyTreeArchetype(
    genus?: string | null,
    speciesBotanical?: string | null,
    speciesCommon?: string | null
): TreeArchetype {
    const g = clean(genus) || clean(speciesBotanical).split(' ')[0] || '';
    const bot = clean(speciesBotanical);
    const com = clean(speciesCommon);

    if (g === 'ulmus') return 'elm';
    if (SPRUCE_GENERA.has(g)) return 'spruce';
    if (PINE_GENERA.has(g)) return 'pine';
    if (POPLAR_GENERA.has(g)) return 'poplar';
    if (ORNAMENTAL_GENERA.has(g)) return 'ornamental';
    if (BROADLEAF_GENERA.has(g)) return 'broadleaf';

    // Fallback to botanical or common name keywords (check mountain ash before ash).
    const text = `${bot} ${com}`.trim();
    if (/\belm\b|ulmus/.test(text)) return 'elm';
    if (/spruce|\bfir\b|cedar|juniper|picea|abies|pseudotsuga|thuja/.test(text)) return 'spruce';
    if (/\bpine\b|larch|tamarack|pinus|larix/.test(text)) return 'pine';
    if (/poplar|aspen|cottonwood|birch|populus|betula/.test(text)) return 'poplar';
    if (/mountain ash|crabapple|\bapple\b|lilac|mayday|chokecherry|cherry|\bplum\b|hawthorn|russian olive|\bpear\b|amelanchier|saskatoon/.test(text)) {
        return 'ornamental';
    }
    return 'broadleaf';
}

/** True for birch and trembling/Swedish aspen, which have distinctive pale bark. */
export function hasPaleBark(
    genus?: string | null,
    speciesBotanical?: string | null,
    speciesCommon?: string | null
): boolean {
    const g = clean(genus) || clean(speciesBotanical).split(' ')[0] || '';
    const text = `${clean(speciesBotanical)} ${clean(speciesCommon)}`;
    if (g === 'betula' || /\bbirch\b/.test(text)) return true;
    if (g === 'populus' && /tremuloides|trembling|swedish|aspen/.test(text)) return true;
    return false;
}

/** Pick a species-appropriate palette index for a tree. */
export function classifyTreeColorIndex(
    archetype: TreeArchetype,
    genus?: string | null,
    speciesBotanical?: string | null,
    speciesCommon?: string | null,
    variantBit = 0
): number {
    const g = clean(genus) || clean(speciesBotanical).split(' ')[0] || '';
    const text = `${clean(speciesBotanical)} ${clean(speciesCommon)}`;
    const bit = Math.abs(Math.trunc(variantBit)) % 2;

    switch (archetype) {
        case 'elm':
            return bit === 0 ? 0 : 1;
        case 'spruce':
            return /pungens|blue spruce|colorado/.test(text) ? 3 : 2;
        case 'pine':
            return g === 'larix' || /larch|tamarack/.test(text) ? 5 : 4;
        case 'poplar':
            return g === 'betula' || /\bbirch\b/.test(text) ? 10 : 9;
        case 'ornamental':
            if (/schubert|shubert|canada red|purple|burgundy|thunderchild/.test(text)) return 13;
            return bit === 0 ? 11 : 12;
        case 'broadleaf':
        default:
            if (g === 'quercus' || /\boak\b/.test(text)) return 8;
            if (g === 'acer' || g === 'tilia' || /maple|linden/.test(text)) return 7;
            return bit === 0 ? 6 : 7;
    }
}

interface AllometryParams {
    defaultDbh: number;
    hCoeff: number;
    hExp: number;
    rCoeff: number;
    rExp: number;
    minH: number;
    maxH: number;
    minR: number;
    maxR: number;
}

// Calibrated to true-to-scale UAlberta campus tree heights & crown radii
// relative to real campus buildings (2-4 story buildings ~10-18 m, HUB/CAB ~25-34 m).
const ALLOMETRY: Record<TreeArchetype, AllometryParams> = {
    elm:        { defaultDbh: 36, hCoeff: 2.45, hExp: 0.40, rCoeff: 0.88, rExp: 0.40, minH: 5.0, maxH: 14.5, minR: 2.0, maxR: 4.8 },
    spruce:     { defaultDbh: 28, hCoeff: 2.20, hExp: 0.42, rCoeff: 0.62, rExp: 0.37, minH: 4.0, maxH: 13.0, minR: 1.3, maxR: 3.0 },
    pine:       { defaultDbh: 26, hCoeff: 2.15, hExp: 0.41, rCoeff: 0.68, rExp: 0.37, minH: 4.0, maxH: 12.8, minR: 1.4, maxR: 3.1 },
    broadleaf:  { defaultDbh: 28, hCoeff: 2.25, hExp: 0.39, rCoeff: 0.80, rExp: 0.39, minH: 4.5, maxH: 12.5, minR: 1.7, maxR: 4.4 },
    poplar:     { defaultDbh: 26, hCoeff: 2.50, hExp: 0.39, rCoeff: 0.56, rExp: 0.36, minH: 4.5, maxH: 13.2, minR: 1.2, maxR: 2.7 },
    ornamental: { defaultDbh: 16, hCoeff: 1.75, hExp: 0.36, rCoeff: 0.82, rExp: 0.35, minH: 3.2, maxH: 7.0,  minR: 1.4, maxR: 3.1 }
};

const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max);
const round1 = (value: number): number => Math.round(value * 10) / 10;

/** Estimate realistic height and crown radius (metres) from DBH (cm) + archetype. */
export function estimateTreeDimensions(
    dbhCm: number | null | undefined,
    archetype: TreeArchetype
): TreeDimensions {
    const p = ALLOMETRY[archetype];
    const dbh = (typeof dbhCm === 'number' && Number.isFinite(dbhCm) && dbhCm > 0)
        ? clamp(dbhCm, 4, 150)
        : p.defaultDbh;
    const height = clamp(p.hCoeff * Math.pow(dbh, p.hExp), p.minH, p.maxH);
    const radius = clamp(p.rCoeff * Math.pow(dbh, p.rExp), p.minR, p.maxR);
    return { height: round1(height), radius: round1(radius) };
}

/** Deterministic per-tree yaw, lean and tint variation derived from coordinates. */
export function deterministicTreeVariation(lon: number, lat: number): TreeVariation {
    // 32-bit integer hash from rounded microdegrees (1e-6 deg ≈ 10 cm).
    let h = Math.imul(Math.round(lon * 1e6), 374761393) ^ Math.imul(Math.round(lat * 1e6), 668265263);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    const next = (): number => {
        h = Math.imul(h ^ (h >>> 15), 2246822519) + 1013904223;
        return ((h >>> 0) & 0xffffff) / 0x1000000;
    };
    return {
        yaw: next() * Math.PI * 2,
        leanX: (next() - 0.5) * 0.07,
        leanY: (next() - 0.5) * 0.07,
        tintScale: 0.91 + next() * 0.18
    };
}

const finitePair = (value: unknown): value is [number, number] =>
    Array.isArray(value) && value.length === 2 && value.every(Number.isFinite);

const SOURCE_NAMES: readonly TreeSource[] = ['edmonton', 'campus-canopy', 'osm', 'rim-woodland'];
const normalizeSource = (value: unknown): TreeSource =>
    value === 'edmonton'
    || value === 'campus-canopy'
    || value === 'osm'
    || value === 'rim-woodland'
    || value === 'woodland'
        ? value
        : 'osm';

/** Decode and validate `3d/campus-trees.json`. Malformed records are skipped
 *  (and reported) rather than failing the whole 3D view. */
export function parseCampusTrees(
    data: RawCampusTrees,
    warn: (message: string) => void = () => {}
): CampusTrees {
    if (
        !data || data.version !== 1 || !finitePair(data.origin)
        || !Array.isArray(data.archetypes) || !data.archetypes.length
        || !Array.isArray(data.palette) || !data.palette.length
        || !Array.isArray(data.trees)
    ) {
        throw new Error('Unsupported 3D tree data');
    }

    const archetypes = data.archetypes.map(name => (ARCHETYPE_SET.has(name) ? name as TreeArchetype : null));
    const palette = data.palette;
    const speciesList = Array.isArray(data.species) ? data.species : [];
    const sourceList = Array.isArray(data.sources) ? data.sources.map(normalizeSource) : SOURCE_NAMES;

    const trees: CampusTree[] = [];
    for (let i = 0; i < data.trees.length; i++) {
        const tuple = data.trees[i];
        if (!Array.isArray(tuple) || tuple.length < 6) {
            warn(`Skipping 3D tree #${i}: expected at least 6 elements`);
            continue;
        }
        const [lon, lat, archIdx, height, radius, colorIdx, speciesIdx, sourceIdx, flags] = tuple;
        if (
            !Number.isFinite(lon) || lon < -180 || lon > 180
            || !Number.isFinite(lat) || lat < -90 || lat > 90
        ) {
            warn(`Skipping 3D tree #${i}: invalid coordinates`);
            continue;
        }
        const archetype = Number.isInteger(archIdx) ? archetypes[archIdx] : null;
        if (!archetype) {
            warn(`Skipping 3D tree #${i}: unknown archetype index ${archIdx}`);
            continue;
        }
        if (!Number.isFinite(height) || height < 1 || height > 40 || !Number.isFinite(radius) || radius < 0.5 || radius > 20) {
            warn(`Skipping 3D tree #${i}: invalid dimensions (${height}m x ${radius}m)`);
            continue;
        }
        const color = Number.isInteger(colorIdx) && typeof palette[colorIdx] === 'string'
            ? palette[colorIdx]
            : TREE_PALETTE[0];
        const species = typeof speciesIdx === 'number' && Number.isInteger(speciesIdx) && typeof speciesList[speciesIdx] === 'string'
            ? speciesList[speciesIdx]
            : archetype;
        const source = typeof sourceIdx === 'number' && Number.isInteger(sourceIdx) && sourceList[sourceIdx]
            ? sourceList[sourceIdx]
            : 'osm';
        const paleBark = typeof flags === 'number' && Number.isInteger(flags)
            ? (flags & TREE_FLAG_PALE_BARK) !== 0
            : false;

        trees.push({ lon, lat, archetype, height, radius, color, species, source, paleBark });
    }

    return { origin: data.origin, trees };
}
