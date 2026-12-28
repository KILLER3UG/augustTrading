/**
 * Builds the text about the market that goes with each question: the market data, the trader's drawings, armed plans
 * and rules, with the time they were taken. Pure functions, so it can be tested without a network.
 */

import { priceDecimals } from '../../utils/formatters';
import { phtFullStamp, phtStamp } from '../../utils/timezone';
import { clipNote, dataUnavailable } from '../../utils/harnessMarks';
import { charsForTokens, windowBudgetTokens } from '../../utils/tokenEstimate';
import { getActiveUsername } from '../../utils/activeUser';
import { formatSessionPlanContextSummary } from './sessionPlan';
import { formatActiveRulesContextSummary } from '../learning/tradeRules/activeRules';
import { deskKnowledgeBlock } from '../learning/deskReview/deskKnowledge';
import { formatTier0ChartManifest, type Tier0ManifestInput } from './chartGeometry';
import { buildTradeChatSystemPrompt } from '../../constants/prompts/tradingKernel';

export interface TradeChatContextInput {
    symbol: string;
    interval: string;
    /** formatHybridPacket output (code-calculated packet markdown). */
    packetMarkdown: string;    /** Epoch ms of the fetch — stamped so the model knows how fresh it is. */
    fetchedAtMs: number;
    /** The user's drawings on this chart (shape list; '' text when none). */
    drawingsDescription?: string;
    /** What the chart shows right now (last candles, price, levels). The packet is loaded separately and can differ. */
    onScreenDescription?: string;
    /** The armed plans for this coin and which of their levels were already reached. */
    plansDescription?: string;
    /**
     * The chart's live price when the question was sent. It is written next to the packet, so that older data isn't
     * read as a move.
     */
    liveMarkPrice?: number | null;
    /** The candle still open on the chart, so that the packet's last candle doesn't contradict what the trader sees. */
    formingCandle?: FormingCandle | null;
    /** The coin's last review, already as text. Empty shows nothing. */
    postMortemBrief?: string;
    /** The model's context window, if known. It sets how long the packet may be. */
    contextWindowTokens?: number;
    /** Journal row count, used to expire learned rules by trade count. */
    currentTradeCount?: number;
    /** The time now; tests pass their own. */
    nowMs?: number;
}

/** The share of the window the packet may take. A fixed limit on top of it covers very large windows. */
const PACKET_WINDOW_FRACTION = 0.10;
const PACKET_TOKEN_CAP = 6_000;

/** One OHLC candle — the shape the canvas snapshot carries. */
export interface FormingCandle {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
}

/** Price formatting tiers shared with the packet's own rendering. */
const fmtPx = (v: number): string => v.toFixed(v >= 1000 ? 0 : priceDecimals(v));

/** One line with the chart's live price. get_market_packet uses it too. */
export const formatLiveMarkStamp = (price: number): string =>
    `[PRICE STAMP — live perp mark from the chart's markPrice@1s feed: $${fmtPx(price)}, this is "now". The packet's own price is a REST snapshot; where they differ, the stamp wins.]`;

/** One line with the candle that is still open on the chart. */
export const formatFormingCandleLine = (candle: FormingCandle, interval?: string): string => {
    const ivl = interval ? `${interval} ` : '';
    const last = interval ? `last ${interval} ` : 'last ';
    return `[LIVE CANDLE — the forming ${ivl}candle on the chart right now: O ${fmtPx(candle.open)} H ${fmtPx(candle.high)} L ${fmtPx(candle.low)} C ${fmtPx(candle.close)} (kline websocket, live). The packet's ${last}candle row is a REST snapshot — this one is current.]`;
};

/**
 * How old the packet is, in words. A packet can come from the cache; after a minute it is called STALE, together with
 * what to do about it.
 */
export const packetAgeNote = (fetchedAtMs: number, nowMs: number): string => {
    const ageSec = Math.max(0, Math.floor((nowMs - fetchedAtMs) / 1000));
    if (ageSec < 60) return `${ageSec}s old`;
    const mins = Math.floor(ageSec / 60);
    return `${mins}m ${ageSec % 60}s old — STALE: this snapshot predates the last ${mins} minute(s); call get_market_packet or get_chart_view for a newer read before you state a price`;
};

