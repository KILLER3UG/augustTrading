/**
 * deskState — what August holds that no other tool returns, as the `desk_state`
 * desk tool gives it: alerts, plans, graded and refused signals, the trader's
 * rules, chats, proposals, the activity log, the limits in force and more.
 *
 * Without a section it answers with a map: how much each section holds, and
 * which tool reads everything else. API keys, provider settings and the repo
 * tools are left out on purpose, and so is the text of a private note.
 */
import { getActiveUsername } from '../../utils/activeUser';
import { fitRows } from '../../utils/fitRows';
import { getHarnessSettings, getSessionGuardConfig } from '../../utils/harnessSettings';
import { askedCoin } from '../../utils/symbol';
import { jsonStoreKey, readJsonRaw } from '../infrastructure/jsonStore';
import type { AutonomyUndo } from './autonomyLedger';

type Row = Record<string, unknown>;
interface Section {
    about: string;
    /** `trades` is how many the journal holds: a rule can expire by it. */
    rows: (user: string, trades: number) => Promise<Row[]>;
    /** The stored lists behind the rows. Their own readers turn a broken one
     *  into an empty one, and "none" would then be a false answer. */
    stored?: (user: string) => string[];
    /** The same, for the ones the desktop app keeps in files. */
    files?: (user: string) => string[];
    /** Short by nature: every row, uncut. */
    whole?: boolean;
}

const TEXT_CHARS = 240;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

const iso = (ms: number | undefined): string | undefined =>
    (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined);
const clip = (value: unknown): unknown => {
    if (typeof value === 'string') return value.length > TEXT_CHARS ? `${value.slice(0, TEXT_CHARS - 1)}…` : value;
    if (Array.isArray(value)) return value.map(clip);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clip(v)]));
    return value;
};
const assertReadable = async (section: Section, user: string): Promise<void> => {
    for (const key of section.stored?.(user) ?? []) JSON.parse(localStorage.getItem(key) || 'null');
    for (const key of section.files?.(user) ?? []) {
        const res = await readJsonRaw(jsonStoreKey<unknown>(key));
        if (!res.ok) throw new Error(res.error);
        JSON.parse(res.value || 'null');
    }
};
const newestFirst = <T>(rows: readonly T[], at: (row: T) => number): T[] => [...rows].sort((a, b) => at(b) - at(a));

/** A revision appends to a long prompt block: tell what is new, not the block. */
const addedText = (before: string, after: string): string =>
    (after.startsWith(before.trimEnd()) ? after.slice(before.trimEnd().length).trim() : after);

/** What the log says of a saved note that is private, or gone and so unknown. */
const aboutNote = (undo: AutonomyUndo | undefined, noteOf: (slug: string) => { sensitive?: boolean } | undefined): string | undefined => {
    if (undo?.kind === 'memory-restore') return 'August removed a saved note';
    if (undo?.kind !== 'memory-forget' && undo?.kind !== 'memory-update') return undefined;
    const note = noteOf(undo.slug);
    return !note || note.sensitive ? 'August saved or changed a note that is private or deleted' : undefined;
};

