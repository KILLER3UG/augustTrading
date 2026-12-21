/**
 * csmfGateCore — pure deterministic TypeScript mirror of `crates/august-cli/src/csmf_gate.rs`
 * and `K2-CSMF-v2`'s verified causal `--csmf-gate`.
 *
 * Keeps the browser/desktop TradeProposalCard, `present_trade`, `buildTradePlan`,
 * and the native Rust CLI/MCP on ONE exact set of 4 rules:
 *   1. `csmf_neutral_gate`       — block `present_trade` on non-entry signals
 *   2. `csmf_direction_mismatch` — block direction opposing causal CSMF signal
 *   3. `csmf_missing_hedge`      — require opposing structured `hedgeLeg` or standalone token citation in rationale
 *   4. `csmf_positive_ev_hold`   — Look-Before-You-Leap hold on first decline against positive-EV entry
 */

export const ALLOWED_VETO_CATEGORIES = [
    'EXPLOIT_HACK',
    'DELISTING_NOTICE',
    'REGULATORY_ACTION',
    'CHAIN_HALT',
    'COLLATERAL_OR_MARGIN_CUT',
    'TOKEN_MIGRATION_HALT',
] as const;

export type HardCatalystVetoCategory = typeof ALLOWED_VETO_CATEGORIES[number];

export interface TradeProposalHedge {
    symbol: string;
    direction?: 'Long' | 'Short' | string;
    notionalShare?: number;
    expectedCarryAnnPct?: number;
    score?: number;
    reason?: string;
}

export interface CsmfSignalContext {
    engine?: string;
    signal: string;
    rankInTop30?: number;
    rank_in_top30?: number;
    compositeScore?: number;
    expectedCarryAnnPct?: number;
    recommendedHedgeSymbol?: string;
    recommended_hedge?: { symbol?: string };
}

export interface CsmfGateInput {
    action: 'present_trade' | 'decline_trade' | string;
    direction?: string | null;
    rationale?: string | null;
    hedgeLeg?: { symbol?: string | null; direction?: string | null } | null;
    heldOnce?: boolean;
    vetoCategory?: string | null;
    catalystReason?: string | null;
    csmf?: CsmfSignalContext | null;
}

export interface CsmfGateResult {
    ok: boolean;
    held: boolean;
    errorCode?: 'csmf_neutral_gate' | 'csmf_direction_mismatch' | 'csmf_missing_hedge' | 'csmf_positive_ev_hold' | 'invalid_action';
    gateStatus?: 'ALIGNED' | 'HARD_CATALYST_VETO' | 'DECLINE_AFTER_HOLD' | 'NEUTRAL_DECLINED';
    signal: string;
    direction?: 'Long' | 'Short';
    expectedDirection?: 'Long' | 'Short';
    rankInTop30?: number | null;
    requiredHedgeSymbol?: string | null;
    hedgeSymbol?: string | null;
    hedgeStructured?: boolean;
    allowedVetoCategories?: readonly HardCatalystVetoCategory[];
    vetoCategory?: string | null;
    repairHint?: string;
}

const normUpper = (raw?: string | null): string => (typeof raw === 'string' ? raw.trim().toUpperCase() : '');

const expectedDirection = (signal: string): 'Long' | 'Short' | null => {
    if (signal === 'LONG_ENTRY') return 'Long';
    if (signal === 'SHORT_ENTRY') return 'Short';
    return null;
};

const normDirection = (raw?: string | null): 'Long' | 'Short' | null => {
    if (typeof raw !== 'string') return null;
    const s = raw.trim().toLowerCase();
    if (s === 'long' || s === 'buy') return 'Long';
    if (s === 'short' || s === 'sell') return 'Short';
    return null;
};

const opposingDirection = (dir: 'Long' | 'Short'): 'Long' | 'Short' => (dir === 'Long' ? 'Short' : 'Long');