export const buildTradeChatContext = ({ symbol, interval, packetMarkdown, fetchedAtMs, drawingsDescription, onScreenDescription, plansDescription, postMortemBrief, liveMarkPrice, formingCandle, contextWindowTokens, currentTradeCount, nowMs }: TradeChatContextInput): string => {
    const when = phtFullStamp(fetchedAtMs);
    // The trader's plan for the day and learned rules come with every question. Both are empty when there are none.
    const sessionPlanBlock = formatSessionPlanContextSummary();
    // What the desk learned from its own reviews.
    const activeRulesBlock = [
        formatActiveRulesContextSummary(getActiveUsername(), currentTradeCount ?? 0, nowMs ?? Date.now()),
        deskKnowledgeBlock(getActiveUsername(), nowMs ?? Date.now()),
    ].filter(Boolean).join('\n\n');
    // The same mark as for every other failed read, so that the model doesn't take a failure for "nothing found".
    const rawPacket = (packetMarkdown || '').trim() || dataUnavailable(
        'market packet',
        `the live fetch had returned nothing by ${when} PHT`,
        'Nothing about this chart was measured, so its state is UNKNOWN — say so and call get_market_packet or get_chart_view instead of guessing',
    );
    // Only the packet is shortened, and here. Cutting the finished text would remove its end, where the rules for
    // reading the prices are.
    const rawTotal = rawPacket.length;
    const room = charsForTokens(
        windowBudgetTokens(PACKET_WINDOW_FRACTION, PACKET_TOKEN_CAP, contextWindowTokens)
    );
    const packet = rawTotal > room
        ? `${rawPacket.slice(0, room).trimEnd()}\n${clipNote({ source: 'market packet', kept: room, total: rawTotal, guidance: 'the summaries past this point were withheld by the size cap, NOT absent — call get_market_packet or get_chart_view for the full picture' })}`
        : rawPacket;
    const stamp = typeof liveMarkPrice === 'number' && Number.isFinite(liveMarkPrice) && liveMarkPrice > 0
        ? formatLiveMarkStamp(liveMarkPrice)
        : '';
    const candleLine = formingCandle ? formatFormingCandleLine(formingCandle, interval) : '';
    return [
        `[LIVE CHART CONTEXT — ${symbol} · ${interval} chart · fetched ${when} PHT (UTC+8), ${packetAgeNote(fetchedAtMs, nowMs ?? Date.now())} — code-calculated, treat as ground truth]`,
        stamp,
        candleLine,
        packet,
        (onScreenDescription || '').trim(),
        '[PRICES — the packet is a REST snapshot (ticker/klines cached up to ~30s); the PRICE STAMP and the "Live mark" in [ON SCREEN] both come from the chart\'s markPrice@1s websocket and are the FRESHEST prices in this message. A gap between packet numbers and those is snapshot age or perp basis, NOT a fresh market move — never narrate a move from that gap alone; confirm with get_chart_view or get_price_snapshot first.]',
        (plansDescription || '').trim(),
        sessionPlanBlock,
        activeRulesBlock,
        (postMortemBrief || '').trim(),
        (drawingsDescription || '').trim(),
    ].filter(Boolean).join('\n\n');
};

