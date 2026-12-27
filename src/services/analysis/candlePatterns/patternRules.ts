/** What a candle pattern is, and the small questions about a candle that the rules ask. */

import type { Kline } from '../MarketDataService';

export type PatternDirection = 'bullish' | 'bearish' | 'neutral';

export interface DetectedCandlePattern {
    name: string;
    /** 0 is the newest candle. A pattern of several candles is reported at its newest one. */
    index: number;
    direction: PatternDirection;
    /** From 0 to 1: how clear the shape is. */
    strength: number;
    priceLevel?: number;
    note?: string;
}

/** What each rule can read: at least the newest close, which is the price level of a rule that names no other. */
export interface RuleContext { level: number }

type Value<Ctx, T> = T | ((ctx: Ctx) => T);

export interface PatternRule<Ctx extends RuleContext> {
    name: string;
    direction: PatternDirection;
    strength: Value<Ctx, number>;
    note: Value<Ctx, string>;
    priceLevel?: (ctx: Ctx) => number;
    matches: (ctx: Ctx) => boolean;
}

const valueOf = <Ctx, T extends string | number>(value: Value<Ctx, T>, ctx: Ctx): T =>
    typeof value === 'function' ? value(ctx) : value;

/** The patterns whose rule matches, in the order of the rules. */
export const matchRules = <Ctx extends RuleContext>(
    rules: readonly PatternRule<Ctx>[], ctx: Ctx, index: number,
): DetectedCandlePattern[] =>
    rules.filter(rule => rule.matches(ctx)).map(rule => ({
        name: rule.name,
        index,
        direction: rule.direction,
        strength: valueOf(rule.strength, ctx),
        priceLevel: rule.priceLevel ? rule.priceLevel(ctx) : ctx.level,
        note: valueOf(rule.note, ctx),
    }));

export const isBullish = (k: Kline): boolean => k.close > k.open;
export const isBearish = (k: Kline): boolean => k.close < k.open;

/** Size of the body, in percent of the open price. */
export const bodySize = (k: Kline): number => (k.open === 0 ? 0 : Math.abs(((k.close - k.open) / k.open) * 100));
export const bodyTop = (k: Kline): number => Math.max(k.open, k.close);
export const bodyBottom = (k: Kline): number => Math.min(k.open, k.close);
export const bodyMiddle = (k: Kline): number => (k.open + k.close) / 2;

/** Wicks in percent of the whole candle, high to low. */
export const upperWick = (k: Kline): number => (k.high === k.low ? 0 : ((k.high - bodyTop(k)) / (k.high - k.low)) * 100);
export const lowerWick = (k: Kline): number => (k.high === k.low ? 0 : ((bodyBottom(k) - k.low) / (k.high - k.low)) * 100);

/** Distance between two prices, in percent of the second. */
export const percentApart = (a: number, b: number): number => Math.abs(a - b) / (b || 1) * 100;
