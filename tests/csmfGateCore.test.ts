import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { evaluateCsmfGate, type CsmfGateInput, type CsmfGateResult } from '../src/services/trade/csmfGateCore.ts';
import { buildTradePlan, parseTradeProposal } from '../src/services/trade/proposedTrade.ts';
import { runPresentTrade } from '../src/services/trade/presentTradeTool.ts';
import { agentClientSetups, AGENT_CLIENT_ORDER } from '../src/components/settings/agentClientSetups.ts';

interface ParityCase {
    name: string;
    input: CsmfGateInput;
    expected: CsmfGateResult;
}

const parityCases = JSON.parse(
    fs.readFileSync(path.join('tests', 'fixtures', 'csmfGate.parity.json'), 'utf8'),
) as ParityCase[];

describe('csmfGateCore (deterministic K2-CSMF-v2 gate parity with Rust august-cli)', () => {
    it('replays every shared TS/Rust parity fixture identically', () => {
        assert.ok(parityCases.length >= 10);
        for (const tc of parityCases) {
            const actual = evaluateCsmfGate(tc.input);
            assert.deepEqual(actual, tc.expected, `parity mismatch on case: ${tc.name}`);
        }
    });

    it('wires hedgeLeg and csmfSignal end-to-end through parseTradeProposal, buildTradePlan, and runPresentTrade', async () => {
        const parsed = parseTradeProposal({
            symbol: 'SOLUSDT',
            direction: 'Long',
            entry: 150,
            stopLoss: 145,
            takeProfits: [165],
            rationale: 'Causal CSMF long entry',
            hedgeLeg: { symbol: 'ethusdt', direction: 'Short', notionalShare: 1.0 },
            csmfSignal: { engine: 'K2-CSMF-v2', signal: 'LONG_ENTRY', rankInTop30: 2, recommendedHedgeSymbol: 'ETHUSDT' },
        });
        assert.ok(parsed.proposal, parsed.error);
        assert.equal(parsed.proposal.hedgeLeg?.symbol, 'ETHUSDT');
        assert.equal(parsed.proposal.hedgeLeg?.direction, 'Short');
        assert.equal(parsed.proposal.csmfSignal?.signal, 'LONG_ENTRY');

        // Blocked CSMF proposal carries the refusal into buildTradePlan warnings AND is rejected by runPresentTrade.
        const blockedParsed = parseTradeProposal({
            symbol: 'SOLUSDT',
            direction: 'Long',
            entry: 150,
            stopLoss: 145,
            takeProfits: [165],
            rationale: 'Ignoring neutral signal',
            csmfSignal: { signal: 'DECLINE_NEUTRAL' },
        });
        assert.ok(blockedParsed.proposal);
        const plan = buildTradePlan(blockedParsed.proposal);
        assert.ok(plan.warnings.some(w => /REFUSED by the gate:.*DECLINE_NEUTRAL/.test(w)), `expected CSMF refusal in warnings: ${plan.warnings.join('; ')}`);

        let presentedCount = 0;
        const toolRes = await runPresentTrade(
            {
                call: {
                    id: 'csmf-1',
                    name: 'present_trade',
                    arguments: {
                        symbol: 'SOLUSDT',
                        direction: 'Long',
                        entry: 150,
                        stopLoss: 145,
                        takeProfits: [165],
                        rationale: 'Ignoring neutral signal',
                        csmfSignal: { signal: 'DECLINE_NEUTRAL' },
                    },
                },
                symbol: 'SOLUSDT',
                trades: [],
                drawnPrice: null,
                crossCanvas: false,
                watchable: false,
                canvasNote: '',
            },
            {
                setProposal: () => { presentedCount += 1; },
                addDrawings: () => {},
            },
        );
        assert.equal(toolRes.ok, false);
        assert.equal(presentedCount, 0);
        assert.match(toolRes.content, /csmf_neutral_gate/);

        // Malformed hedgeLeg (omitted direction) MUST NOT be silently dropped to bypass the gate.
        const badHedgeRes = await runPresentTrade(
            {
                call: {
                    id: 'csmf-2',
                    name: 'present_trade',
                    arguments: {
                        symbol: 'SOLUSDT',
                        direction: 'Long',
                        entry: 150,
                        stopLoss: 145,
                        takeProfits: [165],
                        rationale: 'Paired with ETHUSDT short hedge',
                        hedgeLeg: { symbol: 'ETHUSDT' },
                        csmfSignal: { signal: 'LONG_ENTRY', recommendedHedgeSymbol: 'ETHUSDT' },
                    },
                },
                symbol: 'SOLUSDT',
                trades: [],
                drawnPrice: null,
                crossCanvas: false,
                watchable: false,
                canvasNote: '',
            },
            { setProposal: () => { presentedCount += 1; }, addDrawings: () => {} },
        );
        assert.equal(badHedgeRes.ok, false);
        assert.match(badHedgeRes.content, /csmf_missing_hedge/);

        // Blank csmfSignal object MUST default to DECLINE_NEUTRAL and block, not bypass.
        const blankSigRes = await runPresentTrade(
            {
                call: {
                    id: 'csmf-3',
                    name: 'present_trade',
                    arguments: {
                        symbol: 'SOLUSDT',
                        direction: 'Long',
                        entry: 150,
                        stopLoss: 145,
                        takeProfits: [165],
                        csmfSignal: { signal: '' },
                    },
                },
                symbol: 'SOLUSDT',
                trades: [],
                drawnPrice: null,
                crossCanvas: false,
                watchable: false,
                canvasNote: '',
            },
            { setProposal: () => { presentedCount += 1; }, addDrawings: () => {} },
        );
        assert.equal(blankSigRes.ok, false);
        assert.match(blankSigRes.content, /csmf_neutral_gate/);
        assert.equal(presentedCount, 0);
    });
});

describe('agentClientSetups (MCP Hub client coverage)', () => {
    it('includes Claude Code, Claude Desktop, Antigravity, Codex, Cursor, Gemini, LM Studio, and Shell', () => {
        for (const id of ['claude', 'claude_desktop', 'antigravity', 'codex', 'cursor', 'gemini', 'lmstudio', 'shell'] as const) {
            assert.ok(AGENT_CLIENT_ORDER.includes(id), `missing client ${id}`);
        }
        const setups = agentClientSetups({ mcpPath: 'C:/app/august-mcp.exe', cliPath: 'C:/app/august-cli.exe' });
        assert.equal(setups.length, AGENT_CLIENT_ORDER.length);
        const agy = setups.find(s => s.id === 'antigravity');
        assert.ok(agy && agy.rows[0].value.includes('august-mcp.exe'));
        for (const id of ['claude', 'claude_desktop', 'antigravity', 'codex', 'cursor', 'gemini', 'lmstudio'] as const) {
            const s = setups.find(x => x.id === id);
            assert.ok(s?.rows[0].hint.includes('click Connect above'), `${id} should mention one-click Connect`);
        }
    });
});
