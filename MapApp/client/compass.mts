/** The mini compass shared by the 2D and 3D maps: its needle points north,
 *  and clicking it turns the map back to north-up. Each map puts it in its own
 *  control corner. Bearings follow MapLibre (the direction the top of the
 *  screen faces). */

export interface Compass {
    /** The control's outer element, styled by `chromeClass`. */
    readonly element: HTMLElement;
    setBearing(bearing: number): void;
}

const NEEDLE = '<svg viewBox="0 0 24 24" aria-hidden="true">'
    + '<path d="M12 2.5 16 12H8Z" fill="#d9483b"/><path d="M12 21.5 8 12h8Z" fill="#a3b0a8"/>'
    + '<circle cx="12" cy="12" r="1.6" fill="#fff"/></svg>';

export function createCompass(chromeClass: string, onClick: () => void): Compass {
    const element = document.createElement('div');
    element.className = `${chromeClass} map-compass`;
    const button = document.createElement('button');
    button.type = 'button';
    button.title = 'Face north';
    button.setAttribute('aria-label', 'Rotate the map to face north');
    button.addEventListener('click', onClick);
    const needle = document.createElement('span');
    needle.className = 'map-compass-needle';
    needle.innerHTML = NEEDLE;
    button.appendChild(needle);
    element.appendChild(button);
    return {
        element,
        setBearing(bearing) {
            needle.style.transform = `rotate(${-bearing}deg)`;
            const north = Math.abs(((bearing % 360) + 540) % 360 - 180) < 0.5;
            if (north) element.classList.add('is-north');
            else element.classList.remove('is-north');
        }
    };
}
