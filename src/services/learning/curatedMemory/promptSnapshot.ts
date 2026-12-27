/**
 * The two memory files as the system prompt shows them. They are read once, when a chat session starts. Later changes
 * are saved but not shown until the next session, because the provider's cache needs the prompt to stay the same.
 */

import { getActiveUsername } from '../../../utils/activeUser';
import { MEMORY_MD_MAX_CHARS, USER_MD_MAX_CHARS } from './curatedFiles';
import { readBlob } from './curatedStore';

export interface CuratedMemorySnapshot {
    userMd: string;
    memoryMd: string;
    userChars: number;
    memoryChars: number;
    userMax: number;
    memoryMax: number;
    /** How full each file is, 0 to 100. */
    userPct: number;
    memoryPct: number;
    capturedAt: string;
}

const percentFull = (chars: number, max: number): number => Math.min(100, Math.round((chars / max) * 100));

const snapshotOf = (userMd: string, memoryMd: string, capturedAt: string): CuratedMemorySnapshot => ({
    userMd,
    memoryMd,
    userChars: userMd.length,
    memoryChars: memoryMd.length,
    userMax: USER_MD_MAX_CHARS,
    memoryMax: MEMORY_MD_MAX_CHARS,
    userPct: percentFull(userMd.length, USER_MD_MAX_CHARS),
    memoryPct: percentFull(memoryMd.length, MEMORY_MD_MAX_CHARS),
    capturedAt,
});

/** Both files as they are saved now. */
export const captureCuratedMemorySnapshot = async (
    username = getActiveUsername() || 'default',
): Promise<CuratedMemorySnapshot> => {
    const blob = await readBlob(username);
    return snapshotOf(blob.user, blob.memory, new Date().toISOString());
};

let sessionSnapshot: CuratedMemorySnapshot | null = null;
let sessionSnapshotOwner: string | null = null;

/** Reads both files and keeps them for the prompts of this session. */
export const primeCuratedMemorySnapshot = async (
    username = getActiveUsername() || 'default',
): Promise<CuratedMemorySnapshot> => {
    const snap = await captureCuratedMemorySnapshot(username);
    sessionSnapshot = snap;
    sessionSnapshotOwner = username;
    return snap;
};

/** Call this when a chat session starts or the trader opens another one, so it sees what earlier sessions saved. */
export const reprimeCuratedMemorySnapshotForSession = async (
    username = getActiveUsername() || 'default',
): Promise<CuratedMemorySnapshot> => primeCuratedMemorySnapshot(username);

/** This session's copy, without waiting. Empty if nothing was read yet for this user. */
export const getCachedCuratedMemorySnapshot = (username = getActiveUsername() || 'default'): CuratedMemorySnapshot =>
    (sessionSnapshot && sessionSnapshotOwner === username ? sessionSnapshot : snapshotOf('', '', ''));

export const CURATED_MEMORY_FRESHNESS_RULE =
    'MEMORY FRESHNESS: USER.md and MEMORY.md are HINTS about the trader and past workflow — '
    + 'never live market truth. Prices, structure, and journal/ledger stats go stale: verify them '
    + 'against the live desk tools (get_chart_view, get_market_packet, get_trade_log, setup_base_rate) '
    + 'before calling a setup. A memory that contradicts the live tape loses.';

const capacityLine = (label: string, chars: number, max: number, pct: number): string =>
    `[${label} — ${pct}% — ${chars.toLocaleString('en-US')}/${max.toLocaleString('en-US')} chars]`;

/** The memory part of the system prompt. It shows how full each file is, so the model tidies up before it adds more. */
export const buildCuratedMemoryPromptBlock = (snap: CuratedMemorySnapshot): string => {
    const userBody = snap.userMd.trim() || '(empty — nothing curated yet)';
    const memoryBody = snap.memoryMd.trim() || '(empty — nothing curated yet)';
    return [
        '## Curated memory (frozen at session start — mid-session writes land on disk and answer with receipts, not by rewriting this block)',
        capacityLine('USER.md', snap.userChars, snap.userMax, snap.userPct),
        userBody,
        capacityLine('MEMORY.md', snap.memoryChars, snap.memoryMax, snap.memoryPct),
        memoryBody,
        CURATED_MEMORY_FRESHNESS_RULE,
        'To update these files mid-session, call the `memory` tool (target "user" | "memory"); it refuses writes that would overflow the caps.',
    ].join('\n\n');
};
