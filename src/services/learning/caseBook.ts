/**
 * caseBook — every graded call the desk made, read as ONE kind of record.
 *
 * WHY. A human trader learns from every idea they wrote down, not only from
 * the trades they took: the call that worked, the setup they skipped, the
 * name the scanner flagged. August already keeps three such records, each in
 * its own store with its own shape — the signal ledger (emitted calls graded
 * against the tape), the decline log (skips, graded by `declineGrading`), and
 * the candidate log (the scheduled scanner's picks, graded at 4h/24h). This
 * module folds all three into a `TradeCase`: what was called, in what
 * situation, and what price did after. Nothing here writes; the stores stay
 * the owners.
 *
 * WHAT IT FEEDS.
 *  - Recall: `similarCases` finds past cases that match the situation of the
 *    call the desk is about to make, so the seat decides with "I have been
 *    here before" in front of it (the hold in DeskToolsService).
 *  - Reviews: `situationTable` groups graded cases by situation for the
 *    model-run daily/weekly review (`services/learning/deskReview`).
 *
 * THE GRADE IS CODE'S. Every outcome here was computed by a resolver over
 * candles. The model reads it and can never write it — a seat that graded
 * itself would learn to flatter itself.
 *
 * Pure core (fold, situation, similarity, tables) + one thin reader.
 */

import { getActiveUsername } from '../../utils/activeUser';
import { classifyUtcSession, type UtcSessionBucket } from './executionAutopsyCore';
import type { SignalRow } from '../../types/signal';
import type { DeclineRecord } from '../trade/declineLog';
import type { CandidateRow } from '../signals/candidateLog';
import { wilsonInterval95 } from '../signals/signalAccuracy';
import { mergeCaseArchive, caseArchiveDiffers } from './caseBookArchiveCore';

export type CaseKind = 'signal' | 'decline' | 'candidate';
export type CaseRegime = 'up' | 'down' | 'range';

/** The situation a call was made in — the fields a human trader would say
 *  "I've seen this before" about. Every field is optional: an old row that
 *  never stamped one is matched on what it has. */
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
    /** Base asset, upper case (BTC, not BTCUSDT) — coins compare across stores. */
    coin: string;
    dir: 'long' | 'short';
    at: number;
    situation: CaseSituation;
    /** Result in R after costs, when the call had a stop and a target. For a
     *  decline this is what the SKIPPED trade would have made. */
    r: number | null;
    /** Signed % move in the called direction at the grading horizon, when the
     *  call had no bracket (scanner picks, level-less skips). */
    movePct: number | null;
    /** Did price go the called way? null when ungraded. For a decline, true
     *  means the skipped setup would have worked — the skip cost something. */
    worked: boolean | null;
    /** A short human line: the thesis, the skip reason, the scanner's reason. */
    note: string;
}

/** Fold every regime vocabulary in the app onto three words: trendBias
 *  (bull/bear/neutral), the screener (up/down/range) and free-text regimes. */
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
    // Strip quote/contract suffixes one at a time: ETH-USDT-SWAP → ETH.
    for (let prev = ''; prev !== s;) {
        prev = s;
        s = s.replace(/[-_/]?(USDT|USDC|USD|PERP|SWAP)$/, '');
    }
    return s.replace(/[-_/]/g, '') || symbol.toUpperCase();
};

const SESSIONS: readonly UtcSessionBucket[] = ['Asia', 'London', 'NewYork', 'Late'];
const sessionOf = (raw: unknown, at: number): UtcSessionBucket =>
    (SESSIONS as readonly string[]).includes(raw as string) ? raw as UtcSessionBucket : classifyUtcSession(at);

const clip = (s: string, n = 140): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Settled signals → cases. Open calls and never-triggered calls are not
 *  outcomes: price never tested the idea. */
