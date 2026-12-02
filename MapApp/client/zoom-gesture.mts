/** Continuous wheel and trackpad-pinch zoom with inertia, shared by the 2D and
 *  3D maps. Every event moves a goal zoom in proportion to its size and the map
 *  eases towards it each frame, so a fast, wide pinch zooms far and fast and a
 *  slow one slowly. A pinch still moving when the fingers lift keeps going and
 *  slows down, so the zoom can be thrown. Kept free of Leaflet, MapLibre and
 *  the DOM beyond the one element it listens on. */

export interface WheelZoomTarget {
    getZoom(): number;
    zoomRange(): [min: number, max: number];
    /** Show `zoom`, keeping the container point (x, y) still. */
    apply(zoom: number, x: number, y: number): void;
    /** Called before the first and after the last frame of a gesture. */
    start?(): void;
    end?(): void;
    /** Return false to leave an event alone. */
    accept?(event: WheelEvent): boolean;
}

export interface WheelZoomRates {
    /** Zoom levels per pixel of a trackpad pinch (ctrl+wheel). */
    pinch: number;
    /** Zoom levels per pixel of scrolling; leave out to let other handlers scroll. */
    wheel?: number;
}

export interface WheelZoom {
    /** End any gesture or throw now, where it is. */
    stop(): void;
}

/** Share of the remaining distance to the goal covered each frame. */
const EASE = 0.5;
/** A gesture counts as over this long after its last event. Pinches coast on
 *  from the first frame without an event, so this only decides when to tidy up. */
const PINCH_PAUSE_MS = 60;
/** Scrolling ends this long after its last event (macOS adds its own momentum). */
const WHEEL_PAUSE_MS = 160;
/** The pinch speed is measured over this much of its most recent movement. */
const VELOCITY_WINDOW_MS = 80;
/** The coast's slowdown: a gentle drag for slow releases that stiffens with
 *  speed, so the coast starts at the release speed but its length only grows
 *  logarithmically, about FRICTION_MS × COAST_SPEED × ln(1 + speed / COAST_SPEED)
 *  (0.13 levels at 1 level/s, 0.44 at 6, 0.8 at 22). */
const FRICTION_MS = 160;
const COAST_SPEED = 2;
/** Coasting stops below this speed (zoom levels per second); the cap only guards
 *  against glitchy event timing. */
const STOP_SPEED = 0.05;
const MAX_SPEED = 25;
/** Pinch speed (pixels per second) where the response starts to soften. Slow
 *  pinches map almost one-to-one; faster ones grow logarithmically, so a quick
 *  pinch zooms further than a slow one, but not in proportion. */
const PINCH_SOFTEN_SPEED = 400;
/** Pinch events further apart than this count as a fresh start for speed. */
const MAX_EVENT_GAP_MS = 50;

export function attachWheelZoom(element: HTMLElement, target: WheelZoomTarget, rates: WheelZoomRates): WheelZoom {
    let active = false, ending = false;
    let frame = 0, timer = 0, lastFrame = 0;
    let goal = 0, x = 0, y = 0;
    /** The pinch's speed, in zoom levels per second (0 when not pinching). */
    let velocity = 0;
    /** Zoom the goal coasted on since the last event, taken back off the next one. */
    let coasted = 0;
    let eventThisFrame = false, lastEvent = 0;
    let samples: { t: number; dz: number }[] = [];

    const clamp = (zoom: number): number => {
        const [min, max] = target.zoomRange();
        return Math.min(max, Math.max(min, zoom));
    };
    const schedule = (): void => {
        if (frame) return;
        lastFrame = performance.now();
        frame = requestAnimationFrame(step);
    };

    function finish(): void {
        cancelAnimationFrame(frame);
        clearTimeout(timer);
        frame = 0;
        samples = [];
        velocity = coasted = 0;
        active = ending = false;
        target.end?.();
    }

    function step(now: number): void {
        frame = 0;
        const dt = Math.min(Math.max(now - lastFrame, 0), 50);
        lastFrame = now;
        // Trackpads never say when the fingers lift; the events just stop. So on
        // any frame without one, keep going at the pinch's speed, slowing down:
        // a release then carries on seamlessly at the speed it let go at.
        if (velocity && !eventThisFrame) {
            const before = goal, moved = before + velocity * dt / 1000;
            goal = clamp(moved);
            coasted += goal - before;
            velocity *= Math.exp(-dt * (1 + Math.abs(velocity) / COAST_SPEED) / FRICTION_MS);
            if (Math.abs(velocity) < STOP_SPEED || goal !== moved) velocity = 0;
        }
        eventThisFrame = false;
        const zoom = target.getZoom(), diff = goal - zoom;
        const next = Math.abs(diff) < 0.002 ? goal : zoom + diff * EASE;
        if (next !== zoom) target.apply(next, x, y);
        if (velocity || next !== goal) {
            frame = requestAnimationFrame(step);
        } else if (ending) {
            finish();
        }
    }

    /** No events for a moment: the gesture is over once any coast has run out. */
    function pause(): void {
        samples = [];
        ending = true;
        if (!frame) finish();
    }

    element.addEventListener('wheel', event => {
        const pinch = event.ctrlKey;
        const rate = pinch ? rates.pinch : rates.wheel;
        if (rate === undefined || target.accept?.(event) === false) return;
        event.preventDefault(); // also stops the browser zooming the page on a pinch
        event.stopPropagation();
        if (!active) {
            active = true;
            goal = target.getZoom();
            target.start?.();
        }
        ending = false;
        eventThisFrame = true;
        // Lines (Firefox mouse wheels) and pages, as rough pixel equivalents.
        const pixels = event.deltaY * (event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? element.clientHeight : 1);
        let dz = -pixels * rate;
        if (pinch) {
            // Soften fast pinches: at speed s the zoom moves at S·ln(1 + s/S) instead of s.
            const gap = Math.min(Math.max(event.timeStamp - lastEvent, 4), MAX_EVENT_GAP_MS) / 1000;
            const speed = Math.abs(pixels) / gap;
            if (speed > 0) dz *= PINCH_SOFTEN_SPEED * Math.log1p(speed / PINCH_SOFTEN_SPEED) / speed;
            lastEvent = event.timeStamp;
        }
        // The goal may already have coasted part of this step; don't count it twice,
        // and never pull back against the pinch.
        const rest = dz - coasted;
        goal = clamp(goal + (Math.sign(rest) === Math.sign(dz) ? rest : 0));
        coasted = 0;
        const box = element.getBoundingClientRect();
        x = event.clientX - box.left;
        y = event.clientY - box.top;
        if (pinch) {
            samples = [...samples.filter(sample => sample.t >= event.timeStamp - VELOCITY_WINDOW_MS), { t: event.timeStamp, dz }];
            const first = samples[0], last = samples[samples.length - 1];
            const speed = samples.length < 2 ? 0
                : samples.slice(1).reduce((sum, sample) => sum + sample.dz, 0) / Math.max(last.t - first.t, 8) * 1000;
            velocity = Math.sign(speed) * Math.min(Math.abs(speed), MAX_SPEED);
        } else {
            samples = [];
            velocity = 0;
        }
        schedule();
        clearTimeout(timer);
        timer = window.setTimeout(pause, pinch ? PINCH_PAUSE_MS : WHEEL_PAUSE_MS);
    }, { capture: true, passive: false });

    // Grabbing the map catches a coasting zoom.
    element.addEventListener('pointerdown', () => { if (active) finish(); }, { capture: true });

    return { stop: () => { if (active) finish(); } };
}
