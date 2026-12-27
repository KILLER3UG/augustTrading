/**
 * agentBridgeCore — the pure half of the AGENT BRIDGE: how an external agent
 * (Claude Code, Codex, Gemini CLI, any MCP client or a shell script) reaches
 * August's desk.
 *
 * THE PATH. The desktop app's main process listens on 127.0.0.1 only, behind a
 * bearer token, and only while the trader has switched "Agent access" on
 * (crates/august-runtime/src/agent_bridge.rs). Every request is forwarded to the
 * renderer, which runs it through the SAME executor the desk's own seat uses
 * (DeskToolsService › executeDeskTools) — one implementation, one allow-list,
 * one set of holds. `scripts/august-mcp.cjs` speaks MCP over stdio for agent
 * CLIs; `scripts/august-cli.cjs` is the same client for a shell.
 *
 * THE SCOPE is the trader's, never the agent's: main stamps it on every
 * request from its own config file.
 *   read  the desk tools that only look: market reads, analysis and compute,
 *         searches, journal and memory READS (kind read / compute / search,
 *         and never a Plan-Mode-locked name). Nothing is written, armed or
 *         emitted.
 *   full  every tool the desk executor runs — signals, memory and skill
 *         edits, standing triggers, background tasks, paper orders, trade
 *         journal edits — plus `desk.ask`.
 * The catalogue is the executor's own (DESK_TOOL_DEFINITIONS), plus, under
 * full, the chart, watch and plan-card tools (`AGENT_CHART_TOOLS`,
 * `AGENT_VIEW_TOOLS`): the first run in
 * the desk panel through its registered sink (`agentChartSink`), so an agent
 * draws, arms and presents on the live chart with the panel's own executor.
 * An agent's `emit_signal` / `present_trade` is HELD until its session ran the
 * evidence (`agentEvidenceHold`), then gets the desk's own holds.
 * `settings_read` / `settings_update` (`agentSettings`) exist only here: the
 * owner lets the agents they connect manage August's settings. A limit on real
 * trades is still a card the trader confirms, and keys, order approval and
 * Agent access itself are in neither tool.
 * Never exposed: `ask_user_input` (it waits on the trader's screen),
 * `suggest_next` (the end-of-turn strip of a desk turn), `load_tools` (the
 * catalogue is the tool list itself) and the `repo_*` dev tools (an agent
 * with a shell edits the repo directly). The app places no exchange orders,
 * so no scope can.
 */
import { isBlockedInPlanMode, TOOL_LABELS, toolKindOf } from '../../utils/toolKinds';

export type AgentScope = 'read' | 'full';

export const BRIDGE_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
    'ask_user_input', 'suggest_next', 'load_tools', 'repo_read', 'repo_edit', 'repo_apply', 'repo_setup',
]);

/** Tool kinds that only look. A read-scope agent gets these and nothing else. */
export const READ_SCOPE_KINDS: ReadonlySet<string> = new Set(['read', 'compute', 'search']);

/** The settings tools (`agentSettings`): the one pair only agents have. Reading
 *  needs any scope; changing needs full. */
export const AGENT_SETTINGS_TOOL_KINDS: Readonly<Record<string, 'read' | 'write'>> = { settings_read: 'read', settings_update: 'write' };
export const agentSettingsToolNames = (scope: AgentScope): string[] =>
    Object.keys(AGENT_SETTINGS_TOOL_KINDS).filter(n => scope === 'full' || AGENT_SETTINGS_TOOL_KINDS[n] === 'read');

export const bridgeToolKind = (name: string): string => AGENT_SETTINGS_TOOL_KINDS[name] ?? toolKindOf(TOOL_LABELS[name] ?? name).kind;

/** The methods the bridge answers. `desk.ask` and the write tools need full. */
export const BRIDGE_METHODS = ['status', 'tools.list', 'tools.call', 'desk.ask', 'desk.read'] as const;
export type BridgeMethod = typeof BRIDGE_METHODS[number];

export const FULL_ONLY_METHODS: ReadonlySet<BridgeMethod> = new Set(['desk.ask']);

/** The desk tools an agent may call under a scope, out of the executor's
 *  catalogue (`all` — the names of DESK_TOOL_DEFINITIONS). */
export const bridgeToolNames = (scope: AgentScope, all: readonly string[]): string[] =>
    all.filter(n => !BRIDGE_EXCLUDED_TOOLS.has(n)
        && (scope === 'full' || (!isBlockedInPlanMode(n) && READ_SCOPE_KINDS.has(bridgeToolKind(n)))));

export interface BridgeRequest {
    id: string;
    method: BridgeMethod;
    params: Record<string, unknown>;
    /** The agent's self-reported name — shown in the ledger, never trusted for access. */
    agent: string;
    scope: AgentScope;
}

export type BridgeResponse =
    | { id: string; ok: true; result: unknown }
    | { id: string; ok: false; error: string };

