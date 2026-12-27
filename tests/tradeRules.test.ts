import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installStorageShim } from './helpers/testEnvironment';
import type { LoggedTrade } from '../src/types';
import { readCandidateLessons } from '../src/services/learning/tradeRules/candidateLessons';
import { readAllRules } from '../src/services/learning/tradeRules/activeRules';
import { reviewTrade } from '../src/services/learning/tradeRules/reviewTrade';
import { confirmRuleProposal, proposeRuleChange, revertRuleProposal } from '../src/services/learning/tradeRules/ruleProposals';

installStorageShim();

const trade = (id: string, strategy: string): LoggedTrade => ({
    id, outcome: 'WIN',
    analysis: { strategy, confidence: 'High', entryPoints: [{ price: '100' }], stopLoss: '99', takeProfit: [{ price: '103' }] },
}) as unknown as LoggedTrade;

describe('lessons from trade reviews', () => {
    beforeEach(() => localStorage.clear());

    it('adds to the lessons saved before a restart', () => {
        const saved = { ...reviewTrade(trade('t1', 'breakout'), 1, 'ann').candidateLesson };
        // As a restart leaves it: the lessons are only in storage.
        localStorage.setItem('candidate_lessons_v1_ann', JSON.stringify([saved, { ...saved, id: 'x', patternKey: 'fade-high' }]));
        const review = reviewTrade(trade('t2', 'breakout'), 2, 'ann');
        assert.deepEqual(review.candidateLesson.tradeIds, ['t1', 't2']);
        assert.equal(review.eligibleForRulePromotion, true);
        assert.deepEqual(readCandidateLessons('ann').map(l => l.patternKey), ['breakout-high', 'fade-high']);
    });

    it('keeps the lessons of two users apart', () => {
        reviewTrade(trade('t1', 'breakout'), 1, 'ann');
        reviewTrade(trade('t2', 'breakout'), 1, 'bob');
        assert.deepEqual(readCandidateLessons('bob').map(l => l.tradeIds), [['t2']]);
        assert.deepEqual(readCandidateLessons('ann').map(l => l.tradeIds), [['t1']]);
    });
});

describe('taking back a confirmed rule', () => {
    it('says whether it was in time', () => {
        const proposed = proposeRuleChange({
            patternKey: 'p', when: 'regime trend', action: 'cut size', direction: 'tighten', quadrant: 'bad_call_bad_luck',
            knowableAtEntry: ['regime'], visibleOnlyAfterResolution: [], tradeIds: ['t1', 't2'], reason: 'twice',
        });
        assert.ok(proposed.ok);
        const { id } = proposed.proposal;
        assert.equal(revertRuleProposal(id, 'ann'), false);
        confirmRuleProposal(id, 2, 'ann');
        assert.equal(revertRuleProposal(id, 'ann'), true);
        assert.deepEqual(readAllRules('ann'), []);
        assert.equal(revertRuleProposal(id, 'ann'), false);
    });
});
