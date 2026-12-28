import type { MistakeKind } from './types';

/** For each mistake, the line that is added to the risk rules, and why it could have been avoided at the entry. */
export const RULE_FOR: Record<MistakeKind, { rule: string; why: string }> = {
    'entry-slippage': {
        rule: 'Entry placement: assume the fill at the bar that TRIGGERED the setup, not inside the move it started — if the last entries slipped against the position at the trigger bar\'s open (entryOpenR well below 0), wait for the retest or move the limit into the range the open actually printed.',
        why: 'The fill arrived worse than the assumed entry the moment the position opened — a placement decision, knowable at entry.',
    },
    'stop-gap': {
        rule: 'Stop placement: set the stop where a single bar\'s open cannot blow through it — a stop the exit bar gapped past fills at the open and costs more than the planned 1R. Put it beyond the recent gap range or size the position for the wider fill.',
        why: 'The stop was reachable by one bar\'s open — a placement decision, knowable at entry.',
    },
    'stop-swept': {
        rule: 'Stop placement: a stop swept before the target was reached means it sat inside the setup\'s noise — give the trade room beyond the swept liquidity (or cut size instead of cutting distance), and re-check that the entry did not precede confirmation.',
        why: 'The stop was touched and price still reached the target — the stop sat inside the noise the entry stepped into.',
    },
    'regime-trap': {
        rule: 'Regime discipline: the recent losses entered in range/compression with ≥0.9R adverse excursion — in a ranging tape, place the stop beyond the range\'s swept edge or skip the continuation entry entirely; the regime read named the noise before entry, so an entry inside it is a decision, not an accident.',
        why: 'The regime read was available at entry and named the noise the stop sat in — a memory-policy failure the schema now carries.',
    },
    'schema-gap': {
        rule: 'Market schema first: before an entry on a coin whose market-schema index is absent, read its units, funding clock and regime conventions (recall the coin) — the recent losses entered without those facts, and a stop or size that ignores the tick/funding clock is a guess.',
        why: 'The losses entered on coins with no MARKET_SCHEMA index at decision time — the facts were missing, not misread.',
    },
    'recipe-blindspot': {
        rule: 'LOAD discipline: the leaner read context accompanied losing fills below the window base rate — before answering a scan-style read on a coin with logged losses, pull the coin\'s diary and recurring-mistakes line (recall) instead of answering from the chart alone; the lesson was already written.',
        why: 'The recipe attribution shows one LOAD slice accompanying misses materially below the base rate — a read-before-decide fix.',
    },
};
