/** Trackpad rotation, shared by the 2D and 3D maps.
 *  - Safari reports a two-finger twist as gesture events with an angle.
 *  - Firefox and Chrome don't report twists at all; there, rotation comes from
 *    two-finger scrolling. Each scroll is sorted by how it starts: up/down
 *    zooms (as before), left/right turns the map. Moving two fingers round
 *    in a circle turns it like a dial, 360° per circle, whichever way the
 *    circle started.
 *  Bearings follow MapLibre: the compass direction the top of the screen
 *  faces, so turning the map clockwise lowers it. Kept free of Leaflet,
 *  MapLibre and the DOM beyond the one element it listens on. */

export interface RotateTarget {
    getBearing(): number;
    /** Show `bearing`, turning about the centre of the view. */
    setBearing(bearing: number): void;
    getZoom(): number;
    setZoom(zoom: number): void;
    /** A zooming scroll turned out to be a circle: stop zooming with it. */
    stopZoom?(): void;
    /** Called before the first and after the last frame of a rotation. */
    start?(): void;
    end?(): void;
}

export interface RotateGesture {
    /** End any rotation now, where it is. */
    stop(): void;
}

export interface CircleDetector {
    /** Feed one scroll delta (pixels). Once the scroll direction has turned
     *  `threshold` degrees one way it counts as circling: that event returns
     *  the whole turn so far, and later ones how far the direction turned
     *  (degrees, clockwise on screen). 0 before then. */
    push(dx: number, dy: number, time: number, threshold?: number): number;
    readonly circling: boolean;
    /** When the turn that was recognised began (the circle's start). */
    readonly since: number;
    reset(): void;
}

export type ScrollMode = 'undecided' | 'zoom' | 'swipe' | 'circle';

export interface ScrollStep {
    /** True: the event rotates (or is still being sorted) and must not zoom. */
    claim: boolean;
    /** Degrees to turn the map, clockwise on screen. */
    turn: number;
    /** This event turned a scroll into a circle; `from` is what it was before. */
    circleFrom?: ScrollMode;
}

export interface ScrollClassifier {
    push(dx: number, dy: number, time: number): ScrollStep;
    readonly mode: ScrollMode;
    readonly since: number;
    reset(): void;
}

/** Scroll movement gathered before its direction counts: trackpad events are
 *  often only a pixel or two, far too small to have a reliable direction. */
const STEP_PX = 10;
/** A bigger direction change between steps is a reversal, not a circle. */
const MAX_STEP_TURN = 75;
/** Before a circle is recognised, a step turning more than this is a corner (a
 *  zigzag or a change of mind), not part of a circle: circles turn in many small steps. */
const MAX_CORNER_TURN = 40;
/** A scroll counts as circling once its direction has turned this far one way within the window... */
export const CIRCLE_TURN = 45;
const CIRCLE_WINDOW_MS = 1000;
/** ...with turns the other way taking back at most this share of it. A
 *  straight scroll wobbles both ways and never gets there. */
const MAX_WOBBLE = 0.3;
/** Once circling, turns against the circle's direction only count when they
 *  add up to this much; smaller ones are jitter and cancel later turns instead. */
const REVERSE_TURN = 60;
/** A left/right swipe only becomes a circle after turning this far: a swipe
 *  arcs a little as the wrist pivots, and it already rotates on its own. */
const SWIPE_CIRCLE_TURN = 110;
/** Movement that decides whether a scroll zooms (up/down) or turns (left/right). */
const AXIS_PX = 8;
/** Degrees per pixel of left/right scrolling. */
export const SWIPE_RATE = 0.25;
/** A scroll ends this long after its last event (macOS adds its own momentum). */
const WHEEL_PAUSE_MS = 160;
/** Safari twists below this angle are left alone: a pinch always twists a little. */
const TWIST_THRESHOLD = 10;
/** Share of the remaining distance to the goal covered each frame. */
const EASE = 0.35;

const wrap180 = (degrees: number): number => ((degrees % 360) + 540) % 360 - 180;

