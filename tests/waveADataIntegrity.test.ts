/**
 * Wave A data-integrity regressions (offline, no network, no provider).
 *
 * 1. The case-book archive keeps graded history past the display ledger's
 *    150-row cap, dedupes re-ingested ids, and survives the ledger emptying.
 * 2. Skill revision is gated on the memory switch, on EXPECTANCY (not hit
 *    rate), and on a per-bucket cooldown.
 * 3. The OFFLOAD watermark advances only when its schema write landed, and
 *    the bounded note writer prunes only AFTER a successful create.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const g = globalThis as unknown as Record<string, unknown>;
if (!g.localStorage) {
    const backing = new Map<string, string>();
    g.localStorage = {
        getItem: (k: string) => (backing.has(k) ? backing.get(k) as string : null),
        setItem: (k: string, v: string) => { backing.set(k, String(v)); },
        removeItem: (k: string) => { backing.delete(k); },
        clear: () => backing.clear(),
        key: (i: number) => Array.from(backing.keys())[i] ?? null,
        get length() { return backing.size; },
    };
}

const storage = globalThis.localStorage as Storage;

/** Run `fn` with writes to ONE user's notebook file refused. Scoped by key so a
 *  concurrently running test file is never affected. */
const withNotebookWriteFailure = async <T>(user: string, fn: () => Promise<T>): Promise<T> => {
    const original = storage.setItem.bind(storage);
    storage.setItem = (key: string, value: string) => {
        if (key.startsWith(`memory_files_v1_${user}`)) throw new Error('quota exceeded (injected)');
        original(key, value);
    };
    try {
        return await fn();
    } finally {
        storage.setItem = original;
    }
};

const restoreActiveUser = (t: { after: (fn: () => void) => void }): void => {
    const previous = storage.getItem('last_active_user');
    t.after(() => {
        if (previous === null) storage.removeItem('last_active_user');
        else storage.setItem('last_active_user', previous);
    });
};

const caseAt = (i: number) => ({
    id: `waveA-case-${i}`,
    kind: 'signal' as const,
    coin: 'SOL',
    dir: 'long' as const,
    at: 1_700_000_000_000 + i * 60_000,
    situation: { regime: 'range' as const, session: 'Asia' as const },
    r: i % 2 === 0 ? 1 : -1,
    movePct: null,
    worked: i % 2 === 0,
    note: `case ${i}`,
});

test('case-book archive keeps history the display ledger prunes, and dedupes', async () => {
    const user = 'waveA-archive-user';
    const { appendCaseArchive, readCaseArchive, __resetCaseArchiveForTests } =
        await import('../src/services/learning/caseBookArchiveStore');
    const { mergeCaseArchive } = await import('../src/services/learning/caseBookArchiveCore');
    await __resetCaseArchiveForTests();

    const all = Array.from({ length: 200 }, (_, i) => caseAt(i));
    // The first 50 are older than the display window: archived earlier, then
    // pruned from the 150-row ledger. The archive still holds them.
    await appendCaseArchive(user, all.slice(0, 50));
    await appendCaseArchive(user, all.slice(50));
    assert.equal((await readCaseArchive(user)).length, 200, 'all 200 survive the display cap');

    // Re-ingesting the same ids is idempotent.
    await appendCaseArchive(user, all);
    assert.equal((await readCaseArchive(user)).length, 200);

    // A duplicate id with a more complete record replaces, never adds.
    await appendCaseArchive(user, [{ ...all[0], r: 3, worked: true }]);
    const after = await readCaseArchive(user);
    assert.equal(after.length, 200);
    assert.equal(after.find(c => c.id === all[0].id)?.r, 3);

    // Chronological order, and the archive alone is what a pruned ledger yields.
    assert.ok(after.every((c, i) => i === 0 || after[i - 1].at <= c.at), 'oldest first');
    assert.equal(mergeCaseArchive(after, []).length, 200, 'an empty live ledger loses nothing');

    // And through the real read path: a graded live decline joins the archive.
    const { recordDecline, writeDeclineGrades } = await import('../src/services/trade/declineLog');
    const cb = await import('../src/services/learning/caseBook');
    const decline = recordDecline({ symbol: 'SOLUSDT', direction: 'Long', reason: 'waveA', session: 'Asia', source: 'desk' }, user);
    assert.ok(decline);
    writeDeclineGrades(new Map([[decline.id, { at: 1, kind: 'move', verdict: 'skip_cost', movePct: 1.2 }]]), user);
    const merged = await cb.readAllCases(user);
    assert.ok(merged.some(c => c.id === decline.id), 'the live case is merged in');
    assert.ok(merged.length >= 201, 'and the archived 200 are still there');
});

