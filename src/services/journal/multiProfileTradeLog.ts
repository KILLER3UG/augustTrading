/**
 * multiProfileTradeLog — canonical cross-profile Trade Log aggregator and
 * strategy-edge analyzer shared by BOTH the Journal UI (`useMultiProfileTrades`)
 * and the `get_trade_log` desk tool.
 *
 * Lets any agent (Gemini, Claude, Codex, or the local desk seat) inspect trades
 * across one profile or ALL profiles (`profile: "all"`), see which strategies
 * are winning (to replicate) and which are losing (to invert or avoid, with
 * explicit sample-size honesty), and read saved post-mortem lessons.
 */

import { TradeOutcome } from '../../types/enums';
import type { LoggedTrade } from '../../types/trade';
import type { PaperAccount, PaperPosition } from '../paper/paperCore';
import { getPaperAccount } from '../paper/PaperBrokerService';
import { mergePaperSettlements } from '../paper/paperJournal';
import { getAllUsernames, getUserProfile } from '../infrastructure/dbService';
import { fmtChartPrice } from '../../utils/axisPriceFormat';

const LEGACY_SKIP_STRATEGIES = new Set(['', 'paper_broker_simulation', 'Paper position']);

/** Convert a live open paper position into a PENDING simulated LoggedTrade so
 *  currently open positions across every profile are visible in Trade Log.
 *  Never fabricates a closed `paper` receipt or `Partial` badge for untouched
 *  positions (`closedQty === 0`). */
export const openPositionToLoggedTrade = (pos: PaperPosition, username: string): LoggedTrade => ({
    id: `paper-open:${username}:${pos.id}`,
    profileUsername: username,
    source: 'manual',
    simulated: true,
    outcome: TradeOutcome.PENDING,
    timestamp: new Date(pos.openedAt).toISOString(),
    decidedAt: new Date(pos.openedAt).toISOString(),
    leverage: pos.leverage,
    ...(pos.closedQty > 0 ? { paperStillOpen: true } : {}),
    analysis: {
        coinName: pos.symbol,
        direction: pos.side === 'long' ? 'Long' : 'Short',
        confidence: 'Medium',
        probability: 50,
        strategy: pos.notes?.strategy ?? 'Paper position',
        activeStrategies: pos.notes?.strategy ? [pos.notes.strategy] : [],
        marketConditions: { pattern: '', candleBehavior: '', timeframeAlignment: '', rsi: '', macd: '', sentiment: '' },
        keyLevels: { support: [], resistance: [] },
        entryPoints: [{ price: fmtChartPrice(pos.entryPrice), description: 'Paper fill' }],
        stopLoss: fmtChartPrice(pos.stopLoss),
        takeProfit: pos.takeProfits.map((tp, i) => ({ price: fmtChartPrice(tp), percentage: `TP${i + 1}` })),
        historicalCorrelation: '',
        simulated: true,
        tradeType: 'swing',
    },
});

const prefixIfForeign = (row: LoggedTrade, username: string, isActiveProfile: boolean): LoggedTrade => {
    if (isActiveProfile) return { ...row, profileUsername: username };
    const id = row.id.startsWith('profile:') || row.id.startsWith('paper-open:') || row.id.startsWith('paper-closed:')
        ? row.id
        : `profile:${username}:${row.id}`;
    return { ...row, id, profileUsername: username };
};

/** Merge one profile's journal rows with its authoritative paper ledger
 *  (upgrading partial closes through canonical `mergePaperSettlements`) and
 *  append any untouched open positions, stamping `profileUsername` on every row. */
export const mergeProfileTrades = (
    username: string,
    journalRows: readonly LoggedTrade[],
    account: PaperAccount | null,
    isActiveProfile = true,
): LoggedTrade[] => {
    if (!account) {
        return journalRows.map(t => prefixIfForeign(t, username, isActiveProfile));
    }

    const openPosIds = new Set(account.positions.map(p => p.id));
    const settlements = [...account.closedTrades, ...(account.pastTrades ?? [])];
    const lessonByPos = new Map<string, string>();
    const strategyByPos = new Map<string, string>();
    for (const s of settlements) {
        if (s.notes?.lesson?.trim() && !lessonByPos.has(s.positionId)) lessonByPos.set(s.positionId, s.notes.lesson.trim());
        if (s.notes?.strategy?.trim() && !strategyByPos.has(s.positionId)) strategyByPos.set(s.positionId, s.notes.strategy.trim());
    }
    const merged = mergePaperSettlements([...journalRows], settlements, openPosIds);

    const existingPosIds = new Set<string>();
    const stamped = merged.map(t => {
        const pid = t.paper?.positionId;
        if (pid) existingPosIds.add(pid);
        const lesson = pid ? lessonByPos.get(pid) : undefined;
        const noteStrat = pid ? strategyByPos.get(pid) : undefined;
        const enriched: LoggedTrade = {
            ...t,
            ...(!t.postMortem && lesson ? { postMortem: lesson } : {}),
            ...(noteStrat && LEGACY_SKIP_STRATEGIES.has((t.analysis?.strategy ?? '').trim())
                ? { analysis: { ...t.analysis, strategy: noteStrat, activeStrategies: [noteStrat] } }
                : {}),
        };
        const isInJournal = journalRows.some(j => j.id === t.id);
        if (!isInJournal && pid) {
            return { ...enriched, id: `paper-closed:${username}:${pid}`, profileUsername: username };
        }
        return prefixIfForeign(enriched, username, isActiveProfile);
    });

    const openOnly: LoggedTrade[] = [];
    for (const pos of account.positions) {
        if (existingPosIds.has(pos.id)) continue;
        openOnly.push(openPositionToLoggedTrade(pos, username));
    }
    return [...openOnly, ...stamped];
};

