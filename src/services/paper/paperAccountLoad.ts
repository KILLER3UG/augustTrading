/**
 * Turns the saved text of a paper account back into one that is safe to trade on, checking every field.
 *
 * What can be repaired is repaired and what cannot is dropped. Either way the original text is set aside and
 * the trader is warned (`paperCorruption.ts`), so an account never turns into a new one without a word.
 */
import {
    createPaperAccount, isolatedLiquidationPrice, normalizePaperConfig,
    type PaperAccount, type PaperPendingOrder, type PaperPosition, type PaperSettledTrade,
} from './paperCore';
import { flagCorrupt } from './paperCorruption';
import { sanitizeEntryContext } from './paperEntryContext';
import { sanitizeIndicatorSnapshot } from './paperIndicatorAttribution';
import { readPaperNotes } from './paperNotes';
import { finitePositive } from './paperNumbers';

/** A saved object whose fields have not been checked yet. */
type Stored = Record<string, unknown>;

const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const numOr = (v: unknown, fallback: number, min = -Infinity): number => (isFiniteNum(v) && v >= min ? v : fallback);
const listOf = (v: unknown): Array<Stored | null> => (Array.isArray(v) ? v : []);

const readTargets = (v: unknown, issues: string[], field: string): number[] => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) { issues.push(`${field} is not an array`); return []; }
    const out = v.filter(finitePositive);
    if (out.length !== v.length) issues.push(`${field} contains a non-finite or non-positive level`);
    return out;
};

/** The words and entry record that positions and orders both carry. */
const readRecord = (v: Stored): Pick<PaperPosition, 'entryContext' | 'skillSlug' | 'thesis' | 'notes'> => {
    const entryContext = sanitizeEntryContext(v.entryContext);
    return {
        ...(entryContext ? { entryContext } : {}),
        ...(typeof v.skillSlug === 'string' ? { skillSlug: v.skillSlug } : {}),
        ...(typeof v.thesis === 'string' ? { thesis: v.thesis } : {}),
        ...readPaperNotes(v.notes),
    };
};

const readExtremes = (v: Stored): { highPrice?: number; lowPrice?: number } => ({
    ...(finitePositive(v.highPrice) ? { highPrice: v.highPrice } : {}),
    ...(finitePositive(v.lowPrice) ? { lowPrice: v.lowPrice } : {}),
});

const readPosition = (p: Stored | null, issues: string[], nowMs: number): PaperPosition[] => {
    if (!p || typeof p.id !== 'string' || !p.id || typeof p.symbol !== 'string' || !p.symbol
        || (p.side !== 'long' && p.side !== 'short')
        || !finitePositive(p.qty) || !finitePositive(p.entryPrice)
        || !isFiniteNum(p.stopLoss) || !isFiniteNum(p.leverage) || p.leverage < 1) {
        issues.push('an open position failed structural validation and was dropped');
        return [];
    }
    // Without a liquidation price the position could never liquidate, so work it out again.
    const savedLiquidation = finitePositive(p.liquidationPrice) ? p.liquidationPrice : null;
    const liquidationPrice = savedLiquidation ?? isolatedLiquidationPrice(p.entryPrice, p.side, p.leverage);
    if (!(liquidationPrice > 0)) {
        issues.push(`position ${p.id} has no usable liquidation price`);
        return [];
    }
    if (savedLiquidation === null) {
        issues.push(`position ${p.id} was missing liquidationPrice — re-derived at ${liquidationPrice}`);
    }
    // Without this time funding would never be charged again, so count from the opening.
    const openedAt = numOr(p.openedAt, nowMs, 0);
    const savedSlot = finitePositive(p.lastFundingSlotMs) ? p.lastFundingSlotMs : null;
    if (savedSlot === null) issues.push(`position ${p.id} was missing lastFundingSlotMs — resumed from openedAt`);
    return [{
        id: p.id, symbol: p.symbol, side: p.side,
        qty: p.qty, entryPrice: p.entryPrice, liquidationPrice,
        stopLoss: p.stopLoss,
        takeProfits: readTargets(p.takeProfits, issues, `position ${p.id} takeProfits`),
        leverage: p.leverage,
        marginUsd: numOr(p.marginUsd, p.qty * p.entryPrice / p.leverage, 0),
        riskUsd: numOr(p.riskUsd, 0, 0),
        entryFeeUsd: numOr(p.entryFeeUsd, 0, 0),
        openedAt,
        fundingPaidUsd: numOr(p.fundingPaidUsd, 0),
        lastFundingSlotMs: savedSlot ?? openedAt,
        closedQty: numOr(p.closedQty, 0, 0),
        ...readExtremes(p),
        ...readRecord(p),
    }];
};

