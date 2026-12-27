/**
 * The rules that stop August from giving more signals while it is losing. They read only graded signals and count in R, so
 * no money amounts are needed. A signal that was never entered counts as neither a win nor a loss.
 *
 *  1. Cooldown: the last few signals all lost, and the newest loss is recent.
 *  2. Drawdown: the recent signals together lost too much.
 *  3. Low profit: enough recent signals, and together they made nothing.
 *  4. Same setup: one coin in one direction keeps hitting its stop, even when the other coins do well.
 */
import type { SignalDirection } from '../../types/signal';

interface ProtectionHistory {
    coin: string;
    direction: SignalDirection;
    /** The result in R after costs. Null when open or never entered. */
    outcomeR: number | null;
    /** When it ended, in ms. Null while open. */
    settledAt: number | null;
}

interface ProtectionConfig {
    /** How many of the latest graded signals count. */
    window: number;
    /** This many losses in a row start the cooldown. */
    cooldownLosses: number;
    cooldownMs: number;
    /** No signals when the total is at or below this many R. */
    maxDrawdownR: number;
    /** How many entered signals the low-profit rule needs. */
    minSample: number;
    /** This many stops on one coin and direction pause that pair. */
    familyLosses: number;
    familyCooldownMs: number;
}

const SIGNAL_PROTECTIONS: ProtectionConfig = {
    window: 20,
    cooldownLosses: 3,
    cooldownMs: 6 * 60 * 60_000,
    maxDrawdownR: -6,
    minSample: 8,
    familyLosses: 3,
    familyCooldownMs: 12 * 60 * 60_000,
};

interface ProtectionVerdict {
    blocked: boolean;
    rule?: 'cooldown' | 'family-cooldown' | 'drawdown' | 'low-profit';
    reason?: string;
    /** How many graded signals the rule used. */
    sample: number;
    windowR: number;
}

const r1 = (v: number): string => v.toFixed(1);

export const signalProtectionVerdict = (
    history: readonly ProtectionHistory[],
    candidate: { coin: string; direction: SignalDirection; now?: number },
    cfg: ProtectionConfig = SIGNAL_PROTECTIONS,
): ProtectionVerdict => {
    const settled = history
        .filter(h => h.outcomeR !== null && h.settledAt !== null && Number.isFinite(h.outcomeR) && Number.isFinite(h.settledAt))
        .sort((a, b) => (a.settledAt as number) - (b.settledAt as number))
        .slice(-cfg.window);
    const windowR = settled.reduce((sum, h) => sum + (h.outcomeR as number), 0);
    const base: ProtectionVerdict = { blocked: false, sample: settled.length, windowR: Math.round(windowR * 100) / 100 };
    if (settled.length === 0) return base;

    const tail = settled.slice(-cfg.cooldownLosses);
    const now = candidate.now ?? Date.now();
    const newest = settled[settled.length - 1].settledAt as number;
    if (tail.length === cfg.cooldownLosses && tail.every(h => (h.outcomeR as number) < 0) && now - newest < cfg.cooldownMs) {
        return {
            ...base, blocked: true, rule: 'cooldown',
            reason: `cooling down: the last ${cfg.cooldownLosses} settled calls lost (${r1(tail.reduce((s, h) => s + (h.outcomeR as number), 0))}R); no new signal for ${Math.ceil((cfg.cooldownMs - (now - newest)) / 60_000)} more minutes`,
        };
    }
    // Rule 4. A stop is any result of -1R or worse, since a price gap can lose more.
    const mine = settled.filter(h => h.coin === candidate.coin && h.direction === candidate.direction);
    const mineTail = mine.slice(-cfg.familyLosses);
    if (mineTail.length === cfg.familyLosses && mineTail.every(h => (h.outcomeR as number) <= -1)) {
        const mineNewest = mineTail[mineTail.length - 1].settledAt as number;
        if (now - mineNewest < cfg.familyCooldownMs) {
            return {
                ...base, blocked: true, rule: 'family-cooldown',
                reason: `${candidate.coin} ${candidate.direction} is cooling down: its last ${cfg.familyLosses} settled calls all stopped out (${r1(mineTail.reduce((s, h) => s + (h.outcomeR as number), 0))}R); no new call on this family for ${Math.ceil((cfg.familyCooldownMs - (now - mineNewest)) / 60_000)} more minutes`,
            };
        }
    }
    if (settled.length >= cfg.minSample && windowR <= cfg.maxDrawdownR) {
        return {
            ...base, blocked: true, rule: 'drawdown',
            reason: `drawdown breaker: the last ${settled.length} settled calls are ${r1(windowR)}R; no new signal until it resets`,
        };
    }
    if (settled.length >= cfg.minSample && windowR <= 0) {
        return {
            ...base, blocked: true, rule: 'low-profit',
            reason: `the seat is not paying for its costs: the last ${settled.length} settled calls are ${r1(windowR)}R`,
        };
    }
    return base;
};
