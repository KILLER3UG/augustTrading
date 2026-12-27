/**
 * The background upkeep of what August knows: it tidies memory, revises one losing playbook and points out other weak
 * ones. A pass runs only while the chat is idle, and never while the trader has August paused.
 */
import { getActiveUsername } from '../../utils/activeUser';
import { getPreferenceObject, setPreferenceObject } from '../infrastructure/PreferencesService';
import { isMemoryWriteAllowed } from '../learning/memorySwitch';
import { tidyProfileMemory } from '../learning/memoryUpkeep';
import { skillIndexRows, usableSkillRows } from '../learning/skills/skillIndex';
import { refineOneSkill } from '../learning/skillRefinement';
import { calibrateByDimensions } from '../signals/signalCalibration';
import { readSignals } from '../signals/signalLedger';
import { appendAutonomyRecord } from './autonomyLedger';
import { backgroundCallRefusal, getAutonomyMode, resolveBackgroundSeat, setMaintenanceStamp } from './autonomySettings';
import * as chatStore from './chatStore';

const CHECK_EVERY_MS = 120_000;
/** A pass is due after this long, or sooner once enough signals have a result. */
const PASS_INTERVAL_MS = 6 * 60 * 60 * 1000;
const PASS_AFTER_RESULTS = 3;

/** A playbook is pointed out when it wins less than this share of its trades, over at least this many. */
const WEAK_HIT_RATE = 0.4;
const WEAK_MIN_FILLS = 5;

/** When the last pass ran. Results after `resolvedAt` count toward the next one. */
interface PassStamp { at: number; resolvedAt: number }

const stampKey = (username: string): string => `autonomy_maintenance_v1_${(username || 'default').trim() || 'default'}`;

const readStamp = async (username: string): Promise<PassStamp | null> => {
    try {
        const raw = await getPreferenceObject<PassStamp>(stampKey(username));
        return raw && typeof raw.at === 'number' ? raw : null;
    } catch {
        return null;
    }
};

const writeStamp = async (username: string, now: number): Promise<void> => {
    try {
        await setPreferenceObject(stampKey(username), { at: now, resolvedAt: now });
    } catch { /* the next check runs a pass again */ }
    setMaintenanceStamp(username, now);
};

const resultsSince = (since: number): number => {
    try {
        return readSignals().filter(r => r.resolution && r.resolution.at > since).length;
    } catch {
        return 0;
    }
};

const isChatIdle = (): boolean => {
    try {
        const { running, conversationRunning } = chatStore.getSnapshot();
        return Object.keys(running).length === 0 && Object.keys(conversationRunning).length === 0;
    } catch {
        return true;
    }
};

/** Points out weak playbooks in the activity feed. Changing or retiring one is the trader's call. */
const flagWeakSkills = (username: string): string[] => {
    const notes: string[] = [];
    try {
        const known = new Set(usableSkillRows(skillIndexRows()).map(r => r.slug));
        for (const { skillSlug, fills, hitRate, expectancyR } of calibrateByDimensions(readSignals(username))) {
            if (skillSlug === 'untagged' || !known.has(skillSlug)) continue;
            if (fills < WEAK_MIN_FILLS || hitRate === null || hitRate >= WEAK_HIT_RATE) continue;
            appendAutonomyRecord({
                subsystem: 'skill',
                summary: `Skills bench: "${skillSlug}" is ${Math.round(hitRate * 100)}% over ${fills} fills (expectancy ${expectancyR === null ? '—' : expectancyR.toFixed(2) + 'R'}) — tighten or retire it in the Skills library.`,
                undo: { kind: 'none' },
            }, username);
            notes.push(`Bench flag on "${skillSlug}".`);
        }
    } catch { /* no readable record, so nothing to point out */ }
    return notes;
};

let passRunning = false;

/** One pass. Returns a line for each thing it did or skipped. */
export const runMaintenancePass = async (username: string = getActiveUsername(), now = Date.now()): Promise<string[]> => {
    if (passRunning) return [];
    passRunning = true;
    try {
        const refusal = await backgroundCallRefusal(username, now);
        if (refusal) return [`Maintenance skipped: ${refusal}.`];
        const seat = await resolveBackgroundSeat(username, 'maintenance');
        if (!seat) return ['Maintenance skipped: no ready provider.'];

        const notes = await isMemoryWriteAllowed(username)
            ? await tidyProfileMemory(seat, username, now)
            : ['Memory maintenance skipped: memory is OFF.'];
        const skillNote = await refineOneSkill(seat, username);
        if (skillNote) notes.push(skillNote);
        notes.push(...flagWeakSkills(username));
        await writeStamp(username, now);
        return notes;
    } finally {
        passRunning = false;
    }
};

const runPassIfDue = async (): Promise<void> => {
    const username = getActiveUsername();
    if (getAutonomyMode(username) === 'paused' || !isChatIdle()) return;
    const stamp = await readStamp(username);
    const now = Date.now();
    const isOld = !stamp || now - stamp.at >= PASS_INTERVAL_MS;
    if (isOld || resultsSince(stamp?.resolvedAt ?? 0) >= PASS_AFTER_RESULTS) await runMaintenancePass(username, now);
};

let checkTimer: ReturnType<typeof setInterval> | null = null;

/** Starts the regular check. Calling it again does nothing. */
export const ensureBackgroundLoops = (): void => {
    checkTimer ??= setInterval(() => {
        void runPassIfDue().catch(() => { /* the next check tries again */ });
    }, CHECK_EVERY_MS);
};
