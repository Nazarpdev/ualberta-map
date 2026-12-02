/** One icon language for the whole map: a round badge in the category's
 *  colour with a white glyph, and a label in the same colour with an outline
 *  and soft shadow. Comes in a light and a dark theme (`POI_THEMES`). Used by the OSM basemap (MapLibre, 2D and 3D) and
 *  by the overlay (Leaflet markers), so both look like one map.
 *  The data and SVG helpers are DOM-free; only `drawBadge` needs a canvas. */

export type PoiCategory =
    | 'food' | 'shop' | 'services' | 'health' | 'transit' | 'parking' | 'washroom'
    | 'education' | 'culture' | 'lodging' | 'park' | 'sports' | 'entrance'
    | 'circulation' | 'pedway' | 'other';

/** Badge and label colour per category; dark enough to read on the light basemap. */
export const CATEGORY_COLORS: Readonly<Record<PoiCategory, string>> = {
    food: '#e5700f',
    shop: '#c4860b',
    services: '#5a6c96',
    health: '#dc3f3a',
    transit: '#2a78e0',
    parking: '#4760cf',
    washroom: '#6c7b89',
    education: '#8f6a3f',
    culture: '#cf4180',
    lodging: '#9a55c8',
    park: '#2f964c',
    sports: '#138c88',
    entrance: '#1b6b4b',
    circulation: '#6a55a8',
    pedway: '#1f7f6a',
    other: '#76828d'
};

/** Dark-mode palette: the same hues, lifted so badges and labels read on a dark basemap. */
export const CATEGORY_COLORS_DARK: Readonly<Record<PoiCategory, string>> = {
    food: '#ff9f43',
    shop: '#ffcc33',
    services: '#93a6d6',
    health: '#ff6b62',
    transit: '#5aa2ff',
    parking: '#7d93ff',
    washroom: '#a4b2bf',
    education: '#d1a46e',
    culture: '#ff6fae',
    lodging: '#c58cf2',
    park: '#4fcf72',
    sports: '#2fd0c6',
    entrance: '#3fbf86',
    circulation: '#a18cf0',
    pedway: '#38c9a4',
    other: '#a3adb6'
};

/** Dark-mode badge fills: mid tones, so the white glyph keeps its contrast while
 *  the label (CATEGORY_COLORS_DARK) is the brighter shade of the same hue. */
export const BADGE_COLORS_DARK: Readonly<Record<PoiCategory, string>> = {
    ...CATEGORY_COLORS,
    services: '#6c7fb0',
    washroom: '#7d8c9a',
    education: '#a57a48',
    entrance: '#25935f',
    circulation: '#7b66c2',
    pedway: '#22977c',
    other: '#87939d'
};

export type PoiTheme = 'light' | 'dark';

/** Everything that changes between light and dark: colours, badge ring, label outline. */
export const POI_THEMES: Readonly<Record<PoiTheme, {
    /** Label colours. */
    colors: Readonly<Record<PoiCategory, string>>;
    /** Badge fills. */
    badges: Readonly<Record<PoiCategory, string>>;
    ring: string; shadow: string; glyph: string;
    halo: { color: string; width: number; blur: number };
}>> = {
    light: { colors: CATEGORY_COLORS, badges: CATEGORY_COLORS, ring: '#ffffff', shadow: 'rgba(20, 30, 25, 0.35)', glyph: '#ffffff',
        halo: { color: 'rgba(255, 255, 255, 0.96)', width: 1.7, blur: 1.1 } },
    dark: { colors: CATEGORY_COLORS_DARK, badges: BADGE_COLORS_DARK, ring: '#1d2124', shadow: 'rgba(0, 0, 0, 0.6)', glyph: '#ffffff',
        halo: { color: 'rgba(18, 21, 24, 0.94)', width: 1.7, blur: 1.1 } }
};

/** A white glyph on a 24×24 grid: stroked paths, filled paths and/or a short text. */
export interface Glyph { stroke?: string[]; fill?: string[]; text?: string }