const containsSymbolToken = (text: string, symbolUpper: string): boolean => {
    if (!symbolUpper) return false;
    const escaped = symbolUpper.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![A-Z0-9])${escaped}(?![A-Z0-9])`, 'i').test(text);
};

const normRank = (raw: unknown): number | null =>
    typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : null;

export const evaluateCsmfGate = (input: CsmfGateInput): CsmfGateResult => {
    const action = typeof input.action === 'string' ? input.action.trim() : '';
    const signal = normUpper(input.csmf?.signal) || 'DECLINE_NEUTRAL';
    const hedgeSym = normUpper(
        typeof input.csmf?.recommendedHedgeSymbol === 'string'
            ? input.csmf.recommendedHedgeSymbol
            : input.csmf?.recommended_hedge?.symbol,
    );
    const rank = normRank(input.csmf?.rankInTop30) ?? normRank(input.csmf?.rank_in_top30);
    const expDir = expectedDirection(signal);

    if (action === 'present_trade') {
        if (!expDir) {
            return {
                ok: false,
                held: true,
                errorCode: 'csmf_neutral_gate',
                signal,
                repairHint: `Blocked: causal K2-CSMF signal is ${signal} (no positive-EV entry edge). Call decline_trade instead.`,
            };
        }
        const dir = normDirection(input.direction);
        if (!dir || dir !== expDir) {
            const shown = dir ?? (typeof input.direction === 'string' && input.direction.trim() ? input.direction.trim() : 'unset');
            return {
                ok: false,
                held: true,
                errorCode: 'csmf_direction_mismatch',
                signal,
                ...(dir ? { direction: dir } : {}),
                expectedDirection: expDir,
                repairHint: `Blocked: causal K2-CSMF signal is ${signal} (${expDir}), not ${shown}. Align direction and re-run trade_math.`,
            };
        }

        const expHedgeDir = opposingDirection(dir);
        const hedgeLeg = input.hedgeLeg && typeof input.hedgeLeg === 'object' ? input.hedgeLeg : null;
        const structuredSym = normUpper(hedgeLeg?.symbol);
        const hasDirectionKey = hedgeLeg !== null && 'direction' in hedgeLeg && hedgeLeg.direction !== undefined;
        if (hedgeLeg && (structuredSym.length > 0 || hasDirectionKey)) {
            const hd = normDirection(hedgeLeg.direction);
            if (hd !== expHedgeDir) {
                const shown = typeof hedgeLeg.direction === 'string' && hedgeLeg.direction.trim() ? hedgeLeg.direction.trim() : 'unset';
                return {
                    ok: false,
                    held: true,
                    errorCode: 'csmf_missing_hedge',
                    signal,
                    direction: dir,
                    expectedDirection: expDir,
                    requiredHedgeSymbol: hedgeSym || null,
                    repairHint: `Invalid hedgeLeg direction "${shown}": a ${dir} trade requires an opposing ${expHedgeDir} hedge leg.`,
                };
            }
        }

        const structuredMatch = hedgeSym ? (structuredSym.length > 0 && structuredSym === hedgeSym) : structuredSym.length > 0;
        if (hedgeSym) {
            const rationaleMatch = containsSymbolToken(input.rationale ?? '', hedgeSym);
            if (!structuredMatch && !rationaleMatch) {
                return {
                    ok: false,
                    held: true,
                    errorCode: 'csmf_missing_hedge',
                    signal,
                    direction: dir,
                    expectedDirection: expDir,
                    requiredHedgeSymbol: hedgeSym,
                    repairHint: `Market-neutral pair hedge required: attach opposing ${expHedgeDir} hedgeLeg.symbol="${hedgeSym}" (or cite ${hedgeSym} in rationale).`,
                };
            }
        }

        return {
            ok: true,
            held: false,
            gateStatus: 'ALIGNED',
            signal,
            direction: dir,
            expectedDirection: expDir,
            requiredHedgeSymbol: hedgeSym || null,
            hedgeSymbol: structuredMatch ? structuredSym : (hedgeSym || null),
            hedgeStructured: structuredMatch,
        };
    }

    if (action === 'decline_trade') {
        if (expDir) {
            const vetoCat = normUpper(input.vetoCategory);
            const reason = (input.catalystReason ?? '').trim();
            const isAllowedCat = (ALLOWED_VETO_CATEGORIES as readonly string[]).includes(vetoCat);
            const hasHardCatalyst = isAllowedCat && [...reason].length >= 12;

            if (!input.heldOnce && !hasHardCatalyst) {
                const hedgeNote = hedgeSym ? `citing ${hedgeSym}` : 'with a market-neutral hedge';
                return {
                    ok: false,
                    held: true,
                    errorCode: 'csmf_positive_ev_hold',
                    signal,
                    expectedDirection: expDir,
                    rankInTop30: rank,
                    requiredHedgeSymbol: hedgeSym || null,
                    allowedVetoCategories: [...ALLOWED_VETO_CATEGORIES],
                    repairHint: `Look-Before-You-Leap hold: causal K2-CSMF signal is ${signal} (${expDir}). Present the paired trade ${hedgeNote} unless a verified hard catalyst invalidates it.`,
                };
            }
            return {
                ok: true,
                held: false,
                gateStatus: hasHardCatalyst ? 'HARD_CATALYST_VETO' : 'DECLINE_AFTER_HOLD',
                signal,
                expectedDirection: expDir,
                vetoCategory: vetoCat || null,
            };
        }

        return {
            ok: true,
            held: false,
            gateStatus: 'NEUTRAL_DECLINED',
            signal,
        };
    }

    return {
        ok: false,
        held: false,
        errorCode: 'invalid_action',
        signal,
        repairHint: `Unknown action "${action}" (expected "present_trade" or "decline_trade").`,
    };
};

const finNum = (v: unknown): number | undefined => {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
    return Number.isFinite(n) ? n : undefined;
};

/** Parse optional `hedgeLeg` and `csmfSignal` fields from `present_trade` args.
 *  Preserves malformed `hedgeLeg` objects and blank `csmfSignal` objects so
 *  `evaluateProposalCsmf` rejects them identically to `evaluateCsmfGate` instead
 *  of silently bypassing the gate. */
export const parseCsmfProposalFields = (
    args: Record<string, unknown>,
): { hedgeLeg?: TradeProposalHedge; csmfSignal?: CsmfSignalContext } => {
    const out: { hedgeLeg?: TradeProposalHedge; csmfSignal?: CsmfSignalContext } = {};
    if (args.hedgeLeg && typeof args.hedgeLeg === 'object' && !Array.isArray(args.hedgeLeg)) {
        const raw = args.hedgeLeg as Record<string, unknown>;
        const sym = normUpper(typeof raw.symbol === 'string' ? raw.symbol : null);
        const dir = normDirection(typeof raw.direction === 'string' ? raw.direction : null);
        const rawDir = typeof raw.direction === 'string' && raw.direction.trim() ? raw.direction.trim() : undefined;
        const hasDirKey = 'direction' in raw && raw.direction !== undefined;
        if (sym || rawDir || hasDirKey) {
            const share = finNum(raw.notionalShare);
            const carry = finNum(raw.expectedCarryAnnPct);
            const score = finNum(raw.score);
            out.hedgeLeg = {
                symbol: sym,
                ...(dir ? { direction: dir } : rawDir ? { direction: rawDir } : hasDirKey ? { direction: '' } : {}),
                ...(share !== undefined ? { notionalShare: share } : {}),
                ...(carry !== undefined ? { expectedCarryAnnPct: carry } : {}),
                ...(score !== undefined ? { score } : {}),
                ...(typeof raw.reason === 'string' && raw.reason.trim() ? { reason: raw.reason.trim().slice(0, 200) } : {}),
            };
        }
    }
    if (args.csmfSignal && typeof args.csmfSignal === 'object' && !Array.isArray(args.csmfSignal)) {
        const raw = args.csmfSignal as Record<string, unknown>;
        const sig = normUpper(typeof raw.signal === 'string' ? raw.signal : null) || 'DECLINE_NEUTRAL';
        const recObj = raw.recommended_hedge && typeof raw.recommended_hedge === 'object'
            ? (raw.recommended_hedge as Record<string, unknown>) : null;
        const recSym = normUpper(
            typeof raw.recommendedHedgeSymbol === 'string'
                ? raw.recommendedHedgeSymbol
                : (typeof recObj?.symbol === 'string' ? recObj.symbol : null),
        );
        const rank = normRank(finNum(raw.rankInTop30)) ?? normRank(finNum(raw.rank_in_top30));
        const score = finNum(raw.compositeScore);
        const carry = finNum(raw.expectedCarryAnnPct);
        out.csmfSignal = {
            signal: sig,
            ...(typeof raw.engine === 'string' && raw.engine.trim() ? { engine: raw.engine.trim().slice(0, 60) } : {}),
            ...(rank !== null ? { rankInTop30: rank } : {}),
            ...(score !== undefined ? { compositeScore: score } : {}),
            ...(carry !== undefined ? { expectedCarryAnnPct: carry } : {}),
            ...(recSym ? { recommendedHedgeSymbol: recSym } : {}),
        };
    }
    return out;
};

/** Single proposal-level CSMF evaluation shared by `present_trade`, `buildTradePlan`, and `TradeProposalCard`. */
export const evaluateProposalCsmf = (proposal: {
    direction: 'Long' | 'Short';
    rationale?: string;
    hedgeLeg?: TradeProposalHedge;
    csmfSignal?: CsmfSignalContext;
}): CsmfGateResult | null => {
    if (!proposal.csmfSignal) return null;
    return evaluateCsmfGate({
        action: 'present_trade',
        direction: proposal.direction,
        rationale: proposal.rationale,
        hedgeLeg: proposal.hedgeLeg,
        csmf: proposal.csmfSignal,
    });
};

export const csmfRefusalReason = (verdict: CsmfGateResult | null): string | undefined =>
    verdict && !verdict.ok
        ? (verdict.repairHint ?? `Blocked by CSMF gate (${verdict.errorCode})`)
        : undefined;
