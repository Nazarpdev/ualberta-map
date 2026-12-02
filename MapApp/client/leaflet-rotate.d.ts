// The parts of leaflet-rotate (loaded as a script, see index.html) used here.
// Its bearing turns the map clockwise on screen: the opposite sign to MapLibre's.
export {};

declare module 'leaflet' {
    interface MapOptions {
        rotate?: boolean;
        bearing?: number;
        rotateControl?: boolean;
        shiftKeyRotate?: boolean;
        touchRotate?: boolean;
    }
    interface Map {
        /** Degrees, clockwise. Only on maps created with `rotate: true`. */
        setBearing?(theta: number): void;
        getBearing?(): number;
    }
}