export const GLYPHS = {
    dot: { fill: ['M12 8.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7z'] },
    fork: { stroke: ['M7 3v18', 'M4 3v5a3 3 0 0 0 6 0V3', 'M17 21V3c-2.5 1-3.5 4-3.5 7.5 0 1.5 1.2 2.5 3.5 2.5'] },
    cup: { stroke: ['M4 9h12v4a6 6 0 0 1-6 6h0a6 6 0 0 1-6-6z', 'M16 10h1.5a2.5 2.5 0 0 1 0 5H16', 'M8 3.5v2.5', 'M12 3.5v2.5'] },
    burger: { stroke: ['M4.5 11a7.5 5.5 0 0 1 15 0z', 'M4 15h16', 'M5 15v.5A3.5 3.5 0 0 0 8.5 19h7a3.5 3.5 0 0 0 3.5-3.5V15'] },
    glass: { stroke: ['M6 4h10v14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2z', 'M16 8h2a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2h-2', 'M6 8h10'] },
    cone: { stroke: ['M8 11l4 10 4-10', 'M7 11a5 5 0 0 1 10 0z'] },
    drop: { stroke: ['M12 3.5s6 6.5 6 10.5a6 6 0 0 1-12 0c0-4 6-10.5 6-10.5z'] },
    bag: { stroke: ['M5 8h14l-1 13H6z', 'M9 10V6.5a3 3 0 0 1 6 0V10'] },
    cross: { stroke: ['M12 5v14', 'M5 12h14'] },
    bank: { stroke: ['M3 10l9-6 9 6z', 'M6 10v8', 'M10 10v8', 'M14 10v8', 'M18 10v8', 'M3 20h18'] },
    mail: { stroke: ['M3 6h18v12H3z', 'M3 7l9 6.5L21 7'] },
    scissors: { stroke: ['M9 6.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z', 'M9 17.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z', 'M8.5 8.5L20 19', 'M8.5 15.5L20 5'] },
    info: { stroke: ['M12 11v7'], fill: ['M12 5.2a1.6 1.6 0 1 1 0 3.2 1.6 1.6 0 0 1 0-3.2z'] },
    book: { stroke: ['M4 19.5V5a2 2 0 0 1 2-2h14v14H6a2 2 0 0 0-2 2.5 2 2 0 0 0 2 1.5h14'] },
    cap: { stroke: ['M2 9.5l10-5 10 5-10 5z', 'M6 11.5V16c3.5 2.5 8.5 2.5 12 0v-4.5', 'M22 9.5V15'] },
    columns: { stroke: ['M3 9l9-5 9 5', 'M5 9v9', 'M9.7 9v9', 'M14.3 9v9', 'M19 9v9', 'M3 20.5h18'] },
    film: { stroke: ['M4 4h16v16H4z', 'M8 4v16', 'M16 4v16', 'M4 9h4', 'M4 15h4', 'M16 9h4', 'M16 15h4'] },
    star: { fill: ['M12 2.8l2.75 5.75 6.25.8-4.6 4.35 1.2 6.2L12 16.8l-5.6 3.1 1.2-6.2L3 9.35l6.25-.8z'] },
    picture: { stroke: ['M4 5h16v14H4z', 'M4 16l5-5 4 4 2.5-2.5L20 17'] },
    monument: { stroke: ['M10 20.5l.8-14L12 3l1.2 3.5.8 14z', 'M6.5 20.5h11'] },
    bed: { stroke: ['M3 6v13', 'M3 14h18v5', 'M21 14v-1.5a3 3 0 0 0-3-3h-7V14'], fill: ['M7 9a2 2 0 1 1 0 4 2 2 0 0 1 0-4z'] },
    worship: { stroke: ['M12 2.5v5', 'M9.5 4.5h5', 'M6 21v-9l6-4.5 6 4.5v9z', 'M10 21v-4a2 2 0 0 1 4 0v4'] },
    tree: { stroke: ['M12 21v-5', 'M12 3l6 8h-3l4 5H5l4-5H6z'] },
    ball: { stroke: ['M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18z', 'M6 5.5c3.3 3.6 3.3 9.4 0 13', 'M18 5.5c-3.3 3.6-3.3 9.4 0 13'] },
    waves: { stroke: ['M3 14c2.2 0 2.2-1.5 4.5-1.5S9.8 14 12 14s2.2-1.5 4.5-1.5S18.8 14 21 14', 'M3 18.5c2.2 0 2.2-1.5 4.5-1.5s2.3 1.5 4.5 1.5 2.2-1.5 4.5-1.5 2.3 1.5 4.5 1.5', 'M8 9.5l4-5.5 4 3'] },
    snow: { stroke: ['M12 3v18', 'M4.2 7.5l15.6 9', 'M4.2 16.5l15.6-9'] },
    parking: { stroke: ['M8.5 20V4h4.5a4.5 4.5 0 0 1 0 9H8.5'] },
    bike: { stroke: ['M9 16.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0z', 'M22 16.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0z', 'M5.5 16.5L9 9h7l2.5 7.5', 'M12.5 16.5L9 9', 'M14 5.5h2.2l1.3 3.5'] },
    bus: { stroke: ['M5 3.5h14V17H5z', 'M5 11h14', 'M7.5 17v3', 'M16.5 17v3'], fill: ['M8.5 13a1 1 0 1 1 0 2 1 1 0 0 1 0-2z', 'M15.5 13a1 1 0 1 1 0 2 1 1 0 0 1 0-2z'] },
    train: { stroke: ['M6 3h12v13a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1z', 'M6 10h12', 'M8.5 21l2-4', 'M15.5 21l-2-4'], fill: ['M9.5 12.5a1 1 0 1 1 0 2 1 1 0 0 1 0-2z', 'M14.5 12.5a1 1 0 1 1 0 2 1 1 0 0 1 0-2z'] },
    plane: { fill: ['M21 15.5v-2l-7.5-4.5V4a1.5 1.5 0 0 0-3 0v5L3 13.5v2l7.5-2.3V18l-2 1.5V21l3.5-1 3.5 1v-1.5l-2-1.5v-4.8z'] },
    car: { stroke: ['M3 17v-4.5L5.5 7h13l2.5 5.5V17z', 'M3 12.5h18', 'M5.5 17v2.5', 'M18.5 17v2.5'] },
    fuel: { stroke: ['M4 21V4h9v17', 'M3 21h11', 'M4 10h9', 'M13 8l3.5 3v6.5a1.5 1.5 0 0 0 3 0V8l-2.5-3'] },
    shield: { stroke: ['M12 3l8 3v6c0 4.8-3.6 8-8 9-4.4-1-8-4.2-8-9V6z'] },
    flame: { stroke: ['M12 3c.5 3.5 5.5 5.5 5.5 11a5.5 5.5 0 0 1-11 0c0-3 1.5-4.5 2-6.5 1.5 1.5 2.5 2 3.5-4.5z'] },
    briefcase: { stroke: ['M3 8h18v12H3z', 'M9 8V5h6v3', 'M3 13.5h18'] },
    bin: { stroke: ['M4 7h16', 'M10 7V4h4v3', 'M6 7l1 14h10l1-14'] },
    house: { stroke: ['M3 11.5L12 4l9 7.5', 'M5.5 10v10h13V10'] },
    washer: { stroke: ['M5 3h14v18H5z', 'M5 7.5h14', 'M12 10a4 4 0 1 1 0 8 4 4 0 0 1 0-8z'] },
    music: { stroke: ['M9 18V5l11-2v13', 'M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0z', 'M20 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z'] },
    door: { stroke: ['M5 21V3h14v18', 'M3 21h18', 'M8 21V6l8-1v16'], fill: ['M12 12a1 1 0 1 1 0 2 1 1 0 0 1 0-2z'] },
    stairs: { stroke: ['M3 20h5v-5h5v-5h5V5h3'] },
    lift: { stroke: ['M7.5 9.5L12 4l4.5 5.5', 'M7.5 14.5L12 20l4.5-5.5'] },
    wc: { text: 'WC' }
} satisfies Record<string, Glyph>;

