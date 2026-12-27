/**
 * agentBridgeService — the renderer half of the AGENT BRIDGE
 * (agentBridgeCore explains the path and the scopes).
 *
 * Main forwards each authenticated request over IPC; this answers it with the
 * desk's own machinery:
 *   status       who is connected to what (user, chart symbol, scope, tools).
 *   tools.list   the desk tools this scope may call, with their JSON schemas.
 *   tools.call   one desk tool through `executeDeskTools` — the executor every
 *                seat uses, with its allow-list, memory switch and cache. An
 *                emit_signal / present_trade gets the SAME holds the desk loop
 *                applies (the trader's before_commit triggers, then the recall
 *                hold): the agent reads the hold and calls again to commit.
 *   desk.ask     a message to August itself: it becomes a harness turn in the
 *                thread on screen, August answers with its own seat and tools,
 *                and the reply comes back to the agent (full scope only).
 *   desk.read    the latest entries of a desk thread.
 *
 * Every call that changes something (a write, a presented plan, a drawing) is
 * written to the autonomy ledger as subsystem "agent", so the trader's
 * activity feed shows which agent did what. Memory tools honour the trader's
 * global memory switch exactly as the desk does.
 */
import { memoryProfile, profileStatus, requestedProfile } from './agentProfileBinding';
import type { LoggedTrade } from '../../types';
import {
    agentChartRefusal, agentChartToolNames, agentEvidenceHold, agentSettingsToolNames, bridgeToolKind, bridgeToolNames, formatAgentAsk,
    AGENT_VIEW_TOOLS, isLoggedAgentCall, needsTraderCard, parseBridgeRequest,
    type AgentScope, type BridgeRequest, type BridgeResponse,
} from './agentBridgeCore';
import { getAgentChartSink, noteChatOpenedByAgent, type AgentChartSink } from './agentChartSink';
import * as cs from '../trade/chatStore';
import { savedConversations, wholeChat } from '../trade/savedChats';
import { noteAgentRequest } from '../learning/featureUsage';

interface AgentSession {
    /** Tools that returned ok in this agent session — a before_commit rule
     *  checks against it, like the desk's `toolsRunThisTurn`. */
    ran: Set<string>;
    /** Coin+direction pairs whose recall record was already shown. */
    recallShown: Set<string>;
    /** The skill review the one pen requires, carried across calls exactly
     *  as the desk loop carries it across rounds: a skill_manage needs a
     *  skill_index from an EARLIER call and the version skill_view showed. */
    skillIndexVersion?: string;
    skillOpened: Map<string, string>;
    /** Set by `profile_use`, `profile_setup` or `profile_create`. */
    boundProfile?: string;
    lastAt: number;
}

/** The journal as the app holds it now; null until it is loaded. */
let readTrades: () => readonly LoggedTrade[] | null = () => null;
/** The desk tools that read the journal (`context.trades`). From a missing one
 *  they would say "no trades", so they wait for it. A test keeps this list whole. */
export const JOURNAL_TOOLS: ReadonlySet<string> = new Set([
    'get_trade_log', 'risk_state', 'setup_base_rate', 'playbook_attribution', 'meta_label', 'recall',
    'get_setup_history_stats', 'run_monte_carlo', 'amt_auction_snapshot', 'run_screener', 'find_best_setups',
    'run_review', 'correct_trade_outcome', 'propose_rule_change', 'desk_state',
]);

const SESSION_IDLE_MS = 30 * 60_000;
const ASK_TIMEOUT_MS = 170_000;
const sessions = new Map<string, AgentSession>();

const sessionKey = (req: BridgeRequest): string => `${req.agent}|${String(req.params.session ?? 'default')}`;

const sessionFor = (key: string, now: number): AgentSession => {
    for (const [k, s] of sessions) if (now - s.lastAt > SESSION_IDLE_MS) sessions.delete(k);
    const hit = sessions.get(key) ?? { ran: new Set<string>(), recallShown: new Set<string>(), skillOpened: new Map<string, string>(), lastAt: now };
    hit.lastAt = now;
    sessions.set(key, hit);
    return hit;
};

