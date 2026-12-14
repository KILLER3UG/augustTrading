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
 * The catalogue is the executor's own (DESK_TOOL_DEFINITIONS). The chart and
 * plan-card tools (present_trade, watch_price, draw_on_chart…) run inside the
 * desk panel's turn, not the executor, so an agent reaches them through
 * `desk.ask`: August draws, presents and arms in its own thread.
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

export const bridgeToolKind = (name: string): string => toolKindOf(TOOL_LABELS[name] ?? name).kind;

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