const tradeTimeMs = (t: LoggedTrade): number => {
    const ms = Date.parse(t.outcomeResolvedAt || t.timestamp || t.decidedAt || '');
    return Number.isFinite(ms) ? ms : 0;
};

/** Load merged journal + paper trades for either `'all'` profiles or one named profile. */
export const loadProfileTrades = async (
    scopeProfile: string,
    activeUsername: string,
    activeTrades: readonly LoggedTrade[] = [],
): Promise<{ scope: string; profiles: string[]; trades: LoggedTrade[] }> => {
    const cleanScope = scopeProfile.trim();
    const known = await getAllUsernames().catch(() => [activeUsername]);
    const ordered = [
        activeUsername,
        ...known.filter(u => u.toLowerCase() !== activeUsername.toLowerCase()).sort((a, b) => a.localeCompare(b)),
    ];

    if (cleanScope.toLowerCase() === 'all') {
        const perProfile = await Promise.all(ordered.map(async u => {
            const isAct = u.toLowerCase() === activeUsername.toLowerCase();
            const [prof, acct] = await Promise.all([
                isAct ? Promise.resolve(null) : getUserProfile(u).catch(() => null),
                getPaperAccount(u).catch(() => null),
            ]);
            const rows = isAct ? activeTrades : (prof?.tradeLog ?? []);
            return mergeProfileTrades(u, rows, acct, isAct);
        }));
        const trades = perProfile.flat().sort((a, b) => tradeTimeMs(b) - tradeTimeMs(a));
        return { scope: 'all', profiles: ordered, trades };
    }

    const canonical = ordered.find(u => u.toLowerCase() === cleanScope.toLowerCase()) ?? cleanScope;
    const isAct = canonical.toLowerCase() === activeUsername.toLowerCase();
    const [prof, acct] = await Promise.all([
        isAct ? Promise.resolve(null) : getUserProfile(canonical).catch(() => null),
        getPaperAccount(canonical).catch(() => null),
    ]);
    const rows = isAct ? activeTrades : (prof?.tradeLog ?? []);
    const trades = mergeProfileTrades(canonical, rows, acct, isAct).sort((a, b) => tradeTimeMs(b) - tradeTimeMs(a));
    return { scope: canonical, profiles: [canonical], trades };
};

export interface StrategyEdgeEntry {
    strategy: string;
    direction: 'Long' | 'Short' | 'Neutral';
    oppositeDirection: 'Long' | 'Short' | null;
    trades: number;
    wins: number;
    losses: number;
    breakevens: number;
    winRatePct: number;
    netUsd: number;
    avgR: number | null;
    profiles: string[];
    symbols: string[];
    sampleCaution: boolean;
    action: 'REPEAT_STRATEGY' | 'INVERT_OR_AVOID' | 'NEUTRAL';
    guidance: string;
}

export interface StrategyEdgeReport {
    decidedTrades: number;
    openTrades: number;
    winnersToRepeat: StrategyEdgeEntry[];
    losersToInvertOrAvoid: StrategyEdgeEntry[];
    recentLessons: Array<{
        profile: string;
        symbol: string;
        direction: string;
        outcome: string;
        strategy: string;
        lesson: string;
    }>;
    note: string;
}

const strategyNameOf = (t: LoggedTrade): string => {
    const candidates = [
        (t.analysis?.activeStrategies ?? [])[0],
        t.analysis?.strategy,
        t.analysis?.detectedPatternFamily,
        t.paper?.skillSlug,
    ];
    for (const c of candidates) {
        const trimmed = (c ?? '').trim();
        if (trimmed && !LEGACY_SKIP_STRATEGIES.has(trimmed)) return trimmed;
    }
    return 'Unspecified setup';
};

const fmtSignedUsd = (n: number): string => `${n >= 0 ? '+' : '-'}$${Math.abs(n).toFixed(2)}`;

const directionOf = (t: LoggedTrade): 'Long' | 'Short' | 'Neutral' => {
    const raw = (t.analysis?.direction ?? t.paper?.side ?? '').toLowerCase();
    if (raw === 'long') return 'Long';
    if (raw === 'short') return 'Short';
    return 'Neutral';
};

const oppositeOf = (dir: 'Long' | 'Short' | 'Neutral'): 'Long' | 'Short' | null =>
    dir === 'Long' ? 'Short' : dir === 'Short' ? 'Long' : null;

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * Summarize winning strategies (to replicate) and losing strategies/directions
 * (to invert or avoid) across a trade log, plus saved post-mortem lessons.
 */
