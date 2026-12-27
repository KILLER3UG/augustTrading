/** When the clean-up last ran, and whether it is due again. */

import { getPreference, setPreference } from '../../infrastructure/PreferencesService';
import { getActiveUsername } from '../../../utils/activeUser';

export const DREAM_MIN_HOURS = 24;
export const DREAM_MIN_NEW_SESSIONS = 5;

const stateKey = (username: string): string => `memory_dream_state_v1_${username}`;

export interface DreamState {
    lastRunAt?: string;
    sessionsAtRun?: number;
}

export const readDreamState = async (username = getActiveUsername() || 'default'): Promise<DreamState> => {
    try {
        const raw = await getPreference(stateKey(username));
        if (!raw) return {};
        const parsed = JSON.parse(raw) as DreamState | null;
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
};

export const saveDreamState = async (username: string, state: DreamState): Promise<void> => {
    await setPreference(stateKey(username), JSON.stringify(state));
};

export interface DreamEligibility {
    eligible: boolean;
    hoursSince: number | null;
    newSessions: number;
    /** Why it may not run. Empty when it may. */
    reasons: string[];
    /** Extra information that does not stop it. */
    notes?: string[];
}

/** Due after 24 hours and 5 new chat sessions. The first run needs only the sessions. */
export const dreamEligibility = (
    state: DreamState,
    newSessions: number,
    nowMs = Date.now(),
): DreamEligibility => {
    const reasons: string[] = [];
    const notes: string[] = [];
    let hoursSince: number | null = null;
    if (state.lastRunAt) {
        const last = Date.parse(state.lastRunAt);
        hoursSince = Number.isFinite(last) ? (nowMs - last) / 3_600_000 : null;
        if (hoursSince === null || hoursSince < DREAM_MIN_HOURS) {
            reasons.push(`last consolidation ${state.lastRunAt} is under ${DREAM_MIN_HOURS}h ago`);
        }
    } else {
        notes.push('no consolidation has run yet (eligible on the session-count gate alone)');
    }
    if (newSessions < DREAM_MIN_NEW_SESSIONS) {
        reasons.push(`only ${newSessions} new session(s) since the last run (needs >= ${DREAM_MIN_NEW_SESSIONS})`);
    }
    return { eligible: reasons.length === 0, hoursSince, newSessions, reasons, notes };
};
