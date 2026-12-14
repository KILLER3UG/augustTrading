/**
 * turnBudgetClock.test.ts — what the desk turn's time budget is allowed to count.
 *
 * The trader saw "Why I stopped: turn timeout mid-scan — not a trading
 * decision. The scan finished; here's the read." on an ordinary scan. The
 * scan's lookups were quick (each call is capped by DESK_TOOL_TIMEOUT_MS); the
 * time went to the model THINKING at Max effort, ~50s a round. The turn budget
 * was one wall clock from the first request, so three normal rounds of thought
 * crossed the 80% wrap-up line and the seat was told to stop and "name what you
 * did not get to" — which it dutifully narrated as a timeout.
 *
 * Pins: the budget bounds the harness's own time (lookups, chart actions),
 * not the model's generation, which MAX_DESK_TOOL_ROUNDS and the per-request
 * stream timeout already bound. Slow lookups still spend it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';

installStorageShim();
installWindowShim();
installDocumentShim();

const desk = await import('../src/services/analysis/DeskToolsService');
type LoopParams = Parameters<typeof desk.runDeskToolLoop>[0];

const config: LoopParams['config'] = {
    id: 'mock',
    name: 'Mock',
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: '',
    selectedModel: 'mock-thinker',
    models: [],
    isEnabled: true,
    isBuiltIn: false,
    apiFormat: 'chat_completions',
};

const SCAN_TOOL = {
    type: 'function' as const,
    function: { name: 'fake_scan', description: 'a scan', parameters: { type: 'object' as const, properties: {} } },
};

/** A fake clock the loop reads through Date.now. */
function installClock(): { advance: (ms: number) => void; restore: () => void } {
    const realNow = Date.now;
    let now = realNow.call(Date);
    Date.now = () => now;
    return { advance: (ms) => { now += ms; }, restore: () => { Date.now = realNow; } };
}

/** Every text the loop sent the model, flattened — notices ride tool results. */
const allText = (msgs: unknown[]): string => JSON.stringify(msgs);

async function runScanTurn(opts: { thinkMs: number; lookupMs: number; toolRounds: number }) {
    const clock = installClock();
    const events: string[] = [];
    let lastSeen: unknown[] = [];
    let round = 0;
    try {
        const res = await desk.runDeskToolLoop({
            config,
            messages: [{ role: 'user', content: 'Scan for a ZEC short' }],
            nativeTools: true,
            allowedTools: undefined,
            extraToolDefs: [SCAN_TOOL],
            executeExtraTool: async (call) => {
                if (call.name !== 'fake_scan') return null;
                clock.advance(opts.lookupMs);
                return { toolCallId: call.id, name: call.name, ok: true, content: '{"rows":[{"symbol":"ZECUSDT"}]}' };
            },
            onToolEvent: (line) => events.push(line),
            sendTurn: async (_cfg, msgs) => {
                lastSeen = msgs;
                clock.advance(opts.thinkMs);
                const r = round++;
                if (r < opts.toolRounds) {
                    return {
                        text: '',
                        reasoning: 'thinking…',
                        toolCalls: [{ id: `c${r}`, name: 'fake_scan', arguments: { pass: r } }],
                        finishReason: 'tool_calls',
                        truncated: false,
                    };
                }
                return { text: 'ZEC short: the read.', reasoning: '', toolCalls: [], finishReason: 'stop', truncated: false };
            },
        });
        return { res, events, lastSeen: allText(lastSeen) };
    } finally {
        clock.restore();
    }
}

test('a Max-effort scan whose lookups were quick is never told it ran out of time', async () => {
    // Three rounds of ~55s thought, each with a 5s scan, then the answer: 180s
    // of wall clock, of which 15s was the harness's own lookup time.
    const { res, events, lastSeen } = await runScanTurn({ thinkMs: 55_000, lookupMs: 5_000, toolRounds: 3 });
    assert.equal(res.finalText, 'ZEC short: the read.', 'the seat answered in its own round');
    assert.equal(res.endedWithToolCalls, false, 'the loop did not end on the budget');
    assert.doesNotMatch(lastSeen, /TIME IS UP|near its \d+s ceiling/, 'no wrap-up notice for thinking time');
    assert.doesNotMatch(lastSeen, /budget before this lookup could run/, 'no lookup refused for thinking time');
    assert.equal(events.some(e => /time budget spent/.test(e)), false);
});

test('slow lookups still spend the budget and get the wrap-up notice', async () => {
    // The harness's own time is what the budget exists for: lookups that eat
    // most of DESK_TURN_BUDGET_MS still draw the notice, with no thinking time.
    const perLookup = Math.ceil((desk.DESK_TURN_BUDGET_MS * desk.DESK_TURN_WRAPUP_AT) / 3) + 1_000;
    const { lastSeen } = await runScanTurn({ thinkMs: 0, lookupMs: perLookup, toolRounds: 4 });
    assert.match(lastSeen, /near its \d+s ceiling|TIME IS UP/);
});