export type GlyphName = keyof typeof GLYPHS;
export interface PoiStyle { glyph: GlyphName; category: PoiCategory }

/** OpenMapTiles `poi` classes → glyph and category. Anything else gets a grey dot. */
export const POI_CLASS_STYLES: Readonly<Record<string, PoiStyle>> = {
    restaurant: { glyph: 'fork', category: 'food' },
    fast_food: { glyph: 'burger', category: 'food' },
    cafe: { glyph: 'cup', category: 'food' },
    bar: { glyph: 'glass', category: 'food' },
    beer: { glyph: 'glass', category: 'food' },
    bakery: { glyph: 'cone', category: 'food' },
    ice_cream: { glyph: 'cone', category: 'food' },
    drinking_water: { glyph: 'drop', category: 'food' },

    shop: { glyph: 'bag', category: 'shop' },
    grocery: { glyph: 'bag', category: 'shop' },
    clothing_store: { glyph: 'bag', category: 'shop' },
    alcohol_shop: { glyph: 'glass', category: 'shop' },
    florist: { glyph: 'bag', category: 'shop' },
    furniture: { glyph: 'bag', category: 'shop' },
    music: { glyph: 'music', category: 'shop' },
    bicycle: { glyph: 'bike', category: 'shop' },
    hairdresser: { glyph: 'scissors', category: 'shop' },
    laundry: { glyph: 'washer', category: 'shop' },

    bank: { glyph: 'bank', category: 'services' },
    atm: { glyph: 'bank', category: 'services' },
    post: { glyph: 'mail', category: 'services' },
    office: { glyph: 'briefcase', category: 'services' },
    information: { glyph: 'info', category: 'services' },
    police: { glyph: 'shield', category: 'services' },
    waste_basket: { glyph: 'bin', category: 'services' },
    recycling: { glyph: 'bin', category: 'services' },
    car: { glyph: 'car', category: 'services' },
    fuel: { glyph: 'fuel', category: 'services' },

    pharmacy: { glyph: 'cross', category: 'health' },
    hospital: { glyph: 'cross', category: 'health' },
    doctors: { glyph: 'cross', category: 'health' },
    dentist: { glyph: 'cross', category: 'health' },
    fire_station: { glyph: 'flame', category: 'health' },

    bus: { glyph: 'bus', category: 'transit' },
    rail: { glyph: 'train', category: 'transit' },
    railway: { glyph: 'train', category: 'transit' },
    airport: { glyph: 'plane', category: 'transit' },
    parking: { glyph: 'parking', category: 'parking' },
    bicycle_parking: { glyph: 'bike', category: 'parking' },
    toilets: { glyph: 'wc', category: 'washroom' },

    college: { glyph: 'cap', category: 'education' },
    school: { glyph: 'cap', category: 'education' },
    library: { glyph: 'book', category: 'education' },
    museum: { glyph: 'columns', category: 'culture' },
    town_hall: { glyph: 'columns', category: 'culture' },
    theatre: { glyph: 'star', category: 'culture' },
    cinema: { glyph: 'film', category: 'culture' },
    art_gallery: { glyph: 'picture', category: 'culture' },
    monument: { glyph: 'monument', category: 'culture' },
    attraction: { glyph: 'star', category: 'culture' },
    place_of_worship: { glyph: 'worship', category: 'culture' },
    lodging: { glyph: 'bed', category: 'lodging' },
    shelter: { glyph: 'house', category: 'park' },

    park: { glyph: 'tree', category: 'park' },
    garden: { glyph: 'tree', category: 'park' },
    playground: { glyph: 'tree', category: 'park' },
    picnic_site: { glyph: 'tree', category: 'park' },
    dog_park: { glyph: 'tree', category: 'park' },
    campsite: { glyph: 'tree', category: 'park' },
    pitch: { glyph: 'ball', category: 'sports' },
    stadium: { glyph: 'ball', category: 'sports' },
    sports_centre: { glyph: 'ball', category: 'sports' },
    golf: { glyph: 'ball', category: 'sports' },
    yoga: { glyph: 'ball', category: 'sports' },
    swimming: { glyph: 'waves', category: 'sports' },
    swimming_pool: { glyph: 'waves', category: 'sports' },
    ice_rink: { glyph: 'snow', category: 'sports' },

    entrance: { glyph: 'door', category: 'entrance' }
};