/** Validate what main forwarded. Anything malformed is refused with the reason. */
export const parseBridgeRequest = (raw: unknown): { ok: true; req: BridgeRequest } | { ok: false; id: string; error: string } => {
    const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const id = typeof o.id === 'string' && o.id ? o.id.slice(0, 80) : '';
    if (!id) return { ok: false, id: '', error: 'request id is required' };
    const method = String(o.method ?? '') as BridgeMethod;
    if (!BRIDGE_METHODS.includes(method)) return { ok: false, id, error: `unknown method "${method}" — one of ${BRIDGE_METHODS.join(', ')}` };
    const scope = o.scope === 'full' ? 'full' : o.scope === 'read' ? 'read' : null;
    if (!scope) return { ok: false, id, error: 'no scope on the request — the bridge is not configured' };
    if (FULL_ONLY_METHODS.has(method) && scope !== 'full') return { ok: false, id, error: `${method} needs "full" agent access (Settings → Data → Agent access)` };
    const params = o.params && typeof o.params === 'object' && !Array.isArray(o.params) ? o.params as Record<string, unknown> : {};
    const agent = (typeof o.agent === 'string' && o.agent.trim() ? o.agent.trim() : 'external agent').replace(/[^\w .:@/-]/g, '').slice(0, 60) || 'external agent';
    return { ok: true, req: { id, method, params, agent, scope } };
};

/** The harness turn a `desk.ask` becomes: August answers it in the thread on
 *  screen, and the trader sees who asked. */
export const formatAgentAsk = (agent: string, message: string): string =>
    `[AGENT REQUEST — from "${agent}", an external agent the trader connected through Agent access; this is not the trader typing] ${message.trim().slice(0, 4000)}\n`
    + 'Answer it in this thread the way you would answer the trader, with fresh reads where it matters. The agent reads your reply.';

/** Desk tool kinds that change something — those calls go on the autonomy ledger. */
export const isLoggedAgentCall = (kind: string): boolean => kind === 'write' || kind === 'present' || kind === 'draw';

/**
 * The chart, watch and plan-card tools an agent may run on the LIVE canvas.
 * They execute in the desk panel (`services/trade/panelToolExecutor`), not the
 * market executor, so the bridge reaches them through the panel's registered
 * sink (`agentChartSink`) — the same code path August's own turn uses.
 * FULL scope only: every one of them draws, arms, presents or looks at the
 * trader's screen.
 */
export const AGENT_CHART_TOOLS: readonly string[] = [
    'draw_on_chart', 'draw_detected', 'draw_tool_levels', 'mark_trade_levels', 'clear_chart_drawings',
    'present_trade', 'watch_price', 'wake_me', 'cancel_watch', 'inspect_chart_image',
];

/** Chart-turn tools the desk's own executor runs, no panel needed. FULL only. */
export const AGENT_VIEW_TOOLS: readonly string[] = ['set_chart_timeframe', 'toggle_chart_study', 'decline_trade'];

/**
 * Proposals the trader answers on a CARD. The executor records them, but only
 * the panel puts the card in the thread, so an agent's go through the panel's
 * sink too: without it the trader was never asked.
 */
export const AGENT_CARD_TOOLS: readonly string[] = [
    'correct_trade_outcome', 'update_trade', 'close_trade', 'propose_risk_change', 'propose_strategy_activation',
    'propose_ai_setting_change', 'propose_session_plan', 'propose_rule_change',
];
export const needsTraderCard = (name: string, args: Record<string, unknown>): boolean =>
    AGENT_CARD_TOOLS.includes(name) || (name === 'propose_self_change' && args.kind === 'setting');

export const agentChartToolNames = (scope: AgentScope): string[] => (scope === 'full' ? [...AGENT_CHART_TOOLS] : []);

/** An agent may clear only the shapes models drew, never the trader's own. */
export const agentChartRefusal = (name: string, args: Record<string, unknown>): string | null =>
    name === 'clear_chart_drawings' && args.scope === 'all'
        ? 'clear_chart_drawings scope "all" would erase the trader\'s own drawings — an agent may clear only model shapes (scope "model")'
        : null;

/** The evidence an agent must have run in its session before a commit:
 *  the trade's geometry and costs, and a base rate for the setup. */
export const AGENT_EVIDENCE: readonly { label: string; anyOf: readonly string[] }[] = [
    { label: 'the trade math (entry, stop, target, costs, R:R)', anyOf: ['trade_math'] },
    { label: 'a base rate for this setup on past data', anyOf: ['setup_replay', 'setup_base_rate'] },
];

/**
 * The bridge's evidence hold: an agent's `emit_signal` / `present_trade` is
 * HELD until its session ran the evidence above. Deterministic, in the one
 * executor path every harness shares — a model that skips the work cannot
 * commit, however capable. The in-app seat is governed by its own turn rules;
 * this applies to agents only.
 */
export const agentEvidenceHold = (name: string, ran: ReadonlySet<string>): string | null => {
    if (name !== 'emit_signal' && name !== 'present_trade') return null;
    const missing = AGENT_EVIDENCE.filter(e => !e.anyOf.some(t => ran.has(t)));
    if (missing.length === 0) return null;
    return `HELD — ${name} was NOT executed. An agent's commit needs evidence from this session first: `
        + missing.map(e => `${e.label} (${e.anyOf.join(' or ')})`).join('; ')
        + `. Run ${missing.map(e => e.anyOf[0]).join(' and ')} for this symbol now, then call ${name} again — or decline the setup if the evidence does not hold.`;
};
