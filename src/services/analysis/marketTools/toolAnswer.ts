/** The answer every market tool gives: the same fields, whether it worked or not. A tool never throws. */

export type EvidenceLevel = 'structural' | 'documented' | 'folklore';

export interface MarketToolEnvelope<T> {
    tool: string;
    /** Milliseconds. Nothing after this time was read. */
    asof: number;
    /** The same time as text, in UTC. */
    checkedAt: string;
    symbol: string;
    tf: string;
    params: Record<string, unknown>;
    data_quality: {
        available: boolean;
        bars_used: number;
        notes: string[];
        reason?: string;
    };
    values: T | null;
    /** In ATRs of the tool's own timeframe. */
    distances_atr: Record<string, number | null>;
    evidence_level: EvidenceLevel;
    one_line_summary: string;
}

/** What stays the same in every answer of one call. A tool may still add notes while it works. */
export interface ToolCall {
    tool: string;
    asof: number;
    symbol: string;
    tf: string;
    params: Record<string, unknown>;
    notes: string[];
    evidence: EvidenceLevel;
}

interface ToolResult<T> {
    values: T;
    summary: string;
    distancesAtr?: Record<string, number | null>;
    /** When they say more than the parameters of the call. */
    params?: Record<string, unknown>;
    /** Why the values are not usable, if they are not. */
    reason?: string;
}

const envelope = <T,>(call: ToolCall, barsUsed: number, result: ToolResult<T | null>): MarketToolEnvelope<T> => ({
    tool: call.tool,
    asof: call.asof,
    checkedAt: new Date(call.asof).toISOString(),
    symbol: call.symbol,
    tf: call.tf,
    params: result.params ?? call.params,
    data_quality: {
        available: result.values !== null && result.reason === undefined,
        bars_used: barsUsed,
        notes: call.notes,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
    },
    values: result.values,
    distances_atr: result.distancesAtr ?? {},
    evidence_level: call.evidence,
    one_line_summary: result.values === null ? (result.reason ?? 'unavailable') : result.summary,
});

export const answer = <T,>(call: ToolCall, barsUsed: number, result: ToolResult<T>): string =>
    JSON.stringify(envelope(call, barsUsed, result));

/** No values, and why. */
export const refuse = (call: ToolCall, barsUsed: number, reason: string): string =>
    JSON.stringify(envelope(call, barsUsed, { values: null, summary: '', reason }));

const FEED_DOWN = 'candle fetch failed — retry once; if it fails again the feed is down, treat the read as UNKNOWN and say so rather than inferring a level';

export const fetchFailed = (call: ToolCall, error: unknown, reason: string = FEED_DOWN): string =>
    refuse({ ...call, notes: [...call.notes, `fetch failed: ${(error as Error).message}`] }, 0, reason);

export const FUTURES_VENUE = 'venue: binance-usdtm-futures';

export const round2 = (v: number): number => Math.round(v * 100) / 100;
/** 6 significant digits, which fits both large and very small prices. */
export const roundPrice = (v: number): number => Number(v.toPrecision(6));
/** How far apart two prices are, in ATRs. */
export const atrsBetween = (a: number, b: number, atr: number): number => round2(Math.abs(a - b) / atr);