/** Overlay (campus/indoor) markers, styled the same way. */
export const OVERLAY_STYLES = {
    entrance: { glyph: 'door', category: 'entrance' },
    stairs: { glyph: 'stairs', category: 'circulation' },
    lift: { glyph: 'lift', category: 'circulation' },
    washroom: { glyph: 'wc', category: 'washroom' }
} as const satisfies Record<string, PoiStyle>;

const DEFAULT_STYLE: PoiStyle = { glyph: 'dot', category: 'other' };
export const poiStyle = (poiClass: string): PoiStyle => POI_CLASS_STYLES[poiClass] ?? DEFAULT_STYLE;


// --- SVG (overlay markers) ----------------------------------------------

const escapeXml = (value: string): string => value.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);

/** The white glyph as inline SVG markup (24×24 grid). `text` overrides the glyph's own text. */
export function glyphSvg(glyph: Glyph, text = glyph.text): string {
    const parts: string[] = [];
    if (glyph.stroke?.length) parts.push(`<g fill="none" stroke="#fff" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round">${glyph.stroke.map(d => `<path d="${d}"/>`).join('')}</g>`);
    if (glyph.fill?.length) parts.push(`<g fill="#fff">${glyph.fill.map(d => `<path d="${d}"/>`).join('')}</g>`);
    if (text) parts.push(`<text x="12" y="12" fill="#fff" font-family="system-ui, -apple-system, sans-serif" font-weight="800" font-size="${text.length > 1 ? 10.5 : 15}" text-anchor="middle" dominant-baseline="central">${escapeXml(text)}</text>`);
    return `<svg viewBox="0 0 24 24" aria-hidden="true">${parts.join('')}</svg>`;
}

