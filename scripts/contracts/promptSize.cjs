'use strict';
/** How much fits in a prompt, and what is shortened when it does not. */

const { ok, loadModule } = require('./kit.cjs');

// How full the notebook may get before it refuses to grow.
const checkNotebookPressure = () => {
    const mb = loadModule('src/utils/memoryBudget.ts');
    const MB = 1024 * 1024;
    ok('budget: below soft is ok', mb.pressureForBytes(0) === 'ok' && mb.pressureForBytes(MB - 1) === 'ok');
    ok('budget: soft tier at 1MB', mb.pressureForBytes(MB) === 'soft');
    ok('budget: trigger tier at 1.5MB', mb.pressureForBytes(Math.round(1.5 * MB)) === 'trigger');
    ok('budget: hard tier at 2MB', mb.pressureForBytes(2 * MB) === 'hard');
    ok('budget: NaN reads as ok, never throws', mb.pressureForBytes(Number.NaN) === 'ok');
    ok('budget: bytesOf(null) is 0', mb.bytesOf(null) === 0 && mb.bytesOf(undefined) === 0);
    ok('budget: never-requested cleanup is due', mb.cleanupIsDue(null, Date.now()) === true);
    ok('budget: recent cleanup is not due',
        mb.cleanupIsDue(Date.now() - 1000, Date.now()) === false);
};

