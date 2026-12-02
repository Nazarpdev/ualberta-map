import { createIndoorBuilding } from './indoor-building.mjs';
export function createCscMap(map, onSelect, onFloorChange) {
    // Level 1 only: a single floor needs no floor buttons, just a small badge.
    const options = {
        key: 'csc',
        dataUrl: '/indoor/csc/map.json',
        panel: document.getElementById('cscPanel'),
        panes: { plans: 'cscPlans', details: 'cscDetails', labels: 'cscLabels' },
        titlePrefix: 'CSC',
        avoidSub: false
    };
    return createIndoorBuilding(map, options, onSelect, onFloorChange);
}