export const casesFromSignals = (rows: readonly SignalRow[]): TradeCase[] => {
    const out: TradeCase[] = [];
    for (const row of rows) {
        const res = row.resolution;
        if (!res || res.status === 'never_triggered' || !Number.isFinite(res.outcomeR)) continue;
        const s = row.signal;
        out.push({
            id: s.id,
            kind: 'signal',
            coin: coinOf(s.coin),
            dir: s.direction === 'short' ? 'short' : 'long',
            at: s.emittedAt,
            situation: {
                regime: normaliseRegime(s.marketRegime),
                session: classifyUtcSession(s.emittedAt),
                ...(typeof s.htfAligned === 'boolean' ? { htfAligned: s.htfAligned } : {}),
                ...(s.skillSlug ? { playbook: s.skillSlug } : {}),
                ...(typeof s.conviction === 'number' ? { conviction: s.conviction } : {}),
            },
            r: res.outcomeR,
            movePct: null,
            worked: res.outcomeR > 0,
            note: clip(s.thesis),
        });
    }
    return out;
};

/** Graded declines → cases. A Neutral skip has no direction to grade. */
export const casesFromDeclines = (rows: readonly DeclineRecord[]): TradeCase[] => {
    const out: TradeCase[] = [];
    for (const d of rows) {
        const g = d.grade;
        if (!g || g.verdict === 'ungradable') continue;
        if (d.direction !== 'Long' && d.direction !== 'Short') continue;
        const at = Date.parse(d.createdAt);
        if (!Number.isFinite(at)) continue;
        out.push({
            id: d.id,
            kind: 'decline',
            coin: coinOf(d.symbol),
            dir: d.direction === 'Long' ? 'long' : 'short',
            at,
            situation: {
                regime: normaliseRegime(d.regime),
                session: sessionOf(d.session, at),
                ...(d.skillSlug ? { playbook: d.skillSlug } : {}),
            },
            r: typeof g.r === 'number' ? g.r : null,
            movePct: typeof g.movePct === 'number' ? g.movePct : null,
            worked: g.verdict === 'skip_cost',
            note: clip(`skipped: ${d.reason}`),
        });
    }
    return out;
};

/** Graded scanner picks → cases (the 24h horizon is the grade). */
export const casesFromCandidates = (rows: readonly CandidateRow[]): TradeCase[] =>
    rows
        .filter(c => typeof c.r24h === 'number')
        .map(c => ({
            id: c.id,
            kind: 'candidate' as const,
            coin: coinOf(c.symbol),
            dir: c.dir,
            at: c.at,
            situation: { regime: normaliseRegime(c.rg), session: classifyUtcSession(c.at) },
            r: null,
            movePct: c.r24h as number,
            worked: (c.r24h as number) > 0,
            note: clip(`scanner score ${c.score}: ${c.why.join('; ')}`),
        }));

/** Every graded case from the LIVE stores, newest first. The display ledger
 *  prunes its oldest rows, so this alone is a shrinking record. */
const readLiveCases = async (user: string): Promise<TradeCase[]> => {
    const [{ readSignals }, { listDeclines }, { readCandidates }] = await Promise.all([
        import('../signals/signalLedger'),
        import('../trade/declineLog'),
        import('../signals/candidateLog'),
    ]);
    const all = [
        ...casesFromSignals(readSignals(user)),
        ...casesFromDeclines(listDeclines(user)),
        ...casesFromCandidates(readCandidates(user)),
    ];
    return all.sort((a, b) => b.at - a.at);
};

/**
 * Every graded case the desk ever made, newest first: the durable archive
 * merged with what the live stores still hold.
 *
 * The archive exists because the signal ledger is capped at 150 rows for the
 * DISPLAY feed; the learners must not inherit that cap. The first read after
 * this shipped backfills the archive from whatever the ledger still holds, so
 * an existing user needs no migration step, and a failed archive read falls
 * back to the live record rather than costing the turn.
 */
export const readAllCases = async (user: string = getActiveUsername()): Promise<TradeCase[]> => {
    const live = await readLiveCases(user);
    try {
        const { readCaseArchive, appendCaseArchive } = await import('./caseBookArchiveStore');
        const archived = await readCaseArchive(user);
        const merged = mergeCaseArchive(archived, live);
        // Persist whenever the merge CHANGED anything, not only when it grew:
        // an upgraded record (a resolution where there was none, a finite R
        // where there was null) and the 10,000-case bound both replace without
        // adding a row. Idempotent either way, so a redundant write is safe.
        if (caseArchiveDiffers(archived, merged)) await appendCaseArchive(user, live);
        return [...merged].sort((a, b) => b.at - a.at);
    } catch {
        return live;
    }
};

