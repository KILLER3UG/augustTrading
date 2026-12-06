/**
 * The prompt's STRUCTURE, held in code:
 *  1. every tool a static prompt names exists and is not a retired alias —
 *     the per-turn context used to send `skill_write` (a retired alias that
 *     cannot load) and three older writers on every message;
 *  2. every tag the TRUST ORDER names is one a producer really emits — a
 *     precedence rule over a tag nothing emits is a rule the model cannot apply;
 *  3. the static tool guide lives in the cached system prompt, not in each turn;
 *  4. the app's own mark (O-61) and the one confidence ladder (O-15) reach the
 *     prompt the desk actually receives.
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
if (!g.window) {
    g.window = {
        setTimeout, clearTimeout, setInterval, clearInterval,
        addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true,
    };
}

const kernel = await import('../src/constants/prompts/tradingKernel');
const ctx = await import('../src/services/trade/tradeChatContext');
const desk = await import('../src/services/analysis/DeskToolsService');
const shared = await import('../src/services/analysis/deskToolShared');
const tape = await import('../src/services/trade/scopedRules');
const recall = await import('../src/services/learning/memoryRecallCore');
const untrusted = await import('../src/utils/untrusted');
const marks = await import('../src/utils/harnessMarks');
const ladder = await import('../src/utils/confidenceLadder');

const PROFILES = ['reasoning', 'standard', 'compact_local'] as const;
const KNOWN = new Set([
    ...desk.DESK_TOOL_DEFINITIONS.map(d => d.function.name),
    ...shared.CHART_ACTION_TOOL_DEFS.map(d => d.function.name),
    desk.LOAD_TOOLS_DEFINITION.function.name,
]);
const RETIRED = new Set([...desk.SILENT_LEGACY_TOOL_ALIASES, 'write_memory_note', 'amend_memory', 'forge_tool']);

/** Backticked snake_case names, plus the bare single-word memory tool. */
const toolNamesIn = (text: string): string[] =>
    [...text.matchAll(/`([a-z]+(?:_[a-z]+)+|memory)`/g)].map(m => m[1]);

const staticPrompts = (): Array<[string, string]> => PROFILES.flatMap(p => [
    [`desk/${p}`, kernel.buildTradeChatSystemPrompt(p)] as [string, string],
    [`chat/${p}`, kernel.buildChatSurfaceSystemPrompt(p)] as [string, string],
]);

const sampleTurn = (): string => ctx.buildTradeChatContext({
    symbol: 'BTCUSDT', interval: '1h', packetMarkdown: 'PACKET', fetchedAtMs: Date.now(),
    liveMarkPrice: 98_500, formingCandle: { time: 1, open: 1, high: 2, low: 0.5, close: 1.5 },
});

test('every tool a prompt names exists, and none is a retired writer', () => {
    for (const [where, text] of [...staticPrompts(), ['turn', sampleTurn()] as [string, string]]) {
        for (const name of toolNamesIn(text)) {
            assert.ok(KNOWN.has(name), `${where} names \`${name}\`, which is not a tool`);
            assert.ok(!RETIRED.has(name), `${where} directs the model to retired \`${name}\``);
        }
        assert.doesNotMatch(text, /\bskill_write\b/, `${where} still names skill_write`);
    }
});

test('every tag in the trust order is one a producer emits', () => {
    const order = kernel.buildKernelForProfile('standard');
    const emitted: Record<string, string> = {
        '<risk_constitution>': kernel.formatRiskConstitutionBlock('Max 1% risk.'),
        '<live_tape>': tape.formatLiveTapeHeader({ symbol: 'BTCUSDT', markPrice: 98_500 } as Parameters<typeof tape.formatLiveTapeHeader>[0]),
        '<recalled_memory>': recall.selectPreTurnMemories({
            symbol: 'BTCUSDT', session: 'London', regime: 'trend',
            memoryMd: '## 2026-11-01\nBTCUSDT London trend: fade the first push.',
            profileEntries: [], maxItems: 3,
        } as Parameters<typeof recall.selectPreTurnMemories>[0]).promptTailBlock,
        '[LIVE CHART CONTEXT': sampleTurn(),
        '[PRICE STAMP': sampleTurn(),
        '[LIVE CANDLE': sampleTurn(),
        'AUGUST-UNTRUSTED': untrusted.fenceUntrusted('page', 'some web text'),
    };
    for (const [tag, produced] of Object.entries(emitted)) {
        assert.ok(order.includes(tag.replace(/^\[/, '[')), `the trust order does not name ${tag}`);
        assert.ok(produced.includes(tag), `nothing emits ${tag} — the trust order would name a ghost`);
    }
    assert.doesNotMatch(order, /<external_news>/, 'no tag that nothing emits');
});

test('the static tool guide rides the cached system prompt, not every turn', () => {
    const turn = sampleTurn();
    assert.doesNotMatch(turn, /CALL THE DESK TOOLS|You can also GROW/);
    assert.match(kernel.buildTradeChatSystemPrompt('standard'), /DESK TOOLS:/);
    assert.match(kernel.buildTradeChatSystemPrompt('standard'), /`load_tools`/);
});

test('the app mark and the one confidence ladder reach every profile', () => {
    for (const p of PROFILES) {
        const k = kernel.buildKernelForProfile(p);
        assert.ok(k.includes(marks.HARNESS_TURN_MARK), `${p}: the harness mark is unexplained (O-61)`);
        assert.ok(k.includes(`High ≥${ladder.CONFIDENCE_LADDER.high}%`), `${p}: no ladder (O-15)`);
        assert.ok(k.includes(`Low ${ladder.CONFIDENCE_LADDER.low}–${ladder.CONFIDENCE_LADDER.medium - 1}%`));
    }
});

test('the memory blocks, paper prompt and tool mandate name only live tools', async () => {
    const curated = await import('../src/services/learning/curatedMemory');
    const block = curated.buildCuratedMemoryPromptBlock({
        userMd: '', memoryMd: '', userChars: 0, memoryChars: 0, userMax: 1000, memoryMax: 2000,
        userPct: 0, memoryPct: 0, capturedAt: new Date(0).toISOString(),
    });
    const texts: Array<[string, string]> = [
        ['curated memory', block],
        ['paper prompt', shared.PAPER_TRADING_PROMPT],
        ['tool mandate', shared.deskToolsMandateFor()],
    ];
    // Bare names too: these blocks write tools without backticks.
    const TOOLISH = /\b(?:memory|skill|session|get|trade|paper|draw|watch|present|decline|load)_[a-z_]+\b/g;
    for (const [where, text] of texts) {
        for (const name of new Set([...text.matchAll(TOOLISH)].map(m => m[0]))) {
            assert.ok(KNOWN.has(name), `${where} names ${name}, which is not a tool`);
            assert.ok(!RETIRED.has(name), `${where} directs the model to retired ${name}`);
        }
    }
});