const activeSymbol = async (): Promise<string | undefined> => {
    try {
        return cs.getActiveSession()?.symbol || undefined;
    } catch {
        return undefined;
    }
};

/** The executor's catalogue, filtered to what this scope may call. */
const allowedFor = async (scope: AgentScope): Promise<string[]> => {
    const { DESK_TOOL_DEFINITIONS } = await import('../analysis/DeskToolsService');
    return [...bridgeToolNames(scope, DESK_TOOL_DEFINITIONS.map(d => d.function.name)), ...(scope === 'full' ? AGENT_VIEW_TOOLS : [])];
};

/** The desk panel that draws a card for the trader, or why there is none. */
const cardSink = (name: string): AgentChartSink => {
    const sink = getAgentChartSink();
    const { sessions: open, activeId } = cs.getSnapshot();
    if (sink && open.some(s => s.id === activeId && !isChat(s))) {
        throw new Error(`${name} shows a card, and the group room on screen shows none: open a chat first (august_ask with newChat does)`);
    }
    if (!sink) throw new Error(`${name} needs the desk open in August: the chart and the trader's cards live in the desk panel`);
    return sink;
};

const callSettingsTool = async (name: string, args: Record<string, unknown>, agent: string): Promise<unknown> => {
    const { readAgentSettings, updateAgentSettings } = await import('./agentSettings');
    if (name === 'settings_read') return { ok: true, tool: name, content: JSON.stringify(await readAgentSettings(args), null, 1) };
    const { ok, report } = await updateAgentSettings(args, agent, proposal => cardSink('propose_risk_change').run(
        { id: `agent-${Date.now().toString(36)}`, name: 'propose_risk_change', arguments: proposal }, agent));
    return { ok, tool: name, content: JSON.stringify(report, null, 1) };
};

const logAgentCall = async (agent: string, name: string, ok: boolean, detail: string): Promise<void> => {
    try {
        if (!isLoggedAgentCall(bridgeToolKind(name))) return;
        const { appendAutonomyRecord } = await import('../trade/autonomyLedger');
        appendAutonomyRecord({
            subsystem: 'agent',
            summary: `${agent} ${ok ? 'ran' : 'tried'} ${name}${detail ? ` — ${detail}` : ''}`.slice(0, 300),
            undo: { kind: 'none' },
        });
    } catch { /* the ledger never blocks the call it records */ }
};

/** Local usage counters (featureUsage) — what `bench:usage` judges agent
 *  access by. Never sent anywhere; a lost count never fails the request. */
const countAgent = async (kind: 'call' | 'ask', outcome: { ok: boolean; write?: boolean }): Promise<void> => {
    try {
        noteAgentRequest(kind, outcome);
    } catch { /* counting never blocks the call it counts */ }
};