/** Archive whatever the live stores hold NOW. Called after a settlement (and
 *  by the lazy backfill above) so a graded outcome is durable before the
 *  display ledger can prune it. Idempotent; never throws. */
export const syncCaseArchive = async (user: string = getActiveUsername()): Promise<{ ok: boolean; added: number }> => {
    try {
        const live = await readLiveCases(user);
        const { appendCaseArchive } = await import('./caseBookArchiveStore');
        const wrote = await appendCaseArchive(user, live);
        return { ok: wrote.ok, added: wrote.added };
    } catch {
        return { ok: false, added: 0 };
    }
};

// ── recall ───────────────────────────────────────────────────────────────────

export interface CaseQuery {
    coin?: string;
    dir: 'long' | 'short';
    situation: CaseSituation;
}

/** Points per agreeing field. Direction is a hard filter, not a point. The
 *  coin and the playbook weigh most: "this coin" and "this setup" are the two
 *  things a trader actually remembers. */
export const SIMILARITY_WEIGHTS = { coin: 3, playbook: 3, regime: 2, htfAligned: 1, session: 1 } as const;
/** A case must agree on at least this much to count as "been here before". */
export const MIN_SIMILARITY = 3;

export const caseSimilarity = (c: TradeCase, q: CaseQuery): number => {
    if (c.dir !== q.dir) return -1;
    let s = 0;
    if (q.coin && c.coin === coinOf(q.coin)) s += SIMILARITY_WEIGHTS.coin;
    const a = c.situation;
    const b = q.situation;
    if (a.playbook && b.playbook && a.playbook === b.playbook) s += SIMILARITY_WEIGHTS.playbook;
    if (a.regime && b.regime && a.regime === b.regime) s += SIMILARITY_WEIGHTS.regime;
    if (typeof a.htfAligned === 'boolean' && a.htfAligned === b.htfAligned) s += SIMILARITY_WEIGHTS.htfAligned;
    if (a.session && b.session && a.session === b.session) s += SIMILARITY_WEIGHTS.session;
    return s;
};

export interface RecallSummary {
    n: number;
    /** How many of the matched cases went the called way. */
    worked: number;
    /** Mean R over the cases that carry one (signals, bracketed skips). */
    avgR: number | null;
    /** Mean signed move % over the cases that carry one. */
    avgMovePct: number | null;
    byKind: Record<CaseKind, number>;
    /** The most similar cases, best match first — the ones to name. */
    top: (TradeCase & { similarity: number })[];
    /** Every graded case in this direction (O-154): the record is only news
     *  against this, so the seat reads both. */
    base: { worked: number; n: number };
}

const meanOf = (xs: number[]): number | null =>
    xs.length === 0 ? null : Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100;

export const similarCases = (cases: readonly TradeCase[], q: CaseQuery, limit = 30): RecallSummary => {
    const matched = cases
        .map(c => ({ ...c, similarity: caseSimilarity(c, q) }))
        .filter(c => c.similarity >= MIN_SIMILARITY)
        // A declined case's "worked" means the SKIPPED trade would have worked;
        // for recall about TAKING this trade that is exactly the right sign.
        .sort((a, b) => b.similarity - a.similarity || b.at - a.at)
        .slice(0, limit);
    const byKind: Record<CaseKind, number> = { signal: 0, decline: 0, candidate: 0 };
    for (const c of matched) byKind[c.kind] += 1;
    return {
        n: matched.length,
        worked: matched.filter(c => c.worked === true).length,
        avgR: meanOf(matched.map(c => c.r).filter((x): x is number => typeof x === 'number')),
        avgMovePct: meanOf(matched.map(c => c.movePct).filter((x): x is number => typeof x === 'number')),
        byKind,
        top: matched.slice(0, 3),
        base: directionBaseRate(cases, q.dir),
    };
};

