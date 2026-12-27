/** Checks what a memory claims about a setup against how that setup really did. */

import { isoDay, type DreamEntry } from './memoryEntries';

/** How the finished signals for one coin and direction did. */
export interface LedgerSummaryRow {
    /** Such as "BTC Long". A memory is about this row when it contains this text. */
    label: string;
    wins: number;
    losses: number;
    /** 0 to 1. Missing when nothing has finished. */
    winRate?: number;
    sample: number;
}

/** Rows with fewer results than this prove nothing. */
export const DREAM_MIN_LEDGER_SAMPLE = 5;
/** How far a claimed win rate may be from the real one. 0.2 is 20 percentage points. */
export const DREAM_RATE_CONTRADICTION_PP = 0.2;

const RATE_CLAIM_RE = /(\d{1,3})\s*%\s*(?:win|hit)\s*rate/i;
const EDGE_WORDS = /\b(always|usually|often|tends?\s+to|reliably|works|profitable|edge)\b/i;

const percent = (rate: number): string => `${(rate * 100).toFixed(0)}%`;

/**
 * Removes an entry whose claimed win rate is far from the real one. An entry that only praises a losing setup is kept
 * with a note added to its `body`, because the belief may still turn out right.
 */
export const applyLedgerContradictions = (
    entries: DreamEntry[],
    ledger: LedgerSummaryRow[],
    nowMs: number,
): {
    entries: DreamEntry[];
    removed: Array<{ reason: string; excerpt: string; day: string; body: string }>;
    flags: string[];
} => {
    const removed: Array<{ reason: string; excerpt: string; day: string; body: string }> = [];
    const flags: string[] = [];
    const kept: DreamEntry[] = [];
    const measured = ledger.filter(r => r.sample >= DREAM_MIN_LEDGER_SAMPLE && typeof r.winRate === 'number');
    for (const entry of entries) {
        const text = entry.body.toLowerCase();
        const isAbout = (row: LedgerSummaryRow): boolean => text.includes(row.label.toLowerCase());

        const claim = RATE_CLAIM_RE.exec(entry.body);
        const row = claim ? measured.find(isAbout) : undefined;
        if (claim && row) {
            const stated = Number(claim[1]) / 100;
            const real = row.winRate ?? 0;
            if (Math.abs(stated - real) > DREAM_RATE_CONTRADICTION_PP) {
                removed.push({
                    reason: `stated ${percent(stated)} win rate vs measured ${percent(real)} over ${row.sample} (${row.label})`,
                    excerpt: entry.body.slice(0, 120),
                    day: entry.day,
                    body: entry.body,
                });
                continue;
            }
        }

        const losing = EDGE_WORDS.test(entry.body)
            ? measured.find(r => isAbout(r) && (r.winRate ?? 1) < 0.5)
            : undefined;
        if (losing) {
            const flag = `[LEDGER CHECK ${isoDay(nowMs)}: ${losing.label} measured ${percent(losing.winRate!)} over ${losing.sample} settled — treat the claim above as a hypothesis, not a fact.]`;
            entry.body = `${entry.body}\n${flag}`;
            flags.push(`${losing.label}: ${flag}`);
        }
        kept.push(entry);
    }
    return { entries: kept, removed, flags };
};
