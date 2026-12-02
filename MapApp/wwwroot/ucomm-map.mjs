import { createIndoorBuilding } from './indoor-building.mjs';
export function createUcommMap(map, onSelect, onFloorChange) {
    // Level 1 only: a single floor needs no side panel, just its own panes.
    const options = {
        key: 'ucomm',
        dataUrl: '/indoor/ucomm/map.json',
        panel: null,
        panes: { plans: 'ucommPlans', details: 'ucommDetails', labels: 'ucommLabels' },
        titlePrefix: 'UComm',
        avoidSub: false
    };
    return createIndoorBuilding(map, options, onSelect, onFloorChange);
}