/** Every graded case in this direction: the rate the seat would guess
 *  without any similarity at all. The record is only news against this. */
export const directionBaseRate = (cases: readonly TradeCase[], dir: 'long' | 'short'): { worked: number; n: number } => {
    const same = cases.filter(c => c.dir === dir && c.worked !== null);
    return { worked: same.filter(c => c.worked === true).length, n: same.length };
};

/** O-154: does the similar-case record say something the base rate does not?
 *  True when the 95% Wilson interval of the similar cases' hit rate excludes
 *  the direction's base rate. A record that agrees with the base rate tells
 *  the seat nothing it did not already know, so holding a commit for it costs
 *  a round for no information. */
export const recordDiffersFromBase = (
    s: { worked: number; n: number },
    base: { worked: number; n: number },
): boolean => {
    if (s.n <= 0 || base.n <= 0) return false;
    const ci = wilsonInterval95(s.worked, s.n);
    if (!ci) return false;
    const p = base.worked / base.n;
    return p < ci.low || p > ci.high;
};

/** The record's prior weight toward the base rate (O-154 addendum): the same
 *  10-case prior `ModelPerformanceService` › `shrunkWinRate` uses. */
export const RECALL_SHRINK_PRIOR = 10;

/** The similar cases' hit rate shrunk toward the direction's base rate:
 *  (k + m·base) / (n + m). Three cases cannot move it far from the base rate;
 *  thirty can. Laplace-smoothed base, so an empty book reads 0.5. */
export const shrunkRecordRate = (
    s: { worked: number; n: number },
    base: { worked: number; n: number },
    prior: number = RECALL_SHRINK_PRIOR,
): number => {
    const p = (base.worked + 1) / (base.n + 2);
    return (s.worked + prior * p) / (s.n + prior);
};

const describeSituation = (q: CaseQuery): string => [
    q.coin ? coinOf(q.coin) : null,
    q.dir,
    q.situation.regime ? `${q.situation.regime} regime` : null,
    q.situation.session ? `${q.situation.session} session` : null,
    q.situation.playbook ? `playbook ${q.situation.playbook}` : null,
].filter(Boolean).join(', ');

/** The block the seat reads before it commits. Plain numbers, the closest
 *  three cases by name, and no instruction beyond "weigh this". */
