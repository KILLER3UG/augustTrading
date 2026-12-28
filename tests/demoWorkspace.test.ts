/**
 * The sample data of the public demo must never pass for a real record: it says "Sample" everywhere, stays out of the
 * real statistics, and can start no watch.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { buildDemoProfile, DEMO_WORKSPACE_NAME } = await import('../src/services/demo/demoWorkspace');
const { buildDemoCandles, DEMO_CHART_LEVELS, DEMO_RANGE_LOW } = await import('../src/services/demo/demoCandles');
const { filterTradesBySimulationMode } = await import('../src/services/tracking/paperExecution');
const { plannedRiskRewardSigned } = await import('../src/utils/riskReward');

const NOW = Date.UTC(2026, 11, 27);
const profile = buildDemoProfile(NOW);

test('the workspace, the chat, its answer and every journal row say Sample', () => {
    assert.match(DEMO_WORKSPACE_NAME, /^Sample/);
    const [chat] = profile.conversations;
    assert.match(chat.title ?? '', /^Sample/);
    const answer = chat.messages.find(m => m.role === 'ai');
    assert.match(answer?.text ?? '', /^\*\*Sample answer\.\*\* .*No AI model produced it/);
    assert.equal(answer?.modelsUsed, undefined, 'no model may be credited');
    for (const t of profile.tradeLog) {
        assert.match(t.analysis.strategy, /^Sample/);
        assert.match(t.postMortem ?? '', /^Sample note/);
    }
});

test('the rows are simulated, settled and geometrically valid', () => {
    assert.ok(profile.tradeLog.length > 0);
    assert.equal(filterTradesBySimulationMode(profile.tradeLog, 'real').length, 0);
    for (const t of profile.tradeLog) {
        assert.notEqual(t.outcome, 'PENDING');
        assert.ok(Date.parse(t.timestamp) < Date.parse(t.outcomeResolvedAt ?? ''));
        assert.ok(Date.parse(t.outcomeResolvedAt ?? '') < NOW);
        const a = t.analysis;
        const rr = plannedRiskRewardSigned({
            entry: Number(a.entryPoints[0].price), stopLoss: Number(a.stopLoss),
            takeProfits: a.takeProfit.map(x => Number(x.price)), direction: a.direction as 'Long' | 'Short',
        });
        assert.ok(rr.ratio > 0, `${a.coinName} levels are on the wrong side`);
    }
    assert.ok(profile.conversations[0].messages.every(m => !m.outcome && !m.proposal));
});

test('only the demo build reaches the seed', () => {
    const entry = readFileSync('src/index.tsx', 'utf8');
    assert.match(entry, /VITE_DEMO_WORKSPACE !== '1'\) return;/);
    assert.match(readFileSync('vercel.json', 'utf8'), /VITE_DEMO_WORKSPACE=1 npm run build/);
});

test('the sample candles draw the setup the sample answer describes', () => {
    const bars = buildDemoCandles();
    const [target, entry, stop] = DEMO_CHART_LEVELS.map(l => l.price);
    for (const b of bars) {
        assert.ok(b.high >= Math.max(b.open, b.close) && b.low <= Math.min(b.open, b.close), `bar ${b.time} is not a candle`);
        assert.ok(b.low > stop, `bar ${b.time} trades through the stop of a winning sample`);
    }
    const sweep = bars.findIndex(b => b.close < DEMO_RANGE_LOW);
    const reclaim = bars.findIndex((b, i) => i > sweep && b.close > DEMO_RANGE_LOW);
    const filled = bars.findIndex((b, i) => i > reclaim && b.low <= entry && b.high >= entry);
    const hit = bars.findIndex((b, i) => i > filled && b.high >= target);
    assert.ok(sweep > 0 && reclaim > sweep && filled > reclaim && hit > filled, `${sweep} ${reclaim} ${filled} ${hit}`);
    assert.ok(readFileSync('src/services/demo/demoWorkspace.ts', 'utf8').includes('closed back above ${usd(plan.entry - 200)}'));
});

test('sample candles stay a labelled picture in the demo build', () => {
    for (const l of DEMO_CHART_LEVELS) assert.match(l.label, /^Sample/);
    const view = readFileSync('src/components/trade/DemoSampleChart.tsx', 'utf8');
    assert.match(view, /Sample prices\.<\/strong>/);
    assert.match(view, /not market data/);
    const frame = readFileSync('src/components/trade/chart/PlotFrame.tsx', 'utf8');
    assert.match(frame, /VITE_DEMO_WORKSPACE === '1' \? React\.lazy\(\(\) => import\('\.\.\/DemoSampleChart'\)\) : null/);
    const chart = ['TradingChart.tsx', 'chart/hooks/useChartCandles.ts']
        .map(f => readFileSync(`src/components/trade/${f}`, 'utf8')).join('\n');
    assert.doesNotMatch(chart, /demoCandles/, 'the real chart must never hold a sample candle');
});