export function createCircleDetector(): CircleDetector {
    let ax = 0, ay = 0, heading: number | null = null, circling = false, since = 0;
    let direction = 0, against = 0;
    /** The previous step, so each direction is measured over two steps: steadier, but just as prompt. */
    let lastX = 0, lastY = 0;
    let turns: { t: number; turn: number }[] = [];
    return {
        get circling() { return circling; },
        get since() { return since; },
        reset() { ax = ay = lastX = lastY = 0; heading = null; circling = false; since = 0; direction = 0; against = 0; turns = []; },
        push(dx, dy, time, threshold = CIRCLE_TURN) {
            ax += dx; ay += dy;
            if (Math.hypot(ax, ay) < STEP_PX) return 0;
            // Screen y points down, so a growing angle turns clockwise. Natural
            // scrolling flips both axes, which doesn't change the way it turns.
            const next = Math.atan2(ay + lastY, ax + lastX) * 180 / Math.PI;
            lastX = ax; lastY = ay;
            ax = ay = 0;
            const previous = heading;
            heading = next;
            if (previous === null) return 0;
            let turn = wrap180(next - previous);
            if (Math.abs(turn) > (circling ? MAX_STEP_TURN : MAX_CORNER_TURN)) {
                if (!circling) turns = [];
                return 0;
            }
            if (circling) {
                if (Math.sign(turn) === direction) {
                    // Earlier jitter the other way is paid off first, so it can't add up to a drift.
                    const paid = Math.min(against, Math.abs(turn));
                    against -= paid;
                    return turn - direction * paid;
                }
                against += Math.abs(turn);
                if (against < REVERSE_TURN) return 0;
                // Really going the other way now.
                direction = -direction;
                turn = direction * against;
                against = 0;
                return turn;
            }
            turns = [...turns.filter(sample => sample.t >= time - CIRCLE_WINDOW_MS), { t: time, turn }];
            const total = turns.reduce((sum, sample) => sum + sample.turn, 0);
            const wobble = turns.reduce((sum, sample) => sum + (Math.sign(sample.turn) === -Math.sign(total) ? Math.abs(sample.turn) : 0), 0);
            if (Math.abs(total) < threshold || wobble > MAX_WOBBLE * Math.abs(total)) return 0;
            circling = true;
            direction = Math.sign(total);
            since = turns[0].t;
            turns = [];
            return total;
        }
    };
}

/** Sorts one scroll (a burst of wheel events) into zooming, a left/right
 *  swipe that turns the map, or a circle that turns it like a dial. */
export function createScrollClassifier(): ScrollClassifier {
    const circle = createCircleDetector();
    let mode: ScrollMode = 'undecided', ax = 0, ay = 0;
    return {
        get mode() { return mode; },
        get since() { return circle.since; },
        reset() { circle.reset(); mode = 'undecided'; ax = ay = 0; },
        push(dx, dy, time) {
            const circleTurn = circle.push(dx, dy, time, mode === 'swipe' ? SWIPE_CIRCLE_TURN : CIRCLE_TURN);
            if (circle.circling) {
                if (mode === 'circle') return { claim: true, turn: circleTurn };
                const from = mode;
                mode = 'circle';
                // A swipe has been turning the map all along; carry on from there
                // rather than adding the circle's turn so far on top.
                return { claim: true, turn: from === 'swipe' ? 0 : circleTurn, circleFrom: from };
            }
            // Content moving right (deltaX < 0) turns the map clockwise.
            if (mode === 'swipe') return { claim: true, turn: -dx * SWIPE_RATE };
            if (mode === 'zoom') return { claim: false, turn: 0 };
            ax += dx; ay += dy;
            // Held back until the direction is clear, so a swipe never zooms.
            if (Math.hypot(ax, ay) < AXIS_PX) return { claim: true, turn: 0 };
            if (Math.abs(ax) > Math.abs(ay)) {
                mode = 'swipe';
                return { claim: true, turn: -ax * SWIPE_RATE };
            }
            mode = 'zoom';
            return { claim: false, turn: 0 };
        }
    };
}

