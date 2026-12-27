/**
 * amtSnapshotTool — the `amt_auction_snapshot` desk tool.
 *
 * Fetches closed candles and hands them to the Rust AMT detector. It returns the
 * snapshot JSON itself, because the audit card and the training capture both read
 * its top-level fields. It never computes or fills in a field.
 */

import type { LoggedTrade } from '../../types/trade';
import { TradeOutcome } from '../../types/enums';
import type { Kline } from '../../types/message';
import { isPartlyClosed } from '../../utils/countedResult';
import { computeJournalStats } from '../../utils/journalAnalytics';
import { AMT_SETUP_TIMEFRAMES, AMT_TRIGGER_TIMEFRAMES, intervalMsOf } from '../../utils/chartIntervals';
import { fetchRecentForTools, refusalEnvelope } from '../analysis/marketTools';
import { normalizeSymbol } from '../analysis/marketData/symbols';
import { runAmtSnapshot } from './rustQuantBridge';

const BTC = 'BTCUSDT';
/** 500 half-hour bars are 250 hours: enough for the 1h EMA50 BTC filter to settle. The
 *  trigger series gets as many, because it feeds that filter when the setup is 4h. */
const FILTER_BARS = 500;
const CONTEXT_BARS = 200;
const HOUR_MS = 3_600_000;
/** Hours of BTC a 1h EMA50 needs to forget its seed. */
const BTC_TREND_HOURS = 125;

/** How many BTC trigger bars to read. BTC's 1h trend comes from the setup series, or from
 *  the trigger series when the setup bars are longer than 1h: 500 five-minute bars are only
 *  41 hours, too few for the EMA. (Rust twin: `amt_snapshot.rs` › `btc_trigger_bars`.) */
const btcTriggerBars = (tfSetup: string, tfTrigger: string): number =>
    (intervalMsOf(tfSetup) ?? 0) <= HOUR_MS
        ? FILTER_BARS
        : Math.max(FILTER_BARS, Math.ceil((BTC_TREND_HOURS * HOUR_MS) / (intervalMsOf(tfTrigger) ?? HOUR_MS)));

export interface AmtSnapshotToolOptions {
    tfSetup?: string;
    tfTrigger?: string;
    /** The journal, for the 3-streak pause. */
    trades?: readonly LoggedTrade[];
    asofMs?: number;
    fetchCandles?: (symbol: string, tf: string, limit: number, asofMs: number) => Promise<Kline[]>;
}

const DAY_MS = 86_400_000;

/** Wins (+) or losses (-) in a row, by the time each trade closed. 0 a day after
 *  the last one: the playbook's pause is "stop the day", not until the next win.
 *  Partly closed trades are left out, so a target hit does not end a losing run early. */
export const journalStreak = (trades: readonly LoggedTrade[], asofMs: number): number => {
    const closedAt = (t: LoggedTrade): number => Date.parse(t.outcomeResolvedAt || t.timestamp) || 0;
    const stats = computeJournalStats(trades.filter(t => !isPartlyClosed(t)).sort((a, b) => closedAt(a) - closedAt(b)));
    const lastClose = Math.max(0, ...trades.filter(t => t.outcome === TradeOutcome.WIN || t.outcome === TradeOutcome.LOSS).map(closedAt));
    return asofMs - lastClose <= DAY_MS ? stats.currentStreak : 0;
};

export const runAmtSnapshotTool = async (symbolInput: string, options: AmtSnapshotToolOptions = {}): Promise<string> => {
    const symbol = normalizeSymbol(symbolInput);
    const { tfSetup = '30m', tfTrigger = '15m', trades = [], asofMs = Date.now(), fetchCandles = fetchRecentForTools } = options;
    const refuse = (reason: string): string => JSON.stringify(refusalEnvelope({
        tool: 'amt_auction_snapshot',
        asof: asofMs,
        symbol,
        tf: tfSetup,
        params: { tf_trigger: tfTrigger },
        barsUsed: 0,
        notes: [],
        evidence: 'structural',
        reason,
    }));
    if (!AMT_SETUP_TIMEFRAMES.includes(tfSetup)) return refuse(`setup timeframe "${tfSetup}" is not supported (${AMT_SETUP_TIMEFRAMES.join(', ')})`);
    if (!AMT_TRIGGER_TIMEFRAMES.includes(tfTrigger)) return refuse(`trigger timeframe "${tfTrigger}" is not supported (${AMT_TRIGGER_TIMEFRAMES.join(', ')})`);
    if ((intervalMsOf(tfTrigger) ?? Infinity) > (intervalMsOf(tfSetup) ?? 0)) {
        return refuse(`the trigger timeframe (${tfTrigger}) must not be longer than the setup timeframe (${tfSetup})`);
    }
    try {
        const series = (coin: string, triggerBars: number): Promise<[Kline[], Kline[], Kline[]]> => Promise.all([
            fetchCandles(coin, tfSetup, FILTER_BARS, asofMs),
            fetchCandles(coin, tfTrigger, triggerBars, asofMs),
            fetchCandles(coin, '4h', CONTEXT_BARS, asofMs),
        ]);
        const btcBars = btcTriggerBars(tfSetup, tfTrigger);
        const own = series(symbol, symbol === BTC ? btcBars : FILTER_BARS);
        const [[setup, trigger, fourHour], [btcSetup, btcTrigger, btcFourHour]] = await Promise.all([
            own, symbol === BTC ? own : series(BTC, btcBars),
        ]);
        const streak = journalStreak(trades, asofMs);
        const read = await runAmtSnapshot({
            symbol,
            tfSetup,
            tfTrigger,
            consecutiveWins: Math.max(0, streak),
            consecutiveLosses: Math.max(0, -streak),
            asofMs,
            candles: {
                setup, trigger, four_hour: fourHour,
                btc_setup: btcSetup, btc_trigger: btcTrigger, btc_four_hour: btcFourHour,
            },
        });
        return read.ok ? JSON.stringify(read.snapshot) : refuse(read.reason);
    } catch (error) {
        return refuse(error instanceof Error ? error.message : String(error));
    }
};