const SECTIONS: Record<string, Section> = {
    alerts: {
        about: 'price and time alerts that are armed, and standing triggers',
        stored: user => [`trade_watches_v1_${user}`, `standing_triggers_v1:${user}`],
        rows: async () => {
            const [watches, triggers, core] = await Promise.all([import('./watchService'), import('./triggerService'), import('./triggerCore')]);
            return [
                ...watches.list().map(w => ({
                    kind: w.kind, id: w.id, coin: w.symbol, note: w.note, setAt: iso(w.createdAt),
                    ...(w.kind === 'price' ? { condition: w.condition, price: w.price, expiresAt: iso(w.expiresAt) } : { wakesAt: iso(w.atMs) }),
                })),
                ...triggers.listTriggers().map(t => ({
                    kind: 'trigger', id: t.id, ...('symbol' in t.condition && t.condition.symbol ? { coin: t.condition.symbol } : {}),
                    when: core.describeTriggerCondition(t.condition), then: t.instruction, fired: t.fires,
                    setAt: iso(t.createdAt), expiresAt: iso(t.expiresAt),
                })),
            ];
        },
    },
    plans: {
        about: "trade plans whose levels August is watching, and today's session plan",
        stored: user => [`trade_level_arms_v1_${user}`, `session_plan_v1_${user}`],
        rows: async (user) => {
            const [levels, session] = await Promise.all([import('./levelWatchService'), import('./sessionPlan')]);
            const today = session.readActiveSessionPlan(user);
            return [
                ...(today ? [{ kind: 'session plan', ...today }] : []),
                ...levels.getArmedPlans().map(({ symbol, armedAt, validUntil, ...p }) => ({
                    kind: 'armed plan', coin: symbol, ...p, armedAt: iso(armedAt), validUntil: iso(validUntil), alreadyHit: levels.firedLevelsFor(p.planId),
                })),
            ];
        },
    },
    plan_results: {
        about: 'whether price reached the entry of each past plan, or the plan ran out first',
        stored: user => [`trade_plan_fills_v1_${user}`],
        rows: async () => {
            const { readPlanFills } = await import('./levelWatchService');
            return newestFirst(readPlanFills(), f => f.at).map(f => ({
                coin: f.symbol, planId: f.planId, direction: f.direction, result: f.kind === 'filled' ? 'entry reached' : 'ran out', armedAt: iso(f.armedAt), at: iso(f.at),
            }));
        },
    },
    positions: {
        about: 'trades and plans August follows bar by bar, with the best and worst move in R and the post-mortem',
        rows: async (user) => {
            const { readTrackedPositions, readDiagnoses } = await import('../tracking/positionStore');
            const [positions, diagnoses] = await Promise.all([readTrackedPositions(user), readDiagnoses(user)]);
            if (!positions.ok) throw new Error(positions.error);
            if (!diagnoses.ok) throw new Error(diagnoses.error);
            return newestFirst(positions.value, p => p.closedAt ?? p.openedAt).map(p => {
                const d = diagnoses.value.find(x => x.id === p.diagnosisId || x.tradeId === p.id);
                return {
                    coin: p.symbol, id: p.id, from: p.source, ...(p.simulated ? { simulated: true } : {}), direction: p.direction, entry: p.entry, stop: p.stop, targets: p.targets,
                    status: p.status, bestR: p.mfeR, worstR: p.maeR, openedAt: iso(p.openedAt), closedAt: iso(p.closedAt),
                    // A refused one carries placeholder answers, not findings.
                    ...(d ? { postMortem: d.refusal ? { refused: d.refusal } : { outcome: d.outcome, rootCause: d.rootCause, lesson: d.lesson, tentative: d.tentative } } : {}),
                };
            });
        },
    },
    declined: {
        about: 'trades the desk looked at and turned down, with the reason and the later grade',
        rows: async (user) => {
            const { rows, error } = (await import('./declineLog')).tryListDeclines(user);
            if (error) throw new Error(error);
            return newestFirst(rows, d => Date.parse(d.createdAt)).map(({ symbol, ...d }) => ({ coin: symbol, ...d }));
        },
    },
    graded_signals: {
        about: 'signals August has graded, one by one, newest first (signal_list has the open ones)',
        stored: user => [`signal_ledger_v1:${user}`],
        rows: async (user) => {
            const [ledger, { harnessOf }] = await Promise.all([import('../signals/signalLedger'), import('../signals/signalTrackRecord')]);
            return newestFirst(ledger.readSignals(user).filter(r => r.resolution), r => r.signal.emittedAt).map(r => ({
                id: r.signal.id, coin: r.signal.coin, direction: r.signal.direction, entry: r.signal.entry, stop: r.signal.stop, target: r.signal.target,
                result: r.status, outcomeR: r.resolution?.outcomeR, harness: harnessOf(r), thesis: r.signal.thesis,
                emittedAt: iso(r.signal.emittedAt), endedAt: iso(ledger.signalEndedAt(r)), gradedAt: iso(r.resolution?.at),
            }));
        },
    },
    refused_signals: {
        about: 'signals the loss protections refused, and what each would have done',
        stored: user => [`signal_ledger_v1:${user}`],
        rows: async (user) => {
            const { foldRefusals, readSignalEvents } = await import('../signals/signalLedger');
            return foldRefusals(readSignalEvents(user)).map(({ refusal: r, status, resolution }) => ({
                id: r.id, coin: r.coin, direction: r.direction, entry: r.entry, stop: r.stop, target: r.target,
                rule: r.rule, reason: r.reason, result: status, wouldBeR: resolution?.outcomeR, emittedAt: iso(r.emittedAt),
            }));
        },
    },
    scans: {
        about: 'coins the screener picked, with the move 4h and 24h later (percent, in the picked direction)',
        stored: user => [`candidate_log_v1:${user}`],
        rows: async (user) => {
            const { readCandidates } = await import('../signals/candidateLog');
            return newestFirst(readCandidates(user), c => c.at).map(c => ({
                coin: c.symbol, direction: c.dir, score: c.score, why: c.why, price: c.px, regime: c.rg, after4h: c.r4h, after24h: c.r24h, at: iso(c.at),
            }));
        },
    },
    rules: {
        about: "trading rules the trader confirmed (desk_rules has the ones the desk taught itself)",
        stored: user => [`active_trading_rules_v1_${user}`],
        rows: async (user, trades) => {
            const { readAllRules, isRuleExpired } = await import('../learning/tradeRules/activeRules');
            return readAllRules(user).map(r => ({
                id: r.id, rule: r.title, when: r.when, action: r.action, direction: r.direction, trades: r.tradeIds?.length ?? 0,
                status: r.status === 'active' && isRuleExpired(r, trades, Date.now()).expired ? 'expired' : r.status, confirmedAt: iso(r.confirmedAtMs), expiresAt: iso(r.expiresAtMs),
            }));
        },
    },
    tasks: {
        about: 'background tasks August is running or has finished, with their last check and report',
        stored: user => [`background_tasks_v1:${user}`],
        rows: async (user) => {
            const { readTasks } = await import('./backgroundTasks');
            return newestFirst(readTasks(user), t => t.createdAt).map(t => ({
                coin: t.symbol, id: t.id, title: t.title, instruction: t.instruction, status: t.status, lastCheck: t.checks?.at(-1)?.note, report: t.report,
                startedAt: iso(t.createdAt), runsUntil: iso(t.untilAt), endedAt: iso(t.endedAt),
            }));
        },
    },
    bots: {
        about: 'the bots and groups on the Agents page',
        stored: user => [`agents_bots_v1_${user}`, `agents_groups_v1_${user}`],
        rows: async () => {
            const { getBots, getGroups } = await import('../agents/agentRoster');
            return [
                ...getBots().map(b => ({ kind: 'bot', id: b.id, name: b.name, title: b.title, about: b.description, model: b.modelId, instructions: b.customPrompt })),
                ...getGroups().map(g => ({ kind: 'group', id: g.id, name: g.name, members: g.memberIds })),
            ];
        },
    },
    chats: {
        about: 'desk chats and saved conversations; read one with august read / august_read and its id (recall_chat searches them all)',
        files: user => [`trade_chat_sessions_v1_${user}`],
        rows: async () => {
            const snap = (await import('./chatStore')).getSnapshot();
            const { savedConversations, wholeChat } = await import('./savedChats');
            const saved = savedConversations();
            const open = new Set(snap.sessions.map(s => s.conversationId));
            return newestFirst([
                ...snap.sessions.map(s => ({
                    id: s.id, title: s.title, ...(s.symbol ? { coin: s.symbol } : {}), ...(s.botId ? { bot: s.botId } : {}), messages: wholeChat(s, saved).length, at: s.updatedAt,
                    onScreen: s.id === snap.activeId, running: !!snap.running[s.id] || !!(s.conversationId && snap.conversationRunning[s.conversationId]),
                })),
                ...saved.filter(c => !open.has(c.id)).map(c => ({
                    id: c.id, title: c.title, messages: c.messages.length, at: c.timestamp, onScreen: false, running: !!snap.conversationRunning[c.id],
                })),
            ], c => c.at).map(({ at, ...c }) => ({ ...c, updatedAt: iso(at) }));
        },
    },
    waiting: {
        about: "proposals that wait for the trader's yes or no (a trade card is in its chat)",
        stored: user => [`memory_amendments_v1:${user}`, 'desk_tools_forged_v1'],
        files: user => [`harness_optimization_v1_${user}`],
        rows: async (user) => {
            const [risk, ai, strategy, settle, action, session, harness, rules, notes, forge, notebook, facts] = await Promise.all([
                import('./riskChangeProposal'), import('./aiSettingProposal'), import('./strategyActivation'), import('./settlementCorrection'),
                import('./tradeActionProposal'), import('./sessionPlan'), import('../selfMod/promptRevision/store'),
                import('../learning/tradeRules/ruleProposals'), import('../learning/memoryAmendments'), import('../tools/forgedTools/forgedToolStore'),
                import('../learning/notebook/notebookState'), import('../learning/facts/readFacts'),
            ]);
            const { files, folders } = notebook.getMemoryFiles();
            const noteName = (fileId: string): string => {
                const file = files.find(f => f.id === fileId);
                const isFact = folders.find(f => f.id === file?.folderId)?.name === 'facts';
                const fact = file && isFact ? facts.getProfileMemory(file.name.replace(/\.md$/i, ''), user) : undefined;
                return file && (!isFact || (fact && !fact.sensitive)) ? file.name : 'a private or deleted note';
            };
            const revision = (await harness.loadPromptRevisions(user))?.proposal;
            return [
                ...risk.openRiskChanges().map(p => ({ kind: 'risk change', ...p })),
                ...ai.AI_SETTING_TARGETS.flatMap(t => ai.pendingAiSettingChange(t) ?? []).map(p => ({ kind: 'AI setting', ...p })),
                ...strategy.openStrategyActivations().map(p => ({ kind: 'strategy', ...p })),
                ...settle.openSettlementCorrections().map(p => ({ kind: 'trade correction', ...p })),
                ...action.openTradeActionProposals().map(({ kind, ...p }) => ({ kind: 'trade action', action: kind, ...p })),
                ...session.openSessionPlans().map(p => ({ kind: 'session plan', ...p })),
                ...rules.openRuleProposals().map(p => ({ kind: 'trading rule', id: p.id, title: p.title, when: p.when, action: p.action, direction: p.direction, reason: p.reason })),
                ...notes.listAmendments('pending').map(a => ({ kind: 'note correction', id: a.id, note: noteName(a.fileId), change: a.kind, by: a.proposedBy })),
                // Name and purpose only: a proposed tool can carry a key in its address or headers.
                ...forge.loadForgedTools().filter(t => t.status === 'candidate').map(t => ({ kind: 'new tool', id: t.id, name: t.proposal.name, about: t.proposal.description })),
                ...(revision && (revision.status === 'pending' || revision.status === 'revert-recommended')
                    ? [{ kind: 'prompt revision', id: revision.id, status: revision.status, promptId: revision.promptId, reason: revision.reason, change: addedText(revision.before, revision.after) }]
                    : []),
            ];
        },
    },
    activity: {
        about: 'what August and outside agents changed on their own, newest first',
        files: user => [`autonomy_ledger_v1_${user}`],
        rows: async (user) => {
            const [{ listAutonomyRecords }, { getProfileMemory }] = await Promise.all([import('./autonomyLedger'), import('../learning/facts/readFacts')]);
            return newestFirst(await listAutonomyRecords(user), r => r.at)
                .map(r => ({ at: iso(r.at), by: r.subsystem, what: aboutNote(r.undo, slug => getProfileMemory(slug, user)) ?? r.summary, ...(r.undoneAt ? { undoneAt: iso(r.undoneAt) } : {}) }));
        },
    },
    settings: {
        about: 'the risk limits in force and trading settings, and how freely August may act on its own',
        whole: true,
        rows: async (user) => {
            const { getAutonomyMode } = await import('./autonomySettings');
            const saved = getHarnessSettings();
            // The guard fields are unset until the trader changes one: tell what applies.
            const guard = getSessionGuardConfig();
            return Object.entries({
                // 0 is how these two say the trader has not set them.
                ...saved, equityUsd: saved.equityUsd || 'not set', riskAmountUsd: saved.riskAmountUsd || 'not set', guardPreset: saved.guardPreset ?? 'default', guardDailyLossPct: Math.round(guard.dailyLossLimitPct * 1e4) / 100, guardMaxTradesPerDay: guard.maxTradesPerDay,
                guardStreakPause: guard.lossStreakPause, guardPostLossCooldownMin: guard.postLossCooldownMin, autonomyMode: getAutonomyMode(user),
            }).filter(([, value]) => value !== undefined).map(([setting, value]) => ({ setting, value }));
        },
    },
    lessons: {
        about: 'lessons from past trades that still gather evidence before they become a rule',
        stored: user => [`candidate_lessons_v1_${user}`],
        rows: async (user) => {
            const { readCandidateLessons } = await import('../learning/tradeRules/candidateLessons');
            return readCandidateLessons(user).filter(l => !l.promotedRuleId).map(l => ({
                id: l.id, lesson: l.lesson, when: l.when, action: l.action, trades: l.tradeIds.length, updatedAt: l.updatedAt,
            }));
        },
    },
};