/** What the chart shows: the last candles, the live price and the drawn levels. */
export const describeChartSnapshotForModel = (snap: {
    candles: { time: number; open: number; high: number; low: number; close: number }[];
    markPrice: number | null;
    levels: { label: string; price: number }[];
    capturedAt: number;
    visibleRange?: {
        priceLow: number;
        priceHigh: number;
        timeLow: number;
        timeHigh: number;
        barsLoaded: number;
        barsVisible: number;
    } | null;
}): string => {
    if (!snap || snap.candles.length === 0) return '';
    // In Philippine time, the clock the trader sees. These times are in seconds, so × 1000; the candles of the desk
    // tools are already in milliseconds.
    const rows = snap.candles.map(c =>
        `${phtStamp(c.time * 1000)} O${c.open} H${c.high} L${c.low} C${c.close}`,
    ).join('\n');
    // Which part of the chart is visible, and how many candles are loaded. Otherwise the model couldn't name a candle
    // outside the visible part.
    const vis = snap.visibleRange
        ? [
            `Visible window: ${Math.round(snap.visibleRange.priceLow)}–${Math.round(snap.visibleRange.priceHigh)} (price scale) · ${snap.visibleRange.barsVisible} of ${snap.visibleRange.barsLoaded} loaded bars on screen`,
            'Anything drawn outside that price range is clipped by the renderer and will NOT appear until the user scrolls or zooms out.',
        ].join('\n')
        : '';
    const head = [
        `[ON SCREEN — what the canvas is literally displaying right now]`,
        `Live mark shown on the chart: ${snap.markPrice ?? '—'}`,
        snap.levels.length > 0
            ? `Level lines drawn: ${snap.levels.map(l => `${l.label} ${l.price}`).join(' · ')}`
            : 'No verdict level lines are drawn on the chart right now.',
        vis,
        `Last ${snap.candles.length} painted candles (oldest→newest, times in Philippine time UTC+8):`,
        rows,
    ].filter(Boolean).join('\n');
    return head;
};

/**
 * The line between the market text and the question. The text goes into the question's message and not into the system
 * prompt, so that the provider's cache still works.
 */
export const TRADER_QUESTION_MARKER = '---\nTrader question:\n';

/**
 * Puts market text, files and the room's messages first and the question last. Fast models would otherwise continue the
 * text instead of answering.
 */
export const composeUserTurnMessage = (input: {
    contextBlock?: string;
    fileBlocks?: string;
    extraContext?: string;
    traderQuestion: string;
}): string => {
    const contextParts = [
        (input.contextBlock ?? '').trim(),
        (input.fileBlocks ?? '').trim(),
        (input.extraContext ?? '').trim(),
    ].filter(Boolean);
    const question = (input.traderQuestion ?? '').trim();
    if (contextParts.length === 0) return question;
    if (!question) return contextParts.join('\n\n');
    return `${contextParts.join('\n\n')}\n\n${TRADER_QUESTION_MARKER}${question}`;
};

/** Only the question itself, without the text around it, so that searches for hints don't match the market text. */
export const extractTraderQuestion = (content: string): string => {
    if (typeof content !== 'string' || !content) return '';
    const idx = content.lastIndexOf(TRADER_QUESTION_MARKER);
    if (idx !== -1) return content.slice(idx + TRADER_QUESTION_MARKER.length).trim();
    return content.trim();
};

export const buildTier0UserTurnContext = (
    input: Omit<Tier0ManifestInput, 'sessionPlanBlock' | 'activeRulesBlock'> & { currentTradeCount?: number },
): string => {
    const now = input.nowMs ?? Date.now();
    const sessionPlanBlock = formatSessionPlanContextSummary();
    const activeRulesBlock = [
        formatActiveRulesContextSummary(getActiveUsername(), input.currentTradeCount ?? 0, now),
        deskKnowledgeBlock(getActiveUsername(), now),
    ].filter(Boolean).join('\n\n');
    return formatTier0ChartManifest({
        ...input,
        sessionPlanBlock,
        activeRulesBlock,
        nowMs: now,
    });
};

/**
 * The system prompt: who August is, the fixed rules, how to check a claim, and the tools with their formats. The
 * important rules are also enforced in code. The trader's own risk rules are added separately (systemPromptFor).
 */
/** Lean Desk system prompt composed from the shared canonical `tradingKernel`. */
export const TRADE_CHAT_SYSTEM_PROMPT = buildTradeChatSystemPrompt('standard');

export { buildSkillsIndexForPrompt, usableSkillRows } from '../learning/skills/skillIndex';

