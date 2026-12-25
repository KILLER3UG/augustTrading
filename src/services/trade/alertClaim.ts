/**
 * alertClaim — does an answer say an alert is armed that does not exist?
 *
 * WHY. On 2026-12-25 the desk wrote "Armed: BTCUSDT below 49,800" without
 * calling `watch_price`: the converge steer had just asked for a verdict, and
 * the model narrated the alert instead of setting it. The trader then waits for
 * a ping that can never come. `chartDrawGroundingNotice` covers the same lie
 * about drawings by asking whether a tool ran; here the harness knows exactly
 * which alerts exist, so the claim is compared with them: coin, side and price.
 *
 * Pure: the caller passes the alerts that were really armed at any point of the
 * turn. Conservative: advice, an offer, a condition, a denial, a trade plan and
 * an alert that already fired or was cancelled are not claims. A missed claim
 * costs a notice; a false one tells the trader a live alert is dead.
 */

/** Rows show this prefix; `utils/turnStatus` reads it as a harness notice. */
export const ALERT_NOT_SET_PREFIX = 'ALERT NOT SET';

export interface ArmedAlert { symbol: string; side: 'above' | 'below'; price: number }
interface AlertClaim { base: string | null; side: 'above' | 'below'; price: number; text: string }

/** "armed", "I've set an alert", "alert set". "re-armed" is a plan coming back
 *  to life, and "set an alert" with no subject is advice. */
const VERB_RE = /(?<!re-?)\barm(?:ed|ing)\b|\bI(?:['’]ve|['’]m| have| am)?\s+(?:now\s+|just\s+|also\s+)?(?:set|setting|added|adding|placed)\s+(?:up\s+)?(?:an?|the)\s+(?:price\s+)?(?:alert|watch)\b|\b(?:alert|watch)(?:es|s)?\s+(?:(?:is|are)\s+)?(?:now\s+)?(?:set|live|active)\b/gi;
/** A side, then a price. "49.8k" and "2%" are left alone rather than guessed,
 *  and "at 16:20" is a clock, so "at" never names a level here. */
const LEVEL_RE = /\b(above|below)\b[\s*$`~≈]*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?![\d.,]*\s*(?:[kK%]|x\b|R\b))/gi;
const PAIR_RE = /\b([A-Z0-9]{2,15}?)(?:USDT|USDC)\b/g;

/** Anywhere in the sentence, these mean it is not a report of a live alert. */
const NOT_A_REPORT = /\b(?:want|shall|should|would|could|recommend|suggest|consider|yourself|fired|triggered|tripped|hit|printed|went\s+off|woke|expired|lapsed|cancell?ed|removed|cleared)\b/i;
/** Before the verb, a condition or a denial. */
const CONDITION = /\b(?:if|once|until|unless|when)\b/i;
const DENIAL = /\b(?:not|never|nothing|none|no|cannot)\b|n['’]t\b/i;
/** Named as the thing that is armed, these are a trade, not an alert. */
const PLAN_IS_ARMED = /\b(?:plan|setup|trade|order|entry|short|long)\s+(?:is|are|stays?|now|remains?|\s)*$/i;
/** After the first level, only a list goes on: "and above 50,310", "plus the
 *  existing below 49,397". Any other words belong to the next thought. */
const LIST_GOES_ON = /^(?:[\s*`,;:–—-]|\b(?:and|plus|then|in|addition|to|the|existing|also|another|one|alert|watch|for|[A-Z0-9]{2,15}(?:USDT|USDC))\b)*$/;
/** Between the verb and a level, these make the level a condition or a plan. */
const NOT_AN_ALERT_LEVEL = /\b(?:if|once|until|unless|when|only|closes?|entry|stop|target|plan)\b/i;

/** Notes, ids and quotes carry other levels ("if it holds above 49,640"). */
const withoutAsides = (text: string): string =>
    text.replace(/\([^()\n]*\)|\[[^\][\n]*\]|"[^"\n]*"|“[^”\n]*”/g, ' ');

/** What the verb governs: the rest of its sentence, or the bullets under it. */
const governed = (after: string): string[] => {
    const list = /^[\s*:`_]*:[\s*_]*\n+((?:[ \t]*[-*•][ \t][^\n]*(?:\n|$))+)/.exec(after);
    if (list) return list[1].split('\n').filter(Boolean);
    return [/^[^\n]*?(?=[.!;](?:\s|$)|\n|$)/.exec(after)?.[0] ?? ''];
};

/** Every alert the answer says is armed. */
export const claimedAlerts = (answer: string): AlertClaim[] => {
    const text = withoutAsides(answer ?? '');
    const out: AlertClaim[] = [];
    for (const m of text.matchAll(VERB_RE)) {
        const start = m.index ?? 0;
        const before = text.slice(Math.max(0, start - 200), start).split(/[.!?;]\s|\n/).pop() ?? '';
        const clause = before.split(/,\s|\bbut\b|—/).pop() ?? '';
        if (CONDITION.test(before) || NOT_A_REPORT.test(before) || DENIAL.test(clause) || PLAN_IS_ARMED.test(clause)) continue;
        for (const part of governed(text.slice(start + m[0].length, start + 1200))) {
            if (NOT_A_REPORT.test(part) || part.includes('?')) continue;
            let from = 0;
            let base: string | null = null;
            for (const level of part.matchAll(LEVEL_RE)) {
                const gap = part.slice(from, level.index);
                // Far from the verb, or behind a condition: no longer the list.
                if (gap.length > 80 || NOT_AN_ALERT_LEVEL.test(gap) || (from > 0 && !LIST_GOES_ON.test(gap))) break;
                base = [...gap.matchAll(PAIR_RE)].pop()?.[1] ?? base;
                from = (level.index ?? 0) + level[0].length;
                const price = Number(level[2].replace(/,/g, ''));
                const side = level[1].toLowerCase() as AlertClaim['side'];
                if (price > 0) out.push({ base, side, price, text: `${base ? `${base} ` : ''}${side} ${level[2]}` });
            }
        }
    }
    return out;
};

const isReal = (claim: AlertClaim, alerts: readonly ArmedAlert[]): boolean =>
    alerts.some(a => a.price === claim.price
        && claim.side === a.side
        && (claim.base === null || a.symbol.toUpperCase().startsWith(claim.base)));

/** The one notice for the row, or null. */
export const alertClaimNotice = (args: {
    answer: string;
    /** Every alert that was armed at some point of the turn. */
    alerts: readonly ArmedAlert[];
    interrupted: boolean;
}): string | null => {
    if (args.interrupted) return null;
    const missing = [...new Set(claimedAlerts(args.answer).filter(c => !isReal(c, args.alerts)).map(c => c.text))];
    if (missing.length === 0) return null;
    return `${ALERT_NOT_SET_PREFIX}: the answer says an alert is armed ${missing.slice(0, 3).join(' and ')}, but August has no such alert. Nothing will ping you there. Ask again to set it, or set it from the chart.`;
};