export const DESK_STATE_SECTIONS: readonly string[] = Object.keys(SECTIONS);
/** The storage keys checked before a section answers (a test holds them to their owners). */
export const deskStateKeys = (user: string): string[] => [...new Set(Object.values(SECTIONS).flatMap(s => [...(s.stored?.(user) ?? []), ...(s.files?.(user) ?? [])]))];

/** The rest of the desk, and the tool that reads it. */
const ELSEWHERE: Record<string, string> = {
    'trade journal': 'get_trade_log', 'risk and losing streaks': 'risk_state', 'open signals': 'signal_list', 'graded record': 'signal_track_record',
    'paper account': 'paper_account', 'rules the desk taught itself': 'desk_rules', 'goals': 'list_goals', 'memory notes': 'get_notebook_map, read_memory',
    'skills': 'skill_index, skill_view', 'changes August made to itself': 'list_self_changes', 'past chats': 'recall_chat', 'chart on screen': 'get_chart_view',
};

const read = async (section: Section, user: string, trades: number): Promise<Row[]> => {
    await assertReadable(section, user);
    return section.rows(user, trades);
};
/** A row's coins: most have one, a session plan has its pairs, a setting none. */
const coinsOf = (row: Row): string[] =>
    [row.coin, ...(Array.isArray(row.focusPairs) ? row.focusPairs : [])].filter((c): c is string => typeof c === 'string' && !!c).map(askedCoin);

