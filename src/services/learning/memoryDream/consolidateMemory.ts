/** The clean-up itself, from text to text. It reads and saves nothing, and uses no model. */

import type { CuratedMemoryTarget } from '../curatedMemory/curatedFiles';
import type { ExecutionAutopsyReport } from '../executionAutopsy/autopsyReport';
import { applyLedgerContradictions, type LedgerSummaryRow } from './checkAgainstRecord';
import {
    enforceCuratedCap,
    isoDay,
    mergeDuplicateEntries,
    parseCuratedEntries,
    resolveRelativeDates,
    serializeEntries,
    type DreamResolvedDate,
} from './memoryEntries';

export interface DreamCoreResult {
    userMd: string;
    memoryMd: string;
    resolvedDates: DreamResolvedDate[];
    duplicatesRemoved: number;
    /** Entries the trade record proved wrong. `body` is the whole entry, for the history file. */
    entriesRemoved: Array<{ target: CuratedMemoryTarget; reason: string; excerpt: string; day: string; body: string }>;
    contradictionFlags: string[];
    /** Entries dropped, oldest first, because the file was too long. */
    capDropped: Array<{ target: CuratedMemoryTarget; day: string; excerpt: string; body: string }>;
    /** The report on how trades were carried out, when there was anything to report on. */
    autopsy?: ExecutionAutopsyReport;
    notes: string[];
}

/**
 * Cleans both files: dates written out, duplicates merged, claims checked against the trade record, size limits met.
 * `extraMemoryEntry` is added to MEMORY.md as an entry of today, and goes through the same steps.
 */
export const consolidateMemoryCore = (
    input: {
        userMd: string;
        memoryMd: string;
        nowMs: number;
        ledger: LedgerSummaryRow[];
        autopsy?: ExecutionAutopsyReport;
        extraMemoryEntry?: string;
    },
): DreamCoreResult => {
    const notes: string[] = [];
    const resolvedDates: DreamResolvedDate[] = [];
    const capDropped: DreamCoreResult['capDropped'] = [];
    const entriesRemoved: DreamCoreResult['entriesRemoved'] = [];
    const contradictionFlags: string[] = [];
    let duplicatesRemoved = 0;

    const clean = (text: string, target: CuratedMemoryTarget): string => {
        const dated = resolveRelativeDates(text, input.nowMs);
        resolvedDates.push(...dated.resolved);
        const merged = mergeDuplicateEntries(parseCuratedEntries(dated.text));
        duplicatesRemoved += merged.removed;
        const checked = applyLedgerContradictions(merged.entries, input.ledger, input.nowMs);
        entriesRemoved.push(...checked.removed.map(r => ({ target, ...r })));
        contradictionFlags.push(...checked.flags);
        const capped = enforceCuratedCap(checked.entries, target);
        capDropped.push(...capped.dropped.map(d => ({ target, ...d })));
        return serializeEntries(capped.entries);
    };

    const userMd = clean(input.userMd, 'user');
    const extra = input.extraMemoryEntry?.trim();
    const memoryMd = clean(extra
        ? [input.memoryMd.trim(), `## [${isoDay(input.nowMs)}]\n${extra}`].filter(Boolean).join('\n\n')
        : input.memoryMd, 'memory');

    if (resolvedDates.length > 0) notes.push(`Resolved ${resolvedDates.length} relative date(s) to ISO days.`);
    if (duplicatesRemoved > 0) notes.push(`Merged ${duplicatesRemoved} duplicate entr(y/ies).`);
    if (entriesRemoved.length > 0) notes.push(`Removed ${entriesRemoved.length} ledger-contradicted entr(y/ies).`);
    if (contradictionFlags.length > 0) notes.push(`Flagged ${contradictionFlags.length} qualitative claim(s) the ledger cannot support.`);
    if (capDropped.length > 0) notes.push(`Dropped ${capDropped.length} oldest entr(y/ies) to satisfy the caps.`);
    if (input.autopsy?.sufficientSample) notes.push(...input.autopsy.findings);
    return {
        userMd,
        memoryMd,
        resolvedDates,
        duplicatesRemoved,
        entriesRemoved,
        contradictionFlags,
        capDropped,
        ...(input.autopsy ? { autopsy: input.autopsy } : {}),
        notes,
    };
};
