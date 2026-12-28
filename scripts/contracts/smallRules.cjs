'use strict';
/** Short rules: risk and reward, retries, marks, names and times. */

const fs = require('fs');
const path = require('path');
const { ok, fmt, ROOT, loadModule } = require('./kit.cjs');

// The planned reward for the risk taken, which the trader is graded on.
const checkRiskReward = () => {
    const rr = loadModule('src/utils/riskReward.ts');
    // Long: entry 100, stop 95, targets 110/120 → nearest 110 → 10/5 = 2.
    ok('rr: plain long 2.0',
        rr.plannedRiskReward({ entry: 100, stopLoss: 95, takeProfits: [110, 120] }) === 2);
    ok('rr: nearest target wins',
        rr.plannedRiskReward({ entry: 100, stopLoss: 95, takeProfits: [120, 108] }) === fmt(8 / 5));
    ok('rr: no usable target is 0, never NaN',
        rr.plannedRiskReward({ entry: 100, stopLoss: 95, takeProfits: [null, undefined] }) === 0);
    ok('rr: entry==stop is 0',
        rr.plannedRiskReward({ entry: 100, stopLoss: 100, takeProfits: [110] }) === 0);
    ok('rr: junk levels never NaN',
        Number.isFinite(rr.plannedRiskReward({ entry: 'abc', stopLoss: {}, takeProfits: [110] })));
    const inv = rr.plannedRiskRewardSigned({ entry: 100, stopLoss: 105, takeProfits: [110], direction: 'Long' });
    ok('rr: inverted long is REFUSED (ratio 0) and flagged, never repaired', inv.ratio === 0 && inv.inverted === true,
        `got ratio=${inv.ratio} inverted=${inv.inverted}`);
    const short = rr.plannedRiskRewardSigned({ entry: 100, stopLoss: 105, takeProfits: [92], direction: 'Short' });
    ok('rr: geometrically valid short computes', short.ratio === fmt(8 / 5) && short.inverted === false,
        `got ratio=${short.ratio} inverted=${short.inverted}`);
};

// Which failed calls to a provider are tried again. `retryPolicyCore.ts` decides; `parseAPIError` only words the
// message.
const checkRetryDecisions = () => {
    const { parseAPIError } = loadModule('src/utils/apiErrorUtils.ts');
    const { classifyTransientProviderError, computeRetryDelayMs } = loadModule('src/utils/retryPolicyCore.ts');
    const rate = parseAPIError({ status: 429 }, 'prov');
    ok('err: 429 maps to the rate_limit message', rate.type === 'rate_limit');
    ok('err: missing Retry-After falls back to 1s, not 30s', rate.retryAfterSeconds === 1,
        `got ${rate.retryAfterSeconds}s`);
    const rateHeader = parseAPIError({
        status: 429,
        headers: new Map([['retry-after', '7']]), // SDK Headers shape: .get()
    }, 'prov');
    ok('err: Retry-After header is honoured via .get()', rateHeader.retryAfterSeconds === 7,
        `got ${rateHeader.retryAfterSeconds}s`);
    const cls429 = classifyTransientProviderError({ status: 429 });
    ok('err: 429 is retryable rate_limit', cls429.retryable === true && cls429.kind === 'rate_limit');
    // Some relays send only prose, with no status code.
    const relay = classifyTransientProviderError(new Error('KiloCode (HTTP 429): Provider returned error'));
    ok('err: the KiloCode 429 relay is retryable', relay.retryable === true);
    const timeout = parseAPIError(new Error('The operation was aborted due to timeout'), 'prov');
    ok('err: timeout is classified timeout', timeout.type === 'timeout');
    ok('err: timeout is NEVER retried', classifyTransientProviderError(new Error('request timed out')).retryable === false);
    const billing = classifyTransientProviderError(new Error('insufficient credits'));
    ok('err: billing exhaustion is refused on attempt 1', billing.retryable === false && billing.kind === 'billing_exhausted');
    const quota = parseAPIError({ status: 403, message: 'billing' }, 'prov');
    ok('err: 403/billing maps to quota_exceeded', quota.type === 'quota_exceeded');
    const server = classifyTransientProviderError({ status: 503 });
    ok('err: 5xx is server_5xx and retryable', server.retryable === true && server.kind === 'server_5xx');
    for (const attempt of [1, 2, 5, 9]) {
        const d = computeRetryDelayMs({ attempt });
        ok(`err: retry delay within jitter bounds at attempt ${attempt}`, d >= 0 && d <= 30_000, `got ${d}ms`);
    }
    ok('err: Retry-After 0 means retry now', computeRetryDelayMs({ attempt: 1, retryAfterMs: 0 }) === 0);
};

