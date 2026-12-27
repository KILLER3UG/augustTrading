import test from 'node:test';
import assert from 'node:assert/strict';
import type { WeeklyReviewProgress } from '../src/services/learning/periodReviews/weekStats';
import { weeklyReviewCardState, type WeeklyReviewDigest } from '../src/services/learning/periodReviews/weeklyReview';

const counting: WeeklyReviewProgress = { closed: 1, needed: 3, remaining: 2, ready: false };
const ready: WeeklyReviewProgress = { closed: 3, needed: 3, remaining: 0, ready: true };
const digest = { generatedAt: '2026-12-08T00:00:00.000Z', stats: {}, impulse: 'x', providerName: 'p' } as unknown as WeeklyReviewDigest;

test('pending, never ran, failed and no-model are four different states', () => {
    assert.equal(weeklyReviewCardState(null, null, counting).kind, 'pending');
    assert.equal(weeklyReviewCardState(null, null, ready).kind, 'never_ran');
    assert.equal(weeklyReviewCardState(null, { at: '2026-12-15T00:00:00.000Z', outcome: 'failed', reason: 'timeout' }, ready).kind, 'failed');
    assert.equal(weeklyReviewCardState(null, { at: '2026-12-15T00:00:00.000Z', outcome: 'no_model' }, ready).kind, 'no_model');
});

test('a digest shows, and names only a failure that is newer than it', () => {
    const newer = weeklyReviewCardState(digest, { at: '2026-12-15T00:00:00.000Z', outcome: 'failed' }, ready);
    assert.equal(newer.kind, 'digest');
    assert.ok(newer.kind === 'digest' && newer.newerFailure);
    const older = weeklyReviewCardState(digest, { at: '2026-12-01T00:00:00.000Z', outcome: 'failed' }, ready);
    assert.ok(older.kind === 'digest' && older.newerFailure === null);
});