test('skill revision: expectancy decides, not hit rate', async () => {
    const { shouldReviseSkillBucket } = await import('../src/services/learning/skillRevisionCore');
    // 40% hit rate, +2R on wins and -1R on losses = +0.20R per fill: profitable.
    assert.equal(shouldReviseSkillBucket({ fills: 10, hitRate: 0.4, expectancyR: 0.2 }), false);
    // A genuine loser at a real sample size.
    assert.equal(shouldReviseSkillBucket({ fills: 8, hitRate: 0.5, expectancyR: -0.4 }), true);
    // Thin sample, no measured R: neither is evidence.
    assert.equal(shouldReviseSkillBucket({ fills: 3, hitRate: 0.2, expectancyR: -1 }), false);
    assert.equal(shouldReviseSkillBucket({ fills: 10, hitRate: 0.2, expectancyR: null }), false);
});

test('skill revision: the same bucket at the same version and case count is skipped', async () => {
    const { markSkillRevision, parseSkillRevisionState, skillRevisionDue } = await import('../src/services/learning/skillRevisionCore');
    let state = parseSkillRevisionState(null);
    assert.equal(skillRevisionDue(state, 'SOL|range|Asia|pb', 'v1', 8), true, 'never acted on');
    state = markSkillRevision(state, 'SOL|range|Asia|pb', 'v1', 8, 1);
    assert.equal(skillRevisionDue(state, 'SOL|range|Asia|pb', 'v1', 8), false, 'same evidence: skip');
    assert.equal(skillRevisionDue(state, 'SOL|range|Asia|pb', 'v1', 9), true, 'a new graded case: due');
    assert.equal(skillRevisionDue(state, 'SOL|range|Asia|pb', 'v2', 8), true, 'the skill changed: due');
    // A corrupt mark costs that mark, never the map.
    assert.deepEqual(parseSkillRevisionState({ good: { version: 'v', cases: 1, at: 1 }, bad: { version: 2 } }), {
        good: { version: 'v', cases: 1, at: 1 },
    });
});

test('skill revision: memory OFF is a strict no-op', async (t) => {
    const user = 'waveA-skill-off-user';
    t.after(() => storage.removeItem(`skill_revision_state_v1:${user}`));
    const { refineOneSkill } = await import('../src/services/trade/autonomyEngine');
    let calls = 0;
    const seat = { complete: async () => { calls += 1; return 'revised'; } };
    const note = await refineOneSkill(seat as never, user, { memoryEnabled: false });
    assert.equal(note, null);
    assert.equal(calls, 0, 'the model is never called');
    assert.equal(storage.getItem(`skill_revision_state_v1:${user}`), null, 'nothing is written');
});