export const buildStrategyEdgeReport = (trades: readonly LoggedTrade[]): StrategyEdgeReport => {
    const openTrades = trades.filter(t => t.outcome === TradeOutcome.PENDING).length;
    const decided = trades.filter(t =>
        t.outcome === TradeOutcome.WIN || t.outcome === TradeOutcome.LOSS || t.outcome === TradeOutcome.BREAKEVEN,
    );

    const groups = new Map<string, LoggedTrade[]>();
    for (const t of decided) {
        const key = `${strategyNameOf(t)}||${directionOf(t)}`;
        const arr = groups.get(key);
        if (arr) arr.push(t);
        else groups.set(key, [t]);
    }

    const entries: StrategyEdgeEntry[] = [];
    for (const rows of groups.values()) {
        const strategy = strategyNameOf(rows[0]);
        const direction = directionOf(rows[0]);
        const oppositeDirection = oppositeOf(direction);
        const wins = rows.filter(r => r.outcome === TradeOutcome.WIN).length;
        const losses = rows.filter(r => r.outcome === TradeOutcome.LOSS).length;
        const breakevens = rows.filter(r => r.outcome === TradeOutcome.BREAKEVEN).length;
        const netUsd = round2(rows.reduce((s, r) => s + (r.pnlAmount ?? r.paper?.netPnlUsd ?? 0), 0));
        const rValues = rows
            .map(r => r.netR ?? r.realizedR ?? r.paper?.rMultiple)
            .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
        const avgR = rValues.length > 0 ? round2(rValues.reduce((s, v) => s + v, 0) / rValues.length) : null;
        const winRatePct = rows.length > 0 ? round2((wins / rows.length) * 100) : 0;
        const profiles = Array.from(new Set(rows.map(r => r.profileUsername).filter((p): p is string => Boolean(p))));
        const symbols = Array.from(new Set(rows.map(r => r.analysis?.coinName).filter((s): s is string => Boolean(s))));
        const sampleCaution = rows.length < 5;

        let action: StrategyEdgeEntry['action'] = 'NEUTRAL';
        let guidance = 'Mixed results — verify structure and order-flow gates before acting.';
        const positiveEdge = netUsd > 0 || (netUsd === 0 && (avgR !== null ? avgR > 0 : wins > losses));
        const negativeEdge = netUsd < 0 || (netUsd === 0 && (avgR !== null ? avgR < 0 : losses > wins));
        if (positiveEdge) {
            action = 'REPEAT_STRATEGY';
            guidance = `Winning setup (${wins}W/${losses}L, ${fmtSignedUsd(netUsd)}). Replicate this ${direction} playbook when AMT location + order-flow confirmation align${sampleCaution ? ' (small sample n<5 — still verify gates)' : ''}.`;
        } else if (negativeEdge) {
            action = 'INVERT_OR_AVOID';
            const flip = oppositeDirection ? `consider the opposite (${oppositeDirection})` : 'avoid repeating';
            guidance = `Losing setup (${wins}W/${losses}L, ${fmtSignedUsd(netUsd)}). Do not repeat blindly; avoid this entry or ${flip} only if HTF structure + opposite order-flow absorption confirm${sampleCaution ? ' (small sample n<5 — verify before inverting)' : ''}.`;
        }

        entries.push({
            strategy,
            direction,
            oppositeDirection,
            trades: rows.length,
            wins,
            losses,
            breakevens,
            winRatePct,
            netUsd,
            avgR,
            profiles,
            symbols,
            sampleCaution,
            action,
            guidance,
        });
    }

    const winnersToRepeat = entries
        .filter(e => e.action === 'REPEAT_STRATEGY')
        .sort((a, b) => b.netUsd - a.netUsd || b.wins - a.wins);
    const losersToInvertOrAvoid = entries
        .filter(e => e.action === 'INVERT_OR_AVOID')
        .sort((a, b) => a.netUsd - b.netUsd || b.losses - a.losses);

    const recentLessons: StrategyEdgeReport['recentLessons'] = [];
    const sortedForLessons = [...trades].sort((a, b) => tradeTimeMs(b) - tradeTimeMs(a));
    for (const t of sortedForLessons) {
        const text = (t.postMortem || '').trim();
        if (!text) continue;
        recentLessons.push({
            profile: t.profileUsername || 'active',
            symbol: t.analysis?.coinName || 'UNKNOWN',
            direction: directionOf(t),
            outcome: t.outcome,
            strategy: strategyNameOf(t),
            lesson: text.length > 260 ? `${text.slice(0, 257)}…` : text,
        });
        if (recentLessons.length >= 8) break;
    }

    return {
        decidedTrades: decided.length,
        openTrades,
        winnersToRepeat,
        losersToInvertOrAvoid,
        recentLessons,
        note: 'Replicate winners only when live AMT/order-flow gates hold; never blindly invert a single n<5 loss without opposing absorption/structure confirmation.',
    };
};
