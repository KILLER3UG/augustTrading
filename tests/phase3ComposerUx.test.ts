import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatQuotedSelection, placeQuoteToolbar } from '../src/utils/selectionQuoteCore';
import {
    IDLE_HISTORY_CURSOR,
    __resetPromptHistoryForTests,
    getPromptHistory,
    recordPromptHistory,
    removePromptHistory,
    stepPromptHistory,
} from '../src/services/trade/promptHistoryStore';
import {
    EMPTY_COMPOSER_INBOX,
    dismissFailedOutboxItem,
    enqueueInboxItem,
    recordSendFailure,
    removeInboxItem,
    reorderInboxItem,
    setInboxItemDelivery,
    undoRemoveInboxItem,
} from '../src/utils/composerQueueCore';
import {
    clearTurnRevert,
    commitTurnRevert,
    getStagedTurnRevert,
    isEntryDimmedByRevert,
    stageTurnRevert,
} from '../src/services/trade/turnRevertStore';

describe('Phase 3 — selectionQuoteCore', () => {
    it('places short selections above and long selections below, clamped to viewport', () => {
        const viewport = { left: 100, top: 50, width: 400, height: 600 };
        const shortPlace = placeQuoteToolbar({
            selectionRects: [{ left: 200, top: 200, width: 120, height: 18 }],
            viewport,
            toolbarSize: { width: 80, height: 28 },
        });
        assert.equal(shortPlace?.side, 'above');
        assert.ok((shortPlace?.y ?? 999) < 200);

        const longPlace = placeQuoteToolbar({
            selectionRects: [
                { left: 200, top: 120, width: 180, height: 18 },
                { left: 200, top: 240, width: 180, height: 18 },
            ],
            viewport,
            toolbarSize: { width: 80, height: 28 },
        });
        assert.equal(longPlace?.side, 'below');
        assert.equal(formatQuotedSelection('Invalidation 94.2k', 'Why?'), '> Invalidation 94.2k\n\nWhy?');
    });
});

describe('Phase 3 — promptHistoryStore', () => {
    it('cycles history with draft preservation and prunes failed sends', () => {
        __resetPromptHistoryForTests();
        recordPromptHistory('check BTC 4h');
        recordPromptHistory('check ETH funding');
        const entries = getPromptHistory();
        assert.deepEqual(entries, ['check ETH funding', 'check BTC 4h']);

        const u1 = stepPromptHistory('up', IDLE_HISTORY_CURSOR, 'my draft', entries);
        assert.equal(u1?.text, 'check ETH funding');
        const u2 = stepPromptHistory('up', u1!.cursor, u1!.text, entries);
        assert.equal(u2?.text, 'check BTC 4h');
        const d1 = stepPromptHistory('down', u2!.cursor, u2!.text, entries);
        assert.equal(d1?.text, 'check ETH funding');
        const d2 = stepPromptHistory('down', d1!.cursor, d1!.text, entries);
        assert.equal(d2?.text, 'my draft');

        removePromptHistory('check ETH funding');
        assert.deepEqual(getPromptHistory(), ['check BTC 4h']);
        __resetPromptHistoryForTests();
    });
});

describe('Phase 3 — composerQueueCore', () => {
    it('supports promote/demote, reorder, remove/undo, and failed outbox recovery', () => {
        let s = EMPTY_COMPOSER_INBOX;
        s = enqueueInboxItem(s, { id: 'q1', text: 'first', delivery: 'queue' });
        s = enqueueInboxItem(s, { id: 'q2', text: 'second', delivery: 'queue' });
        s = setInboxItemDelivery(s, 'q2', 'steer');
        assert.equal(s.items[1].delivery, 'steer');

        s = reorderInboxItem(s, 'q2', -1);
        assert.equal(s.items[0].id, 'q2');

        s = removeInboxItem(s, 'q2');
        assert.equal(s.items.length, 1);
        s = undoRemoveInboxItem(s);
        assert.equal(s.items.length, 2);

        s = recordSendFailure(s, { id: 'f1', text: 'retry me', reason: 'HTTP 503' });
        assert.equal(s.failedOutbox.length, 1);
        s = dismissFailedOutboxItem(s, 'f1');
        assert.equal(s.failedOutbox.length, 0);
    });
});

describe('Phase 3 — turnRevertStore', () => {
    it('stages non-destructive revert, dims entries at/after boundary, and supports undo/commit', () => {
        clearTurnRevert('s1');
        const staged = stageTurnRevert('s1', 'e2', 'old prompt');
        assert.equal(getStagedTurnRevert('s1')?.entryId, 'e2');
        const list = [{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }];
        assert.equal(isEntryDimmedByRevert(list, 'e1', staged), false);
        assert.equal(isEntryDimmedByRevert(list, 'e2', staged), true);
        assert.equal(isEntryDimmedByRevert(list, 'e3', staged), true);

        const committed = commitTurnRevert('s1');
        assert.equal(committed?.entryId, 'e2');
        assert.equal(getStagedTurnRevert('s1'), null);
    });
});