export function attachRotateGesture(element: HTMLElement, target: RotateTarget): RotateGesture {
    const scroll = createScrollClassifier();
    let active = false, ending = false, frame = 0, wheelTimer = 0;
    /** The bearing being eased towards (not wrapped, so it can wind round). */
    let goal = 0;
    /** The zoom to ease back to, when a zooming scroll turned out to be a circle. */
    let zoomGoal: number | null = null;
    /** Recent zooms during a scroll, to find the one from before the circle began. */
    let zooms: { t: number; zoom: number }[] = [];
    let twist: { from: number; engaged: boolean } | null = null;

    const schedule = (): void => { if (!frame) frame = requestAnimationFrame(step); };

    function begin(): void {
        if (active) return;
        active = true;
        goal = target.getBearing();
        target.start?.();
    }

    function finish(): void {
        cancelAnimationFrame(frame);
        clearTimeout(wheelTimer);
        frame = 0;
        zoomGoal = null;
        zooms = [];
        twist = null;
        scroll.reset();
        ending = false;
        if (!active) return;
        active = false;
        target.end?.();
    }

    /** No more input: done once the map has caught up. */
    function release(): void {
        ending = true;
        if (!frame) finish();
    }

    function step(): void {
        frame = 0;
        let moving = false;
        const bearing = target.getBearing(), turn = wrap180(goal - bearing);
        if (Math.abs(turn) > 0.05) {
            target.setBearing(bearing + turn * EASE);
            moving = true;
        } else if (turn !== 0) {
            target.setBearing(bearing + turn);
        }
        if (zoomGoal !== null) {
            const zoom = target.getZoom(), diff = zoomGoal - zoom;
            if (Math.abs(diff) > 0.002) {
                target.setZoom(zoom + diff * EASE);
                moving = true;
            } else {
                if (diff !== 0) target.setZoom(zoomGoal);
                zoomGoal = null;
            }
        }
        if (moving) frame = requestAnimationFrame(step);
        else if (ending) finish();
    }

    element.addEventListener('wheel', event => {
        // Pinches (ctrl+wheel) always zoom, and mouse wheels (line or page
        // deltas) can't swipe or circle. (deltaMode is read first on purpose:
        // Firefox then keeps reporting mouse wheels in lines, as the zoom expects.)
        if (event.ctrlKey || event.deltaMode !== 0) return;
        clearTimeout(wheelTimer);
        wheelTimer = window.setTimeout(() => {
            scroll.reset();
            zooms = [];
            if (active && !twist) release();
        }, WHEEL_PAUSE_MS);
        const now = event.timeStamp;
        if (scroll.mode === 'zoom' || scroll.mode === 'undecided') zooms =[...zooms.filter(sample => sample.t >= now - 2 * CIRCLE_WINDOW_MS), { t: now, zoom: target.getZoom() }];
        const result = scroll.push(event.deltaX, event.deltaY, now);
        if (!result.claim) return;
        event.preventDefault(); // also stops Firefox and Chrome treating a sideways swipe as back/forward
        event.stopImmediatePropagation(); // nothing else zooms with it
        if (result.circleFrom === 'zoom') {
            // The circle's first part zoomed the map a little before it was
            // recognised: take that back.
            target.stopZoom?.();
            zoomGoal = (zooms.find(sample => sample.t >= scroll.since) ?? zooms[0])?.zoom ?? null;
        }
        if (!result.turn && !active) return;
        begin();
        ending = false;
        goal -= result.turn;
        schedule();
    }, { capture: true, passive: false });

    // Safari only. The scale part of the gesture still arrives as ctrl+wheel
    // events and zooms as usual, so these only handle the angle.
    element.addEventListener('gesturestart', () => {
        twist = { from: target.getBearing(), engaged: false };
    });
    element.addEventListener('gesturechange', event => {
        const rotation = (event as Event & { rotation?: number }).rotation;
        if (!twist || typeof rotation !== 'number') return;
        if (!twist.engaged) {
            if (Math.abs(rotation) < TWIST_THRESHOLD) return;
            twist.engaged = true;
            begin();
        }
        ending = false;
        goal = twist.from - rotation; // the map turns with the fingers
        schedule();
    });
    element.addEventListener('gestureend', () => {
        const engaged = twist?.engaged;
        twist = null;
        if (engaged) release();
    });

    return { stop: finish };
}
