import test from 'node:test';
import assert from 'node:assert/strict';
import { createCircleDetector, createScrollClassifier, SWIPE_RATE } from '../MapApp/wwwroot/rotate-gesture.mjs';

/** A repeatable pseudo-random source, so noisy tests never flake. */
function random(seed = 1) {
    return () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
}

/** Scroll deltas of fingers moving round a circle: `turns` revolutions of
 *  `steps` events each, `period` ms per revolution, clockwise on screen when
 *  `clockwise`. `noise` adds up to that many pixels of jitter per event and
 *  `round` rounds deltas to whole pixels, as some browsers report them. */
function circle({ turns = 1, clockwise = true, radius = 60, steps = 120, period = 1000, invert = false, noise = 0, round = false, start = 0, seed = 1 } = {}) {
    const events = [], rand = random(seed);
    const sign = clockwise ? 1 : -1, flip = invert ? -1 : 1;
    let carryX = 0, carryY = 0;
    for (let i = 0; i < turns * steps; i++) {
        const a = start + sign * 2 * Math.PI * i / steps, b = start + sign * 2 * Math.PI * (i + 1) / steps;
        // Screen y points down, so a growing angle goes clockwise.
        let dx = flip * radius * (Math.cos(b) - Math.cos(a)) + noise * (2 * rand() - 1) + carryX;
        let dy = flip * radius * (Math.sin(b) - Math.sin(a)) + noise * (2 * rand() - 1) + carryY;
        if (round) { const rx = Math.round(dx), ry = Math.round(dy); carryX = dx - rx; carryY = dy - ry; dx = rx; dy = ry; }
        events.push([dx, dy, i * period / steps]);
    }
    return events;
}

const feed = (detector, events) => events.reduce((sum, [dx, dy, t]) => sum + detector.push(dx, dy, t), 0);
const classify = (classifier, events) => events.map(([dx, dy, t]) => classifier.push(dx, dy, t));
const sum = steps => steps.reduce((total, step) => total + step.turn, 0);

test('a circling scroll is recognised and turns 360° per revolution', () => {
    const detector = createCircleDetector();
    const total = feed(detector, circle({ turns: 2 }));
    assert.ok(detector.circling);
    // The first step only sets a direction, so a little short of 720°.
    assert.ok(total > 690 && total <= 720, `turned ${total}°`);
});

test('the turn follows the direction of the circle, with or without natural scrolling', () => {
    for (const invert of [false, true]) {
        assert.ok(feed(createCircleDetector(), circle({ invert })) > 300);
        assert.ok(feed(createCircleDetector(), circle({ clockwise: false, invert })) < -300);
    }
});

test('a noisy, rounded circle turns smoothly one way: no jitter back', () => {
    for (let seed = 1; seed <= 20; seed++) {
        const detector = createCircleDetector();
        const turns = circle({ turns: 2, radius: 50, steps: 240, period: 2000, noise: 1.5, round: true, seed })
            .map(([dx, dy, t]) => detector.push(dx, dy, t));
        assert.ok(detector.circling, `seed ${seed} not recognised`);
        assert.ok(turns.every(turn => turn >= 0), `seed ${seed} turned back by ${Math.min(...turns)}°`);
        const total = turns.reduce((a, b) => a + b, 0);
        // Heavy noise can delay recognising the circle, but by under half a turn.
        assert.ok(total > 540 && total < 760, `seed ${seed} turned ${total}°`);
    }
});

test('reversing a circle turns the map back', () => {
    const detector = createCircleDetector();
    const forward = feed(detector, circle());
    const back = feed(detector, circle({ clockwise: false, start: 0 }));
    assert.ok(forward > 300 && back < -250, `forward ${forward}°, back ${back}°`);
});

test('a short arc is not a circle', () => {
    const detector = createCircleDetector();
    assert.equal(feed(detector, circle({ turns: 1 / 10 })), 0);
    assert.equal(detector.circling, false);
});