const callTool = async (req: BridgeRequest): Promise<unknown> => {
    const name = String(req.params.name ?? '').trim();
    const allowed = await allowedFor(req.scope);
    const chartTools = agentChartToolNames(req.scope);
    if (![...allowed, ...chartTools, ...agentSettingsToolNames(req.scope)].includes(name)) {
        throw new Error(`${name || '(no name)'} is not available to agents under "${req.scope}" access`
            + (req.scope === 'read' ? ' — writes, signals, drawing and arming need "full"' : ''));
    }
    const args = req.params.arguments && typeof req.params.arguments === 'object' && !Array.isArray(req.params.arguments)
        ? req.params.arguments as Record<string, unknown> : {};
    if (agentSettingsToolNames(req.scope).includes(name)) return callSettingsTool(name, args, req.agent);
    const now = Date.now();
    const session = sessionFor(sessionKey(req), now);
    const symbol = typeof req.params.symbol === 'string' && req.params.symbol.trim() ? req.params.symbol.trim().toUpperCase() : await activeSymbol();
    const call = { id: `agent-${now.toString(36)}`, name, arguments: args };
    const desk = await import('../analysis/DeskToolsService');
    const sink = getAgentChartSink();

    // An agent's commit needs its own evidence first (agentBridgeCore), then
    // the desk's commit holds, in the desk's order.
    const evidenceHold = agentEvidenceHold(name, session.ran);
    if (evidenceHold) return { ok: false, held: true, tool: name, content: evidenceHold };
    if (name === 'emit_signal' || name === 'present_trade') {
        const ruleHold = await desk.beforeCommitHoldFor(call, session.ran);
        if (ruleHold) return { ok: false, held: true, tool: name, content: ruleHold.content };
        const recall = await desk.recallHoldFor(call, symbol, session.recallShown, undefined, []);
        if (recall) return { ok: false, held: true, tool: name, content: recall.content };
    }

    const trades = readTrades();
    if (!trades && JOURNAL_TOOLS.has(name)) throw new Error(`${name} needs the trade journal, which August has not loaded yet: open August and try again in a moment`);

    // Chart, watch and plan-card tools run on the live canvas, and proposals
    // put a card in the thread: both through the desk panel's own executor.
    if (chartTools.includes(name) || needsTraderCard(name, args)) {
        const refusal = agentChartRefusal(name, args);
        if (refusal) throw new Error(refusal);
        if (name === 'present_trade' || needsTraderCard(name, args)) cardSink(name);
        if (!sink) throw new Error(`${name} needs the desk open in August: the chart and the trader's cards live in the desk panel`);
        const res = await sink.run(call, req.agent);
        if (res.ok) session.ran.add(name);
        void logAgentCall(req.agent, name, res.ok, typeof args.kind === 'string' ? args.kind : '');
        const image = /^data:([\w/+.-]+);base64,(.+)$/.exec(res.imagePart?.image_url.url ?? '');
        return { ok: res.ok, tool: name, content: res.content, ...(image ? { image: { mimeType: image[1], data: image[2] } } : {}) };
    }

    const { isMemoryWriteAllowed } = await import('../learning/memorySwitch');
    const profile = requestedProfile(req.params, session.boundProfile);
    const memoryEnabled = await isMemoryWriteAllowed(memoryProfile(args, profile));
    const [res] = await desk.executeDeskTools([call], {
        defaultSymbol: symbol ?? null,
        allowedTools: allowed,
        memoryEnabled,
        trades: trades ? [...trades] : undefined,
        sessionId: `agent:${req.agent}`,
        ...(profile ? { profileUsername: profile } : {}),
        skillReview: { indexVersion: session.skillIndexVersion, opened: session.skillOpened },
        // The canvas the trader is looking at: `get_chart_view` reads it and
        // an emit_signal stamps its live mark, exactly as in the desk's turn.
        ...(sink?.getChartSnapshot ? { getChartSnapshot: sink.getChartSnapshot, chartInterval: sink.interval } : {}),
    });
    if (res.ok) session.ran.add(name);
    if (res.skillIndexVersion) session.skillIndexVersion = res.skillIndexVersion;
    if (res.skillRead) session.skillOpened.set(res.skillRead.slug, res.skillRead.version);
    if (res.boundProfile) session.boundProfile = res.boundProfile;
    void logAgentCall(req.agent, name, res.ok, typeof args.symbol === 'string' ? args.symbol : typeof args.coin === 'string' ? args.coin : '');
    return { ok: res.ok, tool: name, content: res.content };
};

// A notice keeps its words in its tool lines.
const entryView = (e: { id: string; role: string; text: string; tools?: string[]; notice?: boolean; error?: string; createdAt?: number }) => ({
    id: e.id, role: e.role, text: e.text || (e.notice ? (e.tools ?? []).join('\n') : ''), ...(e.notice ? { notice: true } : {}), ...(e.error ? { error: e.error } : {}), ...(e.createdAt ? { at: e.createdAt } : {}),
});

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

const deskRead = async (req: BridgeRequest): Promise<unknown> => {
    const snap = cs.getSnapshot();
    const id = text(req.params.sessionId) || snap.activeId;
    const saved = savedConversations();
    const s = snap.sessions.find(x => x.id === id) ?? snap.sessions.find(x => x.conversationId === id);
    if (!s && !saved.some(c => c.id === id)) throw new Error(`no desk thread "${id}"`);
    const last = Math.max(1, Math.min(50, Number(req.params.last) || 10));
    const running = !!s && (!!snap.running[s.id] || !!(s.conversationId && snap.conversationRunning[s.conversationId]));
    const entries = wholeChat(s ?? { entries: [], conversationId: id }, saved);
    return { sessionId: s?.id ?? id, symbol: s?.symbol ?? null, running, entries: entries.slice(-last).map(entryView) };
};