/** A round badge for a Leaflet divIcon: `<span class="poi-badge">` coloured by category.
 *  It carries both palettes (`--poi-light`, `--poi-dark`); the `.poi-badge` CSS picks one
 *  from `html[data-theme]` and adds the ring and shadow. */
export function badgeHtml(style: PoiStyle, text?: string): string {
    return `<span class="poi-badge" style="--poi-light:${CATEGORY_COLORS[style.category]};--poi-dark:${BADGE_COLORS_DARK[style.category]}">${glyphSvg(GLYPHS[style.glyph], text)}</span>`;
}

// --- MapLibre (basemap) --------------------------------------------------

export const POI_IMAGE_PREFIX = 'ua-poi-';
/** Badge diameter on the basemap, in CSS pixels. */
export const BASEMAP_BADGE_SIZE = 20;

/** `['match', ['get', 'class'], [...], colour, ..., default]` for label colours. */
export function poiColorExpression(theme: PoiTheme = 'light'): unknown[] {
    const colors = POI_THEMES[theme].colors;
    const byColor = new Map<string, string[]>();
    for (const [poiClass, style] of Object.entries(POI_CLASS_STYLES)) {
        const color = colors[style.category];
        byColor.set(color, [...(byColor.get(color) ?? []), poiClass]);
    }
    return ['match', ['get', 'class'], ...[...byColor].flatMap(([color, classes]) => [classes, color]), colors.other];
}

export interface StylableMaplibreMap {
    getLayer(id: string): unknown;
    setLayoutProperty(id: string, name: string, value: unknown): void;
    setPaintProperty(id: string, name: string, value: unknown): void;
    hasImage(id: string): boolean;
    addImage(id: string, image: { width: number; height: number; data: Uint8Array | Uint8ClampedArray }, options?: { pixelRatio?: number }): void;
    on(type: 'styleimagemissing', listener: (event: { id: string }) => void): unknown;
}

/** The basemap's POI layers (OpenFreeMap "bright"). */
export const BASEMAP_POI_LAYERS = ['poi_r1', 'poi_r7', 'poi_r20', 'poi_transit'] as const;