test('straight, wobbly and back-and-forth scrolls never circle', () => {
    const rand = random(7);
    const straight = createCircleDetector();
    for (let i = 0; i < 200; i++) straight.push(0.6 * Math.sin(i / 3) + (rand() - 0.5), 6, i * 8);
    assert.equal(straight.circling, false);

    const zigzag = createCircleDetector();
    for (let i = 0; i < 200; i++) zigzag.push(i % 10 < 5 ? 5 : -5, 5, i * 8);
    assert.equal(zigzag.circling, false);

    const sideways = createCircleDetector();
    for (let i = 0; i < 200; i++) sideways.push(i % 30 < 15 ? 8 : -8, rand() - 0.5, i * 8);
    assert.equal(sideways.circling, false);

    const wheel = createCircleDetector();
    for (let i = 0; i < 40; i++) wheel.push(0, 100, i * 30);
    assert.equal(wheel.circling, false);
});

test('a slow circle counts too', () => {
    const detector = createCircleDetector();
    assert.ok(feed(detector, circle({ steps: 480, period: 4000 })) > 0);
    assert.ok(detector.circling);
});

test('tiny deltas are pooled until their direction is reliable', () => {
    const detector = createCircleDetector();
    assert.ok(feed(detector, circle({ radius: 40, steps: 600 })) > 300);
});

test('up/down scrolling zooms and never rotates', () => {
    const classifier = createScrollClassifier(), rand = random(3);
    const steps = [];
    for (let i = 0; i < 100; i++) steps.push(classifier.push(rand() - 0.5, 4, i * 8));
    assert.equal(classifier.mode, 'zoom');
    assert.equal(sum(steps), 0);
    // Only the first few pixels, while the direction was unclear, were held back.
    assert.ok(steps.filter(step => step.claim).length <= 2);
});

test('left/right scrolling turns the map and never zooms', () => {
    const classifier = createScrollClassifier(), rand = random(4);
    const steps = [];
    for (let i = 0; i < 100; i++) steps.push(classifier.push(-4, 1.2 * (rand() - 0.5), i * 8));
    assert.equal(classifier.mode, 'swipe');
    assert.ok(steps.every(step => step.claim));
    // Content moving right (negative deltaX) turns clockwise, at the swipe rate.
    assert.ok(Math.abs(sum(steps) - 400 * SWIPE_RATE) < 1e-9, `turned ${sum(steps)}°`);
    const back = createScrollClassifier();
    assert.ok(sum(Array.from({ length: 50 }, (_, i) => back.push(4, 0, i * 8))) < 0);
});

test('a circle that starts going up or down zooms briefly, then turns by its angle', () => {
    const classifier = createScrollClassifier();
    // Starting at the left of the circle, the fingers first move straight up/down.
    const steps = classify(classifier, circle({ turns: 1.5, start: Math.PI }));
    assert.equal(classifier.mode, 'circle');
    const handover = steps.find(step => step.circleFrom);
    assert.equal(handover?.circleFrom, 'zoom');
    // Nothing is lost: the whole turn shows up.
    assert.ok(sum(steps) > 500 && sum(steps) <= 540, `turned ${sum(steps)}°`);
});

test('a circle that starts sideways turns from the start, then carries on smoothly', () => {
    const classifier = createScrollClassifier();
    // Starting at the top, the fingers first move sideways.
    const steps = classify(classifier, circle({ turns: 2, start: -Math.PI / 2 }));
    assert.equal(classifier.mode, 'circle');
    assert.equal(steps.find(step => step.circleFrom)?.circleFrom, 'swipe');
    assert.ok(steps.every(step => step.claim), 'never zooms');
    // No sudden lurch where the swipe hands over to the circle.
    assert.ok(steps.every(step => Math.abs(step.turn) < 20), `largest step ${Math.max(...steps.map(s => Math.abs(s.turn)))}°`);
    assert.ok(sum(steps) > 500, `turned ${sum(steps)}°`);
});

test('reset forgets the scroll', () => {
    const classifier = createScrollClassifier();
    classify(classifier, circle());
    classifier.reset();
    assert.equal(classifier.mode, 'undecided');
    const detector = createCircleDetector();
    feed(detector, circle());
    detector.reset();
    assert.equal(detector.circling, false);
    assert.equal(detector.push(5, 0, 0), 0);
});