const isChat = (s: { kind?: string } | undefined): boolean => s?.kind === 'solo' || s?.kind === 'panel';
const show = (chat: string): string => {
    noteChatOpenedByAgent(chat);
    cs.setActiveId(chat);
    return chat;
};

/** Put the chat an ask names on screen and return its id: a chat by id, a
 *  bot's own chat, a new chat, or the one already there. */
const openAskedChat = async (params: Record<string, unknown>): Promise<string> => {
    const chat = text(params.chat);
    const botName = text(params.bot);
    if ([chat, botName, params.newChat === true].filter(Boolean).length > 1) throw new Error('choose one: chat, bot or newChat');
    const { sessions, activeId } = cs.getSnapshot();
    const here = sessions.find(s => s.id === activeId);
    const setup = { symbol: here?.symbol, interval: here?.interval };
    if (params.newChat === true) return show(cs.addSession({ kind: 'solo', ...setup }, false));
    if (botName) {
        const { getBots } = await import('../agents/agentRoster');
        const bots = getBots();
        const byId = bots.filter(b => b.id === botName);
        const found = byId.length ? byId : bots.filter(b => b.name.toLowerCase() === botName.toLowerCase());
        if (found.length !== 1) {
            throw new Error(found.length ? `${found.length} bots are named "${botName}"; use an id: ${found.map(b => b.id).join(', ')}`
                : `no bot "${botName}"; desk_state section "bots" lists them`);
        }
        const open = sessions.filter(s => s.botId === found[0].id).sort((a, b) => b.updatedAt - a.updatedAt)[0];
        return show(open?.id ?? cs.addSession({ botId: found[0].id, ...setup }, false));
    }
    const target = chat ? sessions.find(s => s.id === chat) ?? sessions.find(s => s.conversationId === chat) : here;
    if (target) {
        if (!isChat(target)) throw new Error('that is a group room; ask one of its bots instead (bot)');
        return show(target.id);
    }
    if (!chat) throw new Error('no desk thread is open — open the desk in August first');
    if (!savedConversations().some(c => c.id === chat)) throw new Error(`no chat "${chat}"; desk_state section "chats" lists them`);
    return show(cs.addSession({ kind: 'solo', conversationId: chat, ...setup }, false));
};

/** Wait (briefly) until the panel shows the chat with its saved messages, so
 *  August answers with the chat's history. */
const chatShown = async (sid: string): Promise<void> => {
    const wanted = cs.getSnapshot().sessions.find(s => s.id === sid)?.conversationId;
    const shown = (): boolean => {
        const sink = getAgentChartSink();
        return !sink || (sink.chat === sid && (!wanted || sink.conversationId === wanted));
    };
    for (let i = 0; i < 60 && !shown(); i += 1) await new Promise(r => setTimeout(r, 50));
};

/** Ask August: queue the message as a harness turn in the asked chat and wait
 *  for the answer. The desk panel drains the queue when the thread is idle
 *  (TradeChatPanel), so the app must be open on the desk. */