// Shortening a long chat: a tool call and its result stay together or go together.
const checkCompaction = () => {
    const cc = ['compactMessages', 'shorten', 'skillCarryOver']
        .reduce((all, file) => ({ ...all, ...loadModule(`src/services/providers/shortenChat/${file}.ts`) }), {});
    const big = (label) => `${label} ${'x'.repeat(4000)}`;
    // Of 14 messages the newest 6 are never shortened, so there must be older ones to shorten.
    const round = (n) => ([
        { role: 'user', content: `q${n}` },
        { role: 'assistant', content: null, tool_calls: [{ id: `c${n}`, type: 'function', function: { name: 'get_order_book', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: `c${n}`, content: big('tool result') },
        { role: 'assistant', content: `a${n}` },
    ]);
    const msgs = [
        ...round(1), ...round(2),
        { role: 'user', content: 'q3' }, { role: 'assistant', content: 'a3' },
        { role: 'user', content: 'q4' }, { role: 'assistant', content: 'a4' },
        { role: 'user', content: 'recent question' },
        { role: 'assistant', content: 'recent answer' },
    ];
    // The ceiling is tiny, to force it. Token counts are estimates, so only the shape is checked.
    const out = cc.compactMessages({ messages: msgs, ceilingTokens: 150 });
    const dangling = out.messages.filter(m => (m.tool_calls?.length ?? 0) > 0
        && !out.messages.some(r => r.role === 'tool' && r.tool_call_id === m.tool_calls[0].id));
    ok('compact: no tool_calls survives without its tool reply (the 400 class)', dangling.length === 0,
        `${dangling.length} dangling`);
    const tailUser = out.messages.findIndex(m => m.role === 'user' && m.content === 'recent question');
    const tailAnswer = out.messages.findIndex(m => m.role === 'assistant' && m.content === 'recent answer');
    ok('compact: the protected tail survives verbatim', tailUser >= 0 && tailAnswer > tailUser);
    ok('compact: something was actually done', out.changed === true && out.actions.length > 0,
        `changed=${out.changed} actions=${out.actions.length}`);
    ok('compact: the trader gets a notice', typeof out.notice === 'string' && out.notice.length > 0);
    ok('compact: the shrunk request now fits',
        out.afterTokens <= 150 + 60 && out.stillOver === 0,
        `after=${out.afterTokens} stillOver=${out.stillOver}`);

    // A chat that fits stays as it is, except that long, old tool results are cut every round. Only `role: 'tool'`
    // messages before the newest 6 change.
    const same = cc.compactMessages({ messages: msgs, ceilingTokens: 1_000_000 });
    const microStubs = same.actions.filter(a => a.kind === 'tool-payload');
    ok('compact: a fitting transcript keeps its shape (order, roles, count)',
        same.messages.length === msgs.length
        && same.messages.every((m, i) => m.role === msgs[i].role)
        && same.messages.every((m, i) => (m.tool_call_id ?? null) === (msgs[i].tool_call_id ?? null)));
    const jstr = (m) => JSON.stringify({ role: m.role, content: m.content, tool_call_id: m.tool_call_id ?? null, tool_calls: m.tool_calls ?? null });
    ok('compact: microcompaction stubs ONLY the stale bulky tool outputs',
        same.changed === (microStubs.length > 0)
        && same.messages.every((m, i) => {
            const orig = msgs[i];
            if (m.role !== 'tool') return jstr(m) === jstr(orig);
            return String(orig.content).length <= cc.LONG_RESULT_CHARS ? jstr(m) === jstr(orig) : true;
        }),
        `stubs=${microStubs.length}`);

    // Shortening can drop a skill the model has read. The loop keeps a list of what was read, so the text can be put
    // back. A cut-off stub is not the text.
    const body = `PROCEDURE ${'step '.repeat(600)}`;
    const bodies = new Map([['reclaim-setup', body]]);
    const present = [{ role: 'tool', tool_call_id: 'c9', content: body }];
    ok('skill carry-over: a body still on the wire is not claimed lost',
        cc.skillsLostToCompaction(present, bodies).length === 0,
        JSON.stringify(cc.skillsLostToCompaction(present, bodies)));
    const shortened = [{ role: 'tool', tool_call_id: 'c9', content: body.slice(0, 400) }];
    const lost = cc.skillsLostToCompaction(shortened, bodies);
    ok('skill carry-over: a shortened body is named',
        JSON.stringify(lost) === JSON.stringify(['reclaim-setup']), JSON.stringify(lost));
    ok('skill carry-over: no map entry, no claim',
        cc.skillsLostToCompaction(shortened, new Map()).length === 0);
    const carryNotice = cc.skillCarryOverNotice(lost);
    ok('skill carry-over: the notice is harness-authored and names the skill and its remedy',
        carryNotice.startsWith('HARNESS NOTE') && carryNotice.includes('reclaim-setup') && carryNotice.includes('skill_view'),
        carryNotice.slice(0, 90));

    // What is put back may not push the request over its size or cost limit again.
    const restore = cc.carryOverSkillBodies([{ role: 'user', content: 'q' }], bodies, {
        windowTokens: 200_000, ceilingTokens: 150_000, afterTokens: 10_000,
    });
    ok('skill carry-over: a fitting body is restored under a harness preamble',
        restore.carried.length === 1
        && restore.messages.at(-1).content.startsWith('HARNESS NOTE')
        && restore.messages.at(-1).content.includes(body)
        && restore.messages.at(-1).content.includes('### skill: reclaim-setup'));

    const huge = `PROCEDURE ${'step '.repeat(20_000)}`;
    const clippedCarry = cc.carryOverSkillBodies([{ role: 'user', content: 'q' }],
        new Map([['big-skill', huge]]),
        { windowTokens: 200_000, ceilingTokens: 150_000, afterTokens: 0 });
    ok('skill carry-over: an oversized body is truncated and marked',
        clippedCarry.truncated.includes('big-skill')
        && clippedCarry.messages.at(-1).content.includes('…[truncated skill big-skill:'),
        JSON.stringify(clippedCarry.truncated));

    const noRoom = cc.carryOverSkillBodies([{ role: 'user', content: 'q' }], bodies,
        { windowTokens: 10_000, ceilingTokens: 10_000, afterTokens: 9_700 });
    ok('skill carry-over: no headroom falls back to the notice, not an over-budget request',
        noRoom.carried.length === 0 && noRoom.skipped.includes('reclaim-setup')
        && noRoom.messages.at(-1).content.includes('skill_view'));

    const two = cc.carryOverSkillBodies([{ role: 'user', content: 'q' }], new Map([
        ['first', 'A'.repeat(2_400)],
        ['second', 'B'.repeat(2_400)],
    ]), { windowTokens: 10_000, ceilingTokens: 10_000, afterTokens: 9_000 });
    ok('skill carry-over: the budget stops at the second skill and names it',
        two.carried.length === 1 && two.skipped.includes('second')
        && two.messages.at(-1).content.includes('Not restored for budget'),
        `carried=${JSON.stringify(two.carried)} skipped=${JSON.stringify(two.skipped)}`);

    const presentCarry = cc.carryOverSkillBodies(present, bodies,
        { windowTokens: 200_000, ceilingTokens: 150_000, afterTokens: 0 });
    ok('skill carry-over: nothing is added when the body is still on the wire',
        presentCarry.messages.length === 1 && presentCarry.carried.length === 0);
};

// The summary of a shortened chat must be safe to put in a prompt.
const checkDigestSafety = () => {
    const cj = loadModule('src/services/trade/contextCompactionJob.ts');
    const msg = (role, content) => ({ role, content });
    ok('compaction: the trigger is 90% of the window, not the ceiling',
        cj.COMPACTION_TRIGGER_RATIO === 0.9
        && cj.shouldCompact({ tokens: 899_000, windowTokens: 1_000_000, ratio: 0.899 }) === false
        && cj.shouldCompact({ tokens: 900_000, windowTokens: 1_000_000, ratio: 0.9 }) === true);
    ok('compaction: usage is a ratio of the real window, clamped to 1',
        Math.abs(cj.compactionUsage([msg('user', 'x'.repeat(400))], 50).ratio - 1) <= 1e-9
        && cj.compactionUsage([msg('user', 'x'.repeat(400))], 10_000).ratio < 0.5,
        String(cj.compactionUsage([msg('user', 'x'.repeat(400))], 10_000).ratio));

    const many = [msg('system', 'SYSTEM INSTRUCTIONS')];
    for (let i = 0; i < 20; i += 1) many.push(msg(i % 2 ? 'assistant' : 'user', `turn ${i} about BTCUSDT`));
    const split = cj.summarizableSlice(many, 8);
    ok('compaction: the recent tail is untouched and the system block is never summarized',
        split.recent.length === 8 && split.older.length === 12
        && split.older.every(m => m.role !== 'system'),
        `older=${split.older.length} recent=${split.recent.length}`);

    ok('compaction: an empty or refusal answer is discarded, not stored',
        cj.sanitizeSummary('', many) === null
        && cj.sanitizeSummary('I cannot summarize that.', many) === null);
    ok('compaction: a digest that loses the symbols the session was about is discarded',
        cj.sanitizeSummary('## Symbols\n(none)\n## Decisions\n(none)\n## Open tasks\n(none)\n## Other context\n' + 'filler '.repeat(20), many) === null);
    const good = '## Symbols\n- BTCUSDT: watching the 74k reclaim\n## Decisions\n- no entry until a BOS\n## Open tasks\n- wait for London\n## Other context\n' + 'detail '.repeat(20);
    ok('compaction: a digest that keeps the symbols survives',
        typeof cj.sanitizeSummary(good, many) === 'string');
    ok('compaction: the prompt demands the four headings the owner asked for',
        ['## Symbols', '## Decisions', '## Open tasks', '## Other context']
            .every(h => cj.buildCompactionPrompt(split.older).includes(h)));
    ok('compaction: a summary missing ANY of the four headings is discarded, not stored',
        cj.sanitizeSummary('## Symbols\n- BTCUSDT\n## Decisions\n(none)\n## Open tasks\n(none)\n' + 'filler '.repeat(20), many) === null
        && cj.sanitizeSummary('## Symbols\n- BTCUSDT\n## Decisions\n(none)\n## Other context\n(none)\n' + 'filler '.repeat(20), many) === null);
    ok('compaction: the 128k model compacts at 90% of 128k, not 90% of the 1M default',
        cj.shouldCompact(cj.compactionUsage(many, 128_000)) === false
        && cj.shouldCompact({ tokens: 115_200, windowTokens: 128_000, ratio: 0.9 }) === true
        && cj.shouldCompact({ tokens: 115_199, windowTokens: 128_000, ratio: 115_199 / 128_000 }) === false
        && cj.shouldCompact({ tokens: 899_000, windowTokens: 1_000_000, ratio: 0.899 }) === false);
};

// The lists of memories and skills in the prompt share one budget. It has no limit from a window of 131k tokens, the
// smallest one August is made for.
const checkIndexBudget = () => {
    const pb = loadModule('src/utils/promptIndexBudget.ts');
    const big = pb.indexBudgetFor(1_000_000);
    const floor = pb.indexBudgetFor(131_000);
    const small = pb.indexBudgetFor(8_000);
    const smallish = pb.indexBudgetFor(32_000);
    ok('budget: at the 1M default every index is unbounded',
        big.skills === pb.UNBOUNDED_INDEX_LINES && big.memory === pb.UNBOUNDED_INDEX_LINES
        && big.topics === pb.UNBOUNDED_INDEX_LINES && big.goals === pb.UNBOUNDED_INDEX_LINES,
        JSON.stringify(big));
    ok('budget: the 131k floor is already unbounded (the floor is where caps stop, not start)',
        floor.memory === pb.UNBOUNDED_INDEX_LINES && floor.skills === pb.UNBOUNDED_INDEX_LINES);
    ok('budget: below the floor the caps scale instead of collapsing to four lines',
        small.memory < smallish.memory && small.memory >= 8 && smallish.memory >= 20,
        `${small.memory} → ${smallish.memory}`);
    ok('budget: no tier anywhere returns fewer than 8 lines',
        [1, 100, 1_000, 8_000, 32_000, 131_000, 1_000_000].every(w => pb.indexBudgetFor(w).memory >= 8));
    ok('budget: monotonic — a bigger window never gets a smaller index',
        [1, 100, 1_000, 8_000, 32_000, 131_000, 1_000_000, 2_000_000]
            .every((w, i, arr) => i === 0 || pb.indexBudgetFor(arr[i - 1]).memory <= pb.indexBudgetFor(w).memory));
    ok('budget: junk input falls back to the big defaults',
        JSON.stringify(pb.indexBudgetFor(Number.NaN)) === JSON.stringify(big));
};

// A model that does not state its window gets 1M tokens. The user's own number wins, and so does a limit that the
// provider stated in a refusal. A window that is only listed in a catalog does not count: catalogs are often wrong and
// would cut live chats short.
const checkDefaultWindow = () => {
    const cw = loadModule('src/utils/contextWindow.ts');
    const unstated = cw.resolveContextWindow({ id: 'p', name: 'P', selectedModel: 'any-model' });
    ok('context window: an unstated model defaults to 1M',
        cw.DEFAULT_CONTEXT_WINDOW_TOKENS === 1_000_000
        && unstated.tokens === 1_000_000 && unstated.source === 'default',
        JSON.stringify(unstated));
    const ernie = cw.resolveContextWindow({
        id: 'kilocode', name: 'Kilocode', selectedModel: 'ernie-5.5-flash-preview-free',
        modelContextWindows: { 'ernie-5.5-flash-preview-free': 16_384 },
    });
    ok('context window: a catalog-published window never shrinks the 1M default (Kilocode · Ernie thrash fix)',
        ernie.tokens === 1_000_000 && ernie.source === 'default',
        JSON.stringify(ernie));
    cw.recordMeasuredContextWindow('kilocode', 'ernie-5.5-flash-preview-free', 131_072);
    const enforced = cw.resolveContextWindow({
        id: 'kilocode', name: 'Kilocode', selectedModel: 'ernie-5.5-flash-preview-free',
        modelContextWindows: { 'ernie-5.5-flash-preview-free': 16_384 },
    });
    ok('context window: a provider-ENFORCED limit (stated in a rejection) wins over the default',
        enforced.tokens === 131_072 && enforced.source === 'measured',
        JSON.stringify(enforced));
    const override = cw.resolveContextWindow({
        id: 'kilocode', name: 'Kilocode', selectedModel: 'ernie-5.5-flash-preview-free',
        contextWindowTokens: 262_144,
    });
    ok('context window: the user override beats every other source',
        override.tokens === 262_144 && override.source === 'user',
        JSON.stringify(override));
    ok('context window: the compaction ceiling is 90% of the window (900k on 1M) — never ~12k–14k',
        cw.COMPACTION_TRIGGER_RATIO === 0.9
        && cw.promptTokenCeiling(1_000_000, 8_192) === 900_000
        && cw.promptTokenCeiling(1_000_000, 4_096) === 900_000
        && cw.promptTokenCeiling(1_000_000, 0) === 900_000,
        `1M/8192 → ${cw.promptTokenCeiling(1_000_000, 8_192)}`);
    const pb = loadModule('src/utils/promptIndexBudget.ts');
    ok('context window: the index budget treats an unstated model as 1M',
        JSON.stringify(pb.indexBudgetFor(Number.NaN)) === JSON.stringify(pb.indexBudgetFor(cw.DEFAULT_CONTEXT_WINDOW_TOKENS)));
};

module.exports = [checkNotebookPressure, checkCompaction, checkDigestSafety, checkIndexBudget, checkDefaultWindow];