test('memoryOffload advances its signal stamp only when the schema write lands', async (t) => {
    const user = 'waveA-offload-user';
    restoreActiveUser(t);
    storage.setItem('last_active_user', user);
    const { appendSignalEvent, __clearSignalLedgerForTests } = await import('../src/services/signals/signalLedger');
    const { runMemoryOffloadIfDue } = await import('../src/services/learning/memoryOffload');
    const { initMemoryFiles } = await import('../src/services/learning/MemoryFilesService');
    const { getPreferenceObject, setPreferenceObject } = await import('../src/services/infrastructure/PreferencesService');
    const { currentSessionDateKey } = await import('../src/services/trade/sessionPlan');
    await initMemoryFiles(user);
    __clearSignalLedgerForTests(user);

    const at = Date.UTC(2026, 0, 5, 12);
    const resolvedAt = at + 60_000;
    appendSignalEvent({ v: 1, type: 'emit', at, id: 'waveA-sig', signal: { id: 'waveA-sig', coin: 'SOLUSDT', direction: 'long', emittedAt: at, thesis: 't' } as never }, user);
    appendSignalEvent({ v: 1, type: 'resolve', at: resolvedAt, id: 'waveA-sig', resolution: { at: resolvedAt, status: 'won', outcomeR: 1 } as never }, user);

    const stateKey = `memory_offload_v1_${user}`;
    type OffloadState = { lastPassAt: string; lastSignalResolutionAt: number; lastSessionKey: string };
    const freshState = (): OffloadState => ({
        lastPassAt: new Date(0).toISOString(),
        lastSignalResolutionAt: 0,
        lastSessionKey: currentSessionDateKey(Date.now()),
    });

    // Failure FIRST: the coin has no schema yet, so a write is genuinely
    // attempted. The same evidence must stay unconsumed when it fails.
    await setPreferenceObject(stateKey, freshState());
    await initMemoryFiles(user);
    await withNotebookWriteFailure(user, () => runMemoryOffloadIfDue(user, [], Date.now()));
    let state = await getPreferenceObject<OffloadState>(stateKey);
    assert.equal(state?.lastSignalResolutionAt, 0, 'a failed write must not consume the evidence');

    // Success: the same evidence, now writable, is folded and the stamp moves.
    await setPreferenceObject(stateKey, freshState());
    await runMemoryOffloadIfDue(user, [], Date.now() + 16 * 60_000);
    state = await getPreferenceObject<OffloadState>(stateKey);
    assert.equal(state?.lastSignalResolutionAt, resolvedAt, 'a landed write advances the stamp');

    __clearSignalLedgerForTests(user);
});

test('memoryOffload drains a backlog wider than its per-pass cap, oldest first', async (t) => {
    const user = 'waveA-backlog-user';
    restoreActiveUser(t);
    storage.setItem('last_active_user', user);
    const { appendSignalEvent, __clearSignalLedgerForTests } = await import('../src/services/signals/signalLedger');
    const { runMemoryOffloadIfDue, OFFLOAD_MAX_COINS } = await import('../src/services/learning/memoryOffload');
    const { initMemoryFiles } = await import('../src/services/learning/MemoryFilesService');
    const { getPreferenceObject, setPreferenceObject } = await import('../src/services/infrastructure/PreferencesService');
    const { currentSessionDateKey } = await import('../src/services/trade/sessionPlan');
    await initMemoryFiles(user);
    __clearSignalLedgerForTests(user);
    t.after(() => __clearSignalLedgerForTests(user));

    const coins = ['SOLUSDT', 'ETHUSDT', 'BTCUSDT', 'ARBUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT', 'LINKUSDT']
        .slice(0, OFFLOAD_MAX_COINS + 2);
    const base = Date.UTC(2026, 0, 12, 0);
    coins.forEach((coin, i) => {
        const emittedAt = base + i * 60_000;
        const resolvedAt = emittedAt + 30_000;
        appendSignalEvent({ v: 1, type: 'emit', at: emittedAt, id: `backlog-${i}`, signal: { id: `backlog-${i}`, coin, direction: 'long', emittedAt, thesis: 't' } as never }, user);
        appendSignalEvent({ v: 1, type: 'resolve', at: resolvedAt, id: `backlog-${i}`, resolution: { at: resolvedAt, status: 'won', outcomeR: 1 } as never }, user);
    });

    const stateKey = `memory_offload_v1_${user}`;
    type OffloadState = { lastPassAt: string; lastSignalResolutionAt: number; lastSessionKey: string };
    const freshState = (): OffloadState => ({
        lastPassAt: new Date(0).toISOString(),
        lastSignalResolutionAt: 0,
        lastSessionKey: currentSessionDateKey(Date.now()),
    });

    // Pass 1 sees more pending coins than it may refresh. Oldest-first means the
    // refreshed set is the head of the stamp walk, so the stamp MOVES.
    await setPreferenceObject(stateKey, freshState());
    await runMemoryOffloadIfDue(user, [], Date.now());
    const first = await getPreferenceObject<OffloadState>(stateKey);
    const oldestBatchEnd = base + (OFFLOAD_MAX_COINS - 1) * 60_000 + 30_000;
    assert.equal(first?.lastSignalResolutionAt, oldestBatchEnd, 'pass 1 advances past the oldest batch, never stuck at 0');

    // Pass 2 picks up the rest and finishes the queue.
    await runMemoryOffloadIfDue(user, [], Date.now() + 16 * 60_000);
    const second = await getPreferenceObject<OffloadState>(stateKey);
    assert.equal(second?.lastSignalResolutionAt, base + (coins.length - 1) * 60_000 + 30_000, 'pass 2 drains the remainder');
});