const readPendingOrder = (o: Stored | null, issues: string[], nowMs: number): PaperPendingOrder[] => {
    if (!o || typeof o.id !== 'string' || !o.id || typeof o.symbol !== 'string' || !o.symbol
        || (o.side !== 'long' && o.side !== 'short')
        || !finitePositive(o.limitPrice) || !finitePositive(o.qty)
        || !isFiniteNum(o.stopLoss) || !isFiniteNum(o.leverage) || o.leverage < 1) {
        issues.push('a resting order failed structural validation and was dropped');
        return [];
    }
    return [{
        id: o.id, symbol: o.symbol, side: o.side, limitPrice: o.limitPrice, qty: o.qty,
        stopLoss: o.stopLoss,
        takeProfits: readTargets(o.takeProfits, issues, `order ${o.id} takeProfits`),
        leverage: o.leverage,
        riskUsd: numOr(o.riskUsd, 0, 0),
        createdAt: numOr(o.createdAt, nowMs, 0),
        ...readRecord(o),
    }];
};

const readClosedTrade = (t: Stored | null, issues: string[]): PaperSettledTrade[] => {
    const usable = t && typeof t.positionId === 'string' && typeof t.symbol === 'string'
        && (t.side === 'long' || t.side === 'short')
        && [t.qty, t.entryPrice, t.exitPrice, t.grossPnlUsd, t.feesUsd, t.fundingPaidUsd,
            t.netPnlUsd, t.rMultiple, t.openedAt, t.closedAt, t.leverage].every(isFiniteNum)
        && ['sl', 'tp', 'manual_close', 'liquidation'].includes(String(t.exitReason));
    if (!usable) { issues.push('a closed settlement failed validation and was dropped'); return []; }
    const { entryContext: savedContext, indicatorsAtExit: savedIndicators, ...rest } = t;
    const entryContext = sanitizeEntryContext(savedContext);
    const indicatorsAtExit = sanitizeIndicatorSnapshot(savedIndicators);
    return [{
        ...(rest as unknown as PaperSettledTrade),
        ...readPaperNotes(t.notes),
        closedQty: numOr(t.closedQty, t.qty as number, 0),
        takeProfits: readTargets(t.takeProfits, issues, `settlement ${String(t.positionId)} takeProfits`),
        ...readExtremes(t),
        ...(entryContext ? { entryContext } : {}),
        ...(indicatorsAtExit ? { indicatorsAtExit } : {}),
    }];
};

const parseEnvelope = (raw: string): { saved: Partial<PaperAccount> } | { problem: string } => {
    let parsed: Partial<PaperAccount> | null;
    try {
        parsed = JSON.parse(raw) as Partial<PaperAccount> | null;
    } catch {
        return { problem: 'invalid JSON' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.version !== 1) {
        return { problem: 'unsupported account envelope' };
    }
    return { saved: parsed };
};

/** `key` is where `raw` was saved; it goes into the warning. */
export const loadPaperAccount = async (
    raw: string | null,
    username: string,
    key: string,
    nowMs: number,
): Promise<PaperAccount> => {
    if (!raw) return createPaperAccount(null, nowMs);
    const envelope = parseEnvelope(raw);
    if ('problem' in envelope) {
        await flagCorrupt(raw, username, key, envelope.problem);
        return createPaperAccount(null, nowMs);
    }
    const { saved } = envelope;
    const issues: string[] = [];
    const fresh = createPaperAccount(normalizePaperConfig(saved.config), nowMs);
    const positions = listOf(saved.positions).flatMap(p => readPosition(p, issues, nowMs));
    const pendingOrders = listOf(saved.pendingOrders).flatMap(o => readPendingOrder(o, issues, nowMs));
    const closedTrades = listOf(saved.closedTrades).flatMap(t => readClosedTrade(t, issues));
    const pastTrades = listOf(saved.pastTrades).flatMap(t => readClosedTrade(t, issues));
    if (issues.length > 0) await flagCorrupt(raw, username, key, issues.join('; '));
    return {
        ...fresh,
        cashBalanceUsd: numOr(saved.cashBalanceUsd, fresh.cashBalanceUsd),
        positions,
        pendingOrders,
        closedTrades,
        ...(pastTrades.length > 0 ? { pastTrades } : {}),
        dayKey: typeof saved.dayKey === 'string' ? saved.dayKey : fresh.dayKey,
        dayStartEquityUsd: numOr(saved.dayStartEquityUsd, fresh.dayStartEquityUsd),
        killSwitchActive: saved.killSwitchActive === true,
    };
};
