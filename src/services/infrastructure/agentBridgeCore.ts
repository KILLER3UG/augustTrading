/**
 * The rules for outside agents (Claude Code, Codex, any MCP client or a script) that use August's desk. The desktop app
 * listens only on this computer, with a token, and only while "Agent access" is on
 * (crates/august-runtime/src/agent_bridge.rs). The tools run in the same code as August's own. The trader sets what is
 * allowed:
 * - read: looking, calculating and searching. Nothing is changed.
 * - full: every tool, also signals, memory, paper orders, the journal, the live chart and `desk.ask`.
 * An agent must first look at the evidence before it presents a trade (`agentEvidenceHold`). It can change settings
 * (`agentSettings`), but a limit for real trades is a card for the trader. Keys, order approval and Agent access can't
 * be reached, and no agent can place an exchange order.
 * Never offered: `ask_user_input`, `suggest_next`, `load_tools` and `repo_*`.
 */
import { isBlockedInPlanMode, TOOL_LABELS, toolKindOf } from '../../utils/toolKinds';

export type AgentScope = 'read' | 'full';

export const BRIDGE_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
    'ask_user_input', 'suggest_next', 'load_tools', 'repo_read', 'repo_edit', 'repo_apply', 'repo_setup',
]);

/** Tool kinds that only look. A read-scope agent gets these and nothing else. */
export const READ_SCOPE_KINDS: ReadonlySet<string> = new Set(['read', 'compute', 'search']);

/** Only agents have these two. Reading works with any access, changing needs full. */
export const AGENT_SETTINGS_TOOL_KINDS: Readonly<Record<string, 'read' | 'write'>> = { settings_read: 'read', settings_update: 'write' };
export const agentSettingsToolNames = (scope: AgentScope): string[] =>
    Object.keys(AGENT_SETTINGS_TOOL_KINDS).filter(n => scope === 'full' || AGENT_SETTINGS_TOOL_KINDS[n] === 'read');

export const bridgeToolKind = (name: string): string => AGENT_SETTINGS_TOOL_KINDS[name] ?? toolKindOf(TOOL_LABELS[name] ?? name).kind;

/** The methods the bridge answers. `desk.ask` and the write tools need full. */
export const BRIDGE_METHODS = ['status', 'tools.list', 'tools.call', 'desk.ask', 'desk.read'] as const;
export type BridgeMethod = typeof BRIDGE_METHODS[number];

export const FULL_ONLY_METHODS: ReadonlySet<BridgeMethod> = new Set(['desk.ask']);

/** The tools an agent may use with this access. */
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

/** The text of a `desk.ask`. August answers in the open thread, and the trader sees who asked. */
export const formatAgentAsk = (agent: string, message: string): string =>
    `[AGENT REQUEST — from "${agent}", an external agent the trader connected through Agent access; this is not the trader typing] ${message.trim().slice(0, 4000)}\n`
    + 'Answer it in this thread the way you would answer the trader, with fresh reads where it matters. The agent reads your reply.';

/** Desk tool kinds that change something — those calls go on the autonomy ledger. */
export const isLoggedAgentCall = (kind: string): boolean => kind === 'write' || kind === 'present' || kind === 'draw';

/**
 * Tools that need the open chart. They run in the desk panel (`agentChartSink`), as for August itself. Full access
 * only.
 */
export const AGENT_CHART_TOOLS: readonly string[] = [
    'draw_on_chart', 'draw_detected', 'draw_tool_levels', 'mark_trade_levels', 'clear_chart_drawings',
    'present_trade', 'watch_price', 'wake_me', 'cancel_watch', 'inspect_chart_image',
];

/** Chart-turn tools the desk's own executor runs, no panel needed. FULL only. */
export const AGENT_VIEW_TOOLS: readonly string[] = ['set_chart_timeframe', 'toggle_chart_study', 'decline_trade'];

/** Proposals the trader answers on a card. Only the panel can show one, so they go through it too. */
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

/** What an agent must have looked at first: the trade's numbers and costs, and how often the setup works. */
export const AGENT_EVIDENCE: readonly { label: string; anyOf: readonly string[] }[] = [
    { label: 'the trade math (entry, stop, target, costs, R:R)', anyOf: ['trade_math'] },
    { label: 'a base rate for this setup on past data', anyOf: ['setup_replay', 'setup_base_rate'] },
];

/**
 * Holds an agent's `emit_signal` or `present_trade` until it has run the evidence tools in its session. Only for
 * outside agents.
 */
export const agentEvidenceHold = (name: string, ran: ReadonlySet<string>): string | null => {
    if (name !== 'emit_signal' && name !== 'present_trade') return null;
    const missing = AGENT_EVIDENCE.filter(e => !e.anyOf.some(t => ran.has(t)));
    if (missing.length === 0) return null;
    return `HELD — ${name} was NOT executed. An agent's commit needs evidence from this session first: `
        + missing.map(e => `${e.label} (${e.anyOf.join(' or ')})`).join('; ')
        + `. Run ${missing.map(e => e.anyOf[0]).join(' and ')} for this symbol now, then call ${name} again — or decline the setup if the evidence does not hold.`;
};
