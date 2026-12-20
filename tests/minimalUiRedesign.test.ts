/**
 * minimalUiRedesign — offline unit tests for the four-phase minimal UI pass:
 *   1. shell + chat: the greeting, the starters, the sidebar day buckets, the
 *      turn-plan key resolution and the queued-slash routing;
 *   2. decision cards: the R:R split and labels, the derived risk/reward,
 *      the level tiles' hover → chart spotlight callback, the wait summary;
 *   3. chart: the plan-level spotlight lookup, the guide labels, the bar
 *      countdown roll-over, the picker keyboard cursor, the HELD banner parse;
 *   4. settings + journal + agent access: the controlled-section routing,
 *      the section whitelist, the lesson link rule, the weekly-review
 *      progress, and the per-client copy lines.
 * Zero network; pure functions only (a component is called as a function
 * only where it holds no hooks).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';

const { storage: storageShim } = installStorageShim({
    initial: [['last_active_user', 'minimal-ui-test-user']],
    session: true,
});
installWindowShim({ localStorage: storageShim, animationFrame: true });
installDocumentShim();

import type React from 'react';
import { listCursorFor } from '../src/utils/listKeyboard';
import { routeQueuedInput } from '../src/utils/composerRefs';
import { greetingFor, WORKSPACE_STARTERS } from '../src/components/trade/WorkspaceHome';
import { conversationDayGroup } from '../src/components/shell/ConversationGroups';
import { resolveTurnPlanKeys, getTurnPlanForKeys, setTurnPlan, clearAllTurnPlans } from '../src/services/trade/turnPlan';
import { riskRewardSplit, formatRiskRewardLabels } from '../src/utils/proposalFormatCore';
import { proposalRiskReward, ProposalLevelTiles, type ProposalHighlightLevel } from '../src/components/trade/panels/TradeProposalMath';
import { findPlanLevelDrawingId, guideLabelFor } from '../src/services/trade/positionHandleCore';
import { barSecondsLeft, formatBarCountdown } from '../src/components/trade/ChartBarCountdown';
import { heldInterceptFrom } from '../src/components/trade/panels/ChatWorkTimeline';
import { routeSettingsTab, isSettingsSection, SETTINGS_SECTIONS, type SettingsTab } from '../src/components/settings/settingsSections';
import { tradeTaughtLesson } from '../src/utils/journalProvenance';
import { weeklyReviewProgress, MIN_CLOSED_TRADES_FOR_REVIEW } from '../src/services/learning/weeklyReview';
import { agentClientSetups, agentListeningLabel, AGENT_CLIENT_ORDER, signalSkillPath } from '../src/components/settings/agentClientSetups';
import { TradeOutcome } from '../src/types/enums';
import type { LoggedTrade } from '../src/types/trade';

const src = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('phase 1 — shell and chat', () => {
    it('greets by local time of day and the first name only', () => {
        assert.equal(greetingFor(new Date(2026, 0, 1, 9), 'Sam Lee'), 'Good morning, Sam');
        assert.equal(greetingFor(new Date(2026, 0, 1, 14), 'Sam'), 'Good afternoon, Sam');
        assert.equal(greetingFor(new Date(2026, 0, 1, 20), '  '), 'Good evening.');
    });

    it('offers exactly three plain-English starters', () => {
        assert.equal(WORKSPACE_STARTERS.length, 3);
        for (const s of WORKSPACE_STARTERS) assert.ok(s.length > 0 && !/\bR:R\b|\bOI\b/.test(s), s);
    });

    it('keeps WorkspaceHome on the type ramp (no text-[Npx])', () => {
        assert.doesNotMatch(src('src/components/trade/WorkspaceHome.tsx'), /text-\[\d+px\]/);
    });

    it('buckets conversations by LOCAL calendar day', () => {
        const now = new Date(2026, 5, 10, 0, 10);
        assert.equal(conversationDayGroup(new Date(2026, 5, 10, 0, 5).getTime(), now), 'today');
        assert.equal(conversationDayGroup(new Date(2026, 5, 9, 23, 50).getTime(), now), 'yesterday');
        assert.equal(conversationDayGroup(new Date(2026, 5, 8, 12).getTime(), now), 'earlier');
    });

    it('resolves the turn-plan keys conversation-first and reads the first live one', () => {
        clearAllTurnPlans();
        const sessions = [{ id: 's1', conversationId: 'c1' }, { id: 's2' }];
        assert.deepEqual(resolveTurnPlanKeys('s1', sessions), ['c1', 's1']);
        assert.deepEqual(resolveTurnPlanKeys('s2', sessions), ['s2']);
        assert.deepEqual(resolveTurnPlanKeys('', sessions), []);
        assert.equal(getTurnPlanForKeys(['c1', 's1']), null);
        setTurnPlan('s1', [{ id: 'a', label: 'Read the tape', status: 'pending' }]);
        assert.equal(getTurnPlanForKeys(['c1', 's1'])?.steps[0].label, 'Read the tape');
        setTurnPlan('c1', [{ id: 'b', label: 'Conversation plan', status: 'pending' }]);
        assert.equal(getTurnPlanForKeys(['c1', 's1'])?.steps[0].label, 'Conversation plan');
        clearAllTurnPlans();
    });

    it('routes a queued slash command to the slash path, prose to the model', () => {
        assert.equal(routeQueuedInput('/compact'), 'slash');
        assert.equal(routeQueuedInput('is BTC clean here?'), 'model');
    });
});

describe('phase 2 — decision cards', () => {
    it('splits the R:R bar proportionally and never paints green on no upside', () => {
        assert.deepEqual(riskRewardSplit(2.2), { riskPct: 31.3, rewardPct: 68.7 });
        assert.deepEqual(riskRewardSplit(1), { riskPct: 50, rewardPct: 50 });
        assert.deepEqual(riskRewardSplit(0), { riskPct: 100, rewardPct: 0 });
        assert.deepEqual(riskRewardSplit(Number.NaN), { riskPct: 100, rewardPct: 0 });
        const { riskPct, rewardPct } = riskRewardSplit(3.7);
        assert.equal(Math.round((riskPct + rewardPct) * 10) / 10, 100);
    });

    it('labels risk and reward from ONE budget, and says so when it is unset', () => {
        const l = formatRiskRewardLabels(50, 2);
        assert.match(l.risk, /^−\$50.*max risk$/);
        assert.match(l.reward, /^\+\$100.*target reward$/);
        assert.equal(formatRiskRewardLabels(null, 2).risk, 'Risk budget unset');
        assert.equal(formatRiskRewardLabels(50, 0).reward, 'No measurable reward');
    });

    it('prefers the net reward and the stated risk when the math carries them', () => {
        const net = proposalRiskReward({ math: { netRewardR: 1.8, riskUsd: 40 } } as never, 2.2, null);
        assert.deepEqual(net, { riskUsd: 40, rewardR: 1.8, isNet: true });
        const gross = proposalRiskReward({ math: undefined } as never, 2.2, null);
        assert.deepEqual(gross, { riskUsd: null, rewardR: 2.2, isNet: false });
    });

    it('the wait card still answers "why no trade" (render-probe pins the phrase)', () => {
        assert.match(src('src/components/analysis/WhyAvoidPanel.tsx'), />Why no trade · better to wait</);
    });

    it('level tiles report hover/focus to the chart spotlight and clear on leave', () => {
        const seen: ProposalHighlightLevel[] = [];
        const el = (ProposalLevelTiles as unknown as (p: object) => React.ReactElement<{ children: React.ReactElement[] }>)({
            proposal: { entry: 100, stopLoss: 95, takeProfits: [110, 120] },
            onHighlightLevel: (l: ProposalHighlightLevel) => seen.push(l),
        });
        const tiles = el.props.children as Array<React.ReactElement<Record<string, () => void> & { 'data-testid': string }>>;
        assert.deepEqual(tiles.map(t => t.props['data-testid']), ['proposal-level-entry', 'proposal-level-stop', 'proposal-level-tp']);
        tiles[1].props.onMouseEnter();
        tiles[1].props.onMouseLeave();
        tiles[2].props.onFocus();
        assert.deepEqual(seen, ['stop', null, 'tp']);
    });
});

describe('phase 3 — chart', () => {
    it('finds the NEWEST agent line for a plan level', () => {
        const drawings = [
            { id: 'old-entry', kind: 'hline', label: 'Entry' },
            { id: 'sl', kind: 'hline', label: 'SL' },
            { id: 'box', kind: 'rect', label: 'Entry' },
            { id: 'new-entry', kind: 'hline', label: 'Entry' },
        ];
        assert.equal(findPlanLevelDrawingId(drawings, 'entry'), 'new-entry');
        assert.equal(findPlanLevelDrawingId(drawings, 'stop'), 'sl');
        assert.equal(findPlanLevelDrawingId(drawings, 'tp'), null);
        assert.equal(findPlanLevelDrawingId(drawings, null), null);
    });

    it('names plan lines in plain English, by side', () => {
        assert.equal(guideLabelFor('Entry', 'Long'), 'Buy zone');
        assert.equal(guideLabelFor('Entry', 'Short'), 'Sell zone');
        assert.equal(guideLabelFor('SL'), 'Safety exit');
        assert.equal(guideLabelFor('TP1'), 'Profit target');
        assert.equal(guideLabelFor('Support'), null);
    });

    it('rolls the bar countdown over instead of freezing at 0:00', () => {
        assert.equal(barSecondsLeft(0, 60, 15), 45);
        assert.equal(barSecondsLeft(0, 60, 60), 60);
        assert.equal(barSecondsLeft(0, 60, 125), 55);
        assert.equal(barSecondsLeft(0, 0, 10), 0);
        assert.equal(formatBarCountdown(65), '1:05');
    });

    it('moves the picker cursor with arrows, Home and End, clamped', () => {
        assert.equal(listCursorFor('ArrowDown', 0, 3), 1);
        assert.equal(listCursorFor('ArrowDown', 2, 3), 2);
        assert.equal(listCursorFor('ArrowUp', 0, 3), 0);
        assert.equal(listCursorFor('Home', 2, 3), 0);
        assert.equal(listCursorFor('End', 0, 3), 2);
        assert.equal(listCursorFor('Enter', 0, 3), null);
    });

    it('reads a HELD tool result into the banner line, nothing else', () => {
        const rule = heldInterceptFrom("HELD — emit_signal was NOT executed. The trader's standing rule: no longs into funding. Run it again to override.");
        assert.deepEqual(rule, { action: 'emit_signal', kind: 'rule', reason: 'no longs into funding' });
        const recall = heldInterceptFrom('HELD — emit_signal was NOT executed.\nYour graded record for calls like this is 1 of 5.\nClosest: …');
        assert.equal(recall?.kind, 'recall');
        assert.equal(heldInterceptFrom('ok'), null);
    });
});

describe('phase 4 — settings, journal, agent access', () => {
    it('a navigation reaches a controlled host AND the internal tab', () => {
        const host: SettingsTab[] = [];
        const internal: SettingsTab[] = [];
        routeSettingsTab<SettingsTab>('journal', t => host.push(t), t => internal.push(t));
        routeSettingsTab<SettingsTab>('actions', undefined, t => internal.push(t));
        assert.deepEqual(host, ['journal']);
        assert.deepEqual(internal, ['journal', 'actions']);
    });

    it('search jump and Back/Forward route through the controlled host', () => {
        const menu = src('src/components/settings/SettingsMenu.tsx');
        assert.equal((menu.match(/routeSettingsTab\(/g) ?? []).length, 4, 'nav click, search jump, Back and Forward');
        assert.doesNotMatch(menu, /setInternalActiveTab\(hit\.tab\)|setInternalActiveTab\(history\.stack/);
        assert.match(menu, /if \(props\.section !== undefined\) setInternalActiveTab\(props\.section\)/);
    });

    it('only a known section is honoured by august:open-settings', () => {
        assert.ok(SETTINGS_SECTIONS.includes('actions'));
        assert.equal(isSettingsSection('actions'), true);
        assert.equal(isSettingsSection('nope'), false);
        assert.equal(isSettingsSection(undefined), false);
    });

    it('a lesson link is promised only by a settled trade with a post-mortem', () => {
        assert.equal(tradeTaughtLesson({ outcome: TradeOutcome.WIN, postMortem: 'Entered late.' }), true);
        assert.equal(tradeTaughtLesson({ outcome: TradeOutcome.LOSS, postMortem: '  ' }), false);
        assert.equal(tradeTaughtLesson({ outcome: TradeOutcome.PENDING, postMortem: 'x' }), false);
    });

    it('weekly-review progress counts the same closed-in-7-days set the generator gates on', () => {
        const now = Date.UTC(2026, 5, 10);
        const t = (outcome: TradeOutcome, daysAgo: number): LoggedTrade => ({
            id: `${outcome}-${daysAgo}`, outcome, timestamp: new Date(now - daysAgo * 86_400_000).toISOString(),
        } as LoggedTrade);
        const two = weeklyReviewProgress([t(TradeOutcome.WIN, 1), t(TradeOutcome.LOSS, 2), t(TradeOutcome.WIN, 9), t(TradeOutcome.PENDING, 1)], now);
        assert.deepEqual(two, { closed: 2, needed: MIN_CLOSED_TRADES_FOR_REVIEW, remaining: 1, ready: false });
        const ready = weeklyReviewProgress([1, 2, 3, 4].map(d => t(TradeOutcome.WIN, d)), now);
        assert.deepEqual(ready, { closed: 3, needed: 3, remaining: 0, ready: true });
    });

    it('builds one copy line per client against the same MCP server', () => {
        assert.deepEqual(agentClientSetups({ mcpPath: null, cliPath: null }), []);
        const setups = agentClientSetups({ mcpPath: 'C:\\Users\\me\\App Data\\agent\\august-mcp.cjs', cliPath: 'C:\\x\\august.cjs' });
        assert.deepEqual(setups.map(s => s.id), [...AGENT_CLIENT_ORDER]);
        const cmd = 'node "C:/Users/me/App Data/agent/august-mcp.cjs"';
        const line = (id: string): string => setups.find(s => s.id === id)!.rows[0].value;
        assert.equal(line('claude'), `claude mcp add august -- ${cmd}`);
        assert.equal(line('codex'), `codex mcp add august -- ${cmd}`);
        assert.equal(line('gemini'), `gemini mcp add august ${cmd}`);
        assert.deepEqual(JSON.parse(line('lmstudio')).mcpServers.august.command, 'node');
        // Antigravity's mcp_config.json runs the same server as every other row.
        assert.deepEqual(JSON.parse(line('antigravity')), { mcpServers: { august: { command: 'node', args: ['C:\\Users\\me\\App Data\\agent\\august-mcp.cjs'] } } });
        assert.deepEqual(JSON.parse(line('antigravity')), JSON.parse(line('lmstudio')));
        // The signal skill installed beside the server: a folder for Claude Code, a file for Codex.
        const row = (id: string, key: string): string => setups.find(s => s.id === id)!.rows.find(r => r.key === key)!.value;
        assert.equal(row('claude', 'claude-skill'), 'C:\\Users\\me\\App Data\\agent\\skills\\august-signal');
        assert.match(setups.find(s => s.id === 'claude')!.rows[1].hint, /~\/\.claude\/skills\//);
        assert.equal(row('antigravity', 'antigravity-skill'), 'C:\\Users\\me\\App Data\\agent\\skills\\august-signal');
        assert.match(setups.find(s => s.id === 'antigravity')!.rows[1].hint, /~\/\.gemini\/config\/skills\//);
        assert.equal(row('codex', 'codex-skill'), 'C:\\Users\\me\\App Data\\agent\\skills\\august-signal\\SKILL.md');
        assert.match(setups.find(s => s.id === 'codex')!.rows[1].hint, /AGENTS\.md/);
        assert.equal(signalSkillPath('/home/me/.config/August/agent/august-mcp'), '/home/me/.config/August/agent/skills/august-signal/SKILL.md');
        const keys = setups.flatMap(s => s.rows.map(r => r.key));
        assert.equal(new Set(keys).size, keys.length, 'copy keys (testids) are unique');
        assert.equal(line('shell'), 'node "C:/x/august.cjs" status');
        assert.equal(setups.find(s => s.id === 'shell')!.rows[1].value, cmd);
    });

    it('labels the listener as host:port', () => {
        assert.equal(agentListeningLabel('http://127.0.0.1:8787/mcp'), 'Listening · 127.0.0.1:8787');
        assert.equal(agentListeningLabel(null), null);
        assert.equal(agentListeningLabel('not a url'), null);
    });
});