const imageHandlers = new WeakSet<StylableMaplibreMap>();

/** Restyle the basemap's POIs as category badges with matching labels, in the
 *  given theme. Badges are drawn on demand when MapLibre first asks for one, so
 *  this can be called again to switch themes (images are kept per theme). */
export function styleBasemapPois(map: StylableMaplibreMap, theme: PoiTheme = 'light'): void {
    const { halo } = POI_THEMES[theme];
    for (const id of BASEMAP_POI_LAYERS) {
        if (!map.getLayer(id)) continue;
        map.setLayoutProperty(id, 'icon-image', ['concat', POI_IMAGE_PREFIX, theme, '-', ['get', 'class']]);
        map.setLayoutProperty(id, 'icon-size', 1);
        map.setLayoutProperty(id, 'text-anchor', 'top');
        map.setLayoutProperty(id, 'text-offset', [0, 1]);
        map.setLayoutProperty(id, 'text-font', ['Noto Sans Bold']);
        map.setLayoutProperty(id, 'text-size', 11.5);
        map.setLayoutProperty(id, 'text-max-width', 8);
        map.setPaintProperty(id, 'text-color', poiColorExpression(theme));
        map.setPaintProperty(id, 'text-halo-color', halo.color);
        map.setPaintProperty(id, 'text-halo-width', halo.width);
        map.setPaintProperty(id, 'text-halo-blur', halo.blur);
    }
    if (imageHandlers.has(map)) return;
    imageHandlers.add(map);
    map.on('styleimagemissing', ({ id }) => {
        // ua-poi-<theme>-<class>
        const match = /^ua-poi-(light|dark)-(.*)$/.exec(id);
        if (!match || map.hasImage(id)) return;
        const pixelRatio = Math.max(2, Math.ceil(globalThis.devicePixelRatio || 1));
        map.addImage(id, drawBadge(poiStyle(match[2]), BASEMAP_BADGE_SIZE, pixelRatio, match[1] as PoiTheme), { pixelRatio });
    });
}

/** Paint a badge into RGBA pixels (synchronously, so MapLibre can use it at once). */
export function drawBadge(style: PoiStyle, size: number, pixelRatio: number, theme: PoiTheme = 'light'): ImageData {
    const palette = POI_THEMES[theme];
    const pad = 2; // room for the shadow
    const css = size + pad * 2;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = Math.round(css * pixelRatio);
    const ctx = canvas.getContext('2d')!;
    ctx.scale(pixelRatio, pixelRatio);
    const c = css / 2, r = size / 2;
    // Ring (white in light mode, near-black in dark) with a soft drop shadow, then the coloured disc.
    ctx.save();
    ctx.shadowColor = palette.shadow;
    ctx.shadowBlur = 2;
    ctx.shadowOffsetY = 0.75;
    ctx.beginPath(); ctx.arc(c, c, r - 0.5, 0, Math.PI * 2); ctx.fillStyle = palette.ring; ctx.fill();
    ctx.restore();
    ctx.beginPath(); ctx.arc(c, c, r - 1.75, 0, Math.PI * 2); ctx.fillStyle = palette.badges[style.category]; ctx.fill();
    // The glyph, on its 24-unit grid, scaled to ~2/3 of the badge.
    const glyph: Glyph = GLYPHS[style.glyph];
    const scale = (size * 0.66) / 24;
    ctx.translate(c - 12 * scale, c - 12 * scale);
    ctx.scale(scale, scale);
    ctx.strokeStyle = ctx.fillStyle = palette.glyph;
    ctx.lineWidth = 2.3; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    for (const d of glyph.stroke ?? []) ctx.stroke(new Path2D(d));
    for (const d of glyph.fill ?? []) ctx.fill(new Path2D(d));
    if (glyph.text) {
        ctx.font = `800 ${glyph.text.length > 1 ? 11 : 15}px system-ui, -apple-system, sans-serif`;
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(glyph.text, 12, 12.5);
    }
    return ctx.getImageData(0, 0, canvas.width, canvas.height);
}