// The marks the app puts around text for the model.
const checkHarnessMarks = () => {
    const hm = loadModule('src/utils/harnessMarks.ts');
    const sentinel = hm.dataUnavailable('funding rate');
    ok('mark: sentinel round-trips', hm.isDataUnavailable(sentinel) && sentinel.startsWith(hm.DATA_UNAVAILABLE_PREFIX));
    ok('mark: ordinary text is not a sentinel', !hm.isDataUnavailable('DATA_UNAVAILABLE-ish prose'));
    const note = hm.clipNote({ source: 'order_book', kept: 4, total: 118 });
    ok('mark: clip note names kept vs existed', note.includes('first 4 of 118') && note.includes('order_book'));
    ok('mark: clip note says MISSING, not absent', note.includes('MISSING, not absent'));
    const seen = hm.findClipIn(`prefix ${note} suffix`);
    ok('mark: clip note is findable in spliced text', seen !== null && seen.kept === 4 && seen.total === 118,
        `got ${JSON.stringify(seen)}`);
};

// Where a trade came from, for rows that don't say.
const checkTradeSource = () => {
    const ts = loadModule('src/utils/tradeSource.ts');
    ok('trade source: a legacy row (no field) is manual',
        ts.normalizeTradeSource({}) === 'manual');
    ok('trade source: an explicit source is preserved',
        ts.normalizeTradeSource({ source: 'imported' }) === 'imported'
        && ts.withTradeSource({ source: 'signal' }).source === 'signal');
    ok('trade source: normalization keeps the row and stamps manual',
        JSON.stringify(ts.withTradeSource({ id: 't1' })) === JSON.stringify({ id: 't1', source: 'manual' }));
};

// The model calls at startup.
const checkStartupCalls = () => {
    const rv = loadModule('src/utils/notebookReviewGate.ts');
    ok('review gate: no prior review → due', rv.notebookReviewDue(null, 'sig', 1_000, 60_000) === true);
    ok('review gate: the same index signature is never material',
        rv.notebookReviewDue({ at: 0, signature: 'sig' }, 'sig', 10_000_000, 60_000) === false);
    ok('review gate: a changed index inside the cooldown waits',
        rv.notebookReviewDue({ at: 1_000, signature: 'old' }, 'new', 2_000, 60_000) === false);
    ok('review gate: a changed index after the cooldown is due',
        rv.notebookReviewDue({ at: 1_000, signature: 'old' }, 'new', 61_000, 60_000) === true);
};

// The model may name a chat, but not over the trader's own name.
const checkChatTitles = () => {
    const ct = loadModule('src/utils/conversationTitle.ts');
    ok('session title: wrapping quotes and markdown are stripped',
        ct.sanitizeSessionTitle('"BTC funding exhaustion short"') === 'BTC funding exhaustion short'
        && ct.sanitizeSessionTitle('**ETH sweep reclaim long**') === 'ETH sweep reclaim long',
        String(ct.sanitizeSessionTitle('"BTC funding exhaustion short"')));
    ok('session title: a label or a "Session"/"Chat" prefix is not part of the name',
        ct.sanitizeSessionTitle('Title: "BTC funding exhaustion short"') === 'BTC funding exhaustion short'
        && ct.sanitizeSessionTitle('Session: BTC funding exhaustion short') === 'BTC funding exhaustion short'
        && ct.sanitizeSessionTitle('Chat BTC funding exhaustion short') === 'BTC funding exhaustion short'
        && ct.sanitizeSessionTitle('Here is a title:\nBTC funding exhaustion short') === 'BTC funding exhaustion short',
        String(ct.sanitizeSessionTitle('Session: BTC funding exhaustion short')));
    ok('session title: trailing punctuation is dropped',
        ct.sanitizeSessionTitle('BTC funding exhaustion short.') === 'BTC funding exhaustion short',
        String(ct.sanitizeSessionTitle('BTC funding exhaustion short.')));
    ok('session title: the 3–6 word brief is enforced, not trusted',
        ct.sanitizeSessionTitle('BTC long') === null
        && ct.sanitizeSessionTitle('one two three four five six seven') === null
        && ct.sanitizeSessionTitle('BTC funding exhaustion short') !== null,
        String(ct.sanitizeSessionTitle('one two three four five six seven')));
    ok('session title: an empty or over-long answer is discarded (the fallback stays)',
        ct.sanitizeSessionTitle('') === null
        && ct.sanitizeSessionTitle(undefined) === null
        && ct.sanitizeSessionTitle('abcdefghijklmnop qrstuvwxyzabcdef ghijklmnopqrstuv wxyzabcdefghijkl') === null,
        String(ct.sanitizeSessionTitle('abcdefghijklmnop qrstuvwxyzabcdef ghijklmnopqrstuv wxyzabcdefghijkl')));
    ok('session title: a model name never replaces a user rename (nor its own earlier one)',
        ct.modelTitleMayReplace(undefined) === true
        && ct.modelTitleMayReplace('default') === true
        && ct.modelTitleMayReplace('message') === true
        && ct.modelTitleMayReplace('model') === false
        && ct.modelTitleMayReplace('user') === false,
        `user=${ct.modelTitleMayReplace('user')} model=${ct.modelTitleMayReplace('model')}`);
};

