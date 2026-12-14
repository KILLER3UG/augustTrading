import { DeskToolCall, DeskToolContext } from './types';
import { DESK_TOOL_DEFINITIONS } from './definitions';
import { seatAllows } from './guards';
/**
 * Desk tools — live lookups analysts can call before writing the trade brief.
 * Uses existing market services + a keyless web search (DuckDuckGo).
 * Confirmed ToolForge tools (model-authored HTTP recipes, services/tools/
 * toolForge) merge into the same loop via their own hardened executor.
 */

import { DEFAULT_SYMBOL } from '../../../config/exchangeEndpoints';
import { MARKET_TOOLS } from '.././deskToolShared';
// The moved vocabulary is re-exported for the lazy consumers and the
// contract suite: one definition, two addresses.
import { normalizeSymbol } from '.././MarketDataService';
// The market-structure tools ride in LAZY, like the hybrid packet: the cores
// and their adapter stay out of the entry graph until a seat actually calls
// one (O-146 — the entry chunk is over its ratchet; a static import here
// grows it for every boot). Types are erased, so they may import statically.

/** The one lazy door to the market-structure tool adapters. */
import { formatFormingCandleLine, formatLiveMarkStamp, type FormingCandle } from '../../trade/tradeChatContext';
import { liveMarkForSymbol } from '../../trade/symbolMark';
import { type SeatToolGrant } from '../../../utils/toolKinds';

export const asString = (value: unknown, fallback = ''): string => {
    // A model emitting JSON `simulated: true` is not a missing string. Coercing
    // it to the fallback silently reports REAL rows — normalize booleans so
    // downstream parsers decide explicitly.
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

/** A refusal is a FAILED call, not a receipt. The transcript header
 *  (`(error)`), the "rejected" ToolAction chip and the panel narration all
 *  already understand ok:false — they were just never given it. Rejections
 *  used to fall through with ok:true and ride INTO the result cache, so a
 *  "skill_write rejected: no skill …" could even be replayed back to the
 *  model as if the revision had been queued. Rejection TEXT keeps the
 *  `<tool> rejected:` prefix contract (see toolActionFromResult). */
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

/** Goal policy tools are a SUBSET of this seat's tools and of the built-in
 *  catalog. The executor also intersects them at turn time; this check makes
 *  the refusal explicit instead of letting a goal silently lose a tool. */
export const goalToolPolicyArg = (value: unknown, seat: SeatToolGrant | undefined):
    | { ok: true; tools?: string[] }
    | { ok: false; error: string } => {
    if (value === undefined) return { ok: true };
    if (!Array.isArray(value)) return { ok: false, error: 'allowed_tools must be an array of tool names' };
    const catalog = new Set(DESK_TOOL_DEFINITIONS.map(d => d.function.name));
    const tools = [...new Set(value.map(String).map(s => s.trim()).filter(Boolean))];
    for (const tool of tools) {
        if (!catalog.has(tool)) return { ok: false, error: `"${tool}" is not a desk tool` };
        // A goal may only narrow, so the tool has to be one this seat has.
        // A seat that holds 'all' has every tool; a seat with no grant has
        // none, and a goal cannot widen it into having one.
        if (!seatAllows(seat, tool)) {
            return { ok: false, error: `"${tool}" is not available on this seat; a goal can only narrow the tools it already has` };
        }
    }
    return { ok: true, tools };
};

/** Fresh read when the surface offers one, frozen turn-start value otherwise.
 *  Falls back instead of failing: a surface with no getter keeps behaving
 *  exactly as it did before these existed. */
export const liveMarkOf = (context: DeskToolContext): number | null =>
    context.getLiveMarkPrice?.() ?? context.liveMarkPrice ?? null;

/** The live mark for `symbol`, and only when it is known to be that symbol's
 *  (`services/trade/symbolMark` › `liveMarkForSymbol`). `liveMarkOf` is the
 *  CHART's mark, whatever coin the chart shows: a tool asked about ZEC while
 *  the chart shows BTC must not quote BTC's price as ZEC's.
 *
 *  Each mark is paired with the coin it was read for. The call-time getter
 *  reads the canvas now, so its owner is the canvas's symbol; the frozen field
 *  was read for the surface's symbol at turn start. With a getter the frozen
 *  value is not used: after a mid-turn chart switch it would be read as the new
 *  coin's. Off the chart, this symbol's own fresh stream frame, else null. */
export const liveMarkForSymbolOf = (context: DeskToolContext, symbol: string | null | undefined): number | null => {
    const chart = context.getLiveMarkPrice
        ? { symbol: context.getChartSnapshot?.()?.symbol ?? context.defaultSymbol, markPrice: context.getLiveMarkPrice() }
        : { symbol: context.defaultSymbol, markPrice: context.liveMarkPrice };
    return liveMarkForSymbol(symbol, chart);
};

export const liveFormingCandleOf =(context: DeskToolContext): FormingCandle | null =>
    context.getFormingCandle?.() ?? context.formingCandle ?? null;

/** The get_market_packet "this is now" tail: the live websocket mark and the
 *  forming candle, plus the foreign-symbol note. Built from the CALLER's
 *  context at call time — the result cache deliberately stores the packet
 *  WITHOUT these stamps (see executeDeskTool), so every call, cache hit or
 *  not, carries ITS OWN freshness marks instead of replaying a previous
 *  call's "now". */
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

