/** What a new notebook starts with. */

import type { MemoryFile, MemoryFolder } from '../../../types';
import { uid } from './notebookState';

const DEFAULT_FOLDERS: readonly Readonly<MemoryFolder>[] = [
    { id: 'profile', name: 'profile', order: 0 },
    { id: 'trader-diary', name: 'trader-diary', order: 1 },
    { id: 'market-conditions', name: 'market-conditions', order: 2 },
    { id: 'rules', name: 'rules', order: 3 },
    // Written only by `skills/writeSkill.ts`.
    { id: 'skills', name: 'skills', order: 4 },
    { id: 'bots', name: 'bots', order: 5 },
    // What August knows about working with this trader, one fact per file (`learning/facts`).
    { id: 'facts', name: 'facts', order: 6 },
    { id: 'distilled', name: 'distilled', order: 7 },
    { id: 'goals', name: 'goals', order: 8 },
    // What August changed about itself, one change per file.
    { id: 'self-changes', name: 'self-changes', order: 10 },
    { id: 'strategies', name: 'strategies', order: 9 },
    // One file per coin with its units, funding times, sessions and known traps (`MarketSchemaService`).
    { id: 'market-schema', name: 'market-schema', order: 11 },
];

const RISK_RULES = `# Personal Risk Rules

The ensemble already enforces the R:R ladder and ATR stops. Add YOUR hard rules here — e.g.:

- Never risk more than 1% per trade.
- No new entries after 2 consecutive losses — stop for the day.
- Only take the highest-confluence setup (MTF score >= 60).
- Close early if price stalls at the 0.5 fib for more than 2 candles.

The model treats every line here as a binding rule.`;

/** A new copy each time, because folders are changed in place when the trader moves them. */
export const defaultFolders = (): MemoryFolder[] => DEFAULT_FOLDERS.map(f => ({ ...f }));

export const starterFiles = (): MemoryFile[] => {
    const now = Date.now();
    return [{ folderId: 'rules', name: 'risk-rules.md', enabled: true, content: RISK_RULES, id: uid(), createdAt: now, updatedAt: now }];
};