export const deskState = async (ask: { section?: string; coin?: string; limit?: number }, trades = 0): Promise<Row> => {
    const user = getActiveUsername();
    const name = (ask.section ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (!name) {
        const sections = await Promise.all(Object.entries(SECTIONS).map(async ([section, s]) => {
            // One unreadable store must not hide the others, nor read as empty.
            const count = await read(s, user, trades).then(r => r.length, () => 'could not be read');
            return { section, count, about: s.about };
        }));
        return { sections, elsewhere: ELSEWHERE, notShared: 'API keys, provider settings and private notes', note: 'Ask again with a section to read it.' };
    }
    const section = Object.hasOwn(SECTIONS, name) ? SECTIONS[name] : undefined;
    if (!section) return { error: `no section "${name}"; use one of ${DESK_STATE_SECTIONS.join(', ')}` };
    let all: Row[];
    try {
        all = await read(section, user, trades);
    } catch {
        return { section: name, error: `August could not read what it saved for ${name}. This does not mean there is none.` };
    }
    const coin = ask.coin ? askedCoin(ask.coin) : '';
    const found = coin ? all.filter(r => coinsOf(r).includes(coin)) : all;
    const withoutCoin = coin ? all.filter(r => coinsOf(r).length === 0).length : 0;
    const limit = section.whole ? all.length : Math.max(1, Math.min(MAX_LIMIT, Math.floor(ask.limit || DEFAULT_LIMIT)));
    const { rows, notListed } = fitRows(section.whole ? found : found.map(r => clip(r) as Row), limit);
    return {
        section: name, about: section.about, ...(coin ? { coin } : {}), total: found.length, rows,
        ...(notListed > 0 ? { notListed } : {}), ...(withoutCoin > 0 ? { withoutCoin } : {}),
    };
};