// "5m ago": the age is exact, and only the label rounds.
const checkRelativeTime = () => {
    const rt = loadModule('src/utils/relativeTime.ts');
    const now = Date.parse('2026-11-11T12:00:00Z');
    const ago = (ms) => rt.ageMinutes(now - ms, now);
    // Rounded twice, 30 seconds would read "1m ago".
    ok('relative time: floor reads the exact age, round reads the nearest minute',
        rt.floorAgoLabel(ago(30_000)) === 'now'
        && rt.agoLabel(ago(30_000)) === '1m ago'
        && rt.floorAgoLabel(ago(90_000)) === '1m ago'
        && rt.agoLabel(ago(90_000)) === '2m ago');
    ok('relative time: the terse ladder is 8d, the health ladder stops at 48h',
        rt.shortAgeLabel(ago(8 * 86_400_000)) === '8d'
        && rt.healthLabel(ago(48 * 3_600_000)) === '48h ago');
    ok('relative time: a future stamp prints nothing on the terse/floor ladders',
        rt.shortAgeLabel(-5) === '' && rt.floorAgoLabel(-5) === ''
        && rt.agoLabel(-5) === 'now');
};

// The model evaluation takes samples from every coin.
const checkEvalSamples = () => {
    // With 40 samples, all must not come from the first coin. The same seed gives the same samples, and no pair comes
    // twice.
    const { sampleSlots, mulberry32 } = require(path.join(ROOT, 'scripts', 'ablation.cjs'));
    const pool = [];
    for (const sym of ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT']) {
        for (let t = 0; t < 100; t++) pool.push({ symbol: sym, decisionTime: t });
    }
    const drawn = sampleSlots(pool, 40, mulberry32(7));
    const symbols = new Set(drawn.map(s => s.symbol));
    ok('eval sampling: perArm=40 draws across MORE than the first symbol',
        drawn.length === 40 && symbols.size >= 2, `symbols=${[...symbols].join(',')}`);
    ok('eval sampling: the same seed walks the same population',
        JSON.stringify(drawn) === JSON.stringify(sampleSlots(pool, 40, mulberry32(7))));
    ok('eval sampling: no (symbol, time) pair is sampled twice',
        new Set(drawn.map(s => `${s.symbol}@${s.decisionTime}`)).size === drawn.length);
    ok('eval sampling: perArm above the pool size yields the whole pool',
        sampleSlots(pool, 1000, mulberry32(7)).length === pool.length);
};

// The agent skill is in the repository, and there is only one client.
const checkAgentSkillFile = () => {
    const dir = path.join(ROOT, 'agentClient');
    const cjsLeft = fs.readdirSync(dir).filter(n => n.endsWith('.cjs'));
    const skillOk = fs.existsSync(path.join(dir, 'skills', 'august-signal', 'SKILL.md'));
    ok('agent client: native Rust only (no duplicated .cjs client) and signal skill present',
        cjsLeft.length === 0 && skillOk,
        cjsLeft.length ? `unexpected .cjs: ${cjsLeft.join(', ')}` : 'missing SKILL.md');
};

module.exports = [
    checkRiskReward,
    checkRetryDecisions,
    checkHarnessMarks,
    checkTradeSource,
    checkStartupCalls,
    checkChatTitles,
    checkRelativeTime,
    checkEvalSamples,
    checkAgentSkillFile,
];