test('isArchivedCase rejects non-finite grades', async () => {
    const { isArchivedCase } = await import('../src/services/learning/caseBookArchiveCore');
    const valid = caseAt(0);
    assert.equal(isArchivedCase(valid), true);
    assert.equal(isArchivedCase({ ...valid, r: Number.NaN }), false);
    assert.equal(isArchivedCase({ ...valid, movePct: Infinity }), false);
    assert.equal(isArchivedCase({ ...valid, r: null, movePct: null }), true);
});

test('bounded note writer prunes only after a successful create', async (t) => {
    const user = 'waveA-notes-user';
    restoreActiveUser(t);
    storage.setItem('last_active_user', user);
    const mem = await import('../src/services/learning/MemoryFilesService');
    await mem.initMemoryFiles(user);
    const folder = 'waveA-notes';
    // Write past the cap: with prune-after-create the count settles at the cap
    // instead of growing, and the newest note is always kept.
    for (let i = 0; i < 50; i += 1) {
        await mem.writeModelNote({ folder, fileName: `note-${i}`, content: `note ${i}` }, user);
    }
    const folderId = mem.getMemoryFiles().folders.find(f => f.name.toLowerCase() === folder.toLowerCase())?.id;
    assert.ok(folderId);
    const notes = (): string[] => mem.getMemoryFiles().files
        .filter(f => f.folderId === folderId)
        .map(f => f.name)
        .sort();
    const atCap = notes();
    const cap = atCap.length;
    assert.ok(cap > 0 && cap < 50, `the folder is bounded (${cap})`);
    assert.ok(atCap.includes('note-49.md'), 'the newest note is kept');
    assert.ok(!atCap.includes('note-0.md'), 'the oldest overflow is gone');

    // A FAILED create loses nothing: the old order had already pruned.
    await withNotebookWriteFailure(user, async () => {
        await assert.rejects(
            () => mem.writeModelNote({ folder, fileName: 'note-failed', content: 'never lands' }, user),
        );
    });
    assert.deepEqual(notes(), atCap, 'a failed create prunes zero notes');

    // A SUCCEEDING create prunes the overflow after it lands.
    await mem.writeModelNote({ folder, fileName: 'note-after', content: 'lands' }, user);
    const after = notes();
    assert.equal(after.length, cap, 'still bounded');
    assert.ok(after.includes('note-after.md'), 'the new note is durable');
    assert.ok(!after.includes(atCap[0]), 'the oldest note was pruned');
});
