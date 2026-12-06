/**
 * The four harness features borrowed from the coding-agent environment:
 * standing triggers, the end-of-turn next-step strip, background tasks that
 * report back, and the decision digest compaction leaves behind.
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

const core = await import('../src/services/trade/triggerCore');
const ts = await import('../src/services/trade/triggerService');
const bt = await import('../src/services/trade/backgroundTasks');
const ns = await import('../src/services/trade/nextStepsCore');
const cc = await import('../src/services/providers/contextCompact');
const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 1, 3); // 03:00 UTC, inside Asia

const withUser = (t: { after: (fn: () => void) => void }, user: string): void => {
    const prev = localStorage.getItem('last_active_user');
    localStorage.setItem('last_active_user', user);
    t.after(() => { if (prev === null) localStorage.removeItem('last_active_user'); else localStorage.setItem('last_active_user', prev); });
};

const trig = (condition: import('../src/services/trade/triggerCore').TriggerCondition) => ({
    id: 't1', condition, instruction: 'check it', createdAt: T0, expiresAt: T0 + 14 * 24 * H, fires: 0, state: {},
});

test('price_cross fires on the transition only — the first look just records, a level already beyond is not news', () => {
    let t = trig({ kind: 'price_cross', symbol: 'BTCUSDT', level: 100, side: 'below', confirm: 'touch' });
    let s = core.stepTrigger(t, { nowMs: T0, mark: 99 });
    assert.equal(s.fire, null, 'already below at arm time: no fire');
    t = { ...t, state: s.state };
    s = core.stepTrigger(t, { nowMs: T0 + 1000, mark: 101 });
    t = { ...t, state: s.state };
    assert.equal(s.fire, null);
    s = core.stepTrigger(t, { nowMs: T0 + 2000, mark: 99.5 });
    assert.ok(s.fire);
    // Within the cooldown a chop back through does not wake the desk again.
    const fired = { ...t, state: s.state, lastFiredAt: T0 + 2000, fires: 1 };
    const up = core.stepTrigger(fired, { nowMs: T0 + 3000, mark: 101 });
    const down = core.stepTrigger({ ...fired, state: up.state }, { nowMs: T0 + 4000, mark: 99 });
    assert.equal(down.fire, null);
});

test('price_cross accepts on TWO closed 5m bars by default: a wick or a single close is not a cross', () => {
    const bar = (i: number, close: number) => ({ time: T0 + i * 300_000, close });
    let t = trig({ kind: 'price_cross', symbol: 'BTCUSDT', level: 100, side: 'above' });
    const step = (i: number, close: number, mark?: number) => {
        const s = core.stepTrigger(t, { nowMs: T0 + (i + 1) * 300_000, mark, close5m: bar(i, close) });
        t = { ...t, state: s.state };
        return s.fire;
    };
    assert.equal(step(0, 99), null, 'first look records');
    assert.equal(step(1, 99, 102), null, 'a mark through the level is a wick');
    assert.equal(step(2, 100.5), null, 'one close beyond is not yet acceptance');
    assert.equal(step(3, 99.5), null, 'closed back below: the cross never confirmed');
    assert.equal(step(4, 100.4), null);
    assert.match(step(5, 100.9)?.detail ?? '', /closed above 100 twice in a row \(5m close 100.9\)/);
    // The 15s clock re-reading the same closed bar is no second look.
    assert.equal(core.stepTrigger(t, { nowMs: T0 + 6 * 300_000 + 15_000, close5m: bar(5, 100.9) }).fire, null);
});

test('price_cross confirm "close" accepts on one closed bar; the default and the vocabulary', () => {
    let t = trig({ kind: 'price_cross', symbol: 'BTCUSDT', level: 100, side: 'above', confirm: 'close' });
    let s = core.stepTrigger(t, { nowMs: T0, close5m: { time: T0 - 600_000, close: 99 } });
    t = { ...t, state: s.state };
    s = core.stepTrigger(t, { nowMs: T0 + 300_000, close5m: { time: T0 - 300_000, close: 100.5 } });
    assert.match(s.fire?.detail ?? '', /closed above 100 \(5m close 100.5\)/);
    const parsed = core.parseTriggerCondition({ kind: 'price_cross', symbol: 'btc', level: 1, side: 'above' });
    assert.ok(parsed.ok && parsed.condition.kind === 'price_cross' && parsed.condition.confirm === core.DEFAULT_CROSS_CONFIRM);
    assert.equal(core.DEFAULT_CROSS_CONFIRM, 'close2');
    const asked = core.parseTriggerCondition({ kind: 'price_cross', symbol: 'btc', level: 1, side: 'above', confirm: 'touch' });
    assert.ok(asked.ok && asked.condition.kind === 'price_cross' && asked.condition.confirm === 'touch');
    assert.match(core.describeTriggerCondition({ kind: 'price_cross', symbol: 'BTCUSDT', level: 1, side: 'above' }), /two 5m bars in a row/);
    assert.match(core.describeTriggerCondition({ kind: 'price_cross', symbol: 'BTCUSDT', level: 1, side: 'above', confirm: 'touch' }), /first touch/);
});

test('O-156: confirm "retest" wakes on break, retest and hold — not on the break, not on a failed break', () => {
    const bar = (i: number, close: number) => ({ time: T0 + i * 300_000, close });
    const run = (closes: number[]) => {
        let t = trig({ kind: 'price_cross', symbol: 'BTCUSDT', level: 100, side: 'above', confirm: 'retest' });
        return closes.map((close, i) => {
            const s = core.stepTrigger(t, { nowMs: T0 + (i + 1) * 300_000, close5m: bar(i, close) });
            t = { ...t, state: s.state };
            return s.fire;
        });
    };
    // 99 (record) → two closes above (break, armed) → 100.1 (within 0.2%: retest) → 100.5 (away: wake).
    const ok = run([99, 100.5, 100.6, 100.1, 100.5]);
    assert.deepEqual(ok.slice(0, 4), [null, null, null, null], 'the break alone does not wake');
    assert.match(ok[4]?.detail ?? '', /broke above 100, retested it and closed away again \(5m close 100.5\)/);
    // No retest: a clean break that runs never wakes this mode.
    assert.ok(run([99, 100.5, 100.6, 101, 101.5, 102]).every(f => f === null));
    // A failed break (two closes back below) drops the wait.
    assert.ok(run([99, 100.5, 100.6, 99.5, 99.4, 100.5]).every(f => f === null));
    // A retest that comes after the 4h window is not this break's retest.
    const late = [99, 100.5, 100.6, ...Array.from({ length: 49 }, () => 101), 100.1, 100.5];
    assert.ok(run(late).every(f => f === null));
    const parsed = core.parseTriggerCondition({ kind: 'price_cross', symbol: 'btc', level: 1, side: 'above', confirm: 'retest' });
    assert.ok(parsed.ok && parsed.condition.kind === 'price_cross' && parsed.condition.confirm === 'retest');
    assert.match(core.describeTriggerCondition({ kind: 'price_cross', symbol: 'BTCUSDT', level: 1, side: 'above', confirm: 'retest' }), /retests it/);
});

test('O-156 ruling: the default two-close wake says a retest is expected', () => {
    const bar = (i: number, close: number) => ({ time: T0 + i * 300_000, close });
    let t = trig({ kind: 'price_cross', symbol: 'BTCUSDT', level: 100, side: 'above' });
    let last = null as { detail: string } | null;
    [99, 100.5, 100.6].forEach((close, i) => {
        const s = core.stepTrigger(t, { nowMs: T0 + (i + 1) * 300_000, close5m: bar(i, close) });
        t = { ...t, state: s.state };
        last = s.fire;
    });
    assert.match(last?.detail ?? '', /a retest of the level is expected/);
});

test('funding, session open, and the session sweep', () => {
    const f = trig({ kind: 'funding', symbol: 'ETHUSDT', thresholdPct: 0.05 });
    const a = core.stepTrigger(f, { nowMs: T0, funding: 0.0001 });
    assert.equal(core.stepTrigger({ ...f, state: a.state }, { nowMs: T0 + 1, funding: -0.0006 }).fire?.detail.includes('-0.0600%'), true);

    const o = trig({ kind: 'session_open', session: 'London' });
    const b = core.stepTrigger(o, { nowMs: Date.UTC(2026, 11, 1, 6, 59) });
    assert.ok(core.stepTrigger({ ...o, state: b.state }, { nowMs: Date.UTC(2026, 11, 1, 7, 0) }).fire);

    // Asia range from a full 5m tape: 84 bars, low 95 at one bar.
    const win = core.lastCompletedSession('Asia', Date.UTC(2026, 11, 1, 9));
    assert.equal(win.start, Date.UTC(2026, 11, 1, 0));
    const bars = Array.from({ length: 84 }, (_, i) => ({ time: win.start + i * 300_000, high: 105, low: i === 40 ? 95 : 98 }));
    const range = core.sessionRangeFrom(bars, win);
    assert.deepEqual([range?.high, range?.low], [105, 95]);
    assert.equal(core.sessionRangeFrom(bars.slice(0, 30), win), null, 'a holed tape is not a range');
    const sw = trig({ kind: 'session_sweep', symbol: 'SOLUSDT', session: 'Asia', side: 'low' });
    const c1 = core.stepTrigger(sw, { nowMs: Date.UTC(2026, 11, 1, 8), mark: 97, range });
    const c2 = core.stepTrigger({ ...sw, state: c1.state }, { nowMs: Date.UTC(2026, 11, 1, 8, 5), mark: 94.8, range });
    assert.match(c2.fire?.detail ?? '', /swept the Asia low \(95\)/);
    assert.match(c2.fire?.detail ?? '', /no reversal edge on the replay/, 'the sweep wake says what a sweep is not (benchmarks.md, sweep check)');
    const c3 = core.stepTrigger({ ...sw, state: c2.state }, { nowMs: Date.UTC(2026, 11, 1, 8, 10), mark: 94, range });
    assert.equal(c3.fire, null, 'once per session instance');
});

test('create args are validated; a bad kind says what it needs', () => {
    assert.equal(core.parseTriggerCondition({ kind: 'price_cross', symbol: 'btc', level: 1, side: 'above' }).ok, true);
    const bad = core.parseTriggerCondition({ kind: 'before_commit', require_tool: 'paper_order' });
    assert.equal(bad.ok, false);
    assert.equal(core.normaliseTriggerSymbol('eth-usdt-swap'), 'ETHUSDT');
});

test('the service persists triggers, wakes the thread that set them, and the desk holds commits for before_commit', async (t) => {
    ts.__resetTriggersForTests();
    withUser(t, 'trigger-user');
    const made = ts.createTrigger({ condition: { kind: 'price_cross', symbol: 'BTCUSDT', level: 100, side: 'above' }, instruction: 'check the reclaim', sid: 's-1' }, T0);
    assert.ok(made.ok);
    assert.equal(ts.createTrigger({ condition: { kind: 'price_cross', symbol: 'BTCUSDT', level: 100, side: 'above' }, instruction: 'again' }, T0).ok, false, 'one rule per condition');

    const woke: { text: string; sid?: string }[] = [];
    const io = {
        mark: async () => null,
        close5m: async () => closes.shift() ?? null,
        funding: async () => null, range: async () => null, resolutions: async () => [],
        wake: (text: string, sid?: string) => { woke.push({ text, sid }); },
    };
    // The default price_cross accepts on two closed 5m bars beyond the level.
    const closes = [{ time: T0 - 600_000, close: 99 }, { time: T0 - 300_000, close: 101 }, { time: T0, close: 101.2 }];
    assert.equal(await ts.tickTriggers(T0 + 1000, io), 0);
    assert.equal(await ts.tickTriggers(T0 + 16_000, io), 0, 'one close beyond is not acceptance');
    assert.equal(await ts.tickTriggers(T0 + 31_000, io), 1);
    assert.equal(woke[0].sid, 's-1');
    assert.match(woke[0].text, /standing trigger fired, not the user/);
    assert.match(woke[0].text, /check the reclaim/);
    assert.match(ts.describeTriggersForModel(T0 + 20_000), /fired 1×/);

    // Reload from storage: the state (side) survives, so no false fire.
    ts.__resetTriggersForTests();
    assert.equal(ts.listTriggers(T0 + 30_000).length, 1);

    const { beforeCommitHoldFor } = await import('../src/services/analysis/DeskToolsService');
    ts.createTrigger({ condition: { kind: 'before_commit', requireTool: 'trade_math' }, instruction: 'always size it' }, T0);
    const call = { id: 'c1', name: 'emit_signal', arguments: {} };
    const held = await beforeCommitHoldFor(call, new Set(['get_chart_view']));
    assert.match(held?.content ?? '', /HELD — emit_signal was NOT executed.*trade_math/);
    assert.equal(await beforeCommitHoldFor(call, new Set(['trade_math'])), null);
    ts.__resetTriggersForTests();
});

test('a background task checks on the budget, reports back when done, and a cancel wins', async () => {
    bt.__disableTaskClockForTests();
    const user = 'task-user';
    const started = bt.startTask({ title: 'SOL into NY', instruction: 'tell me if SOL reclaims 180 before NY', symbol: 'sol', sid: 's-9', everyMin: 10, hours: 2 }, user, T0);
    assert.ok(started.ok);
    if (!started.ok) return;
    assert.equal(started.task.symbol, 'SOLUSDT');
    const woke: string[] = [];
    let refuse: string | null = 'paused';
    const replies = ['{"done":false,"note":"still under 180 at 176"}', '{"done":true,"report":"SOL reclaimed 180 (181.2) at 14:05","note":"above"}'];
    const deps = {
        refusal: async () => refuse,
        complete: async () => replies.shift() ?? '{}',
        snapshot: async () => 'mark: 176',
        wake: (text: string) => { woke.push(text); },
    };
    // Paused: retried later, never skipped silently and never a model call.
    let r = await bt.runDueTasks(user, T0 + 2 * 60_000, deps);
    assert.equal(r.checked, 0);
    assert.equal(bt.readTasks(user)[0].nextAt, T0 + 2 * 60_000 + bt.TASK_REFUSED_RETRY_MS);
    refuse = null;
    r = await bt.runDueTasks(user, T0 + 8 * 60_000, deps);
    assert.equal(r.checked, 1);
    assert.equal(bt.readTasks(user)[0].checks[0].note, 'still under 180 at 176');
    r = await bt.runDueTasks(user, T0 + 19 * 60_000, deps);
    assert.equal(r.ended[0]?.status, 'done');
    assert.match(woke[0], /background task finished.*reclaimed 180/s);
    assert.equal(bt.describeTasksForModel(user, T0 + 20 * 60_000), '');

    // A second task, cancelled: the deadline pass neither writes nor wakes it.
    const s2 = bt.startTask({ title: 'x', instruction: 'watch BTC for a funding flip', symbol: 'BTC' }, user, T0);
    assert.ok(s2.ok && bt.cancelTask(s2.task.id, user));
    r = await bt.runDueTasks(user, T0 + 10 * H, deps);
    assert.equal(r.ended.length, 0);
});

test('next-step args: one question, 1-3 buttons, watch buttons need a level', () => {
    const ok = ns.parseNextStepsArgs({ question: 'Arm the reclaim alert?', options: [
        { label: 'Alert at 2410', kind: 'watch', price: 2410 },
        { label: 'Skip it', kind: 'reply', text: 'Skip this one.' },
        { label: 'a', kind: 'reply' }, { label: 'b', kind: 'reply' },
    ] }, 'ETHUSDT');
    assert.ok(ok.ok);
    if (!ok.ok) return;
    assert.equal(ok.steps.options.length, 3);
    assert.equal(ok.steps.options[0].symbol, 'ETHUSDT');
    const round = ns.nextStepsFromPayloadText(ns.nextStepsContent(ok.steps));
    assert.deepEqual(round, ok.steps);
    assert.equal(ns.parseNextStepsArgs({ question: 'Arm?', options: [{ label: 'x', kind: 'watch' }] }).ok, false);
    assert.equal(ns.nextStepsFromPayloadText('plain tool text'), null);
});

test('compaction keeps what dropped turns decided: the trader asks, the commits, the answers', () => {
    const big = 'x'.repeat(6000);
    const messages = [
        { role: 'system' as const, content: 'mandate' },
        { role: 'user' as const, content: 'Is ETH a long at 2400?' },
        { role: 'assistant' as const, content: '', tool_calls: [{ id: 'a', type: 'function' as const, function: { name: 'present_trade', arguments: '{"direction":"Long","entry":2400,"stopLoss":2360,"takeProfits":[2480]}' } }] },
        { role: 'tool' as const, tool_call_id: 'a', name: 'present_trade', content: big },
        { role: 'assistant' as const, content: 'Long ETH from 2400 with a 2360 stop. Targets follow.' },
        { role: 'user' as const, content: 'ok and SOL?' },
        { role: 'assistant' as const, content: big },
        { role: 'user' as const, content: 'now BTC' },
        { role: 'assistant' as const, content: 'Reading BTC.' },
    ];
    const lines = cc.digestLinesFor(messages.slice(1, 5) as never);
    assert.deepEqual(lines.map(l => l.split(' ')[0]), ['Trader:', 'You', 'You']);
    const res = cc.compactMessages({ messages: messages as never, ceilingTokens: 900, keepAtLeast: 2 });
    const firstUser = res.messages.find(m => m.role === 'user');
    const text = typeof firstUser?.content === 'string' ? firstUser.content : '';
    assert.match(text, /EARLIER IN THIS CONVERSATION/);
    assert.match(text, /present_trade direction=Long entry=2400 stopLoss=2360 takeProfits=2480/);
    assert.match(text, /Trader: "Is ETH a long at 2400\?"/);
    assert.ok(res.afterTokens <= 900 || res.stillOver > 0);
});

test('the digest spends its lines on decisions first and keeps them in order', () => {
    const lines = [
        ...Array.from({ length: 12 }, (_, i) => [`Trader: "q${i}"`, `You called emit_signal entry=${i}`, `You answered: "a${i}"`]).flat(),
    ];
    const kept = cc.selectDigestLines(lines, 16);
    assert.equal(kept.length, 16);
    assert.equal(kept.filter(l => l.startsWith('You called')).length, 12, 'every decision fits before any quote');
    assert.deepEqual(kept.filter(l => l.startsWith('You called')).map(l => l.split('=')[1]), Array.from({ length: 12 }, (_, i) => String(i)));
    // The four spare lines go to the NEWEST quotes/answers, in conversation order.
    assert.deepEqual(kept.filter(l => !l.startsWith('You called')), ['Trader: "q10"', 'You answered: "a10"', 'Trader: "q11"', 'You answered: "a11"']);
    // More decisions than the cap: the newest win.
    const many = Array.from({ length: 20 }, (_, i) => `You called watch_price price=${i}`);
    assert.equal(cc.selectDigestLines(many, 16)[0], 'You called watch_price price=4');
    assert.equal(cc.compactCallArgs('{"symbol":"BTCUSDT","price":61234.0571,"note":"","meta":{"a":1}}'), 'symbol=BTCUSDT price=61234.0571 meta=…');
});