export const recallBlock = (q: CaseQuery, s: RecallSummary): string => {
    if (s.n === 0) return `No graded past calls match ${describeSituation(q)} yet — this one starts the record.`;
    const parts = [
        `Your graded record for calls like this (${describeSituation(q)}): ${s.n} similar case(s), ${s.worked} went the called way`,
        s.avgR !== null ? `average ${s.avgR >= 0 ? '+' : ''}${s.avgR}R where a bracket existed` : null,
        s.avgMovePct !== null ? `average ${s.avgMovePct >= 0 ? '+' : ''}${s.avgMovePct}% move where none did` : null,
    ].filter(Boolean).join('; ');
    const kinds = Object.entries(s.byKind).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}${n === 1 ? '' : 's'}`).join(', ');
    const closest = s.top.map(c => {
        const res = typeof c.r === 'number' ? `${c.r >= 0 ? '+' : ''}${c.r.toFixed(2)}R`
            : typeof c.movePct === 'number' ? `${c.movePct >= 0 ? '+' : ''}${c.movePct}%` : 'ungraded';
        return `- ${new Date(c.at).toISOString().slice(0, 10)} ${c.kind} ${c.coin} ${c.dir}: ${res} — ${c.note}`;
    }).join('\n');
    return `${parts} (${kinds}).${baseLine(q, s)}\nClosest:\n${closest}`;
};

/** Fewer graded calls than this in a direction and there is no base rate
 *  worth quoting. */
const MIN_BASE_CASES = 5;

/** The comparison the record needs (O-154): on the stand-in stream the
 *  similar-case rate predicted no better than the plain base rate under every
 *  rule tried, so the seat is told the base rate and, when the record sits
 *  inside its own noise of it, that it is not evidence either way. */
const baseLine = (q: CaseQuery, s: RecallSummary): string => {
    const base = s.base;
    if (!base || base.n < MIN_BASE_CASES) return '';
    const pct = Math.round((base.worked / base.n) * 100);
    const head = ` Base rate: ${base.worked}/${base.n} (${pct}%) of all your graded ${q.dir} calls went the called way.`;
    return recordDiffersFromBase({ worked: s.worked, n: s.n }, base)
        ? head
        : `${head} This record is within noise of that, so it is not evidence either way.`;
};

/** Past similar calls needed before a commit is held for recall. Below this
 *  the record is an anecdote and holding would only cost a round. ONE number
 *  for the live desk hold and the recall benchmark (scripts/learning-benchmark.cjs).
 *
 *  Raised from 3 after the 2026-12-07 live run: at 3 the shipped hold fired on
 *  98% of stand-in decisions (1516/1554), and the record it showed was within
 *  noise of the base rate — 24 extra tokens per decision for no information,
 *  and stacked with the review's lessons it pushed the `full` arm to 93%
 *  abstention (2/40 scored). Six is the smallest floor that still leaves a
 *  bucket able to separate from the base rate. A matched adopted rule still
 *  holds immediately at any bucket size — that is the trader's own decision,
 *  not a statistical one. */
export const RECALL_HOLD_MIN_CASES = 6;

/** Does this record earn a hold round? Only when the bucket clears the floor
 *  AND its 95% Wilson interval actually excludes the direction's base rate:
 *  a record that agrees with the base rate tells the seat nothing it did not
 *  already know (O-154), and holding for it costs a round for no information. */
export const recallHoldPasses = (s: RecallSummary): boolean => {
    if (s.n < RECALL_HOLD_MIN_CASES) return false;
    if (!s.base || s.base.n < MIN_BASE_CASES) return false;
    return recordDiffersFromBase({ worked: s.worked, n: s.n }, s.base);
};



/** The first line of a recall hold — the same words on the desk and in the
 *  benchmark, so the benchmark measures the message that ships. */
export const recallHoldHead = (action: string): string =>
    `HELD — ${action} was NOT executed yet. Read your graded record for this situation first:`;

// ── review tables ────────────────────────────────────────────────────────────

export interface SituationRow {
    key: string;
    n: number;
    worked: number;
    avgR: number | null;
    avgMovePct: number | null;
}

/** The ONE situation key: `dir · regime · session[ · playbook]`. Review rows,
 *  desk rules and the recall hold all match on this string, so a rule a review
 *  wrote names exactly the cases that will grade it. */
export const caseSituationKey = (c: Pick<TradeCase, 'dir' | 'situation'>): string =>
    [c.dir, c.situation.regime ?? 'regime?', c.situation.session ?? 'session?', c.situation.playbook ?? null]
        .filter(Boolean).join(' · ');

/** A case falls under a situation key when the key is its own, or the key is
 *  its own minus the playbook (a rule about "long · range · Asia" covers every
 *  playbook run there). */
export const caseInSituation = (c: Pick<TradeCase, 'dir' | 'situation'>, key: string): boolean => {
    const own = caseSituationKey(c);
    return own === key || own.startsWith(`${key} · `);
};

/** Graded cases grouped by direction × regime × session (and playbook when
 *  set), the table a review reads. Rows under `minN` are dropped: two cases
 *  are an anecdote, not a pattern. */
export const situationTable = (cases: readonly TradeCase[], minN = 4): SituationRow[] => {
    const groups = new Map<string, TradeCase[]>();
    for (const c of cases) {
        const key = caseSituationKey(c);
        const list = groups.get(key) ?? [];
        list.push(c);
        groups.set(key, list);
    }
    return [...groups.entries()]
        .map(([key, list]) => ({
            key,
            n: list.length,
            worked: list.filter(c => c.worked === true).length,
            avgR: meanOf(list.map(c => c.r).filter((x): x is number => typeof x === 'number')),
            avgMovePct: meanOf(list.map(c => c.movePct).filter((x): x is number => typeof x === 'number')),
        }))
        .filter(r => r.n >= minN)
        .sort((a, b) => b.n - a.n);
};
