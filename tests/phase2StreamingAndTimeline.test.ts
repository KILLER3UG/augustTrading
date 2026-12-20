import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    createAutoScrollState,
    selectOverflowAnchor,
    selectPausesOnSelection,
    selectUserScrolled,
    transitionAutoScroll,
} from '../src/utils/autoScrollMachine';
import { clampMarkdownSafeBoundary, nextRevealLength } from '../src/utils/revealPacing';
import { INITIAL_HANDOFF, handoffShowsWorking, stepTurnHandoff } from '../src/utils/turnHandoffCore';
import { INITIAL_STEADY_STATUS, stepSteadyStatus } from '../src/utils/steadyStatusCore';
import { buildActivityTrain, fitActivityCars } from '../src/utils/activityTrainCore';

describe('Phase 2 — autoScrollMachine', () => {
    it('ignores programmatic flight scroll events and pauses on user scroll-up or selection', () => {
        let s = createAutoScrollState(true);
        assert.equal(selectOverflowAnchor(s), 'none');
        assert.equal(selectPausesOnSelection(s), true);

        s = transitionAutoScroll(s, { type: 'flight.started', top: 400 }).state;
        s = transitionAutoScroll(s, { type: 'scroll', overflow: true, scrollTop: 400, maxScroll: 500, threshold: 32 }).state;
        assert.equal(selectUserScrolled(s), false);

        const pausedTr = transitionAutoScroll(s, { type: 'pause', overflow: true });
        assert.equal(selectUserScrolled(pausedTr.state), true);
        assert.equal(selectOverflowAnchor(pausedTr.state), 'auto');
        assert.equal(selectPausesOnSelection(pausedTr.state), false);

        const resumed = transitionAutoScroll(pausedTr.state, { type: 'scroll.bottom', force: true });
        assert.equal(selectUserScrolled(resumed.state), false);
    });

    it('enters settling tail when working ends and returns to idle after settle', () => {
        const s = createAutoScrollState(true);
        const tr = transitionAutoScroll(s, { type: 'working.changed', working: false, attempt: 1 });
        assert.equal(tr.state.status, 'settling');
        assert.equal(selectPausesOnSelection(tr.state), true);
        const done = transitionAutoScroll(tr.state, { type: 'settle.elapsed', attempt: 1 });
        assert.equal(done.state.status, 'idle');
    });
});

describe('Phase 2 — Markdown-safe revealPacing', () => {
    it('does not expose unclosed bold or backtick markers while streaming', () => {
        const text = 'Price holds **94,200** cleanly.';
        const clamped = clampMarkdownSafeBoundary(text, 15, 0); // inside "**9"
        assert.equal(text.slice(0, clamped), 'Price holds ');
        const full = nextRevealLength(text.length - 1, text);
        assert.equal(full, text.length);
    });
});

describe('Phase 2 — turnHandoffCore', () => {
    it('holds working while drip drains and settles on completion or watchdog expiry', () => {
        let h = stepTurnHandoff(INITIAL_HANDOFF, {
            runKey: 'r1', streaming: true, revealedLen: 10, totalLen: 40, reducedMotion: false, nowMs: 1000,
        });
        assert.equal(handoffShowsWorking(h), true);

        h = stepTurnHandoff(h, {
            runKey: 'r1', streaming: false, revealedLen: 20, totalLen: 40, reducedMotion: false, nowMs: 1050,
        });
        assert.equal(h.kind, 'settling');
        assert.equal(handoffShowsWorking(h), true);

        h = stepTurnHandoff(h, {
            runKey: 'r1', streaming: false, revealedLen: 40, totalLen: 40, reducedMotion: false, nowMs: 1100,
        });
        assert.equal(h.kind, 'settled');
        assert.equal(handoffShowsWorking(h), false);
    });
});

describe('Phase 2 — steadyStatusCore', () => {
    it('suppresses short label flaps and lets urgent labels bypass immediately', () => {
        const s1 = stepSteadyStatus(INITIAL_STEADY_STATUS, 'Reading chart', 1000);
        assert.equal(s1.visible, 'Reading chart');

        const s2 = stepSteadyStatus(s1.state, 'Thinking', 1050);
        assert.equal(s2.visible, 'Reading chart');
        assert.ok((s2.nextWakeMs ?? 0) > 0);

        const s3 = stepSteadyStatus(s2.state, 'Retrying after 429', 1060);
        assert.equal(s3.visible, 'Retrying after 429');
    });
});

describe('Phase 2 — activityTrainCore', () => {
    it('orders trading verbs by priority and computes +N overflow count', () => {
        const train = buildActivityTrain([
            'order book · BTCUSDT · bid wall',
            'derivatives · BTCUSDT · funding +0.01%',
            'indicators · BTCUSDT · RSI 61',
            'emit_signal · BTCUSDT · LONG',
        ], 42);
        assert.ok(train.cars[0].text.includes('Emitted signal'));
        assert.ok(train.overflowCount > 0);
        const fit = fitActivityCars(['Emitted signal', 'Checked order book', 'Read 3 market reads'], 28);
        assert.equal(fit.visible.length, 1);
        assert.equal(fit.overflowCount, 2);
    });
});
