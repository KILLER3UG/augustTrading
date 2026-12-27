/**
 * One graded call: what August called, in what situation, and what price did after.
 *
 * Signals, skipped ideas and scanner picks all become this one shape. The grade always comes from code reading the
 * candles, never from the model, because a model that grades itself learns to flatter itself.
 */
import type { UtcSessionBucket } from '../../../utils/utcSession';

export type CaseKind = 'signal' | 'decline' | 'candidate';
export type CaseRegime = 'up' | 'down' | 'range';

/** What a trader would remember a call by. Older calls may lack some of it and are matched on what they have. */
export interface CaseSituation {
    regime?: CaseRegime;
    session?: UtcSessionBucket;
    htfAligned?: boolean;
    /** The playbook or skill the call leaned on. */
    playbook?: string;
    conviction?: number;
}

export interface TradeCase {
    id: string;
    kind: CaseKind;
    /** BTC, not BTCUSDT. */
    coin: string;
    dir: 'long' | 'short';
    at: number;
    situation: CaseSituation;
    /** Result in R after costs, when there was a stop and a target. For a skip: what the trade would have made. */
    r: number | null;
    /** For calls without a stop and target: how far price went the called way, in percent. */
    movePct: number | null;
    /** Did price go the called way? For a skip, true means the skip cost something. Null when not graded. */
    worked: boolean | null;
    /** Why the call was made or skipped, in a line. */
    note: string;
}

/** The app names the market's direction in several ways. This folds them all into three words. */
export const normaliseRegime = (raw: unknown): CaseRegime | undefined => {
    if (typeof raw !== 'string' || !raw.trim()) return undefined;
    const s = raw.toLowerCase();
    if (/\b(bull|up|uptrend|trending[-_ ]?up|markup)\b/.test(s)) return 'up';
    if (/\b(bear|down|downtrend|trending[-_ ]?down|markdown)\b/.test(s)) return 'down';
    if (/\b(neutral|range|ranging|chop|choppy|sideways|balance)\b/.test(s)) return 'range';
    return undefined;
};

export const coinOf = (symbol: string): string => {
    let s = symbol.toUpperCase().trim();
    // One ending at a time: ETH-USDT-SWAP, then ETH-USDT, then ETH.
    for (let prev = ''; prev !== s;) {
        prev = s;
        s = s.replace(/[-_/]?(USDT|USDC|USD|PERP|SWAP)$/, '');
    }
    return s.replace(/[-_/]/g, '') || symbol.toUpperCase();
};

/** The name of a situation, such as `long · up · London`. Reviews and desk rules find their cases by this text. */
export const caseSituationKey = (c: Pick<TradeCase, 'dir' | 'situation'>): string =>
    [c.dir, c.situation.regime ?? 'regime?', c.situation.session ?? 'session?', c.situation.playbook ?? null]
        .filter(Boolean).join(' · ');

/** A name without a playbook also covers the same situation with any playbook. */
export const caseInSituation = (c: Pick<TradeCase, 'dir' | 'situation'>, key: string): boolean => {
    const own = caseSituationKey(c);
    return own === key || own.startsWith(`${key} · `);
};
