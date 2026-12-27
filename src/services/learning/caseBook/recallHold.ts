/**
 * Before August commits to a call, it can be stopped once to read how similar calls went. This decides when that is
 * worth a stop, and writes what the model reads.
 */
import { recordDiffersFromBase, type CaseQuery, type RecallSummary } from './similarCases';
import { coinOf } from './tradeCase';

/** With fewer graded calls than this in a direction, there is no overall rate worth quoting. */
const MIN_BASE_CASES = 5;

/**
 * Similar calls needed before a stop. With 3, nearly every call was stopped for a record no better than chance.
 * The benchmarks use this same number.
 */
export const RECALL_HOLD_MIN_CASES = 6;

export const recallHoldPasses = (s: RecallSummary): boolean => {
    if (s.n < RECALL_HOLD_MIN_CASES) return false;
    if (!s.base || s.base.n < MIN_BASE_CASES) return false;
    return recordDiffersFromBase({ worked: s.worked, n: s.n }, s.base);
};

/** The benchmarks send this same line, so they measure the message August really gets. */
export const recallHoldHead = (action: string): string =>
    `HELD — ${action} was NOT executed yet. Read your graded record for this situation first:`;

const describeSituation = (q: CaseQuery): string => [
    q.coin ? coinOf(q.coin) : null,
    q.dir,
    q.situation.regime ? `${q.situation.regime} regime` : null,
    q.situation.session ? `${q.situation.session} session` : null,
    q.situation.playbook ? `playbook ${q.situation.playbook}` : null,
].filter(Boolean).join(', ');

/** Says so when the record is within chance, so the model does not read 12 of 30 as a finding. */
const baseLine = (q: CaseQuery, s: RecallSummary): string => {
    const base = s.base;
    if (!base || base.n < MIN_BASE_CASES) return '';
    const pct = Math.round((base.worked / base.n) * 100);
    const head = ` Base rate: ${base.worked}/${base.n} (${pct}%) of all your graded ${q.dir} calls went the called way.`;
    return recordDiffersFromBase({ worked: s.worked, n: s.n }, base)
        ? head
        : `${head} This record is within noise of that, so it is not evidence either way.`;
};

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
