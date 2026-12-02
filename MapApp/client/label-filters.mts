import type * as GeoJSON from 'geojson';
/** Shared label-filter definitions, entrance helpers and MapLibre filter logic.
 *  Kept free of three.js, MapLibre and the DOM so node tests can import it. */

export type LabelFilterId =
    | 'entrances' | 'parking' | 'washrooms' | 'transit'
    | 'food' | 'services' | 'campus' | 'parks'
    | 'pedways' | 'stairs' | 'streets';

export type LabelFilterState = Record<LabelFilterId, boolean>;

export interface LabelFilterDef {
    id: LabelFilterId;
    label: string;
    poiClasses?: readonly string[];
}

export const LABEL_FILTERS: readonly LabelFilterDef[] = [
    { id: 'entrances', label: 'Entrances', poiClasses: ['entrance'] },
    { id: 'parking', label: 'Parking', poiClasses: ['parking', 'bicycle_parking'] },
    { id: 'washrooms', label: 'Washrooms', poiClasses: ['toilets'] },
    { id: 'transit', label: 'Transit', poiClasses: ['bus', 'rail', 'railway', 'airport'] },
    { id: 'food', label: 'Food & drink', poiClasses: ['restaurant', 'fast_food', 'cafe', 'bar', 'beer', 'bakery', 'ice_cream', 'drinking_water'] },
    { id: 'services', label: 'Shops & services', poiClasses: ['shop', 'grocery', 'pharmacy', 'bank', 'atm', 'post', 'hairdresser', 'laundry', 'clothing_store', 'alcohol_shop', 'music', 'bicycle', 'car', 'fuel', 'hospital', 'doctors', 'dentist', 'information', 'fire_station', 'police', 'office', 'waste_basket', 'recycling'] },
    { id: 'campus', label: 'Campus & culture', poiClasses: ['college', 'school', 'library', 'museum', 'theatre', 'art_gallery', 'cinema', 'lodging', 'town_hall', 'place_of_worship', 'shelter', 'monument', 'attraction'] },
    { id: 'parks', label: 'Parks & sports', poiClasses: ['park', 'pitch', 'playground', 'garden', 'sports_centre', 'stadium', 'ice_rink', 'swimming_pool', 'swimming', 'golf', 'picnic_site', 'yoga', 'dog_park', 'campsite'] },
    { id: 'pedways', label: 'Pedways' },
    { id: 'stairs', label: 'Stairs' },
    { id: 'streets', label: 'Streets & places' }
];

export const ENTRANCE_MIN_ZOOM_2D = 17.5;
export const ENTRANCE_MIN_ZOOM_3D = 16.5;

export function defaultLabelFilters(): LabelFilterState {
    const state = {} as LabelFilterState;
    for (const filter of LABEL_FILTERS) state[filter.id] = true;
    return state;
}

export function isEntranceFeature(feature: GeoJSON.Feature): boolean {
    return feature.geometry?.type === 'Point' && Boolean(feature.properties?.entrance) && feature.properties!.entrance !== 'no';
}

export function entranceLabel(feature: GeoJSON.Feature): string {
    const type = String(feature.properties?.entrance ?? '');
    return (feature.properties?.name as string) || (type === 'yes' ? 'Entrance' : `${type.charAt(0).toUpperCase()}${type.slice(1)} entrance`);
}

export function entrancesGeoJSON(features: GeoJSON.Feature[]): GeoJSON.FeatureCollection<GeoJSON.Point> {
    return {
        type: 'FeatureCollection',
        features: features.filter(isEntranceFeature).map(feature => ({
            type: 'Feature',
            properties: { label: entranceLabel(feature) },
            geometry: feature.geometry as GeoJSON.Point
        }))
    };
}

export function buildPoiFilter(baseFilter: unknown, hiddenClasses: readonly string[]): unknown {
    if (!hiddenClasses.length) return baseFilter;
    const exclusion = ['match', ['get', 'class'], [...hiddenClasses], false, true];
    return baseFilter ? ['all', baseFilter, exclusion] : exclusion;
}

export interface FilterableMaplibreMap {
    getStyle(): { layers?: Array<{ id: string; type?: string; 'source-layer'?: string }> } | undefined;
    getLayer(id: string): unknown;
    getFilter(id: string): unknown;
    setFilter(id: string, filter?: unknown): void;
    setLayoutProperty(id: string, name: string, value: unknown): void;
}

const POI_LAYERS = ['poi_r1', 'poi_r7', 'poi_r20'] as const;
const STREET_SOURCE_LAYERS = new Set(['transportation', 'transportation_name', 'place', 'water_name', 'waterway', 'aerodrome_label']);

export function applyMaplibreFilters(map: FilterableMaplibreMap, state: LabelFilterState, baseFilters: Map<string, unknown>): void {
    const poiDefs = LABEL_FILTERS.filter(f => f.poiClasses);
    const hiddenClasses = poiDefs.filter(f => !state[f.id]).flatMap(f => f.poiClasses!);
    const allPoiHidden = poiDefs.every(f => !state[f.id]);

    for (const id of POI_LAYERS) {
        if (!map.getLayer(id)) continue;
        if (!baseFilters.has(id)) baseFilters.set(id, map.getFilter(id));
        if (allPoiHidden) {
            map.setLayoutProperty(id, 'visibility', 'none');
        } else {
            map.setLayoutProperty(id, 'visibility', 'visible');
            map.setFilter(id, buildPoiFilter(baseFilters.get(id), hiddenClasses));
        }
    }

    if (map.getLayer('poi_transit')) {
        map.setLayoutProperty('poi_transit', 'visibility', state.transit ? 'visible' : 'none');
    }

    const streetVisibility = state.streets ? 'visible' : 'none';
    for (const layer of map.getStyle()?.layers ?? []) {
        if (layer.type === 'symbol' && STREET_SOURCE_LAYERS.has(layer['source-layer'] ?? '')) {
            map.setLayoutProperty(layer.id, 'visibility', streetVisibility);
        }
    }
}
