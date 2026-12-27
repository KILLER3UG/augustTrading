/** Every graded call August has made, gathered from the stores that hold them. */
import { getActiveUsername } from '../../../utils/activeUser';
import type { SignalRow } from '../../../types/signal';
import type { DeclineRecord } from '../../trade/declineLog';
import type { CandidateRow } from '../../signals/candidateLog';
import { readSignals } from '../../signals/signalLedger';
import { classifyUtcSession, type UtcSessionBucket } from '../../../utils/utcSession';
import { caseArchiveDiffers, mergeCaseArchive } from './mergeCaseArchive';
import { coinOf, normaliseRegime, type TradeCase } from './tradeCase';

const SESSIONS: readonly UtcSessionBucket[] = ['Asia', 'London', 'NewYork', 'Late'];
const sessionOf = (raw: unknown, at: number): UtcSessionBucket =>
    (SESSIONS as readonly string[]).includes(raw as string) ? raw as UtcSessionBucket : classifyUtcSession(at);

const clip = (s: string, n = 140): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Leaves out open calls, and calls whose entry price was never reached. */
const casesFromSignals = (rows: readonly SignalRow[]): TradeCase[] => {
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

/** Leaves out skips with no direction, since there is nothing to grade. */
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

/** A scanner pick is graded by its move after 24 hours. */
const casesFromCandidates = (rows: readonly CandidateRow[]): TradeCase[] =>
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

/** Newest first. The signal list drops its oldest rows, so this alone forgets. */
const readLiveCases = async (user: string): Promise<TradeCase[]> => {
    const [{ listDeclines }, { readCandidates }] = await Promise.all([
        import('../../trade/declineLog'),
        import('../../signals/candidateLog'),
    ]);
    const all = [
        ...casesFromSignals(readSignals(user)),
        ...casesFromDeclines(listDeclines(user)),
        ...casesFromCandidates(readCandidates(user)),
    ];
    return all.sort((a, b) => b.at - a.at);
};

/**
 * Every graded call, newest first: the archive plus what the live stores hold.
 *
 * Calls missing from the archive are added to it on the way. If the archive can't be read, the live ones are used.
 */
export const readAllCases = async (user: string = getActiveUsername()): Promise<TradeCase[]> => {
    const live = await readLiveCases(user);
    try {
        const { readCaseArchive, appendCaseArchive } = await import('./caseArchiveStore');
        const archived = await readCaseArchive(user);
        const merged = mergeCaseArchive(archived, live);
        // Compared by content, not by count: a call can gain a result without a row being added.
        if (caseArchiveDiffers(archived, merged)) await appendCaseArchive(user, live);
        return [...merged].sort((a, b) => b.at - a.at);
    } catch {
        return live;
    }
};

/** Run after a call settles, so its result is archived before the signal list drops it. Never throws. */
export const syncCaseArchive = async (user: string = getActiveUsername()): Promise<{ ok: boolean; added: number }> => {
    try {
        const live = await readLiveCases(user);
        const { appendCaseArchive } = await import('./caseArchiveStore');
        const wrote = await appendCaseArchive(user, live);
        return { ok: wrote.ok, added: wrote.added };
    } catch {
        return { ok: false, added: 0 };
    }
};
