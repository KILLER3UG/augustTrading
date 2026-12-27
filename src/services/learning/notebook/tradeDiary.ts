/** The trade diary: one file per coin in `trader-diary`, with an entry for each closed trade and each session summary. */

import { TradeOutcome, type LoggedTrade } from '../../../types';
import { createMemoryFileUnlocked, updateMemoryFileUnlocked } from './notebookFiles';
import { findFileInFolder, findFolderByName, getMemoryFiles } from './notebookState';
import { extractLessonFromPostMortem } from './postMortemLesson';
import { withNotebookWriteLock } from './saveNotebook';

/** Older entries drop out of a coin's file. */
const MAX_ENTRIES = 50;
/** How many of them go into a prompt. */
export const DIARY_DIGEST_MAX_ENTRIES = 4;
const ENTRY_START = '\n## ';

const safeCoin = (coin: string): string => coin.replace(/[^A-Za-z0-9_-]/g, '');
const entriesOf = (content: string): string[] => content.split(ENTRY_START).slice(1).filter(Boolean);
const signed = (value: number, text: string): string => ` (${value > 0 ? '+' : ''}${text})`;

const resultText = ({ pnlPercent, pnlAmount }: LoggedTrade): string => {
    if (typeof pnlPercent === 'number') return signed(pnlPercent, `${pnlPercent}%`);
    return typeof pnlAmount === 'number' ? signed(pnlAmount, `$${pnlAmount.toFixed(2)}`) : '';
};

const tradeEntry = (trade: LoggedTrade): string => {
    const { coinName, direction } = trade.analysis ?? {};
    const date = new Date(trade.timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const outcome = trade.outcome === TradeOutcome.WIN ? 'WIN ✅' : 'LOSS ❌';
    // Marked, so that a paper trade is never read as a real one.
    const paper = trade.simulated === true ? ' [SIMULATED]' : '';
    const lesson = extractLessonFromPostMortem(trade.postMortem ?? '');
    return [
        `${date} · ${coinName ?? '?'} · ${direction ?? '?'} · ${outcome}${paper}${resultText(trade)}`,
        `id: ${trade.id}`,
        ...(lesson ? [`What I learned: ${lesson}`] : []),
    ].join('\n');
};

/** Adds an entry to a coin's file, unless one with this id is there already. */
const addEntryUnlocked = async (title: string, id: string, entry: string, username: string): Promise<void> => {
    const folder = findFolderByName('trader-diary');
    if (!folder) return;
    const fileName = `${safeCoin(title)}.md`;
    const existing = findFileInFolder(folder.id, fileName);
    if (existing?.content.includes(`id: ${id}`)) return;
    const entries = [...(existing ? entriesOf(existing.content) : []), entry].slice(-MAX_ENTRIES);
    const header = `# ${title} Trade Diary (auto-maintained)\n> Keeps the last ${MAX_ENTRIES} trades.`;
    const content = `${header}\n\n## ${entries.join(ENTRY_START)}`;
    if (existing) await updateMemoryFileUnlocked(existing.id, { content }, username);
    else await createMemoryFileUnlocked(folder.id, fileName, content, username, true);
};

/** Adds a won or lost trade. Other trades have no lesson to keep. */
export const appendDiaryEntry = (trade: LoggedTrade, username: string): Promise<void> => withNotebookWriteLock(async () => {
    if (trade.outcome !== TradeOutcome.WIN && trade.outcome !== TradeOutcome.LOSS) return;
    const coin = (trade.analysis?.coinName ?? '').trim() || 'General';
    await addEntryUnlocked(coin, trade.id, tradeEntry(trade), username);
});

/** Adds a note of August's own, such as a session summary. `noteId` prevents adding it twice. */
export const appendDiaryNote = (coin: string, noteId: string, body: string, username: string): Promise<void> => withNotebookWriteLock(async () => {
    const text = (body || '').trim();
    if (!text || !noteId) return;
    await addEntryUnlocked(safeCoin(coin || '') || 'General', noteId, `${text}\nid: ${noteId}`, username);
});

/** The last entries about a coin, oldest first. "BTC" also finds the file of "BTCUSDT". */
export const readDiaryEntries = (coin: string, limit: number = DIARY_DIGEST_MAX_ENTRIES): string[] => {
    const wanted = safeCoin(coin || '');
    const folder = findFolderByName('trader-diary');
    if (!wanted || !folder) return [];
    const files = getMemoryFiles().files
        .filter(f => f.folderId === folder.id)
        .map(f => ({ coin: safeCoin(f.name.replace(/\.md$/i, '')), content: f.content }));
    const file = files.find(f => f.coin === wanted)
        ?? files.find(f => f.coin === `${wanted}USDT`)
        ?? files.find(f => f.coin.startsWith(wanted));
    return entriesOf(file?.content ?? '').map(e => e.trim()).filter(Boolean).slice(-limit);
};
