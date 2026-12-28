import { paperAccountSnapshot } from '../../../paper/PaperBrokerService';
import { getTradeSupervisorStatus } from '../../../paper/paperTradeSupervisor';
import {
    currentWatchCursor, getBtcMove5mPct, getRecentTradeWatchEvents, getTrackedLiveMarks, readProfileWatchConfig,
    waitForTradeWatchEvents, writeProfileWatchConfig,
} from '../../../paper/paperTradeWatchBus';
import { computePositionMetrics, type PaperTradeWatchConfig } from '../../../paper/paperTradeWatchCore';
import { asString } from '../internal';
import { rejectedResult } from '../toolResults';
import type { DeskToolContext, DeskToolHandlers } from '../types';
import { resolveExistingTargetProfile } from './targetProfile';

/** `paper_watch`: what happens to open paper trades, and the settings of August's supervisor for them. */

const DEFAULT_WAIT_SEC = 45;
const DEFAULT_EVENTS = 20;
const MAX_EVENTS = 30;

/** The open trades and waiting orders of one profile, without the parts that only `paper_account` needs. */
const accountRead = async (username: string): Promise<object> => {
    const view = await paperAccountSnapshot(username);
    const marks = getTrackedLiveMarks();
    return {
        equityUsd: view.equity,
        openPositionsCount: view.openPositions.length,
        pendingOrdersCount: view.pendingOrders.length,
        openPositions: view.openPositions.map(position => {
            const { id, symbol, side, leverage, entryPrice, stopLoss, takeProfits } = position;
            const base = { id, symbol, side, leverage, entryPrice, stopLoss, takeProfits };
            const markPrice = marks[symbol.toUpperCase()];
            if (!markPrice) return base;
            const { unrealizedPnlUsd, unrealizedR } = computePositionMetrics(position, markPrice);
            return {
                ...base, markPrice,
                unrealizedPnlUsd: Number(unrealizedPnlUsd.toFixed(2)),
                unrealizedR: unrealizedR === null ? null : Number(unrealizedR.toFixed(3)),
            };
        }),
        pendingOrders: view.pendingOrders.map(({ id, symbol, side, leverage, limitPrice, stopLoss, takeProfits }) =>
            ({ id, symbol, side, leverage, limitPrice, stopLoss, takeProfits })),
    };
};

/** Why these settings may not be changed now, or null. The supervisor closes paper trades by itself, as an order does. */
const whyNotConfigure = (context: DeskToolContext): string | null => {
    if (context.planMode === true) return 'locked in read-only Plan Mode.';
    if (context.untrustedSeen) return 'blocked on turns that read untrusted external content.';
    if (context.allowedTools && !context.allowedTools.includes('paper_order')) {
        return 'changing supervisor settings requires full access.';
    }
    return null;
};

const settingsFrom = (args: Record<string, unknown>): Partial<PaperTradeWatchConfig> => {
    const { enabled, auto_manage: autoManage, candle_review_tf: tf, btc_shock_pct: btc, min_cooldown_sec: cooldown } = args;
    return {
        ...(typeof enabled === 'boolean' ? { enabled } : {}),
        ...(typeof autoManage === 'boolean' ? { autoManage } : {}),
        ...(tf === '5m' || tf === '15m' ? { candleReviewTf: tf } : {}),
        ...(typeof btc === 'number' ? { btcShockPct: btc } : {}),
        ...(typeof cooldown === 'number' ? { minCooldownSec: cooldown } : {}),
    };
};

const configure = async (args: Record<string, unknown>, username: string, context: DeskToolContext): Promise<object> => {
    const config = writeProfileWatchConfig(settingsFrom(args), username);
    const { appendAutonomyRecord } = await import('../../../trade/autonomyLedger');
    appendAutonomyRecord({
        subsystem: 'agent',
        summary: `${context.sessionId ?? 'agent'} configured paper_watch (${username}): enabled=${config.enabled}, autoManage=${config.autoManage}, tf=${config.candleReviewTf}`,
        undo: { kind: 'none' },
    });
    return {
        ok: true, kind: 'paper_watch_config', profile: username, config,
        supervisor: await getTradeSupervisorStatus(username),
    };
};

export const paperWatchTools: DeskToolHandlers = {
    async paper_watch(call, context) {
        const args = call.arguments;
        const action = asString(args.action).trim() || 'status';
        if (action !== 'wait' && action !== 'status' && action !== 'configure') {
            return rejectedResult(call, `paper_watch rejected: unknown action "${action}" (expected wait, status, or configure).`);
        }
        const isAll = action !== 'configure' && asString(args.profile).trim().toLowerCase() === 'all';
        const target = isAll
            ? { ok: true as const, username: 'all' }
            : await resolveExistingTargetProfile(args.profile, context.profileUsername);
        if (!target.ok) return rejectedResult(call, `paper_watch rejected: ${target.error}`);
        const profile = target.username;

        if (action === 'configure') {
            const objection = whyNotConfigure(context);
            return objection
                ? rejectedResult(call, `paper_watch configure rejected: ${objection}`)
                : { content: JSON.stringify(await configure(args, profile, context)) };
        }

        const symbol = asString(args.symbol).trim().toUpperCase() || undefined;
        const sinceSeq = typeof args.since_seq === 'number' ? args.since_seq : undefined;
        const live = async (): Promise<object> => ({
            btcMove5mPct: getBtcMove5mPct(),
            liveMarks: getTrackedLiveMarks(),
            ...(isAll ? {} : await accountRead(profile)),
        });
        if (action === 'wait') {
            const seconds = typeof args.timeout_sec === 'number' ? args.timeout_sec : DEFAULT_WAIT_SEC;
            const events = await waitForTradeWatchEvents({
                profile, symbol, sinceSeq, timeoutMs: seconds * 1000, signal: context.signal,
            });
            return {
                content: JSON.stringify({
                    ok: true, kind: 'paper_watch_events', profile, ...(symbol ? { symbol } : {}), ...events, ...await live(),
                }),
            };
        }
        const limit = typeof args.limit === 'number' ? Math.min(MAX_EVENTS, args.limit) : DEFAULT_EVENTS;
        return {
            content: JSON.stringify({
                ok: true,
                kind: 'paper_watch_status',
                profile,
                ...(symbol ? { symbol } : {}),
                cursor: currentWatchCursor(),
                config: isAll ? null : readProfileWatchConfig(profile),
                supervisor: await getTradeSupervisorStatus(isAll ? undefined : profile),
                ...await live(),
                recentEvents: getRecentTradeWatchEvents({ profile, symbol, sinceSeq, limit }),
            }),
        };
    },
};