const deskAsk = async (req: BridgeRequest): Promise<unknown> => {
    const message = text(req.params.message);
    if (!message) throw new Error('message is required');
    const sid = await openAskedChat(req.params);
    await chatShown(sid);
    const asked = formatAgentAsk(req.agent, message);
    cs.queueHarnessSignal(asked, sid, req.params.fullAnalysis === true);
    const timeout = Math.max(10_000, Math.min(ASK_TIMEOUT_MS, Number(req.params.timeoutMs) || ASK_TIMEOUT_MS));
    return new Promise((resolve) => {
        // What the chat held when this ask left the queue: an answer that was
        // already on its way belongs to someone else's question.
        let seen: Set<string> | null = null;
        let sawRun = false;
        const finish = (out: unknown): void => { clearTimeout(timer); unsubscribe(); resolve(out); };
        const check = (): void => {
            const snap = cs.getSnapshot();
            const entries = snap.sessions.find(x => x.id === sid)?.entries ?? [];
            if (snap.signals.some(s => s.sid === sid && s.text === asked)) return;
            seen ??= new Set(entries.map(e => e.id));
            if (snap.running[sid]) { sawRun = true; return; }
            const fresh = entries.filter(e => !seen?.has(e.id) && e.role === 'ai' && !e.notice && !e.streaming);
            // The first run after the ask left the queue is its own. One that
            // ended without a row was stopped; the next answer is not ours.
            if (sawRun && fresh.length === 0) finish({ sessionId: sid, reply: '', error: 'the trader stopped this turn before August answered' });
            else if (sawRun) {
                const reply = fresh[fresh.length - 1];
                finish({ sessionId: sid, entryId: reply.id, reply: reply.text, ...(reply.error ? { error: reply.error } : {}) });
            }
        };
        const unsubscribe = cs.subscribe(check);
        const timer = setTimeout(() => finish({ sessionId: sid, pending: true, note: 'August is still working — call desk.read for the reply' }), timeout);
        check();
    });
};

