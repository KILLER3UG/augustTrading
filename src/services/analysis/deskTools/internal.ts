import { DeskToolCall, DeskToolContext } from './types';
import { DESK_TOOL_DEFINITIONS } from './definitions';
import { seatAllows } from './seatGrant';
import { DEFAULT_SYMBOL } from '../../../config/exchangeEndpoints';
import { MARKET_TOOLS } from '../deskToolShared';
import { normalizeSymbol } from '../MarketDataService';
import { formatFormingCandleLine, formatLiveMarkStamp, type FormingCandle } from '../../trade/tradeChatContext';
import { liveMarkForSymbol } from '../../trade/symbolMark';
import { type SeatToolGrant } from '../../../utils/toolKinds';

/** Reads arguments and live prices for the desk tool handlers. */

/** The market tools load on first use, to keep the startup code small. Always go through here. */
export const importMarketTools = (): Promise<typeof import('../marketTools')> => import('../marketTools');

export const asString = (value: unknown, fallback = ''): string => {
    // Keep booleans as text. Turned into the fallback, `simulated: true` would return real trades.
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    return typeof value === 'string' && value.trim() ? value.trim() : fallback;
};

export const asSymbol = (value: unknown, fallback: string): string => {
    const raw = asString(value, fallback) || fallback || 'BTCUSDT';
    try {
        return normalizeSymbol(raw);
    } catch {
        return raw.toUpperCase().endsWith('USDT') ? raw.toUpperCase() : `${raw.toUpperCase()}USDT`;
    }
};

export const resolvedSymbolField = (call: DeskToolCall, fallback: string): { symbol?: string } => {
    if (!MARKET_TOOLS.has(call.name)) return {};
    return { symbol: asSymbol(call.arguments?.symbol, fallback) };
};

/** A list argument, also when the model sent it as JSON text. Undefined when absent, null when it isn't a list. */
export const goalArrayArg = (value: unknown): unknown[] | undefined | null => {
    if (value === undefined) return undefined;
    if (Array.isArray(value)) return value;
    if (typeof value === 'string') {
        try {
            const parsed: unknown = JSON.parse(value);
            return Array.isArray(parsed) ? parsed : null;
        } catch {
            return null;
        }
    }
    return null;
};

/** The tools a goal may use. They must exist, and be tools that this seat already has. */
export const goalToolPolicyArg = (value: unknown, seat: SeatToolGrant | undefined):
    | { ok: true; tools?: string[] }
    | { ok: false; error: string } => {
    if (value === undefined) return { ok: true };
    if (!Array.isArray(value)) return { ok: false, error: 'allowed_tools must be an array of tool names' };
    const catalog = new Set(DESK_TOOL_DEFINITIONS.map(d => d.function.name));
    const tools = [...new Set(value.map(String).map(s => s.trim()).filter(Boolean))];
    for (const tool of tools) {
        if (!catalog.has(tool)) return { ok: false, error: `"${tool}" is not a desk tool` };
        if (!seatAllows(seat, tool)) {
            return { ok: false, error: `"${tool}" is not available on this seat; a goal can only narrow the tools it already has` };
        }
    }
    return { ok: true, tools };
};

/** The price of the coin on the chart, whichever coin that is: read now when possible, else from the start of the turn. */
const liveMarkOf = (context: DeskToolContext): number | null =>
    context.getLiveMarkPrice?.() ?? context.liveMarkPrice ?? null;

/**
 * The live price of `symbol`, never another coin's. Each price is paired with the coin it was read for: the one on the
 * chart now for a live read, else the coin at the start of the turn. The start price is not used when a live read
 * exists, because the chart may have switched since. For a coin that isn't on the chart, its own fresh stream price,
 * else null.
 */
export const liveMarkForSymbolOf = (context: DeskToolContext, symbol: string | null | undefined): number | null => {
    const chart = context.getLiveMarkPrice
        ? { symbol: context.getChartSnapshot?.()?.symbol ?? context.defaultSymbol, markPrice: context.getLiveMarkPrice() }
        : { symbol: context.defaultSymbol, markPrice: context.liveMarkPrice };
    return liveMarkForSymbol(symbol, chart);
};

export const liveFormingCandleOf = (context: DeskToolContext): FormingCandle | null =>
    context.getFormingCandle?.() ?? context.formingCandle ?? null;

/** The live price and the forming candle, added after the packet on every call. They are never cached. */
export const packetStamps = (call: DeskToolCall, context: DeskToolContext): string => {
    const fallback = context.defaultSymbol || DEFAULT_SYMBOL;
    const sym = asSymbol(call.arguments?.symbol, fallback);
    let stamps = '';
    const mark = liveMarkOf(context);
    if (typeof mark === 'number' && Number.isFinite(mark) && mark > 0) {
        stamps += `\n\n${formatLiveMarkStamp(mark)}`;
    }
    const forming = liveFormingCandleOf(context);
    if (forming) {
        stamps += `\n\n${formatFormingCandleLine(forming, context.chartInterval)}`;
    }
    if (!stamps) return '';
    return stamps + (sym !== fallback
        ? ` (note: the stamps are the CHART symbol's ${fallback} feed; this packet describes ${sym})`
        : '');
};