export const handleAgentRequest = async (raw: unknown): Promise<BridgeResponse> => {
    const parsed = parseBridgeRequest(raw);
    if (!parsed.ok) return { id: parsed.id, ok: false, error: parsed.error };
    const req = parsed.req;
    try {
        switch (req.method) {
            case 'status': {
                const tools = new Set([...await allowedFor(req.scope), ...agentChartToolNames(req.scope), ...agentSettingsToolNames(req.scope)]);
                const bound = sessions.get(sessionKey(req))?.boundProfile;
                return { id: req.id, ok: true, result: { app: 'August Trading', ...await profileStatus(req.params, bound), symbol: (await activeSymbol()) ?? null, scope: req.scope, tools: tools.size, placesOrders: false } };
            }
            case 'tools.list': {
                const { DESK_TOOL_DEFINITIONS } = await import('../analysis/DeskToolsService');
                const { CHART_ACTION_TOOL_DEFS } = await import('../analysis/deskTools/toolSchemas/chartToolSchemas');
                const allowed = new Set([...await allowedFor(req.scope), ...agentChartToolNames(req.scope), ...agentSettingsToolNames(req.scope)]);
                const seen = new Set<string>();
                const tools = [...DESK_TOOL_DEFINITIONS, ...CHART_ACTION_TOOL_DEFS]
                    .filter(d => allowed.has(d.function.name) && !seen.has(d.function.name) && seen.add(d.function.name))
                    .map(d => ({ name: d.function.name, description: d.function.description, parameters: d.function.parameters, kind: bridgeToolKind(d.function.name) }));
                const { AGENT_SETTINGS_TOOLS } = await import('./agentSettings');
                return { id: req.id, ok: true, result: { scope: req.scope, tools: [...tools, ...AGENT_SETTINGS_TOOLS.filter(t => allowed.has(t.name))] } };
            }
            case 'tools.call': {
                const result = await callTool(req) as { ok?: boolean; held?: boolean };
                const name = String(req.params.name ?? '');
                // A HELD commit is the desk working as designed, not a refusal.
                const landed = result.ok !== false;
                void countAgent('call', { ok: landed || result.held === true, write: landed && isLoggedAgentCall(bridgeToolKind(name)) });
                return { id: req.id, ok: true, result };
            }
            case 'desk.ask': {
                const result = await deskAsk(req);
                void countAgent('ask', { ok: true });
                return { id: req.id, ok: true, result };
            }
            case 'desk.read': return { id: req.id, ok: true, result: await deskRead(req) };
        }
    } catch (e) {
        if (req.method === 'tools.call' || req.method === 'desk.ask') {
            void countAgent(req.method === 'desk.ask' ? 'ask' : 'call', { ok: false });
        }
        return { id: req.id, ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    return { id: req.id, ok: false, error: 'unhandled method' };
};

/** What Settings shows: main's view of the endpoint (crates/august-runtime/src/agent_bridge.rs). */
export interface AgentBridgeStatus {
    enabled: boolean;
    scope: AgentScope;
    listening: boolean;
    url: string | null;
    configPath: string;
    /** The MCP server / CLI main copied next to the config (null until first enabled). */
    mcpPath: string | null;
    cliPath: string | null;
    error: string | null;
}

/** True for the Node client scripts; a native `august-mcp(.exe)` /
 *  `august-cli(.exe)` from `crates/august-cli` runs on its own. */
export const isScriptClient = (path: string): boolean => /\.c?js$/i.test(path.trim());

/** The command that launches a client file: `node "<path>"` for the Node
 *  scripts, the quoted binary alone for a native one. Quoted: the installed
 *  app's folder has a space. */
export const clientCommand = (path: string): string => {
    const quoted = `"${path.replace(/\\/g, '/')}"`;
    return isScriptClient(path) ? `node ${quoted}` : quoted;
};

/** The command an MCP client runs. */
export const mcpCommand = (mcpPath: string): string => clientCommand(mcpPath);

interface BridgeIpc {
    onRequest: (cb: (req: unknown) => void) => () => void;
    respond: (res: BridgeResponse) => void;
    status: () => Promise<AgentBridgeStatus | null>;
    configure: (opts: { enabled?: boolean; scope?: AgentScope; rotate?: boolean }) => Promise<AgentBridgeStatus | null>;
    autostartStatus?: () => Promise<AgentAutostart | null>;
    autostartSet?: (enabled: boolean) => Promise<AgentAutostart | null>;
    detectClients?: () => Promise<{ clients: DetectedAgentClient[] } | null>;
    connectClient?: (clientId: string) => Promise<ConnectAgentClientResult | null>;
}

/** Auto-detected external AI client capable of connecting to `august-mcp`. */
export interface DetectedAgentClient {
    id: string;
    label: string;
    installed: boolean;
    connected: boolean;
    configPath: string;
    format: 'json' | 'toml';
}

export interface ConnectAgentClientResult {
    ok: boolean;
    clientId: string;
    label: string;
    configPath: string;
    backupPath?: string | null;
    alreadyConnected?: boolean;
    bridgeEnabled?: boolean;
    bridgeListening?: boolean;
    message: string;
}

/** Start at login, hidden in the tray (desktop release builds on Windows). */
export interface AgentAutostart {
    supported: boolean;
    enabled: boolean;
}

const bridgeIpc = (): BridgeIpc | undefined =>
    (globalThis as { electronAPI?: { agentBridge?: BridgeIpc } }).electronAPI?.agentBridge;

/** Agent access exists on desktop only — the browser build has no endpoint. */
export const agentBridgeAvailable = (): boolean => !!bridgeIpc();
export const getAgentBridgeStatus = async (): Promise<AgentBridgeStatus | null> => (await bridgeIpc()?.status()) ?? null;
export const configureAgentBridge = async (opts: { enabled?: boolean; scope?: AgentScope; rotate?: boolean }): Promise<AgentBridgeStatus | null> =>
    (await bridgeIpc()?.configure(opts)) ?? null;
export const getAgentAutostart = async (): Promise<AgentAutostart | null> =>
    (await bridgeIpc()?.autostartStatus?.()) ?? null;
/** Throws the shell's reason when it refuses (a dev build, a registry error). */
export const setAgentAutostart = async (enabled: boolean): Promise<AgentAutostart | null> =>
    (await bridgeIpc()?.autostartSet?.(enabled)) ?? null;
export const detectAgentClients = async (): Promise<DetectedAgentClient[]> =>
    (await bridgeIpc()?.detectClients?.())?.clients ?? [];
export const connectAgentClient = async (clientId: string): Promise<ConnectAgentClientResult | null> =>
    (await bridgeIpc()?.connectClient?.(clientId)) ?? null;

let stop: (() => void) | null = null;

/** Listen for forwarded requests (desktop only; a no-op in the browser build).
 *  `trades` lets an agent's trade log and risk check see what the trader sees. */
export const startAgentBridge = (trades?: () => readonly LoggedTrade[] | null): void => {
    if (trades) readTrades = trades;
    if (stop) return;
    const api = bridgeIpc();
    if (!api) return;
    stop = api.onRequest((req) => {
        void handleAgentRequest(req).then(res => api.respond(res));
    });
};

export const stopAgentBridge = (): void => { stop?.(); stop = null; };
